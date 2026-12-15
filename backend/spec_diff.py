"""시방서 개정 비교(Diff) 엔진: 구버전(spec_prev) vs 최신버전(spec) 조항·문단 단위 추가/삭제/변경 분석.

- DS920+ 256MB 컨테이너 RAM/CPU 보호를 위해 DB 파일 mtime 기반 경량 인메모리 캐시를 사용한다.
- 인라인 변경 하이라이트는 HTML 문자열이 아닌 구조화 토큰 배열([{op, text}])로 반환하여 XSS를 원천 차단한다.
"""
from __future__ import annotations

import difflib
import re
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from backend import config, db

_TOKEN_RE = re.compile(r"[가-힣A-Za-z0-9._/-]+|\s+|[^\s가-힣A-Za-z0-9._/-]+")
_MAX_CACHE_ENTRIES = 24
_cache_lock = threading.Lock()
_diff_cache: dict[tuple[Any, ...], dict[str, Any]] = {}


@dataclass(frozen=True)
class _LineEntry:
    norm: str
    raw: str
    page_no: int
    page_id: str
    page_v: str
    page_type: str
    section_no: str
    section_title: str


def clear_diff_cache() -> None:
    with _cache_lock:
        _diff_cache.clear()


def _db_sig(collection: str) -> tuple[str, int, int]:
    p: Path = config.get_db_path(collection)
    if not p.is_file():
        return (str(p), 0, 0)
    st = p.stat()
    return (str(p), int(st.st_mtime_ns), int(st.st_size))


def format_rev_date(raw: str) -> str:
    s = re.sub(r"[^0-9]", "", raw or "")
    if len(s) >= 8:
        return f"{s[:4]}.{s[4:6]}.{s[6:8]}"
    if len(s) >= 6:
        return f"{s[:4]}.{s[4:6]}"
    return raw or "-"


def compute_inline_diff(old_text: str, new_text: str) -> tuple[list[dict[str, str]], list[dict[str, str]]]:
    """어절·기호 단위로 구문장(equal/delete)과 신문장(equal/insert) 변경 구간을 계산."""
    old_toks = _TOKEN_RE.findall(old_text or "")
    new_toks = _TOKEN_RE.findall(new_text or "")
    if len(old_toks) + len(new_toks) > 600:
        return (
            [{"op": "delete", "text": old_text}],
            [{"op": "insert", "text": new_text}],
        )

    sm = difflib.SequenceMatcher(None, old_toks, new_toks, autojunk=False)
    old_segs: list[dict[str, str]] = []
    new_segs: list[dict[str, str]] = []

    def _push(target: list[dict[str, str]], op: str, text: str) -> None:
        if not text:
            return
        if target and target[-1]["op"] == op:
            target[-1]["text"] += text
        else:
            target.append({"op": op, "text": text})

    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == "equal":
            txt = "".join(old_toks[i1:i2])
            _push(old_segs, "equal", txt)
            _push(new_segs, "equal", txt)
        elif tag == "delete":
            _push(old_segs, "delete", "".join(old_toks[i1:i2]))
        elif tag == "insert":
            _push(new_segs, "insert", "".join(new_toks[j1:j2]))
        elif tag == "replace":
            _push(old_segs, "delete", "".join(old_toks[i1:i2]))
            _push(new_segs, "insert", "".join(new_toks[j1:j2]))

    return old_segs, new_segs


def _load_collection_docs(collection: str) -> dict[str, dict[str, Any]]:
    if not config.get_db_path(collection).is_file():
        return {}
    out: dict[str, dict[str, Any]] = {}
    with db.specs_conn(collection) as conn:
        rows = conn.execute(
            """
            SELECT doc_id, kh_code, spec_code, title, rev_date, source_file, sha256, total_pages
            FROM documents
            ORDER BY spec_code ASC, doc_id ASC
            """
        ).fetchall()
    for r in rows:
        d = dict(r)
        key = (d.get("spec_code") or d["doc_id"]).upper()
        out[key] = d
    return out


_RE_RUNNING_HEADER_HINT = re.compile(
    r"^(?:KH_\d{6,10}|Control\s*\([^)]+\).*Specification[s]?|Instrument\s+Installation\s+Specification|A\s+proposal\s+for\s+the\s+installation.*)$",
    re.IGNORECASE,
)


def _load_doc_lines(collection: str, doc_id: str, include_toc: bool) -> list[_LineEntry]:
    if not config.get_db_path(collection).is_file():
        return []
    with db.specs_conn(collection) as conn:
        rows = conn.execute(
            """
            SELECT page_id, page_no, page_type, section_no, section_title, sha256, clean_text
            FROM pages
            WHERE doc_id = ?
            ORDER BY page_no ASC
            """,
            (doc_id,),
        ).fetchall()

    # 1차 패스: 3개 이상 페이지 상단(첫 2줄)에 반복 출현하는 running header 자동 감지
    top_line_pages: dict[str, set[int]] = {}
    page_parsed: list[tuple[Any, list[str]]] = []
    for r in rows:
        ptype = (r["page_type"] or "body").lower()
        if not include_toc and ptype in ("cover", "toc"):
            continue
        pno = int(r["page_no"])
        norms = [" ".join(ln.split()).strip() for ln in (r["clean_text"] or "").splitlines()]
        norms = [x for x in norms if x]
        for cand in norms[:2]:
            if len(cand) <= 140:
                top_line_pages.setdefault(cand, set()).add(pno)
        page_parsed.append((r, norms))

    repeated_headers = {txt for txt, pset in top_line_pages.items() if len(pset) >= 3}

    entries: list[_LineEntry] = []
    for r, norms in page_parsed:
        ptype = (r["page_type"] or "body").lower()
        pno = int(r["page_no"])
        pid = r["page_id"]
        pv = (r["sha256"] or "")[:12]
        sec_no = r["section_no"] or ""
        sec_title = r["section_title"] or ""
        for idx_ln, norm in enumerate(norms):
            if idx_ln < 2 and (norm in repeated_headers or _RE_RUNNING_HEADER_HINT.fullmatch(norm)):
                continue
            entries.append(
                _LineEntry(
                    norm=norm,
                    raw=norm,
                    page_no=pno,
                    page_id=pid,
                    page_v=pv,
                    page_type=ptype,
                    section_no=sec_no,
                    section_title=sec_title,
                )
            )
    return entries


def _chunk_by_page_section(lines: list[_LineEntry], max_lines: int = 8) -> list[list[_LineEntry]]:
    """연속 추가/삭제 줄을 같은 (페이지, 조항) 단위로 묶어 가독성 높은 카드 생성."""
    if not lines:
        return []
    groups: list[list[_LineEntry]] = []
    cur: list[_LineEntry] = [lines[0]]
    for ln in lines[1:]:
        same_bucket = (ln.page_no == cur[0].page_no and ln.section_no == cur[0].section_no)
        if same_bucket and len(cur) < max_lines:
            cur.append(ln)
        else:
            groups.append(cur)
            cur = [ln]
    groups.append(cur)
    return groups


def _nearest_ref(lines: list[_LineEntry], idx: int) -> _LineEntry | None:
    if not lines:
        return None
    clamped = max(0, min(len(lines) - 1, idx))
    return lines[clamped]


def _make_item(
    idx: int,
    kind: str,
    old_lines: list[_LineEntry],
    new_lines: list[_LineEntry],
    old_fallback: _LineEntry | None = None,
    new_fallback: _LineEntry | None = None,
    ctx_before: str = "",
    ctx_after: str = "",
) -> dict[str, Any]:
    primary = new_lines[0] if new_lines else (old_lines[0] if old_lines else None)
    old_ref = old_lines[0] if old_lines else old_fallback
    new_ref = new_lines[0] if new_lines else new_fallback

    old_text = "\n".join(x.raw for x in old_lines)
    new_text = "\n".join(x.raw for x in new_lines)
    if kind == "modified":
        inline_old, inline_new = compute_inline_diff(old_text, new_text)
    elif kind == "deleted":
        inline_old, inline_new = ([{"op": "delete", "text": old_text}], [])
    else:
        inline_old, inline_new = ([], [{"op": "insert", "text": new_text}])

    is_history = any(x.page_type == "history" for x in (old_lines + new_lines))
    return {
        "id": f"d{idx:04d}",
        "kind": kind,  # "added" | "deleted" | "modified"
        "is_history": is_history,
        "section_no": (primary.section_no if primary else "") or (old_ref.section_no if old_ref else ""),
        "section_title": (primary.section_title if primary else "") or (old_ref.section_title if old_ref else ""),
        "old_page_no": old_ref.page_no if old_ref else None,
        "old_page_id": old_ref.page_id if old_ref else None,
        "old_v": old_ref.page_v if old_ref else "",
        "new_page_no": new_ref.page_no if new_ref else None,
        "new_page_id": new_ref.page_id if new_ref else None,
        "new_v": new_ref.page_v if new_ref else "",
        "old_lines": [x.raw for x in old_lines],
        "new_lines": [x.raw for x in new_lines],
        "inline_old": inline_old,
        "inline_new": inline_new,
        "context_before": ctx_before,
        "context_after": ctx_after,
    }


def _split_replace_block(
    old_chunk: list[_LineEntry],
    new_chunk: list[_LineEntry],
    ctx_before: str,
    ctx_after: str,
    start_idx: int,
) -> list[dict[str, Any]]:
    """replace 블록을 유사도 기반으로 modified / deleted / added 항목으로 세분화."""
    # PDF 추출 줄바꿈 위치만 다르고 실제 텍스트가 100% 동일하면 노이즈 제거
    old_flat = " ".join(x.norm for x in old_chunk)
    new_flat = " ".join(x.norm for x in new_chunk)
    if re.sub(r"\s+", "", old_flat) == re.sub(r"\s+", "", new_flat):
        return []

    # 소규모 블록(양쪽 모두 3줄 이하)이라도 같은 (페이지, 조항) 내에 있고
    # 1:1 단일 라인이거나 전체 유사도가 높은 경우에만 하나의 modified 블록으로 유지
    same_new_bucket = len({(x.page_no, x.section_no) for x in new_chunk}) <= 1
    same_old_bucket = len({(x.page_no, x.section_no) for x in old_chunk}) <= 1
    if (len(old_chunk) == 1 and len(new_chunk) == 1) or (
        len(old_chunk) <= 3
        and len(new_chunk) <= 3
        and same_old_bucket
        and same_new_bucket
        and difflib.SequenceMatcher(None, old_flat, new_flat, autojunk=False).ratio() >= 0.45
    ):
        return [_make_item(start_idx, "modified", old_chunk, new_chunk, ctx_before=ctx_before, ctx_after=ctx_after)]

    # 대규모 블록은 순서를 유지하며 가장 유사한 줄 쌍을 modified로 매칭
    items: list[dict[str, Any]] = []
    cur_idx = start_idx
    oi = 0
    nj = 0
    n_old = len(old_chunk)
    n_new = len(new_chunk)

    while oi < n_old and nj < n_new:
        o_line = old_chunk[oi]
        n_line = new_chunk[nj]
        direct_ratio = difflib.SequenceMatcher(None, o_line.norm, n_line.norm, autojunk=False).ratio()
        if direct_ratio >= 0.42:
            items.append(_make_item(cur_idx, "modified", [o_line], [n_line], ctx_before=ctx_before, ctx_after=ctx_after))
            cur_idx += 1
            oi += 1
            nj += 1
            continue

        # 전방 6줄 윈도우 안에서 더 나은 매칭 탐색
        best_n = -1
        best_n_r = 0.48
        for k in range(nj + 1, min(n_new, nj + 7)):
            r = difflib.SequenceMatcher(None, o_line.norm, new_chunk[k].norm, autojunk=False).ratio()
            if r > best_n_r:
                best_n_r = r
                best_n = k

        best_o = -1
        best_o_r = 0.48
        for k in range(oi + 1, min(n_old, oi + 7)):
            r = difflib.SequenceMatcher(None, old_chunk[k].norm, n_line.norm, autojunk=False).ratio()
            if r > best_o_r:
                best_o_r = r
                best_o = k

        if best_n != -1 and best_n_r >= best_o_r:
            # nj..best_n-1 은 신규 추가
            for grp in _chunk_by_page_section(new_chunk[nj:best_n]):
                items.append(_make_item(cur_idx, "added", [], grp, old_fallback=o_line))
                cur_idx += 1
            nj = best_n
        elif best_o != -1:
            # oi..best_o-1 은 삭제
            for grp in _chunk_by_page_section(old_chunk[oi:best_o]):
                items.append(_make_item(cur_idx, "deleted", grp, [], new_fallback=n_line))
                cur_idx += 1
            oi = best_o
        else:
            # 매칭 실패 시 1:1 변경 처리
            items.append(_make_item(cur_idx, "modified", [o_line], [n_line]))
            cur_idx += 1
            oi += 1
            nj += 1

    if oi < n_old:
        fallback_new = new_chunk[-1] if new_chunk else None
        for grp in _chunk_by_page_section(old_chunk[oi:]):
            items.append(_make_item(cur_idx, "deleted", grp, [], new_fallback=fallback_new))
            cur_idx += 1
    if nj < n_new:
        fallback_old = old_chunk[-1] if old_chunk else None
        for grp in _chunk_by_page_section(new_chunk[nj:]):
            items.append(_make_item(cur_idx, "added", [], grp, old_fallback=fallback_old))
            cur_idx += 1

    return items


def _compute_doc_diff_uncached(
    spec_code: str,
    old_doc: dict[str, Any] | None,
    new_doc: dict[str, Any] | None,
    base_col: str,
    target_col: str,
    include_toc: bool,
) -> dict[str, Any]:
    title = (new_doc or old_doc or {}).get("title") or spec_code
    old_pages = int((old_doc or {}).get("total_pages", 0) or 0)
    new_pages = int((new_doc or {}).get("total_pages", 0) or 0)
    old_rev = format_rev_date((old_doc or {}).get("rev_date", ""))
    new_rev = format_rev_date((new_doc or {}).get("rev_date", ""))

    # 양쪽 SHA-256이 완전 일치하면 변경 없음 (I26020 등)
    if old_doc and new_doc and old_doc.get("sha256") and old_doc["sha256"] == new_doc.get("sha256"):
        return {
            "spec_code": spec_code,
            "title": title,
            "status": "unchanged",
            "old_doc_id": old_doc["doc_id"],
            "new_doc_id": new_doc["doc_id"],
            "old_rev_date": old_rev,
            "new_rev_date": new_rev,
            "old_pages": old_pages,
            "new_pages": new_pages,
            "page_delta": new_pages - old_pages,
            "counts": {"added": 0, "deleted": 0, "modified": 0, "total": 0},
            "items": [],
        }

    old_lines = _load_doc_lines(base_col, old_doc["doc_id"], include_toc) if old_doc else []
    new_lines = _load_doc_lines(target_col, new_doc["doc_id"], include_toc) if new_doc else []

    old_norms = [x.norm for x in old_lines]
    new_norms = [x.norm for x in new_lines]

    items: list[dict[str, Any]] = []
    idx = 1

    if not old_doc and new_doc:
        for grp in _chunk_by_page_section(new_lines):
            items.append(_make_item(idx, "added", [], grp))
            idx += 1
        status = "added_doc"
    elif old_doc and not new_doc:
        for grp in _chunk_by_page_section(old_lines):
            items.append(_make_item(idx, "deleted", grp, []))
            idx += 1
        status = "removed_doc"
    else:
        sm = difflib.SequenceMatcher(None, old_norms, new_norms, autojunk=False)
        for tag, i1, i2, j1, j2 in sm.get_opcodes():
            if tag == "equal":
                continue
            ctx_before = new_lines[j1 - 1].raw if j1 > 0 else (old_lines[i1 - 1].raw if i1 > 0 else "")
            ctx_after = new_lines[j2].raw if j2 < len(new_lines) else (old_lines[i2].raw if i2 < len(old_lines) else "")

            if tag == "insert":
                old_fb = _nearest_ref(old_lines, i1 - 1 if i1 > 0 else 0)
                for grp in _chunk_by_page_section(new_lines[j1:j2]):
                    items.append(_make_item(idx, "added", [], grp, old_fallback=old_fb, ctx_before=ctx_before, ctx_after=ctx_after))
                    idx += 1
            elif tag == "delete":
                new_fb = _nearest_ref(new_lines, j1 - 1 if j1 > 0 else 0)
                for grp in _chunk_by_page_section(old_lines[i1:i2]):
                    items.append(_make_item(idx, "deleted", grp, [], new_fallback=new_fb, ctx_before=ctx_before, ctx_after=ctx_after))
                    idx += 1
            elif tag == "replace":
                sub = _split_replace_block(old_lines[i1:i2], new_lines[j1:j2], ctx_before, ctx_after, idx)
                items.extend(sub)
                idx += len(sub)

        status = "changed" if items else "unchanged"

    added = sum(1 for x in items if x["kind"] == "added")
    deleted = sum(1 for x in items if x["kind"] == "deleted")
    modified = sum(1 for x in items if x["kind"] == "modified")

    return {
        "spec_code": spec_code,
        "title": title,
        "status": status,
        "old_doc_id": old_doc["doc_id"] if old_doc else None,
        "new_doc_id": new_doc["doc_id"] if new_doc else None,
        "old_rev_date": old_rev,
        "new_rev_date": new_rev,
        "old_pages": old_pages,
        "new_pages": new_pages,
        "page_delta": new_pages - old_pages,
        "counts": {
            "added": added,
            "deleted": deleted,
            "modified": modified,
            "total": len(items),
        },
        "items": items,
    }


def _cache_get(key: tuple[Any, ...]) -> dict[str, Any] | None:
    with _cache_lock:
        return _diff_cache.get(key)


def _cache_put(key: tuple[Any, ...], value: dict[str, Any]) -> None:
    with _cache_lock:
        if len(_diff_cache) >= _MAX_CACHE_ENTRIES:
            _diff_cache.pop(next(iter(_diff_cache)))
        _diff_cache[key] = value


def get_doc_diff(
    spec_code: str,
    base_col: str = "spec_prev",
    target_col: str = "spec",
    include_toc: bool = False,
) -> dict[str, Any] | None:
    code = (spec_code or "").strip().upper()
    key = ("doc", base_col, _db_sig(base_col), target_col, _db_sig(target_col), code, include_toc)
    hit = _cache_get(key)
    if hit is not None:
        return hit

    old_docs = _load_collection_docs(base_col)
    new_docs = _load_collection_docs(target_col)
    if code not in old_docs and code not in new_docs:
        return None

    res = _compute_doc_diff_uncached(code, old_docs.get(code), new_docs.get(code), base_col, target_col, include_toc)
    _cache_put(key, res)
    return res


def get_diff_summary(
    base_col: str = "spec_prev",
    target_col: str = "spec",
    include_toc: bool = False,
) -> dict[str, Any]:
    base_ready = config.get_db_path(base_col).is_file()
    target_ready = config.get_db_path(target_col).is_file()
    if not base_ready or not target_ready:
        return {
            "ready": False,
            "base": base_col,
            "target": target_col,
            "base_ready": base_ready,
            "target_ready": target_ready,
            "include_toc": include_toc,
            "totals": {"docs": 0, "changed_docs": 0, "unchanged_docs": 0, "added": 0, "deleted": 0, "modified": 0, "changes": 0},
            "docs": [],
        }

    key = ("summary", base_col, _db_sig(base_col), target_col, _db_sig(target_col), include_toc)
    hit = _cache_get(key)
    if hit is not None:
        return hit

    old_docs = _load_collection_docs(base_col)
    new_docs = _load_collection_docs(target_col)
    all_codes = sorted(set(old_docs) | set(new_docs))

    doc_summaries: list[dict[str, Any]] = []
    t_added = 0
    t_deleted = 0
    t_modified = 0
    changed_docs = 0

    for code in all_codes:
        full = get_doc_diff(code, base_col=base_col, target_col=target_col, include_toc=include_toc)
        if not full:
            continue
        c = full["counts"]
        t_added += c["added"]
        t_deleted += c["deleted"]
        t_modified += c["modified"]
        if full["status"] != "unchanged":
            changed_docs += 1
        doc_summaries.append({
            "spec_code": full["spec_code"],
            "title": full["title"],
            "status": full["status"],
            "old_doc_id": full["old_doc_id"],
            "new_doc_id": full["new_doc_id"],
            "old_rev_date": full["old_rev_date"],
            "new_rev_date": full["new_rev_date"],
            "old_pages": full["old_pages"],
            "new_pages": full["new_pages"],
            "page_delta": full["page_delta"],
            "added": c["added"],
            "deleted": c["deleted"],
            "modified": c["modified"],
            "total_changes": c["total"],
        })

    res = {
        "ready": True,
        "base": base_col,
        "target": target_col,
        "base_ready": True,
        "target_ready": True,
        "include_toc": include_toc,
        "totals": {
            "docs": len(doc_summaries),
            "changed_docs": changed_docs,
            "unchanged_docs": len(doc_summaries) - changed_docs,
            "added": t_added,
            "deleted": t_deleted,
            "modified": t_modified,
            "changes": t_added + t_deleted + t_modified,
        },
        "docs": doc_summaries,
    }
    _cache_put(key, res)
    return res
