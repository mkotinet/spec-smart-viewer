"""설비제어 시방서 개정 비교(spec_diff) 엔진 및 API 테스트."""
from __future__ import annotations

import json
import sqlite3
from pathlib import Path

from fastapi.testclient import TestClient

from backend import config, db, main as main_mod, spec_diff


def _seed_collection_db(col: str, docs: list[dict], pages: list[dict]) -> None:
    db_path = config.get_db_path(col)
    db.init_specs_db(db_path)
    conn = sqlite3.connect(db_path)
    for d in docs:
        conn.execute(
            """
            INSERT INTO documents(doc_id, kh_code, spec_code, title, rev_date, source_file, sha256, total_pages, heading_count, ocr_pages)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0)
            """,
            (
                d["doc_id"], d.get("kh_code", ""), d["spec_code"], d["title"],
                d.get("rev_date", ""), d.get("source_file", f"{d['spec_code']}.pdf"),
                d["sha256"], d["total_pages"],
            ),
        )
    for p in pages:
        conn.execute(
            """
            INSERT INTO pages(
                page_id, doc_id, page_no, total_pages, page_type, section_no, section_title,
                width_px, height_px, sha256, has_preview, has_pdf, ocr_status, clean_text, tokens_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 1200, 1600, ?, 1, 1, '', ?, '[]')
            """,
            (
                p["page_id"], p["doc_id"], p["page_no"], p["total_pages"], p.get("page_type", "body"),
                p.get("section_no", ""), p.get("section_title", ""), p["sha256"], p["clean_text"],
            ),
        )
    conn.commit()
    conn.close()


def test_compute_inline_diff_highlights_word_changes():
    old_segs, new_segs = spec_diff.compute_inline_diff(
        "접지선 굵기는 16SQ 이상으로 시공한다.",
        "접지선 굵기는 25SQ 이상으로 시공한다.",
    )
    assert any(s["op"] == "delete" and "16SQ" in s["text"] for s in old_segs)
    assert any(s["op"] == "insert" and "25SQ" in s["text"] for s in new_segs)
    assert "".join(s["text"] for s in old_segs) == "접지선 굵기는 16SQ 이상으로 시공한다."
    assert "".join(s["text"] for s in new_segs) == "접지선 굵기는 25SQ 이상으로 시공한다."


def test_diff_summary_and_doc_endpoints(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("DATA_DIR", str(tmp_path))
    monkeypatch.setenv("ADMIN_USER", "admin")
    monkeypatch.setenv("ADMIN_PASSWORD", "testpass123")
    monkeypatch.setenv("COOKIE_SECURE", "false")
    main_mod._login_fails.clear()
    db.invalidate_session_cache()
    spec_diff.clear_diff_cache()

    _seed_collection_db(
        "spec_prev",
        docs=[
            {"doc_id": "I10000", "spec_code": "I10000", "title": "제어(설비) 일반공통사항 시방서", "rev_date": "20221123", "sha256": "old_hash_1", "total_pages": 2},
            {"doc_id": "I26020", "spec_code": "I26020", "title": "제어(설비) UTILITY CABLE SPEC", "rev_date": "20220831", "sha256": "same_hash", "total_pages": 1},
        ],
        pages=[
            {"page_id": "I10000_p001", "doc_id": "I10000", "page_no": 1, "total_pages": 2, "page_type": "cover", "section_no": "", "section_title": "표지", "sha256": "old_hash_1", "clean_text": "구버전 표지"},
            {"page_id": "I10000_p002", "doc_id": "I10000", "page_no": 2, "total_pages": 2, "page_type": "body", "section_no": "1.1", "section_title": "적용 범위", "sha256": "old_hash_1", "clean_text": "공통 기준 문장\n접지선 굵기는 16SQ 이상으로 한다.\n삭제될 구형 조항입니다."},
            {"page_id": "I26020_p001", "doc_id": "I26020", "page_no": 1, "total_pages": 1, "page_type": "body", "section_no": "1", "section_title": "케이블 규격", "sha256": "same_hash", "clean_text": "동일 내용"},
        ],
    )
    _seed_collection_db(
        "spec",
        docs=[
            {"doc_id": "I10000", "spec_code": "I10000", "title": "제어(설비) 일반공통사항 시방서", "rev_date": "202510", "sha256": "new_hash_1", "total_pages": 3},
            {"doc_id": "I26020", "spec_code": "I26020", "title": "제어(설비) UTILITY CABLE SPEC", "rev_date": "20220831", "sha256": "same_hash", "total_pages": 1},
        ],
        pages=[
            {"page_id": "I10000_p001", "doc_id": "I10000", "page_no": 1, "total_pages": 3, "page_type": "cover", "section_no": "", "section_title": "표지", "sha256": "new_hash_1", "clean_text": "신버전 표지"},
            {"page_id": "I10000_p002", "doc_id": "I10000", "page_no": 2, "total_pages": 3, "page_type": "body", "section_no": "1.1", "section_title": "적용 범위", "sha256": "new_hash_1", "clean_text": "공통 기준 문장\n접지선 굵기는 25SQ 이상으로 한다."},
            {"page_id": "I10000_p003", "doc_id": "I10000", "page_no": 3, "total_pages": 3, "page_type": "body", "section_no": "1.2", "section_title": "신규 안전 기준", "sha256": "new_hash_1", "clean_text": "방폭 지역 신규 요구사항이 추가되었다."},
            {"page_id": "I26020_p001", "doc_id": "I26020", "page_no": 1, "total_pages": 1, "page_type": "body", "section_no": "1", "section_title": "케이블 규격", "sha256": "same_hash", "clean_text": "동일 내용"},
        ],
    )
    _seed_collection_db(
        "elec",
        docs=[{"doc_id": "E01000", "spec_code": "E01000", "title": "전기 일반공통사항 시방서", "rev_date": "202212", "sha256": "elec_hash", "total_pages": 1}],
        pages=[{"page_id": "E01000_p001", "doc_id": "E01000", "page_no": 1, "total_pages": 1, "page_type": "body", "section_no": "1", "section_title": "전기 일반", "sha256": "elec_hash", "clean_text": "전기공사 접지 기준"}],
    )

    with TestClient(main_mod.app) as client:
        # 미인증 차단
        assert client.get("/api/diff/summary").status_code == 401
        r_login = client.post("/api/auth/login", json={"username": "admin", "password": "testpass123"})
        assert r_login.status_code == 200

        # 요약 API 검증
        r_sum = client.get("/api/diff/summary")
        assert r_sum.status_code == 200
        body = r_sum.json()
        assert body["ready"] is True
        assert body["totals"]["docs"] == 2
        assert body["totals"]["changed_docs"] == 1
        assert body["totals"]["unchanged_docs"] == 1

        by_code = {d["spec_code"]: d for d in body["docs"]}
        assert by_code["I26020"]["status"] == "unchanged"
        assert by_code["I10000"]["status"] == "changed"
        assert by_code["I10000"]["old_rev_date"] == "2022.11.23"
        assert by_code["I10000"]["new_rev_date"] == "2025.10"
        assert by_code["I10000"]["page_delta"] == 1

        # 문서 상세 + kind/q 필터 검증
        r_doc = client.get("/api/diff/doc/I10000")
        assert r_doc.status_code == 200
        detail = r_doc.json()
        kinds = {it["kind"] for it in detail["items"]}
        assert "modified" in kinds or ("added" in kinds and "deleted" in kinds)

        r_add = client.get("/api/diff/doc/I10000", params={"q": "방폭"})
        assert r_add.status_code == 200
        assert r_add.json()["filtered_total"] == 1
        assert r_add.json()["items"][0]["new_page_id"] == "I10000_p003"

        # collection=all 통합 검색에 spec + elec는 포함되고 spec_prev는 제외되는지 검증
        r_meta_all = client.get("/api/meta", params={"collection": "all"})
        assert r_meta_all.status_code == 200
        cols = r_meta_all.json()["collections"]
        assert set(cols.keys()) == {"spec", "elec", "kec"}
        assert "spec_prev" not in cols
        assert cols["elec"]["total_docs"] == 1
