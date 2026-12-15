(() => {
  "use strict";

  const APP_VERSION = "2.1.0";
  const $ = (id) => document.getElementById(id);

  const KEC_CHAPTER_NAMES = {
    "1": "1장 공통사항",
    "2": "2장 저압전기설비",
    "3": "3장 고압·특고압 전기설비",
    "4": "4장 전기철도설비",
    "5": "5장 분산형전원설비",
    "6": "6장 발전용 화력설비",
    "7": "7장 발전용 수력설비",
    "8": "8장 보칙"
  };

  function safeStorageGet(key, fallback = null) {
    try {
      const v = localStorage.getItem(key);
      return v !== null ? v : fallback;
    } catch (_e) {
      return fallback;
    }
  }

  function safeStorageSet(key, val) {
    try {
      localStorage.setItem(key, String(val));
    } catch (_e) {}
  }

  // ── KST Date Helper (Rule 4) ──
  function getKSTDateString() {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Seoul",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).format(new Date());
  }

  // ── State ──
  const state = {
    user: null,
    collection: safeStorageGet("ssv_collection", "spec"), // "spec" | "elec" | "kec" | "all" | "diff"
    diff: {
      summary: null,
      selectedCode: "",
      docDetail: null,
      kind: "",
      q: "",
      includeToc: false,
      includeHistory: true,
      mode: "list", // "list" | "split" | "sheets"
      selectedItemId: null,
      oldDocId: "",
      newDocId: "",
      oldPageNo: 1,
      newPageNo: 1,
      oldTotal: 0,
      newTotal: 0,
      zoom: 100,
      searchTimer: null
    },
    docs: [],
    tocItems: [],
    tocExpandedGroups: new Set(),
    collapsedResultGroups: new Set(),
    selectedDocIds: new Set(),
    query: "",
    scope: "page",
    pageType: "",
    bodyOnly: false,
    favOnly: false,
    preset: safeStorageGet("ssv_preset", "explore"), // explore | read | analyze | spread | grid
    readerMode: safeStorageGet("ssv_reader_mode", "continuous"), // continuous | spread | single
    viewSurface: "reader", // reader | grid
    sidebarOpen: safeStorageGet("ssv_sidebar_open", "true") !== "false",
    inspectorOpen: safeStorageGet("ssv_inspector_open", "false") === "true",
    topbarCollapsed: safeStorageGet("ssv_topbar_collapsed", "false") === "true",
    isFullscreen: false,
    sidebarWidth: Math.max(230, Math.min(480, Number(safeStorageGet("ssv_sidebar_w", "304")) || 304)),
    inspectorWidth: Math.max(260, Math.min(520, Number(safeStorageGet("ssv_inspector_w", "344")) || 344)),
    page: 1,
    limit: 40,
    total: 0,
    terms: [],
    items: [],
    selectedResultIdx: -1,
    activePage: null,
    activeCollection: "spec",
    zoomMode: "fit", // "fit" | "manual"
    zoom: 1,
    showBoxes: true,
    pinMode: false,
    boxCursor: 0,
    qlIndex: -1,
    spaceDown: false,
    lastKstDate: getKSTDateString(),
    deferredPrompt: null,
    versionData: null,
    pendingPinCoord: null,
    resultPreviewTimer: null,
    spotlightTimer: null,
    tocFilterTimer: null,
    recentSearches: (() => {
      try {
        const parsed = JSON.parse(safeStorageGet("ssv_recent_searches", "[]"));
        return Array.isArray(parsed) ? parsed.slice(0, 8) : [];
      } catch (_e) {
        return [];
      }
    })()
  };

  // ── Safe Escaping & Highlighting (Rule SSV-005) ──
  function escapeHtml(raw) {
    return String(raw ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function renderMarkedSnippet(snippet) {
    const escaped = escapeHtml(snippet || "");
    return escaped.replace(/\[\[H([0-3])\]\]([\s\S]*?)\[\[\/H\1\]\]/g, (_m, idx, txt) => {
      return `<mark class="kw-${idx}">${txt}</mark>`;
    });
  }

  function renderCleanTextWithTerms(text, terms) {
    const clean = text || "(추출된 텍스트가 없습니다)";
    if (!terms || !terms.length) return escapeHtml(clean);
    const indexed = terms
      .map((t, idx) => ({ t, idx: idx % 4 }))
      .filter((x) => x.t)
      .sort((a, b) => b.t.length - a.t.length);
    if (!indexed.length) return escapeHtml(clean);

    const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const rx = new RegExp(`(${indexed.map((x) => escapeRegex(x.t)).join("|")})`, "gi");
    const colorMap = new Map(indexed.map((x) => [x.t.toLowerCase(), x.idx]));

    let out = "";
    let lastIndex = 0;
    for (const match of clean.matchAll(rx)) {
      const mStart = match.index ?? 0;
      const matchedText = match[0];
      out += escapeHtml(clean.slice(lastIndex, mStart));
      const cIdx = colorMap.get(matchedText.toLowerCase()) ?? 0;
      out += `<mark class="kw-${cIdx} kw-jump" data-term="${escapeHtml(matchedText)}">${escapeHtml(matchedText)}</mark>`;
      lastIndex = mStart + matchedText.length;
    }
    out += escapeHtml(clean.slice(lastIndex));
    return out;
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 2500);
  }

  function isMobileViewport() {
    return window.innerWidth <= 900;
  }

  // ── Network Fetch (Rule 9 Resilient Session) ──
  async function apiFetch(url, opts = {}) {
    const res = await fetch(url, {
      credentials: "same-origin",
      ...opts,
      headers: {
        ...(opts.body && !(opts.body instanceof FormData) ? { "Content-Type": "application/json" } : {}),
        ...(opts.headers || {})
      }
    });
    if (res.status === 401) {
      showLoginOverlay();
      throw new Error("UNAUTHORIZED");
    }
    return res;
  }

  // ── Theme (macOS Preview Light Default + Toggle) ──
  function initTheme() {
    const saved = safeStorageGet("ssv_theme", "light");
    document.body.setAttribute("data-theme", saved === "dark" ? "dark" : "light");
  }

  function toggleTheme() {
    const cur = document.body.getAttribute("data-theme") === "dark" ? "light" : "dark";
    document.body.setAttribute("data-theme", cur);
    safeStorageSet("ssv_theme", cur);
    showToast(cur === "dark" ? "다크 모드로 전환했습니다." : "라이트(macOS 문서) 모드로 전환했습니다.");
  }

  // ── Auth Overlay & Hub ──
  function showLoginOverlay() {
    state.user = null;
    $("loginOverlay").classList.remove("hidden");
    $("collectionHub").classList.add("hidden");
    $("topbar").classList.add("hidden");
    $("appMain").classList.add("hidden");
  }

  function applyUserBadges(user) {
    state.user = user;
    $("loginOverlay").classList.add("hidden");
    $("loginError").classList.add("hidden");
    const badgeTxt = `${user.username} (${user.role})`;
    $("userBadge").textContent = badgeTxt;
    $("btnAdminMenu").classList.toggle("hidden", user.role !== "admin");
    if ($("hubUserBadge")) $("hubUserBadge").textContent = badgeTxt;
    if ($("btnHubAdmin")) $("btnHubAdmin").classList.toggle("hidden", user.role !== "admin");
  }

  async function showCollectionHub() {
    if (state.isFullscreen) toggleFullscreen(false);
    $("topbar").classList.add("hidden");
    $("appMain").classList.add("hidden");
    $("collectionHub").classList.remove("hidden");
    try {
      const res = await apiFetch("/api/collections");
      if (!res.ok) return;
      const data = await res.json();
      let sumDocs = 0;
      let sumPages = 0;
      for (const item of data.items || []) {
        const elMap = { spec: "hubStatsSpec", elec: "hubStatsElec", kec: "hubStatsKec" };
        const el = $(elMap[item.id] || "");
        if (el) {
          el.textContent = item.db_ready
            ? `${item.total_docs}권 · ${item.total_pages.toLocaleString()}장 · 조항 ${item.total_headings.toLocaleString()}건`
            : "인덱스 준비 중…";
        }
        sumDocs += item.total_docs || 0;
        sumPages += item.total_pages || 0;
      }
      if ($("hubStatsAll")) {
        $("hubStatsAll").textContent = `${sumDocs}권 · ${sumPages.toLocaleString()}장 통합`;
      }
      try {
        const dr = await apiFetch("/api/diff/summary");
        if (dr.ok) {
          const dd = await dr.json();
          if ($("hubStatsDiff") && dd.ready) {
            $("hubStatsDiff").textContent = `변경 ${dd.totals.changed_docs}권 · +${dd.totals.added} / -${dd.totals.deleted} / ~${dd.totals.modified}`;
          }
        }
      } catch (_e2) {}
    } catch (_err) {
      // ignore transient
    }
  }

  async function enterWorkspace(col) {
    const valid = ["spec", "elec", "kec", "all", "diff"].includes(col) ? col : "spec";
    state.collection = valid;
    safeStorageSet("ssv_collection", valid);
    state.selectedDocIds.clear();
    state.page = 1;
    state.selectedResultIdx = -1;
    state.activePage = null;
    state.tocExpandedGroups.clear();

    document.querySelectorAll("#collectionSegment .seg-btn").forEach((btn) => {
      const on = btn.dataset.col === valid;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-selected", String(on));
      btn.toggleAttribute("focusgroupstart", on);
      if (on && typeof btn.scrollIntoView === "function") {
        btn.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    });

    const isDiff = valid === "diff";
    $("collectionHub").classList.add("hidden");
    $("topbar").classList.remove("hidden");
    $("appMain").classList.remove("hidden");
    $("workspace").classList.toggle("hidden", isDiff);
    $("diffWorkspace").classList.toggle("hidden", !isDiff);

    document.querySelector(".tb-center")?.classList.toggle("hidden", isDiff);
    $("layoutPresets")?.classList.toggle("hidden", isDiff);
    $("btnToggleSidebar")?.classList.toggle("hidden", isDiff);
    $("btnToggleInspector")?.classList.toggle("hidden", isDiff);
    if (isDiff) {
      $("activeRibbon").classList.add("hidden");
      $("syncBanner").classList.add("hidden");
      $("metaBadge").textContent = "설비제어 개정 비교";
      await loadDiffSummary();
      return;
    }

    const placeholders = {
      spec: "설비제어 시방서 검색: 예) 차압 보온, (엘보 | Elbow), 케이블 -트레이 (⌘K)",
      elec: "전기 시방서 검색: 예) 지중전선로, 수변전, 접지, 방폭, UPS (⌘K)",
      kec: "KEC 검색 또는 조항번호: 예) 241.17, 전기자동차 충전, 접지 -피뢰 (⌘K)",
      all: "설비제어 + 전기 + KEC 통합 검색: 예) 접지 케이블, 241.17, 방폭 (⌘K)"
    };
    $("searchInput").placeholder = placeholders[valid] || placeholders.spec;

    applyPaneDimensions();
    applyLayoutState();

    await loadMetaAndDocs();
    await Promise.all([runSearch(1, { autoSelectFirst: true }), loadTocData(), loadFavorites()]);
  }

  // ── Dynamic Layout Engine (3-Pane + Presets + Resizers) ──
  function applyPaneDimensions() {
    document.documentElement.style.setProperty("--sidebar-w", `${state.sidebarWidth}px`);
    document.documentElement.style.setProperty("--inspector-w", `${state.inspectorWidth}px`);
  }

  function applyLayoutState() {
    const mobile = isMobileViewport();
    const sidebarEl = $("sidebar");
    const inspEl = $("textInspector");
    const resL = $("resizerLeft");
    const resR = $("resizerRight");

    if (!mobile) {
      sidebarEl.classList.toggle("collapsed", !state.sidebarOpen);
      sidebarEl.classList.remove("mobile-open");
      $("drawerBackdrop").classList.add("hidden");
      resL.classList.toggle("hidden", !state.sidebarOpen);
    } else {
      sidebarEl.classList.remove("collapsed");
      resL.classList.add("hidden");
    }

    inspEl.classList.toggle("hidden", !state.inspectorOpen);
    resR.classList.toggle("hidden", mobile || !state.inspectorOpen);

    $("btnToggleSidebar").setAttribute("aria-pressed", String(state.sidebarOpen));
    $("btnToggleInspector").setAttribute("aria-pressed", String(state.inspectorOpen));

    const isGrid = state.viewSurface === "grid";
    $("readerViewport").classList.toggle("hidden", isGrid);
    $("gridView").classList.toggle("hidden", !isGrid);

    document.querySelectorAll("#readerModeSegment .seg-btn").forEach((btn) => {
      const on = btn.dataset.reader === state.readerMode;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-pressed", String(on));
    });

    document.querySelectorAll("#layoutPresets .seg-btn").forEach((btn) => {
      const on = btn.dataset.preset === state.preset;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-pressed", String(on));
    });

    safeStorageSet("ssv_sidebar_open", state.sidebarOpen);
    safeStorageSet("ssv_inspector_open", state.inspectorOpen);
    safeStorageSet("ssv_preset", state.preset);
    safeStorageSet("ssv_reader_mode", state.readerMode);

    if (!isGrid && state.activePage) {
      renderReaderSheets();
    }
  }

  function applyPreset(presetName) {
    state.preset = presetName;
    if (presetName === "explore") {
      state.sidebarOpen = true;
      state.inspectorOpen = false;
      state.viewSurface = "reader";
      state.readerMode = "continuous";
    } else if (presetName === "read") {
      state.sidebarOpen = false;
      state.inspectorOpen = false;
      state.viewSurface = "reader";
      if (state.readerMode === "spread") state.readerMode = "continuous";
    } else if (presetName === "analyze") {
      state.sidebarOpen = true;
      state.inspectorOpen = true;
      state.viewSurface = "reader";
      state.readerMode = "continuous";
    } else if (presetName === "spread") {
      state.sidebarOpen = true;
      state.inspectorOpen = false;
      state.viewSurface = "reader";
      state.readerMode = "spread";
    } else if (presetName === "grid") {
      state.sidebarOpen = false;
      state.inspectorOpen = false;
      state.viewSurface = "grid";
    }
    applyLayoutState();
  }

  function toggleMobileDrawer(open) {
    if (!isMobileViewport()) return;
    const next = typeof open === "boolean" ? open : !$("sidebar").classList.contains("mobile-open");
    $("sidebar").classList.toggle("mobile-open", next);
    $("drawerBackdrop").classList.toggle("hidden", !next);
  }

  function setupPaneResizers() {
    const bindResizer = (el, side) => {
      if (!el) return;
      let dragging = false;
      let startX = 0;
      let startW = 0;

      el.addEventListener("pointerdown", (e) => {
        if (isMobileViewport()) return;
        dragging = true;
        startX = e.clientX;
        startW = side === "left" ? state.sidebarWidth : state.inspectorWidth;
        el.classList.add("dragging");
        el.setPointerCapture(e.pointerId);
        e.preventDefault();
      });

      el.addEventListener("pointermove", (e) => {
        if (!dragging) return;
        const dx = e.clientX - startX;
        if (side === "left") {
          state.sidebarWidth = Math.max(230, Math.min(480, Math.round(startW + dx)));
        } else {
          state.inspectorWidth = Math.max(260, Math.min(520, Math.round(startW - dx)));
        }
        applyPaneDimensions();
        if (state.zoomMode === "fit" && state.activePage && state.viewSurface === "reader") {
          updateSheetWidths();
        }
      });

      const stop = () => {
        if (!dragging) return;
        dragging = false;
        el.classList.remove("dragging");
        safeStorageSet("ssv_sidebar_w", state.sidebarWidth);
        safeStorageSet("ssv_inspector_w", state.inspectorWidth);
      };

      el.addEventListener("pointerup", stop);
      el.addEventListener("pointercancel", stop);
      el.addEventListener("dblclick", () => {
        if (side === "left") {
          state.sidebarWidth = 304;
          safeStorageSet("ssv_sidebar_w", 304);
        } else {
          state.inspectorWidth = 344;
          safeStorageSet("ssv_inspector_w", 344);
        }
        applyPaneDimensions();
        if (state.zoomMode === "fit" && state.activePage) updateSheetWidths();
      });
    };

    bindResizer($("resizerLeft"), "left");
    bindResizer($("resizerRight"), "right");
  }

  function updateTopbarState() {
    const isCol = !!state.topbarCollapsed;
    $("topbar").classList.toggle("collapsed", isCol);
    $("btnToggleTopbar").setAttribute("aria-pressed", String(isCol));
    if (isCol) {
      $("collapsedSummary").classList.remove("hidden");
      const colLabelMap = { spec: "설비제어", elec: "전기", kec: "KEC", all: "통합", diff: "개정비교" };
      const colLabel = colLabelMap[state.collection] || "설비제어";
      $("collapsedQueryBadge").textContent = state.query
        ? `${colLabel} · "${state.query}" (${state.total}건)`
        : `${colLabel} (${state.total.toLocaleString()}장)`;
    } else {
      $("collapsedSummary").classList.add("hidden");
    }
    safeStorageSet("ssv_topbar_collapsed", isCol);
  }

  function toggleFullscreen(force) {
    const next = typeof force === "boolean" ? force : !state.isFullscreen;
    state.isFullscreen = next;
    document.body.classList.toggle("zen-fullscreen", next);
    $("btnExitFullscreen").classList.toggle("hidden", !next);
    $("btnFullscreen").setAttribute("aria-pressed", String(next));

    if (next) {
      if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
        document.documentElement.requestFullscreen().catch(() => null);
      }
    } else if (document.fullscreenElement && document.exitFullscreen) {
      document.exitFullscreen().catch(() => null);
    }
    if (state.zoomMode === "fit" && state.activePage) {
      requestAnimationFrame(() => updateSheetWidths());
    }
  }

  // ── Filter Chips & Ribbon ──
  function parseChipsFromQuery(q) {
    const chips = [];
    const rx = /"([^"]+)"|([+-]?\S+)/g;
    for (const m of (q || "").matchAll(rx)) {
      const token = m[0];
      if (!token || token === "|") continue;
      if (m[1]) {
        chips.push({ raw: token, label: `"${m[1]}"`, type: "phrase" });
      } else if ((token.startsWith("-") || token.startsWith("!")) && token.length > 1) {
        chips.push({ raw: token, label: `제외: ${token.slice(1)}`, type: "neg" });
      } else {
        chips.push({ raw: token, label: token, type: "and" });
      }
    }
    return chips;
  }

  function renderActiveRibbon() {
    const list = $("kwChipsList");
    list.innerHTML = "";
    const chips = parseChipsFromQuery($("searchInput").value);
    let filterCount = 0;

    if (state.scope === "doc") filterCount++;
    if (state.pageType) filterCount++;
    if (state.bodyOnly) filterCount++;
    if (state.favOnly) filterCount++;
    filterCount += state.selectedDocIds.size;

    const badge = $("filterCountBadge");
    badge.textContent = String(filterCount);
    badge.classList.toggle("hidden", filterCount === 0);

    for (const chip of chips) {
      const span = document.createElement("span");
      span.className = `kw-chip${chip.type === "neg" ? " is-neg" : ""}`;
      span.innerHTML = `<span>${escapeHtml(chip.label)}</span>`;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "kw-chip-del";
      btn.textContent = "×";
      btn.setAttribute("aria-label", `${chip.label} 제거`);
      btn.addEventListener("click", () => {
        $("searchInput").value = $("searchInput").value.replace(chip.raw, "").replace(/\s{2,}/g, " ").trim();
        updateSearchClearBtn();
        runSearch(1, { autoSelectFirst: true });
      });
      span.appendChild(btn);
      list.appendChild(span);
    }

    const addPill = (label, onRemove) => {
      const span = document.createElement("span");
      span.className = "kw-chip";
      span.innerHTML = `<span>${escapeHtml(label)}</span>`;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "kw-chip-del";
      btn.textContent = "×";
      btn.addEventListener("click", onRemove);
      span.appendChild(btn);
      list.appendChild(span);
    };

    if (state.scope === "doc") {
      addPill("문서 전체 교차", () => {
        state.scope = "page";
        $("scopeSelect").value = "page";
        runSearch(1, { autoSelectFirst: true });
      });
    }
    if (state.pageType) {
      addPill(`장표: ${state.pageType}`, () => {
        state.pageType = "";
        $("pageTypeSelect").value = "";
        runSearch(1, { autoSelectFirst: true });
      });
    }
    if (state.bodyOnly) {
      addPill("본문·도해만", () => {
        state.bodyOnly = false;
        $("btnBodyOnly").setAttribute("aria-pressed", "false");
        runSearch(1, { autoSelectFirst: true });
      });
    }
    if (state.favOnly) {
      addPill("즐겨찾기만", () => {
        state.favOnly = false;
        $("btnFavOnly").setAttribute("aria-pressed", "false");
        runSearch(1, { autoSelectFirst: true });
      });
    }
    for (const did of state.selectedDocIds) {
      addPill(`문서: ${did}`, () => {
        state.selectedDocIds.delete(did);
        renderDocChips();
        runSearch(1, { autoSelectFirst: true });
      });
    }

    const hasAnything = chips.length > 0 || filterCount > 0;
    $("activeRibbon").classList.toggle("hidden", !hasAnything);
  }

  function updateSearchClearBtn() {
    $("btnClearSearch").classList.toggle("hidden", !$("searchInput").value.trim());
    renderActiveRibbon();
  }

  function appendKeywordOp(op) {
    const input = $("kwQuickInput");
    const raw = input.value.trim();
    if (!raw) {
      input.focus();
      return;
    }
    const clean = raw.replace(/"/g, "");
    let snippet = clean;
    if (op === "or") {
      snippet = $("searchInput").value.trim() ? `| ${clean}` : clean;
    } else if (op === "not") {
      snippet = `-${clean}`;
    } else if (op === "phrase") {
      snippet = `"${clean}"`;
    }
    const existing = $("searchInput").value.trim();
    $("searchInput").value = existing ? `${existing} ${snippet}` : snippet;
    input.value = "";
    updateSearchClearBtn();
    runSearch(1, { autoSelectFirst: true });
  }

  function pushRecentSearch(q) {
    const clean = (q || "").trim();
    if (!clean) return;
    state.recentSearches = [clean, ...state.recentSearches.filter((x) => x !== clean)].slice(0, 8);
    safeStorageSet("ssv_recent_searches", JSON.stringify(state.recentSearches));
  }

  // ── Bootstrap Meta & Docs ──
  async function loadMetaAndDocs() {
    const col = state.collection || "spec";
    const [metaRes, docsRes] = await Promise.all([
      apiFetch(`/api/meta?collection=${encodeURIComponent(col)}`),
      apiFetch(`/api/docs?collection=${encodeURIComponent(col)}`)
    ]);
    const meta = await metaRes.json();
    const docsPayload = await docsRes.json();
    state.docs = docsPayload.items || [];

    const dbReady = Boolean(meta.db_ready && docsPayload.db_ready);
    $("syncBanner").classList.toggle("hidden", dbReady);
    if (!dbReady) {
      const emptyMsgMap = {
        kec: "KEC 2026 인덱스가 아직 동기화되지 않았습니다. Google Drive KEC 폴더 동기화 또는 관리자 업로드를 확인하세요.",
        elec: "전기 시방서 인덱스가 아직 준비되지 않았습니다. Google Drive 전기 폴더 동기화 또는 관리자 업로드를 확인하세요."
      };
      $("syncBannerText").textContent = emptyMsgMap[col] || "아직 시방서 인덱스가 준비되지 않았습니다. 워커가 Google Drive 문서를 수집 중입니다.";
    }

    const prefixMap = { spec: "설비제어", elec: "전기", kec: "KEC", all: "통합" };
    const prefix = prefixMap[col] || "설비제어";
    $("metaBadge").textContent = dbReady
      ? `${prefix} ${meta.total_docs}권 · ${(meta.total_pages || 0).toLocaleString()}p`
      : `${prefix} 대기중`;

    renderDocChips();
  }

  function renderDocChips() {
    const wrap = $("docChips");
    wrap.innerHTML = "";

    const allBtn = document.createElement("button");
    allBtn.type = "button";
    allBtn.className = `doc-chip${state.selectedDocIds.size === 0 ? " active" : ""}`;
    allBtn.textContent = "전체 문서";
    allBtn.addEventListener("click", () => {
      state.selectedDocIds.clear();
      renderDocChips();
      runSearch(1, { autoSelectFirst: true });
    });
    wrap.appendChild(allBtn);

    const addDocBtn = (d) => {
      const btn = document.createElement("button");
      btn.type = "button";
      const selected = state.selectedDocIds.has(d.doc_id);
      btn.className = `doc-chip${selected ? " active" : ""}`;
      btn.textContent = `${d.spec_code} (${d.total_pages}p)`;
      btn.title = d.title;
      btn.addEventListener("click", () => {
        if (state.selectedDocIds.has(d.doc_id)) state.selectedDocIds.delete(d.doc_id);
        else state.selectedDocIds.add(d.doc_id);
        renderDocChips();
        runSearch(1, { autoSelectFirst: true });
      });
      wrap.appendChild(btn);
    };

    if (state.collection === "elec") {
      const buckets = [
        { label: "전기공사 시방서 (E)", items: state.docs.filter((d) => /^E\d/i.test(d.spec_code)) },
        { label: "제어(전력) 시방서 (I4)", items: state.docs.filter((d) => /^I4/i.test(d.spec_code)) },
        { label: "품질기준 / 기타", items: state.docs.filter((d) => !/^E\d|^I4/i.test(d.spec_code)) }
      ];
      for (const b of buckets) {
        if (!b.items.length) continue;
        const lbl = document.createElement("div");
        lbl.className = "doc-group-label";
        lbl.textContent = `${b.label} · ${b.items.length}권`;
        wrap.appendChild(lbl);
        b.items.forEach(addDocBtn);
      }
      return;
    }

    for (const d of state.docs) {
      addDocBtn(d);
    }
  }

  // ── Search Execution & Grouped Rendering ──
  async function runSearch(targetPage = 1, opts = {}) {
    if (!state.user) return;
    state.page = Math.max(1, targetPage);
    state.query = $("searchInput").value.trim();
    state.scope = $("scopeSelect").value;
    state.pageType = $("pageTypeSelect").value;
    if (state.query) pushRecentSearch(state.query);
    renderActiveRibbon();

    const col = state.collection || "spec";
    const params = new URLSearchParams({
      collection: col,
      q: state.query,
      scope: state.scope,
      page_type: state.pageType,
      body_only: state.bodyOnly ? "true" : "false",
      fav_only: state.favOnly ? "true" : "false",
      page: String(state.page),
      limit: String(state.limit)
    });
    if (state.selectedDocIds.size > 0) {
      params.set("doc_ids", Array.from(state.selectedDocIds).join(","));
    }

    const res = await apiFetch(`/api/pages?${params.toString()}`);
    const data = await res.json();
    state.total = data.total || 0;
    state.terms = data.terms || [];
    state.items = data.items || [];

    const totalPages = Math.max(1, Math.ceil(state.total / state.limit));
    const pageInfoText = `${state.page} / ${totalPages}`;
    $("gridPageInfo").textContent = pageInfoText;
    $("sidePageInfo").textContent = pageInfoText;
    $("resCount").textContent = String(state.total);
    $("btnGridPrev").disabled = state.page <= 1;
    $("btnSidePrev").disabled = state.page <= 1;
    $("btnGridNext").disabled = state.page >= totalPages;
    $("btnSideNext").disabled = state.page >= totalPages;

    const cc = data.collection_counts || {};
    let summaryTxt = state.query
      ? `"${state.query}" ${state.total.toLocaleString()}건`
      : `전체 ${state.total.toLocaleString()}페이지`;
    if (col === "all" && (cc.spec || cc.elec || cc.kec)) {
      summaryTxt += ` (설비제어 ${cc.spec || 0} · 전기 ${cc.elec || 0} · KEC ${cc.kec || 0})`;
    }
    $("gridSummary").textContent = summaryTxt;
    $("sideSummaryText").textContent = summaryTxt;

    renderSideResults();
    renderGridCards();
    renderThumbsStrip();
    if (state.topbarCollapsed) updateTopbarState();

    if (opts.autoSelectFirst && state.items.length > 0 && state.viewSurface === "reader") {
      state.selectedResultIdx = 0;
      const first = state.items[0];
      await openPageDetail(first.page_id, first.collection || (col === "all" ? "spec" : col));
    } else if (state.items.length === 0 && state.viewSurface === "reader") {
      state.activePage = null;
      $("readerStream").innerHTML = "";
      $("emptyState").classList.remove("hidden");
      $("emptyState").querySelector("p").textContent = state.query
        ? `"${state.query}"에 일치하는 문서가 없습니다. 필터를 조정하거나 통합 검색으로 전환해 보세요.`
        : "표시할 문서가 없습니다.";
    }
  }

  function groupResultKey(item) {
    const itemCol = item.collection || (state.collection === "kec" ? "kec" : state.collection === "elec" ? "elec" : "spec");
    if (itemCol === "kec") {
      const ch = (item.section_no || "").trim().charAt(0);
      if (KEC_CHAPTER_NAMES[ch]) return { key: `kec:${ch}`, label: `KEC · ${KEC_CHAPTER_NAMES[ch]}` };
      return { key: "kec:etc", label: "KEC · 기타 / 부속서" };
    }
    const prefix = itemCol === "elec" ? "전기" : "설비제어";
    return { key: `${itemCol}:${item.spec_code}`, label: `${prefix} · ${item.spec_code} ${item.doc_title}` };
  }

  function renderSideResults() {
    const list = $("resultsList");
    list.innerHTML = "";
    if (!state.items.length) {
      const empty = document.createElement("div");
      empty.className = "dialog-hint";
      empty.textContent = state.query ? "일치하는 검색 결과가 없습니다." : "표시할 문서가 없습니다.";
      list.appendChild(empty);
      return;
    }

    const groups = new Map();
    state.items.forEach((item, globalIdx) => {
      const g = groupResultKey(item);
      if (!groups.has(g.key)) groups.set(g.key, { ...g, entries: [] });
      groups.get(g.key).entries.push({ item, globalIdx });
    });

    const frag = document.createDocumentFragment();
    for (const grp of groups.values()) {
      const wrap = document.createElement("div");
      wrap.className = "result-group";
      const isClosed = state.collapsedResultGroups.has(grp.key);

      const header = document.createElement("button");
      header.type = "button";
      header.className = "group-header";
      header.innerHTML = `<span>${isClosed ? "▸" : "▾"} ${escapeHtml(grp.label)}</span><span class="group-count">${grp.entries.length}</span>`;
      header.addEventListener("click", () => {
        if (state.collapsedResultGroups.has(grp.key)) state.collapsedResultGroups.delete(grp.key);
        else state.collapsedResultGroups.add(grp.key);
        renderSideResults();
      });
      wrap.appendChild(header);

      if (!isClosed) {
        for (const { item, globalIdx } of grp.entries) {
          const btn = document.createElement("button");
          btn.type = "button";
          const itemCol = item.collection || (state.collection === "kec" ? "kec" : "spec");
          const isActive = state.activePage && state.activePage.page_id === item.page_id && state.activeCollection === itemCol;
          btn.className = `side-item${isActive ? " active" : ""}`;
          btn.dataset.idx = String(globalIdx);
          const secText = item.section_no ? `${item.section_no} ${item.section_title || ""}`.trim() : (item.section_title || "본문");
          const pillCls = itemCol === "kec" ? "col-kec" : "col-spec";
          btn.innerHTML = `
            <div class="side-item-top">
              <span class="col-pill ${pillCls}">${escapeHtml(item.spec_code)}</span>
              <span>p.${item.page_no}/${item.total_pages}</span>
            </div>
            <div class="side-item-title">${escapeHtml(secText)}</div>
            <div class="side-item-snip">${renderMarkedSnippet(item.snippet)}</div>
          `;
          btn.addEventListener("click", () => {
            state.selectedResultIdx = globalIdx;
            if (state.viewSurface === "grid") {
              state.viewSurface = "reader";
              applyLayoutState();
            }
            openPageDetail(item.page_id, itemCol);
            if (isMobileViewport()) toggleMobileDrawer(false);
          });
          wrap.appendChild(btn);
        }
      }
      frag.appendChild(wrap);
    }
    list.appendChild(frag);
  }

  function renderGridCards() {
    const grid = $("pageGrid");
    grid.innerHTML = "";
    if (!state.items.length) {
      const empty = document.createElement("div");
      empty.className = "dialog-hint";
      empty.textContent = "조건에 일치하는 문서가 없습니다.";
      grid.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    state.items.forEach((item, idx) => {
      const itemCol = item.collection || (state.collection === "kec" ? "kec" : "spec");
      const card = document.createElement("button");
      card.type = "button";
      const isActive = state.activePage && state.activePage.page_id === item.page_id && state.activeCollection === itemCol;
      card.className = `page-card${isActive ? " selected" : ""}`;
      const thumbUrl = `/api/pages/${encodeURIComponent(item.page_id)}/thumb.webp?collection=${encodeURIComponent(itemCol)}&v=${encodeURIComponent(item.v || "")}`;
      const secText = item.section_no ? `${item.section_no} ${item.section_title || ""}`.trim() : (item.section_title || "본문");
      const pillCls = itemCol === "kec" ? "col-kec" : "col-spec";
      card.innerHTML = `
        <div class="card-thumb-wrap">
          <img src="${escapeHtml(thumbUrl)}" loading="lazy" alt="${escapeHtml(item.page_id)}">
          <div class="card-badges">
            <span class="col-pill ${pillCls}">${escapeHtml(item.spec_code)}</span>
            <span class="badge-page">p.${item.page_no}/${item.total_pages}</span>
          </div>
        </div>
        <div class="card-body">
          <div class="card-doc-title">${escapeHtml(item.doc_title)}</div>
          <div class="card-section">${escapeHtml(secText)}</div>
          <div class="card-snippet">${renderMarkedSnippet(item.snippet)}</div>
        </div>
      `;
      card.addEventListener("click", () => {
        state.selectedResultIdx = idx;
        state.viewSurface = "reader";
        if (state.preset === "grid") state.preset = "explore";
        state.sidebarOpen = true;
        applyLayoutState();
        openPageDetail(item.page_id, itemCol);
      });
      frag.appendChild(card);
    });
    grid.appendChild(frag);
  }

  function renderThumbsStrip() {
    const strip = $("thumbsStrip");
    strip.innerHTML = "";
    const sourceList = state.items.length
      ? state.items.slice(0, 60)
      : (state.activePage?.neighbors || []);
    if (!sourceList.length) {
      strip.innerHTML = '<div class="dialog-hint">표시할 썸네일이 없습니다.</div>';
      return;
    }
    const frag = document.createDocumentFragment();
    sourceList.forEach((item, idx) => {
      const itemCol = item.collection || state.activeCollection || "spec";
      const btn = document.createElement("button");
      btn.type = "button";
      const isActive = state.activePage && state.activePage.page_id === item.page_id && state.activeCollection === itemCol;
      btn.className = `thumb-rail-item${isActive ? " active" : ""}`;
      const url = `/api/pages/${encodeURIComponent(item.page_id)}/thumb.webp?collection=${encodeURIComponent(itemCol)}&v=${encodeURIComponent(item.v || "")}`;
      btn.innerHTML = `
        <img class="thumb-rail-img" src="${escapeHtml(url)}" loading="lazy" alt="${escapeHtml(item.page_id)}">
        <span class="thumb-rail-label">${escapeHtml(item.spec_code || item.doc_id || "")} · p.${item.page_no}</span>
      `;
      btn.addEventListener("click", () => {
        state.selectedResultIdx = idx;
        openPageDetail(item.page_id, itemCol);
        if (isMobileViewport()) toggleMobileDrawer(false);
      });
      frag.appendChild(btn);
    });
    strip.appendChild(frag);
  }

  // ── Hierarchical Accordion TOC (KEC 1~8장 + Live Filter) ──
  async function loadTocData(filterQ = "") {
    const col = state.collection || "spec";
    const params = new URLSearchParams({ collection: col, limit: filterQ ? "200" : "5000" });
    if (filterQ) params.set("q", filterQ);
    const res = await apiFetch(`/api/toc?${params.toString()}`);
    if (!res.ok) return;
    const data = await res.json();
    state.tocItems = data.items || [];
    renderTocAccordion(Boolean(filterQ));
  }

  function renderTocAccordion(autoExpand = false) {
    const tree = $("tocTree");
    tree.innerHTML = "";
    if (!state.tocItems.length) {
      tree.innerHTML = '<div class="dialog-hint">일치하는 목차 조항이 없습니다.</div>';
      return;
    }

    const groups = new Map();
    for (const sec of state.tocItems) {
      const col = sec.collection || (state.collection === "kec" ? "kec" : "spec");
      let gKey = "";
      let gLabel = "";
      if (col === "kec") {
        const ch = (sec.section_no || "").trim().charAt(0);
        gKey = `kec:${KEC_CHAPTER_NAMES[ch] ? ch : "etc"}`;
        gLabel = KEC_CHAPTER_NAMES[ch] || "기타 · 부속서";
      } else {
        gKey = `spec:${sec.doc_id}`;
        gLabel = `${sec.spec_code} · ${sec.doc_title || sec.doc_id}`;
      }
      if (!groups.has(gKey)) groups.set(gKey, { key: gKey, label: gLabel, items: [] });
      groups.get(gKey).items.push(sec);
    }

    // 기본: 첫 번째 그룹 또는 활성 페이지 그룹만 펼쳐 DOM 부하 최소화 (KEC 3,072건 대응)
    if (!autoExpand && state.tocExpandedGroups.size === 0 && groups.size > 0) {
      const firstKey = groups.keys().next().value;
      state.tocExpandedGroups.add(firstKey);
    }

    const frag = document.createDocumentFragment();
    for (const grp of groups.values()) {
      const wrap = document.createElement("div");
      wrap.className = "result-group";
      const expanded = autoExpand || state.tocExpandedGroups.has(grp.key);

      const header = document.createElement("button");
      header.type = "button";
      header.className = "group-header";
      header.innerHTML = `<span>${expanded ? "▾" : "▸"} ${escapeHtml(grp.label)}</span><span class="group-count">${grp.items.length}</span>`;
      header.addEventListener("click", () => {
        if (state.tocExpandedGroups.has(grp.key)) state.tocExpandedGroups.delete(grp.key);
        else state.tocExpandedGroups.add(grp.key);
        renderTocAccordion(false);
      });
      wrap.appendChild(header);

      if (expanded) {
        const body = document.createElement("div");
        body.className = "toc-group-body";
        // 한 번에 너무 많은 항목 시 250건 단위로 안전 상한 표시
        const visible = grp.items.slice(0, 350);
        for (const sec of visible) {
          const btn = document.createElement("button");
          btn.type = "button";
          const col = sec.collection || (state.collection === "kec" ? "kec" : "spec");
          const active = state.activePage && state.activePage.page_id === sec.page_id && state.activeCollection === col;
          const lvlClass = sec.level >= 3 ? " lvl-3" : sec.level === 2 ? " lvl-2" : "";
          btn.className = `toc-item${lvlClass}${active ? " active" : ""}`;
          btn.innerHTML = `<span>${escapeHtml(sec.section_no)} ${escapeHtml(sec.title)}</span><span class="pager-text">p.${sec.start_page}</span>`;
          btn.addEventListener("click", () => {
            if (state.viewSurface === "grid") {
              state.viewSurface = "reader";
              applyLayoutState();
            }
            openPageDetail(sec.page_id, col);
            if (isMobileViewport()) toggleMobileDrawer(false);
          });
          body.appendChild(btn);
        }
        if (grp.items.length > visible.length) {
          const note = document.createElement("div");
          note.className = "dialog-hint";
          note.textContent = `외 ${grp.items.length - visible.length}건 — 상단 필터에 조항번호를 입력해 바로 찾으세요.`;
          body.appendChild(note);
        }
        wrap.appendChild(body);
      }
      frag.appendChild(wrap);
    }
    tree.appendChild(frag);
  }

  // ── Page Detail & macOS Preview Continuous / Spread / Single Reader ──
  async function openPageDetail(pageId, colOverride = null, opts = {}) {
    if (!pageId) return;
    const col = colOverride || (state.collection === "all" ? state.activeCollection : state.collection) || "spec";
    const params = new URLSearchParams({ collection: col });
    if (state.query) params.set("q", state.query);

    const res = await apiFetch(`/api/pages/${encodeURIComponent(pageId)}?${params.toString()}`);
    if (!res.ok) {
      showToast("페이지를 불러오지 못했습니다.");
      return;
    }
    const detail = await res.json();
    state.activePage = detail;
    state.activeCollection = detail.collection || col;
    state.boxCursor = 0;

    updateStageHeader(detail);
    renderReaderSheets({ preserveScroll: Boolean(opts.preserveScroll) });
    renderInspector(detail);
    renderSideResults();
    renderThumbsStrip();
  }

  function updateStageHeader(detail) {
    $("emptyState").classList.add("hidden");
    const secLabel = detail.section_no ? `${detail.section_no} ${detail.section_title || ""}`.trim() : (detail.section_title || "");
    $("pageTitleHeader").textContent = `${detail.spec_code} · ${secLabel || detail.doc_title}`;
    $("pageCounter").textContent = `p.${detail.page_no} / ${detail.total_pages}`;

    $("btnPrevPage").disabled = !detail.siblings?.prev_page_id;
    $("btnNextPage").disabled = !detail.siblings?.next_page_id;

    $("btnFavToggle").setAttribute("aria-pressed", String(Boolean(detail.is_favorite)));

    const pdfBtn = $("btnOpenPdf");
    if (detail.has_pdf) {
      pdfBtn.href = `/api/pages/${encodeURIComponent(detail.page_id)}/pdf?collection=${encodeURIComponent(state.activeCollection)}&v=${encodeURIComponent(detail.v || "")}`;
      pdfBtn.classList.remove("hidden");
    } else {
      pdfBtn.classList.add("hidden");
    }

    const boxes = detail.highlight_boxes || [];
    const hitBtn = $("btnNextBox");
    if (boxes.length > 0) {
      hitBtn.classList.remove("hidden");
      hitBtn.textContent = `매칭 1/${boxes.length}`;
    } else {
      hitBtn.classList.add("hidden");
    }
  }

  function computeSheetWidthPx(natW, natH) {
    const vp = $("readerViewport");
    const vpW = Math.max(320, vp.clientWidth - 48);
    const vpH = Math.max(360, vp.clientHeight - 56);
    const aspect = (natW || 1132) / (natH || 1600);

    if (state.zoomMode === "fit") {
      if (state.readerMode === "spread" && vpW >= 780) {
        const halfW = (vpW - 18) / 2;
        const fitByH = vpH * aspect;
        return Math.max(280, Math.round(Math.min(halfW, fitByH, 920)));
      }
      const fitByW = Math.min(vpW, 980);
      const fitByH = vpH * aspect;
      // 연속 스크롤에서는 가독성 우선(너비 맞춤 하한 680px, 상한 뷰포트)
      const base = state.readerMode === "single"
        ? Math.min(fitByW, fitByH)
        : Math.min(fitByW, Math.max(fitByH, Math.min(vpW, 860)));
      return Math.max(280, Math.round(base));
    }

    const baseSingle = Math.min(vpW, 860);
    return Math.max(260, Math.round(baseSingle * state.zoom));
  }

  function updateZoomLabel() {
    $("btnZoomFit").textContent = state.zoomMode === "fit" ? "맞춤" : `${Math.round(state.zoom * 100)}%`;
  }

  function updateSheetWidths() {
    const wraps = $("readerStream").querySelectorAll(".sheet-wrap");
    wraps.forEach((wrap) => {
      const el = wrap.querySelector(".sheet-paper");
      if (!el) return;
      const natW = Number(el.dataset.w) || 1132;
      const natH = Number(el.dataset.h) || 1600;
      const targetW = computeSheetWidthPx(natW, natH);
      wrap.style.width = `${targetW}px`;
      el.style.width = `${targetW}px`;
      el.style.aspectRatio = `${natW} / ${natH}`;
    });
    updateZoomLabel();
  }

  function buildSheetsList(detail) {
    const neighbors = Array.isArray(detail.neighbors) && detail.neighbors.length
      ? detail.neighbors
      : [{
          collection: state.activeCollection,
          page_id: detail.page_id,
          page_no: detail.page_no,
          total_pages: detail.total_pages,
          section_no: detail.section_no,
          section_title: detail.section_title,
          width_px: detail.width_px,
          height_px: detail.height_px,
          v: detail.v
        }];

    if (state.readerMode === "single") {
      return neighbors.filter((n) => n.page_id === detail.page_id);
    }
    if (state.readerMode === "spread") {
      const curIdx = neighbors.findIndex((n) => n.page_id === detail.page_id);
      if (curIdx >= 0 && curIdx + 1 < neighbors.length) {
        return [neighbors[curIdx], neighbors[curIdx + 1]];
      }
      return neighbors.filter((n) => n.page_id === detail.page_id);
    }
    // continuous: ±3p virtualized window around active page
    return neighbors;
  }

  function renderReaderSheets(opts = {}) {
    const detail = state.activePage;
    if (!detail) return;
    const stream = $("readerStream");
    stream.innerHTML = "";
    stream.classList.toggle("mode-spread", state.readerMode === "spread");

    const sheets = buildSheetsList(detail);
    const col = state.activeCollection;
    let activeSheetWrap = null;

    for (const s of sheets) {
      const isCurrent = s.page_id === detail.page_id;
      const wrap = document.createElement("div");
      wrap.className = "sheet-wrap";
      wrap.dataset.pageId = s.page_id;

      const paper = document.createElement("div");
      paper.className = `sheet-paper${isCurrent ? " is-current" : ""}`;
      const natW = s.width_px || 1132;
      const natH = s.height_px || 1600;
      const targetW = computeSheetWidthPx(natW, natH);
      wrap.style.width = `${targetW}px`;
      paper.dataset.w = String(natW);
      paper.dataset.h = String(natH);
      paper.style.width = `${targetW}px`;
      paper.style.aspectRatio = `${natW} / ${natH}`;

      const img = document.createElement("img");
      img.src = `/api/pages/${encodeURIComponent(s.page_id)}/preview.webp?collection=${encodeURIComponent(col)}&v=${encodeURIComponent(s.v || "")}`;
      img.alt = `${detail.spec_code} p.${s.page_no}`;
      img.loading = isCurrent ? "eager" : "lazy";
      paper.appendChild(img);

      if (isCurrent) {
        const boxLayer = document.createElement("div");
        boxLayer.className = "overlay-boxes";
        boxLayer.id = "overlayBoxes";
        paper.appendChild(boxLayer);

        const pinLayer = document.createElement("div");
        pinLayer.className = "overlay-pins";
        pinLayer.id = "overlayPins";
        paper.appendChild(pinLayer);

        paper.addEventListener("click", (e) => {
          if (!state.pinMode || e.target.closest(".pin-marker")) return;
          const rect = paper.getBoundingClientRect();
          const nx = (e.clientX - rect.left) / rect.width;
          const ny = (e.clientY - rect.top) / rect.height;
          if (nx >= 0 && nx <= 1 && ny >= 0 && ny <= 1) {
            state.pendingPinCoord = { x: nx, y: ny };
            $("pinCoordHint").textContent = `위치 (${Math.round(nx * 100)}%, ${Math.round(ny * 100)}%)에 현장 메모를 남깁니다.`;
            $("pinNoteInput").value = "";
            openDialog("pinDialog");
          }
        });
        activeSheetWrap = wrap;
      } else {
        paper.title = `p.${s.page_no} 선택하여 활성 페이지로 전환`;
        paper.addEventListener("click", () => {
          openPageDetail(s.page_id, col, { preserveScroll: false });
        });
      }

      const cap = document.createElement("div");
      cap.className = "sheet-caption";
      const secTxt = s.section_no ? `${s.section_no} ${s.section_title || ""}`.trim() : (s.section_title || "");
      cap.innerHTML = `<span>p.${s.page_no} / ${s.total_pages}</span>${secTxt ? `<span>· ${escapeHtml(secTxt)}</span>` : ""}`;

      wrap.appendChild(paper);
      wrap.appendChild(cap);
      stream.appendChild(wrap);
    }

    // 연속 스크롤 윈도우 경계 탐색 버튼 (가볍게 이전/다음 페이지 윈도우 이동)
    if (state.readerMode === "continuous" && sheets.length > 0) {
      const firstNo = sheets[0].page_no;
      const lastNo = sheets[sheets.length - 1].page_no;
      if (firstNo > 1 && detail.siblings?.prev_page_id) {
        const prevBtn = document.createElement("button");
        prevBtn.type = "button";
        prevBtn.className = "tb-btn";
        prevBtn.textContent = `↑ 이전 페이지 영역 보기 (p.${firstNo - 1})`;
        prevBtn.addEventListener("click", () => {
          const prevId = sheets[0].page_id;
          openPageDetail(prevId === detail.page_id ? detail.siblings.prev_page_id : prevId, col);
        });
        stream.prepend(prevBtn);
      }
      if (lastNo < detail.total_pages && detail.siblings?.next_page_id) {
        const nextBtn = document.createElement("button");
        nextBtn.type = "button";
        nextBtn.className = "tb-btn";
        nextBtn.textContent = `↓ 다음 페이지 영역 보기 (p.${lastNo + 1})`;
        nextBtn.addEventListener("click", () => {
          const lastId = sheets[sheets.length - 1].page_id;
          openPageDetail(lastId === detail.page_id ? detail.siblings.next_page_id : lastId, col);
        });
        stream.appendChild(nextBtn);
      }
    }

    renderHighlightBoxes();
    renderPins();
    updateZoomLabel();

    if (!opts.preserveScroll && activeSheetWrap) {
      requestAnimationFrame(() => {
        activeSheetWrap.scrollIntoView({ behavior: "instant", block: "start" });
      });
    }
  }

  function renderHighlightBoxes() {
    const wrap = $("overlayBoxes");
    if (!wrap) return;
    wrap.innerHTML = "";
    const detail = state.activePage;
    if (!detail || !state.showBoxes) return;

    const boxes = detail.highlight_boxes || [];
    boxes.forEach((b, idx) => {
      const div = document.createElement("div");
      div.className = `hl-box hl-${b.term_idx % 4}${idx === state.boxCursor ? " focused" : ""}`;
      div.dataset.boxIdx = String(idx);
      div.style.left = `${(b.x0 * 100).toFixed(3)}%`;
      div.style.top = `${(b.y0 * 100).toFixed(3)}%`;
      div.style.width = `${Math.max(0.5, (b.x1 - b.x0) * 100).toFixed(3)}%`;
      div.style.height = `${Math.max(0.6, (b.y1 - b.y0) * 100).toFixed(3)}%`;
      div.title = b.term;
      wrap.appendChild(div);
    });
  }

  function focusHighlightBox(idx) {
    const detail = state.activePage;
    const boxes = detail?.highlight_boxes || [];
    if (!boxes.length) return;
    const clamped = ((idx % boxes.length) + boxes.length) % boxes.length;
    state.boxCursor = clamped;
    $("btnNextBox").textContent = `매칭 ${clamped + 1}/${boxes.length}`;
    if (!state.showBoxes) {
      state.showBoxes = true;
      $("btnToggleBoxes").setAttribute("aria-pressed", "true");
    }
    renderHighlightBoxes();
    const targetEl = $("overlayBoxes")?.querySelector(`[data-box-idx="${clamped}"]`);
    if (targetEl) {
      targetEl.scrollIntoView({ behavior: "smooth", block: "center", inline: "center" });
    }
  }

  function renderPins() {
    const overlay = $("overlayPins");
    const list = $("pinsList");
    if (overlay) overlay.innerHTML = "";
    list.innerHTML = "";

    const detail = state.activePage;
    const pins = detail?.pins || [];
    $("pinsCount").textContent = String(pins.length);

    if (!pins.length) {
      list.innerHTML = '<div class="dialog-hint">등록된 핀 메모가 없습니다. 상단 핀 아이콘을 누른 뒤 문서 위를 클릭해 추가하세요.</div>';
      return;
    }

    pins.forEach((p, idx) => {
      if (overlay) {
        const marker = document.createElement("button");
        marker.type = "button";
        marker.className = "pin-marker";
        marker.style.left = `${(p.x * 100).toFixed(2)}%`;
        marker.style.top = `${(p.y * 100).toFixed(2)}%`;
        marker.textContent = String(idx + 1);
        marker.title = `${p.username}: ${p.note}`;
        marker.addEventListener("click", () => showToast(`#${idx + 1} (${p.username}): ${p.note}`));
        overlay.appendChild(marker);
      }

      const row = document.createElement("div");
      row.className = "pin-row";
      const info = document.createElement("div");
      info.innerHTML = `<strong>#${idx + 1} ${escapeHtml(p.username)}</strong><br>${escapeHtml(p.note)}`;
      row.appendChild(info);

      if (state.user && (state.user.username === p.username || state.user.role === "admin")) {
        const del = document.createElement("button");
        del.type = "button";
        del.className = "tb-btn";
        del.textContent = "삭제";
        del.addEventListener("click", async () => {
          const res = await apiFetch(`/api/pages/${encodeURIComponent(detail.page_id)}/pins/${p.id}`, { method: "DELETE" });
          if (res.ok) {
            showToast("핀 메모를 삭제했습니다.");
            openPageDetail(detail.page_id, state.activeCollection, { preserveScroll: true });
          }
        });
        row.appendChild(del);
      }
      list.appendChild(row);
    });
  }

  // ── Right Inspector (Bidirectional Text ↔ BBox Sync) ──
  function renderInspector(detail) {
    $("ocrStatusBadge").classList.toggle("hidden", detail.ocr_status !== "ocr_done");
    const bodyEl = $("cleanTextBody");
    bodyEl.innerHTML = renderCleanTextWithTerms(detail.clean_text, detail.terms || state.terms);

    const boxes = detail.highlight_boxes || [];
    $("hitsCount").textContent = String(boxes.length);
    const hitsEl = $("hitsList");
    hitsEl.innerHTML = "";
    if (!boxes.length) {
      hitsEl.innerHTML = '<div class="dialog-hint">현재 페이지에서 표시된 검색어 매칭이 없습니다.</div>';
    } else {
      boxes.forEach((b, idx) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "hit-row";
        btn.innerHTML = `
          <span style="display:flex;align-items:center;gap:7px;">
            <span class="hit-dot hl-${b.term_idx % 4}"></span>
            <strong>${escapeHtml(b.text || b.term)}</strong>
          </span>
          <span class="pager-text">#${idx + 1}</span>
        `;
        btn.addEventListener("click", () => focusHighlightBox(idx));
        hitsEl.appendChild(btn);
      });
    }
  }

  // ── macOS Native Wheel (Scroll default) + ⌘/Ctrl/Pinch Zoom + Space Pan ──
  function setManualZoom(nextZoom) {
    state.zoomMode = "manual";
    state.zoom = Math.max(0.45, Math.min(3.2, Number(nextZoom.toFixed(2))));
    updateSheetWidths();
  }

  function setupReaderGestures() {
    const vp = $("readerViewport");
    // macOS Preview 표준: 일반 휠은 브라우저 자연 스크롤, ⌘/Ctrl+휠 또는 트랙패드 핀치만 줌!
    vp.addEventListener("wheel", (e) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      const base = state.zoomMode === "fit" ? 1.0 : state.zoom;
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      setManualZoom(base * factor);
    }, { passive: false });

    // Space + 드래그 패닝
    let panning = false;
    let startX = 0;
    let startY = 0;
    let startSL = 0;
    let startST = 0;

    vp.addEventListener("pointerdown", (e) => {
      if (!state.spaceDown) return;
      panning = true;
      startX = e.clientX;
      startY = e.clientY;
      startSL = vp.scrollLeft;
      startST = vp.scrollTop;
      vp.classList.add("panning");
      vp.setPointerCapture(e.pointerId);
      e.preventDefault();
    });

    vp.addEventListener("pointermove", (e) => {
      if (!panning) return;
      vp.scrollLeft = startSL - (e.clientX - startX);
      vp.scrollTop = startST - (e.clientY - startY);
    });

    const stopPan = () => {
      if (!panning) return;
      panning = false;
      vp.classList.remove("panning");
    };
    vp.addEventListener("pointerup", stopPan);
    vp.addEventListener("pointercancel", stopPan);

    const ro = new ResizeObserver(() => {
      if (state.zoomMode === "fit" && state.activePage && state.viewSurface === "reader") {
        updateSheetWidths();
      }
    });
    ro.observe(vp);
  }

  // ── Favorites ──
  async function loadFavorites() {
    if (!state.user) return;
    const col = encodeURIComponent(state.collection || "spec");
    const res = await apiFetch(`/api/favorites?collection=${col}`);
    if (!res.ok) return;
    const data = await res.json();
    const items = data.items || [];
    $("favCount").textContent = String(items.length);

    const list = $("favsList");
    list.innerHTML = "";
    if (!items.length) {
      list.innerHTML = '<div class="dialog-hint">즐겨찾기한 페이지가 없습니다.</div>';
      return;
    }

    for (const item of items) {
      const itemCol = item.collection || (state.collection === "kec" ? "kec" : "spec");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "side-item";
      const pillCls = itemCol === "kec" ? "col-kec" : "col-spec";
      btn.innerHTML = `
        <div class="side-item-top">
          <span class="col-pill ${pillCls}">${escapeHtml(item.spec_code || item.page_id)}</span>
          <span>p.${item.page_no || "?"}</span>
        </div>
        <div class="side-item-title">${escapeHtml(item.section_no ? `${item.section_no} ${item.section_title}` : (item.doc_title || item.page_id))}</div>
      `;
      btn.addEventListener("click", () => {
        if (state.viewSurface === "grid") {
          state.viewSurface = "reader";
          applyLayoutState();
        }
        openPageDetail(item.page_id, itemCol);
        if (isMobileViewport()) toggleMobileDrawer(false);
      });
      list.appendChild(btn);
    }
  }

  async function toggleFavorite() {
    const detail = state.activePage;
    if (!detail) return;
    const method = detail.is_favorite ? "DELETE" : "POST";
    const col = encodeURIComponent(state.activeCollection || "spec");
    const res = await apiFetch(`/api/favorites/${encodeURIComponent(detail.page_id)}?collection=${col}`, {
      method,
      body: method === "POST" ? JSON.stringify({ note: detail.section_title || "" }) : undefined
    });
    if (res.ok) {
      detail.is_favorite = !detail.is_favorite;
      $("btnFavToggle").setAttribute("aria-pressed", String(Boolean(detail.is_favorite)));
      loadFavorites();
      showToast(detail.is_favorite ? "즐겨찾기에 추가했습니다." : "즐겨찾기에서 해제했습니다.");
    }
  }

  // ── Spotlight Palette (⌘K / /) ──
  function openSpotlight() {
    openDialog("spotlightDialog");
    const inp = $("spotlightInput");
    inp.value = $("searchInput").value;
    inp.focus();
    inp.select();
    renderSpotlightRecent();
    refreshSpotlightToc(inp.value.trim());
  }

  function renderSpotlightRecent() {
    const grp = $("spotlightRecentGroup");
    grp.innerHTML = "";
    if (!state.recentSearches.length) return;
    const title = document.createElement("div");
    title.className = "spotlight-group-title";
    title.textContent = "최근 검색어";
    grp.appendChild(title);
    for (const q of state.recentSearches) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "spotlight-row";
      btn.innerHTML = `<span>${escapeHtml(q)}</span><span class="pager-text">검색</span>`;
      btn.addEventListener("click", () => {
        $("searchInput").value = q;
        closeDialog("spotlightDialog");
        runSearch(1, { autoSelectFirst: true });
      });
      grp.appendChild(btn);
    }
  }

  async function refreshSpotlightToc(q) {
    const grp = $("spotlightTocGroup");
    grp.innerHTML = "";
    if (!q || q.length < 1) return;
    try {
      const col = state.collection || "spec";
      const res = await apiFetch(`/api/toc?collection=${encodeURIComponent(col)}&q=${encodeURIComponent(q)}&limit=10`);
      if (!res.ok) return;
      const data = await res.json();
      const items = data.items || [];
      if (!items.length) return;
      const title = document.createElement("div");
      title.className = "spotlight-group-title";
      title.textContent = "조항 바로가기";
      grp.appendChild(title);
      for (const sec of items) {
        const secCol = sec.collection || (col === "kec" ? "kec" : "spec");
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "spotlight-row";
        btn.innerHTML = `
          <span><strong>${escapeHtml(sec.section_no)}</strong> ${escapeHtml(sec.title)}</span>
          <span class="pager-text">${escapeHtml(sec.spec_code)} · p.${sec.start_page}</span>
        `;
        btn.addEventListener("click", () => {
          closeDialog("spotlightDialog");
          if (state.viewSurface === "grid") {
            state.viewSurface = "reader";
            applyLayoutState();
          }
          openPageDetail(sec.page_id, secCol);
        });
        grp.appendChild(btn);
      }
    } catch (_e) {}
  }

  // ── Quick Look Modal (Space) ──
  function openQuickLook(idx) {
    if (!state.items.length) return;
    const safeIdx = Math.max(0, Math.min(state.items.length - 1, idx >= 0 ? idx : 0));
    state.qlIndex = safeIdx;
    const item = state.items[safeIdx];
    const col = item.collection || (state.collection === "kec" ? "kec" : "spec");
    $("quickLookTitle").textContent = `${item.spec_code} · p.${item.page_no}/${item.total_pages}${item.section_no ? ` · ${item.section_no} ${item.section_title || ""}` : ""}`;
    const qlBody = $("quickLookBody");
    qlBody.innerHTML = "";
    const qlImg = document.createElement("img");
    qlImg.src = `/api/pages/${encodeURIComponent(item.page_id)}/preview.webp?collection=${encodeURIComponent(col)}&v=${encodeURIComponent(item.v || "")}`;
    qlImg.alt = `${item.spec_code} p.${item.page_no}`;
    qlBody.appendChild(qlImg);
    $("btnQlPrev").disabled = safeIdx <= 0;
    $("btnQlNext").disabled = safeIdx >= state.items.length - 1;
    openDialog("quickLookDialog");
  }

  // ── Admin Center (Spec + KEC Multi-Collection Status) ──
  async function loadSyncStatus() {
    const box = $("syncStatusBox");
    try {
      const res = await apiFetch("/api/admin/sync/status");
      const data = await res.json();
      const prog = data.progress || {};
      const lr = data.last_result || null;
      const cols = data.collections || lr?.collections || {};
      const specInfo = cols.spec ? `시방서 ${cols.spec.total_docs ?? 0}권·${cols.spec.total_pages ?? 0}p (${cols.spec.status || "-"})` : "";
      const kecInfo = cols.kec ? `KEC ${cols.kec.total_docs ?? 0}권·${cols.kec.total_pages ?? 0}p (${cols.kec.status || "-"})` : "";
      const summaryTxt = lr ? `${lr.total_docs ?? 0}권 · ${lr.total_pages ?? 0}p (${lr.elapsed_sec ?? "-"}s)` : "";
      box.innerHTML = `
        <div><strong>상태:</strong> ${escapeHtml(data.state || "unknown")} (주기: ${escapeHtml(data.interval_min)}분)</div>
        <div><strong>최근 확인(KST):</strong> ${escapeHtml(data.last_checked_kst || "-")}</div>
        <div><strong>최근 반영(KST):</strong> ${escapeHtml(data.last_updated_kst || "-")}</div>
        ${prog.phase ? `<div><strong>진행:</strong> ${escapeHtml(prog.phase)}</div>` : ""}
        ${summaryTxt ? `<div><strong>통합 결과:</strong> ${escapeHtml(summaryTxt)}</div>` : ""}
        ${specInfo ? `<div><strong>시방서:</strong> ${escapeHtml(specInfo)}</div>` : ""}
        ${kecInfo ? `<div><strong>KEC:</strong> ${escapeHtml(kecInfo)}</div>` : ""}
        ${data.last_error ? `<div style="color:var(--danger)"><strong>오류:</strong> ${escapeHtml(data.last_error)}</div>` : ""}
      `;
    } catch (err) {
      if (err.message !== "UNAUTHORIZED") {
        box.textContent = "동기화 워커 상태를 조회할 수 없습니다.";
      }
    }
  }

  async function loadAdminUsers() {
    const res = await apiFetch("/api/admin/users");
    const data = await res.json();
    const list = $("adminUsersList");
    list.innerHTML = "";
    for (const u of data.items || []) {
      const row = document.createElement("div");
      row.className = "admin-row";
      row.innerHTML = `<div><strong>${escapeHtml(u.username)}</strong> (${escapeHtml(u.role)}) · ${escapeHtml(u.created_at)}</div>`;
      const actions = document.createElement("div");
      actions.style.display = "flex";
      actions.style.gap = "5px";

      const resetBtn = document.createElement("button");
      resetBtn.type = "button";
      resetBtn.className = "tb-btn";
      resetBtn.textContent = "비번변경";
      resetBtn.addEventListener("click", async () => {
        const npw = window.prompt(`${u.username}의 새 비밀번호 (6자 이상):`);
        if (!npw || npw.length < 6) return;
        const r = await apiFetch(`/api/admin/users/${encodeURIComponent(u.username)}/password`, {
          method: "PATCH",
          body: JSON.stringify({ password: npw })
        });
        showToast(r.ok ? "비밀번호를 변경했습니다." : "비밀번호 변경 실패");
      });
      actions.appendChild(resetBtn);

      if (state.user && u.username !== state.user.username) {
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "tb-btn";
        delBtn.textContent = "삭제";
        delBtn.addEventListener("click", async () => {
          if (!window.confirm(`${u.username} 계정을 삭제할까요?`)) return;
          const r = await apiFetch(`/api/admin/users/${encodeURIComponent(u.username)}`, { method: "DELETE" });
          if (r.ok) {
            showToast("계정을 삭제했습니다.");
            loadAdminUsers();
          }
        });
        actions.appendChild(delBtn);
      }
      row.appendChild(actions);
      list.appendChild(row);
    }
  }

  async function loadAuditLogs() {
    const action = $("auditActionFilter").value;
    const params = new URLSearchParams({ limit: "80" });
    if (action) params.set("action", action);
    const res = await apiFetch(`/api/admin/audit-logs?${params.toString()}`);
    const data = await res.json();
    const list = $("adminAuditList");
    list.innerHTML = "";
    for (const log of data.items || []) {
      const row = document.createElement("div");
      row.className = "admin-row";
      row.innerHTML = `
        <div>
          <strong>[${escapeHtml(log.action)}]</strong> ${escapeHtml(log.username || "-")} → ${escapeHtml(log.target || "-")}
          <div class="pager-text">${escapeHtml(log.at_kst)} · IP ${escapeHtml(log.ip || "-")}</div>
        </div>
      `;
      list.appendChild(row);
    }
  }

  // ── Dialog & Popover Accessibility Helpers (modern-web-guidance) ──
  function openDialog(id) {
    const dlg = $(id);
    if (!dlg) return;
    if (!dlg.open) dlg.showModal();
  }

  function closeDialog(id) {
    const dlg = $(id);
    if (dlg && dlg.open) dlg.close();
  }

  function setupDialogsAndPopovers() {
    document.querySelectorAll("dialog.app-dialog").forEach((dlg) => {
      dlg.addEventListener("click", (e) => {
        if (e.target === dlg) dlg.close();
      });
    });
    document.querySelectorAll("[data-close-dialog]").forEach((btn) => {
      btn.addEventListener("click", () => closeDialog(btn.dataset.closeDialog));
    });

    // Anchor positioning fallback for browsers lacking CSS position-area
    const bindPopoverAnchor = (triggerId, popId) => {
      const trig = $(triggerId);
      const pop = $(popId);
      if (!trig || !pop) return;
      pop.addEventListener("toggle", (e) => {
        const isOpen = e.newState === "open";
        trig.setAttribute("aria-expanded", String(isOpen));
        if (!isOpen || CSS.supports("position-area", "block-end")) return;
        const t = trig.getBoundingClientRect();
        const m = pop.getBoundingClientRect();
        const below = t.bottom + m.height + 8 <= window.innerHeight;
        pop.style.top = `${Math.max(8, below ? t.bottom + 6 : t.top - m.height - 6)}px`;
        pop.style.left = `${Math.max(8, Math.min(t.right - m.width, window.innerWidth - m.width - 8))}px`;
      });
    };
    bindPopoverAnchor("btnFilterTrigger", "filterPopover");
    bindPopoverAnchor("btnMoreMenu", "moreMenuPopover");

    // Roving tabindex fallback for role="toolbar" when native focusgroup is unsupported
    if (!("focusGroup" in HTMLElement.prototype)) {
      document.querySelectorAll('[role="toolbar"]').forEach((bar) => {
        const getItems = () => Array.from(bar.querySelectorAll("button:not(.hidden), a:not(.hidden)"));
        bar.addEventListener("keydown", (e) => {
          if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT") return;
          if (!["ArrowRight", "ArrowLeft", "Home", "End"].includes(e.key)) return;
          const items = getItems();
          const idx = items.indexOf(document.activeElement);
          if (idx < 0) return;
          e.preventDefault();
          const next = e.key === "Home" ? 0
            : e.key === "End" ? items.length - 1
            : (idx + (e.key === "ArrowRight" ? 1 : -1) + items.length) % items.length;
          items[next]?.focus();
        });
      });
    }
  }

  // ── PWA & Version Auto-Update (Rule 15 & 16) ──
  function isServerVersionNewer(serverVer, clientVer) {
    const parse = (s) => String(s || "0").split(".").map((n) => parseInt(n, 10) || 0);
    const a = parse(serverVer);
    const b = parse(clientVer);
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
    }
    return false;
  }

  async function forcePageReload(serverVersion) {
    const guardKey = `auto_reload_to_${serverVersion}`;
    try {
      const prev = Number(sessionStorage.getItem(guardKey) || 0);
      if (prev && Date.now() - prev < 60_000) return;
      sessionStorage.setItem(guardKey, String(Date.now()));
    } catch (_e) {}

    showToast(`새 버전(v${serverVersion})을 적용합니다…`);
    if ("caches" in window) {
      const keys = await caches.keys().catch(() => []);
      await Promise.all(keys.map((k) => caches.delete(k).catch(() => null)));
    }
    const url = new URL(window.location.href);
    url.searchParams.set("_v", serverVersion);
    url.searchParams.set("_t", String(Date.now()));
    window.location.replace(url.toString());
  }

  function renderWhatsNewModal(verData) {
    if (!verData) return;
    $("whatsNewTitle").textContent = verData.title || "시방서 · KEC 스마트 뷰어 업데이트";
    $("whatsNewMeta").textContent = `v${verData.version} · ${verData.released_at || ""}`;
    const list = $("whatsNewFeatures");
    list.innerHTML = "";
    for (const f of verData.features || []) {
      const card = document.createElement("div");
      card.className = "feature-card";
      card.innerHTML = `<strong>${escapeHtml(f.title)}</strong><p>${escapeHtml(f.desc)}</p>`;
      list.appendChild(card);
    }
  }

  async function checkAppVersion(forceModal = false) {
    try {
      const res = await fetch(`/api/version?_t=${Date.now()}`, { cache: "no-store" });
      if (!res.ok) return;
      const data = await res.json();
      state.versionData = data;
      $("btnWhatsNew").textContent = `v${data.version}`;
      if (isServerVersionNewer(data.version, APP_VERSION)) {
        await forcePageReload(data.version);
        return;
      }
      renderWhatsNewModal(data);
      const dismissed = safeStorageGet("dismissed_update_version", "");
      if (forceModal || (dismissed !== data.version && state.user)) {
        setTimeout(() => openDialog("modalWhatsNew"), forceModal ? 0 : 600);
      }
    } catch (_e) {}
  }

  function setupPWA() {
    window.addEventListener("beforeinstallprompt", (e) => {
      e.preventDefault();
      state.deferredPrompt = e;
      $("btnPromptInstallNow").classList.remove("hidden");
    });

    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/sw.js").catch(() => null);
    }

    $("btnPromptInstallNow").addEventListener("click", async () => {
      if (!state.deferredPrompt) return;
      state.deferredPrompt.prompt();
      await state.deferredPrompt.userChoice;
      state.deferredPrompt = null;
      $("btnPromptInstallNow").classList.add("hidden");
      closeDialog("pwaDialog");
    });
  }

  function checkLifecycleAndDate() {
    const today = getKSTDateString();
    if (today !== state.lastKstDate) {
      state.lastKstDate = today;
      if (state.user) loadMetaAndDocs().catch(() => null);
    }
    checkAppVersion(false);
  }

  // ── Session Bootstrap (Direct Workspace Entry) ──
  async function bootstrapSession() {
    try {
      const res = await fetch("/api/auth/me", { credentials: "same-origin" });
      if (res.status === 401) {
        showLoginOverlay();
        return;
      }
      if (!res.ok) return;
      const user = await res.json();
      applyUserBadges(user);
      await enterWorkspace(state.collection || "spec");
      await checkAppVersion(false);
    } catch (_e) {
      // keep state offline
    }
  }

  // ── Event Binding & Keyboard Navigation ──
  function switchSideTab(tabName) {
    document.querySelectorAll(".side-tab").forEach((btn) => {
      const on = btn.dataset.tab === tabName;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-selected", String(on));
    });
    $("tabResults").classList.toggle("hidden", tabName !== "results");
    $("tabToc").classList.toggle("hidden", tabName !== "toc");
    $("tabThumbs").classList.toggle("hidden", tabName !== "thumbs");
    $("tabFavs").classList.toggle("hidden", tabName !== "favs");
    if (tabName === "favs") loadFavorites();
    if (tabName === "thumbs") renderThumbsStrip();
  }

  function switchInspTab(tabName) {
    document.querySelectorAll(".insp-tab").forEach((btn) => {
      const on = btn.dataset.insp === tabName;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-selected", String(on));
    });
    $("inspTextPane").classList.toggle("hidden", tabName !== "text");
    $("inspHitsPane").classList.toggle("hidden", tabName !== "hits");
    $("inspPinsPane").classList.toggle("hidden", tabName !== "pins");
  }

  // ── Spec Revision Diff Workspace (구버전 vs 최신버전) ──
  function renderInlineSegments(segments) {
    if (!Array.isArray(segments) || !segments.length) return "";
    return segments.map((seg) => {
      const txt = escapeHtml(seg.text || "");
      if (seg.op === "delete") return `<del class="diff-del">${txt}</del>`;
      if (seg.op === "insert") return `<ins class="diff-ins">${txt}</ins>`;
      return txt;
    }).join("");
  }

  function applyDiffMode(mode) {
    const valid = ["list", "split", "sheets"].includes(mode) ? mode : "list";
    state.diff.mode = valid;
    const content = $("diffContent");
    content.classList.remove("mode-list", "mode-split", "mode-sheets");
    content.classList.add(`mode-${valid}`);
    $("diffComparePane").classList.toggle("hidden", valid === "list");

    document.querySelectorAll("#diffModeSegment .seg-btn").forEach((btn) => {
      const on = btn.dataset.diffMode === valid;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-pressed", String(on));
    });

    if (valid !== "list") {
      renderDiffSheets();
    }
  }

  async function loadDiffSummary(preserveCode = false) {
    const listEl = $("diffDocList");
    listEl.innerHTML = `<div class="diff-empty-box">설비제어 시방서 개정 내역을 분석 중입니다…</div>`;
    try {
      const params = new URLSearchParams({
        include_toc: state.diff.includeToc ? "true" : "false"
      });
      const res = await apiFetch(`/api/diff/summary?${params.toString()}`);
      if (!res.ok) throw new Error("DIFF_SUMMARY_FAIL");
      const data = await res.json();
      state.diff.summary = data;

      if (!data.ready) {
        $("diffGlobalSummary").textContent = "비교 데이터 준비 중";
        listEl.innerHTML = `<div class="diff-empty-box">구버전(spec_prev) 또는 최신버전(spec) 인덱스가 아직 동기화되지 않았습니다.</div>`;
        $("diffItemsList").innerHTML = `<div class="diff-empty-box">비교할 시방서 데이터가 준비되면 자동으로 표시됩니다.</div>`;
        return;
      }

      const t = data.totals || {};
      $("diffGlobalSummary").textContent = `변경 ${t.changed_docs || 0}/${t.docs || 0}권`;
      $("metaBadge").textContent = `개정비교 +${t.added || 0} / -${t.deleted || 0} / ~${t.modified || 0}`;

      renderDiffDocList();

      const docs = data.docs || [];
      let nextCode = preserveCode && state.diff.selectedCode ? state.diff.selectedCode : "";
      if (!nextCode || !docs.some((d) => d.spec_code === nextCode)) {
        const firstChanged = docs.find((d) => d.status !== "unchanged") || docs[0];
        nextCode = firstChanged ? firstChanged.spec_code : "";
      }
      if (nextCode) {
        await selectDiffDoc(nextCode);
      }
    } catch (_err) {
      $("diffGlobalSummary").textContent = "오류";
      listEl.innerHTML = `<div class="diff-empty-box">개정 비교 요약을 불러오지 못했습니다.</div>`;
    }
  }

  function renderDiffDocList() {
    const listEl = $("diffDocList");
    listEl.innerHTML = "";
    const docs = state.diff.summary?.docs || [];
    if (!docs.length) {
      listEl.innerHTML = `<div class="diff-empty-box">비교 대상 시방서가 없습니다.</div>`;
      return;
    }

    const frag = document.createDocumentFragment();
    for (const d of docs) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `diff-doc-card${d.spec_code === state.diff.selectedCode ? " active" : ""}`;
      btn.dataset.code = d.spec_code;

      const deltaStr = d.page_delta > 0 ? `+${d.page_delta}p` : d.page_delta < 0 ? `${d.page_delta}p` : "동일";
      const pillsHtml = d.status === "unchanged"
        ? `<span class="diff-pill diff-pill-same">변경 없음</span>`
        : [
            d.added ? `<span class="diff-pill diff-pill-add">+추가 ${d.added}</span>` : "",
            d.deleted ? `<span class="diff-pill diff-pill-del">-삭제 ${d.deleted}</span>` : "",
            d.modified ? `<span class="diff-pill diff-pill-mod">~변경 ${d.modified}</span>` : ""
          ].filter(Boolean).join("");

      btn.innerHTML = `
        <div class="diff-doc-card-top">
          <span class="diff-doc-code">${escapeHtml(d.spec_code)}</span>
          <span class="diff-doc-pages">${d.old_pages}p → ${d.new_pages}p (${deltaStr})</span>
        </div>
        <div class="diff-doc-name" title="${escapeHtml(d.title)}">${escapeHtml(d.title)}</div>
        <div class="diff-doc-rev">${escapeHtml(d.old_rev_date)} → ${escapeHtml(d.new_rev_date)}</div>
        <div class="diff-count-pills">${pillsHtml}</div>
      `;
      btn.addEventListener("click", () => selectDiffDoc(d.spec_code));
      frag.appendChild(btn);
    }
    listEl.appendChild(frag);
  }

  async function selectDiffDoc(specCode) {
    state.diff.selectedCode = specCode;
    state.diff.selectedItemId = null;
    renderDiffDocList();

    const params = new URLSearchParams({
      include_toc: state.diff.includeToc ? "true" : "false",
      include_history: state.diff.includeHistory ? "true" : "false"
    });
    if (state.diff.kind) params.set("kind", state.diff.kind);
    if (state.diff.q) params.set("q", state.diff.q);

    $("diffItemsList").innerHTML = `<div class="diff-empty-box">${escapeHtml(specCode)} 변경 내역을 불러오는 중…</div>`;
    try {
      const res = await apiFetch(`/api/diff/doc/${encodeURIComponent(specCode)}?${params.toString()}`);
      if (!res.ok) throw new Error("DIFF_DOC_FAIL");
      const data = await res.json();
      state.diff.docDetail = data;

      state.diff.oldDocId = data.old_doc_id || specCode;
      state.diff.newDocId = data.new_doc_id || specCode;
      state.diff.oldTotal = data.old_pages || 0;
      state.diff.newTotal = data.new_pages || 0;

      const c = data.counts || { added: 0, deleted: 0, modified: 0, total: 0 };
      $("diffDocHeading").textContent = `${data.spec_code} · ${data.title}`;
      const deltaStr = data.page_delta > 0 ? `+${data.page_delta}p` : data.page_delta < 0 ? `${data.page_delta}p` : "페이지 동일";
      $("diffDocMeta").textContent = `개정일 ${data.old_rev_date} → ${data.new_rev_date} · ${data.old_pages}p → ${data.new_pages}p (${deltaStr})`;

      $("diffCntAll").textContent = String(c.total || 0);
      $("diffCntAdd").textContent = String(c.added || 0);
      $("diffCntDel").textContent = String(c.deleted || 0);
      $("diffCntMod").textContent = String(c.modified || 0);

      renderDiffItems();

      const firstItem = (data.items || [])[0];
      state.diff.oldPageNo = firstItem?.old_page_no || 1;
      state.diff.newPageNo = firstItem?.new_page_no || 1;
      if (state.diff.mode !== "list") {
        renderDiffSheets();
      }
    } catch (_err) {
      $("diffItemsList").innerHTML = `<div class="diff-empty-box">문서 비교 데이터를 불러오지 못했습니다.</div>`;
    }
  }

  function renderDiffItems() {
    const listEl = $("diffItemsList");
    listEl.innerHTML = "";
    const detail = state.diff.docDetail;
    const items = detail?.items || [];

    if (!items.length) {
      const msg = detail?.status === "unchanged"
        ? "이전 버전과 최신 버전의 본문 내용이 동일합니다. (변경 없음)"
        : "현재 필터 조건에 해당하는 변경 항목이 없습니다.";
      listEl.innerHTML = `<div class="diff-empty-box">${escapeHtml(msg)}</div>`;
      return;
    }

    const kindLabels = { added: "+ 추가", deleted: "− 삭제", modified: "~ 변경" };
    const frag = document.createDocumentFragment();

    for (const it of items) {
      const card = document.createElement("article");
      card.className = `diff-card kind-${it.kind}${state.diff.selectedItemId === it.id ? " selected" : ""}`;
      card.dataset.diffId = it.id;

      const secText = [it.section_no, it.section_title].filter(Boolean).join(" ") || "본문";
      const pageBadge = `구 p.${it.old_page_no || "-"} ↔ 신 p.${it.new_page_no || "-"}`;

      let bodyHtml = "";
      if (it.kind === "added") {
        bodyHtml = `<div class="diff-row-box is-new"><span class="diff-row-tag">신규</span>${renderInlineSegments(it.inline_new)}</div>`;
      } else if (it.kind === "deleted") {
        bodyHtml = `<div class="diff-row-box is-old"><span class="diff-row-tag">삭제</span>${renderInlineSegments(it.inline_old)}</div>`;
      } else {
        bodyHtml = `
          <div class="diff-row-box is-old"><span class="diff-row-tag">이전</span>${renderInlineSegments(it.inline_old)}</div>
          <div class="diff-row-box is-new"><span class="diff-row-tag">최신</span>${renderInlineSegments(it.inline_new)}</div>
        `;
      }

      const ctxHtml = it.context_before
        ? `<div class="diff-context-line" title="${escapeHtml(it.context_before)}">문맥: ${escapeHtml(it.context_before)}</div>`
        : "";

      card.innerHTML = `
        <div class="diff-card-head">
          <div class="diff-card-title-group">
            <span class="diff-kind-badge kind-${it.kind}">${kindLabels[it.kind] || it.kind}</span>
            <span class="diff-sec-label">${escapeHtml(secText)}</span>
            ${it.is_history ? `<span class="diff-hist-tag">개정이력</span>` : ""}
          </div>
          <div class="diff-card-actions">
            <button type="button" class="tb-btn btn-sm btn-diff-compare" title="구버전과 최신버전 원본 장표 좌우 비교">${escapeHtml(pageBadge)} 장표 비교</button>
            ${it.new_page_id ? `<button type="button" class="tb-btn btn-sm btn-diff-open-new" title="최신 설비제어 뷰어에서 해당 페이지 열기">최신 열기</button>` : ""}
          </div>
        </div>
        ${ctxHtml}
        <div class="diff-block-list">${bodyHtml}</div>
      `;

      card.querySelector(".btn-diff-compare").addEventListener("click", () => {
        state.diff.selectedItemId = it.id;
        state.diff.oldPageNo = it.old_page_no || 1;
        state.diff.newPageNo = it.new_page_no || 1;
        document.querySelectorAll(".diff-card.selected").forEach((el) => el.classList.remove("selected"));
        card.classList.add("selected");
        if (state.diff.mode === "list") {
          applyDiffMode("split");
        } else {
          renderDiffSheets();
        }
      });

      const openNewBtn = card.querySelector(".btn-diff-open-new");
      if (openNewBtn && it.new_page_id) {
        openNewBtn.addEventListener("click", async () => {
          await enterWorkspace("spec");
          await openPageDetail(it.new_page_id, "spec");
        });
      }

      frag.appendChild(card);
    }
    listEl.appendChild(frag);
  }

  function _padPageNo(n) {
    return String(Math.max(1, Number(n) || 1)).padStart(3, "0");
  }

  function renderDiffSheets() {
    const d = state.diff;
    if (!d.selectedCode) return;

    const oldNo = Math.max(1, Math.min(d.oldTotal || 1, d.oldPageNo || 1));
    const newNo = Math.max(1, Math.min(d.newTotal || 1, d.newPageNo || 1));
    d.oldPageNo = oldNo;
    d.newPageNo = newNo;

    const oldPid = d.oldDocId ? `${d.oldDocId}_p${_padPageNo(oldNo)}` : "";
    const newPid = d.newDocId ? `${d.newDocId}_p${_padPageNo(newNo)}` : "";

    $("diffCompareTitle").textContent = `${d.selectedCode} 원본 장표 비교 — 이전 p.${oldNo} ↔ 최신 p.${newNo}`;
    $("diffZoomLabel").textContent = `${d.zoom}%`;
    $("diffOldPageLabel").textContent = d.oldTotal ? `p.${oldNo} / ${d.oldTotal}` : "없음";
    $("diffNewPageLabel").textContent = d.newTotal ? `p.${newNo} / ${d.newTotal}` : "없음";
    $("btnDiffOldPrev").disabled = oldNo <= 1;
    $("btnDiffOldNext").disabled = oldNo >= d.oldTotal;
    $("btnDiffNewPrev").disabled = newNo <= 1;
    $("btnDiffNewNext").disabled = newNo >= d.newTotal;

    const renderCanvas = (el, pid, col, total, pdfLinkEl) => {
      el.innerHTML = "";
      if (!pid || !total) {
        el.innerHTML = `<div class="diff-empty-box">해당 버전 장표가 없습니다.</div>`;
        pdfLinkEl.classList.add("hidden");
        return;
      }
      const img = document.createElement("img");
      img.alt = `${col === "spec_prev" ? "이전 버전" : "최신 버전"} ${pid}`;
      img.src = `/api/pages/${encodeURIComponent(pid)}/preview.webp?collection=${encodeURIComponent(col)}`;
      img.style.width = `${d.zoom}%`;
      img.style.maxWidth = d.zoom > 100 ? "none" : "100%";
      el.appendChild(img);
      pdfLinkEl.href = `/api/pages/${encodeURIComponent(pid)}/pdf?collection=${encodeURIComponent(col)}`;
      pdfLinkEl.classList.remove("hidden");
    };

    renderCanvas($("diffOldCanvas"), oldPid, "spec_prev", d.oldTotal, $("btnDiffOldPdf"));
    renderCanvas($("diffNewCanvas"), newPid, "spec", d.newTotal, $("btnDiffNewPdf"));
  }

  function bindEvents() {
    // Collection Switch (설비제어 | 전기 | KEC | 통합 | 개정비교)
    document.querySelectorAll("#collectionSegment .seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => enterWorkspace(btn.dataset.col));
    });

    // Diff Workspace Controls
    document.querySelectorAll("#diffKindSegment .seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.diff.kind = btn.dataset.diffKind || "";
        document.querySelectorAll("#diffKindSegment .seg-btn").forEach((b) => {
          const on = b === btn;
          b.classList.toggle("active", on);
          b.setAttribute("aria-selected", String(on));
          b.toggleAttribute("focusgroupstart", on);
        });
        if (state.diff.selectedCode) selectDiffDoc(state.diff.selectedCode);
      });
    });
    document.querySelectorAll("#diffModeSegment .seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => applyDiffMode(btn.dataset.diffMode));
    });
    $("diffSearchInput").addEventListener("input", (e) => {
      clearTimeout(state.diff.searchTimer);
      state.diff.q = e.target.value.trim();
      state.diff.searchTimer = setTimeout(() => {
        if (state.diff.selectedCode) selectDiffDoc(state.diff.selectedCode);
      }, 180);
    });
    $("diffChkToc").addEventListener("change", (e) => {
      state.diff.includeToc = e.target.checked;
      loadDiffSummary(true);
    });
    $("diffChkHistory").addEventListener("change", (e) => {
      state.diff.includeHistory = e.target.checked;
      if (state.diff.selectedCode) selectDiffDoc(state.diff.selectedCode);
    });
    $("btnDiffOldPrev").addEventListener("click", () => { state.diff.oldPageNo--; renderDiffSheets(); });
    $("btnDiffOldNext").addEventListener("click", () => { state.diff.oldPageNo++; renderDiffSheets(); });
    $("btnDiffNewPrev").addEventListener("click", () => { state.diff.newPageNo--; renderDiffSheets(); });
    $("btnDiffNewNext").addEventListener("click", () => { state.diff.newPageNo++; renderDiffSheets(); });
    $("btnDiffZoomIn").addEventListener("click", () => {
      state.diff.zoom = Math.min(240, state.diff.zoom + 20);
      renderDiffSheets();
    });
    $("btnDiffZoomOut").addEventListener("click", () => {
      state.diff.zoom = Math.max(60, state.diff.zoom - 20);
      renderDiffSheets();
    });
    $("btnDiffCloseCompare").addEventListener("click", () => applyDiffMode("list"));

    // Layout Presets (1~5)
    document.querySelectorAll("#layoutPresets .seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => applyPreset(btn.dataset.preset));
    });

    // Reader Modes (연속 | 2면 | 단면)
    document.querySelectorAll("#readerModeSegment .seg-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.readerMode = btn.dataset.reader;
        state.viewSurface = "reader";
        state.preset = state.readerMode === "spread" ? "spread" : (state.inspectorOpen ? "analyze" : "explore");
        applyLayoutState();
      });
    });

    // Sidebar / Inspector / Topbar / Fullscreen Toggles
    $("btnToggleSidebar").addEventListener("click", () => {
      if (isMobileViewport()) {
        toggleMobileDrawer();
      } else {
        state.sidebarOpen = !state.sidebarOpen;
        applyLayoutState();
      }
    });
    $("btnMobileDrawer").addEventListener("click", () => toggleMobileDrawer(true));
    $("drawerBackdrop").addEventListener("click", () => toggleMobileDrawer(false));

    $("btnToggleInspector").addEventListener("click", () => {
      state.inspectorOpen = !state.inspectorOpen;
      applyLayoutState();
    });
    $("btnCloseText").addEventListener("click", () => {
      state.inspectorOpen = false;
      applyLayoutState();
    });

    $("btnToggleTopbar").addEventListener("click", () => {
      state.topbarCollapsed = !state.topbarCollapsed;
      updateTopbarState();
    });
    $("btnQuickExpand").addEventListener("click", () => {
      state.topbarCollapsed = false;
      updateTopbarState();
      $("searchInput").focus();
    });

    $("btnFullscreen").addEventListener("click", () => toggleFullscreen());
    $("btnExitFullscreen").addEventListener("click", () => toggleFullscreen(false));
    document.addEventListener("fullscreenchange", () => {
      if (!document.fullscreenElement && state.isFullscreen) toggleFullscreen(false);
    });

    $("btnTheme").addEventListener("click", toggleTheme);

    // More Menu Items
    const closeMoreMenu = () => {
      const pop = $("moreMenuPopover");
      if (pop && pop.matches(":popover-open") && typeof pop.hidePopover === "function") pop.hidePopover();
    };
    $("btnBackToHub").addEventListener("click", () => { closeMoreMenu(); showCollectionHub(); });
    $("btnShowWhatsNew").addEventListener("click", () => { closeMoreMenu(); checkAppVersion(true); });
    $("btnInstallPwa").addEventListener("click", () => { closeMoreMenu(); openDialog("pwaDialog"); });
    $("btnAdminMenu").addEventListener("click", () => {
      closeMoreMenu();
      openDialog("adminDialog");
      loadSyncStatus();
    });
    $("btnLogout").addEventListener("click", async () => {
      closeMoreMenu();
      await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" }).catch(() => null);
      showLoginOverlay();
    });

    // Hub buttons
    $("btnSelectSpec").addEventListener("click", () => enterWorkspace("spec"));
    $("btnSelectElec")?.addEventListener("click", () => enterWorkspace("elec"));
    $("btnSelectKec").addEventListener("click", () => enterWorkspace("kec"));
    $("btnSelectAll").addEventListener("click", () => enterWorkspace("all"));
    $("btnSelectDiff")?.addEventListener("click", () => enterWorkspace("diff"));
    $("btnHubTheme").addEventListener("click", toggleTheme);
    $("btnHubAdmin").addEventListener("click", () => { openDialog("adminDialog"); loadSyncStatus(); });
    $("btnHubLogout").addEventListener("click", async () => {
      await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" }).catch(() => null);
      showLoginOverlay();
    });

    // Login
    $("loginForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      $("loginError").classList.add("hidden");
      try {
        const res = await fetch("/api/auth/login", {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            username: $("loginUser").value.trim(),
            password: $("loginPass").value
          })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          $("loginError").textContent = data.detail || "로그인에 실패했습니다.";
          $("loginError").classList.remove("hidden");
          return;
        }
        $("loginPass").value = "";
        applyUserBadges(data);
        await enterWorkspace(state.collection || "spec");
        await checkAppVersion(false);
      } catch (_err) {
        $("loginError").textContent = "서버와 연결할 수 없습니다.";
        $("loginError").classList.remove("hidden");
      }
    });

    // Search & Filters
    $("searchForm").addEventListener("submit", (e) => {
      e.preventDefault();
      runSearch(1, { autoSelectFirst: true });
    });
    $("searchInput").addEventListener("input", updateSearchClearBtn);
    $("btnClearSearch").addEventListener("click", () => {
      $("searchInput").value = "";
      updateSearchClearBtn();
      runSearch(1, { autoSelectFirst: true });
    });
    $("btnResetAllFilters").addEventListener("click", () => {
      $("searchInput").value = "";
      state.scope = "page";
      state.pageType = "";
      state.bodyOnly = false;
      state.favOnly = false;
      state.selectedDocIds.clear();
      $("scopeSelect").value = "page";
      $("pageTypeSelect").value = "";
      $("btnBodyOnly").setAttribute("aria-pressed", "false");
      $("btnFavOnly").setAttribute("aria-pressed", "false");
      renderDocChips();
      updateSearchClearBtn();
      runSearch(1, { autoSelectFirst: true });
    });
    $("scopeSelect").addEventListener("change", () => runSearch(1, { autoSelectFirst: true }));
    $("pageTypeSelect").addEventListener("change", () => runSearch(1, { autoSelectFirst: true }));
    $("btnBodyOnly").addEventListener("click", () => {
      state.bodyOnly = !state.bodyOnly;
      $("btnBodyOnly").setAttribute("aria-pressed", String(state.bodyOnly));
      runSearch(1, { autoSelectFirst: true });
    });
    $("btnFavOnly").addEventListener("click", () => {
      state.favOnly = !state.favOnly;
      $("btnFavOnly").setAttribute("aria-pressed", String(state.favOnly));
      runSearch(1, { autoSelectFirst: true });
    });
    document.querySelectorAll(".btn-chip-add").forEach((btn) => {
      btn.addEventListener("click", () => appendKeywordOp(btn.dataset.op));
    });
    $("kwQuickInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        appendKeywordOp("and");
      }
    });

    // Spotlight
    $("btnOpenSpotlight").addEventListener("click", openSpotlight);
    $("spotlightInput").addEventListener("input", (e) => {
      clearTimeout(state.spotlightTimer);
      const q = e.target.value.trim();
      state.spotlightTimer = setTimeout(() => refreshSpotlightToc(q), 140);
    });
    $("spotlightInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        $("searchInput").value = $("spotlightInput").value.trim();
        updateSearchClearBtn();
        closeDialog("spotlightDialog");
        runSearch(1, { autoSelectFirst: true });
      }
    });

    // TOC Filter Input
    $("tocFilterInput").addEventListener("input", (e) => {
      clearTimeout(state.tocFilterTimer);
      const q = e.target.value.trim();
      state.tocFilterTimer = setTimeout(() => loadTocData(q), 160);
    });

    // Quick Look Controls
    $("btnQlPrev").addEventListener("click", () => openQuickLook(state.qlIndex - 1));
    $("btnQlNext").addEventListener("click", () => openQuickLook(state.qlIndex + 1));
    $("btnQlOpen").addEventListener("click", () => {
      const item = state.items[state.qlIndex];
      closeDialog("quickLookDialog");
      if (!item) return;
      state.viewSurface = "reader";
      applyLayoutState();
      openPageDetail(item.page_id, item.collection || (state.collection === "kec" ? "kec" : "spec"));
    });

    // Pagers & Tabs
    $("btnGridPrev").addEventListener("click", () => runSearch(state.page - 1, { autoSelectFirst: false }));
    $("btnSidePrev").addEventListener("click", () => runSearch(state.page - 1, { autoSelectFirst: true }));
    $("btnGridNext").addEventListener("click", () => runSearch(state.page + 1, { autoSelectFirst: false }));
    $("btnSideNext").addEventListener("click", () => runSearch(state.page + 1, { autoSelectFirst: true }));
    document.querySelectorAll(".side-tab").forEach((btn) => {
      btn.addEventListener("click", () => switchSideTab(btn.dataset.tab));
    });
    document.querySelectorAll(".insp-tab").forEach((btn) => {
      btn.addEventListener("click", () => switchInspTab(btn.dataset.insp));
    });

    // Stage Navigation, Zoom, Highlight, Pin, Favorite
    $("btnPrevPage").addEventListener("click", () => {
      if (state.activePage?.siblings?.prev_page_id) {
        openPageDetail(state.activePage.siblings.prev_page_id, state.activeCollection);
      }
    });
    $("btnNextPage").addEventListener("click", () => {
      if (state.activePage?.siblings?.next_page_id) {
        openPageDetail(state.activePage.siblings.next_page_id, state.activeCollection);
      }
    });

    $("btnZoomFit").addEventListener("click", () => {
      state.zoomMode = "fit";
      state.zoom = 1;
      updateSheetWidths();
    });
    $("btnZoomFit").addEventListener("dblclick", () => setManualZoom(1.0));
    $("btnZoomIn").addEventListener("click", () => setManualZoom((state.zoomMode === "fit" ? 1 : state.zoom) * 1.18));
    $("btnZoomOut").addEventListener("click", () => setManualZoom((state.zoomMode === "fit" ? 1 : state.zoom) * 0.85));

    $("btnToggleBoxes").addEventListener("click", () => {
      state.showBoxes = !state.showBoxes;
      $("btnToggleBoxes").setAttribute("aria-pressed", String(state.showBoxes));
      renderHighlightBoxes();
    });
    $("btnNextBox").addEventListener("click", () => focusHighlightBox(state.boxCursor + 1));

    // Bidirectional Clean Text click -> Jump to matching BBox on paper
    $("cleanTextBody").addEventListener("click", (e) => {
      const mark = e.target.closest("mark.kw-jump");
      if (!mark || !state.activePage) return;
      const term = (mark.dataset.term || mark.textContent || "").trim().toLowerCase();
      const boxes = state.activePage.highlight_boxes || [];
      const foundIdx = boxes.findIndex((b) =>
        (b.term || "").toLowerCase() === term || (b.text || "").toLowerCase().includes(term)
      );
      if (foundIdx >= 0) {
        focusHighlightBox(foundIdx);
      } else if (boxes.length > 0) {
        focusHighlightBox(0);
      }
    });

    $("btnCopyText").addEventListener("click", async () => {
      const txt = state.activePage?.clean_text || "";
      if (!txt) return;
      try {
        await navigator.clipboard.writeText(txt);
        showToast("정제 원문을 클립보드에 복사했습니다.");
      } catch (_e) {
        showToast("클립보드 복사 권한을 확인하세요.");
      }
    });

    $("btnFavToggle").addEventListener("click", toggleFavorite);

    $("btnPinMode").addEventListener("click", () => {
      state.pinMode = !state.pinMode;
      $("btnPinMode").setAttribute("aria-pressed", String(state.pinMode));
      $("readerViewport").classList.toggle("pin-cursor", state.pinMode);
      if (state.pinMode) showToast("문서 위 원하는 지점을 클릭해 핀 메모를 등록하세요.");
    });

    $("pinForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      if (!state.activePage || !state.pendingPinCoord) return;
      const note = $("pinNoteInput").value.trim();
      if (!note) return;
      const res = await apiFetch(`/api/pages/${encodeURIComponent(state.activePage.page_id)}/pins?collection=${encodeURIComponent(state.activeCollection)}`, {
        method: "POST",
        body: JSON.stringify({ x: state.pendingPinCoord.x, y: state.pendingPinCoord.y, note })
      });
      if (res.ok) {
        closeDialog("pinDialog");
        state.pinMode = false;
        $("btnPinMode").setAttribute("aria-pressed", "false");
        $("readerViewport").classList.remove("pin-cursor");
        showToast("핀 메모를 저장했습니다.");
        openPageDetail(state.activePage.page_id, state.activeCollection, { preserveScroll: true });
      }
    });

    // Banner Refresh & WhatsNew Dismiss
    $("btnBannerRefresh").addEventListener("click", () => {
      loadMetaAndDocs().then(() => runSearch(1, { autoSelectFirst: true }));
    });
    $("btnDismissWhatsNew").addEventListener("click", () => {
      if (state.versionData?.version) {
        safeStorageSet("dismissed_update_version", state.versionData.version);
      }
      closeDialog("modalWhatsNew");
    });

    // Admin Center
    document.querySelectorAll(".admin-tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        const target = btn.dataset.adminTab;
        document.querySelectorAll(".admin-tab").forEach((b) => b.classList.toggle("active", b === btn));
        $("adminSyncPane").classList.toggle("hidden", target !== "sync");
        $("adminUsersPane").classList.toggle("hidden", target !== "users");
        $("adminAuditPane").classList.toggle("hidden", target !== "audit");
        if (target === "sync") loadSyncStatus();
        if (target === "users") loadAdminUsers();
        if (target === "audit") loadAuditLogs();
      });
    });
    $("btnRefreshSync").addEventListener("click", loadSyncStatus);
    $("btnTriggerSync").addEventListener("click", async () => {
      const res = await apiFetch("/api/admin/sync/trigger", { method: "POST" });
      const data = await res.json().catch(() => ({}));
      showToast(data.status === "already_running" ? "동기화가 이미 실행 중입니다." : "Google Drive 동기화를 시작했습니다.");
      loadSyncStatus();
    });
    $("btnTestAlert").addEventListener("click", async () => {
      const res = await apiFetch("/api/admin/sync/test-alert", { method: "POST" });
      showToast(res.ok ? "n8n 테스트 웹훅을 발송했습니다." : "n8n 알림 발송 실패 또는 미설정");
    });
    $("createUserForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const res = await apiFetch("/api/admin/users", {
        method: "POST",
        body: JSON.stringify({
          username: $("newUsername").value.trim(),
          password: $("newPassword").value,
          role: $("newUserRole").value
        })
      });
      if (res.ok) {
        $("newUsername").value = "";
        $("newPassword").value = "";
        showToast("사용자를 추가했습니다.");
        loadAdminUsers();
      } else {
        const d = await res.json().catch(() => ({}));
        showToast(d.detail || "사용자 추가 실패");
      }
    });
    $("auditActionFilter").addEventListener("change", loadAuditLogs);
    $("btnRefreshAudit").addEventListener("click", loadAuditLogs);

    // Global macOS Keyboard Shortcuts
    document.addEventListener("keydown", (e) => {
      if (!state.user) return;
      const tag = (e.target?.tagName || "").toUpperCase();
      const isInput = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || e.target?.isContentEditable;

      // ⌘K / Ctrl+K Spotlight
      if ((e.metaKey || e.ctrlKey) && (e.key === "k" || e.key === "K")) {
        e.preventDefault();
        openSpotlight();
        return;
      }

      if (e.key === "Escape") {
        if (state.isFullscreen) toggleFullscreen(false);
        return;
      }

      if ($("quickLookDialog").open) {
        if (e.key === "ArrowLeft") { e.preventDefault(); openQuickLook(state.qlIndex - 1); }
        else if (e.key === "ArrowRight") { e.preventDefault(); openQuickLook(state.qlIndex + 1); }
        else if (e.key === " ") { e.preventDefault(); closeDialog("quickLookDialog"); }
        return;
      }

      if (isInput) return;

      if (e.key === "/") {
        e.preventDefault();
        openSpotlight();
      } else if (e.key === " " && !e.metaKey && !e.ctrlKey) {
        if (document.activeElement?.closest(".side-list, .page-grid")) {
          e.preventDefault();
          openQuickLook(state.selectedResultIdx >= 0 ? state.selectedResultIdx : 0);
        } else {
          state.spaceDown = true;
          $("readerViewport").classList.add("space-pan");
        }
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (state.items.length > 0 && document.activeElement !== $("readerViewport")) {
          e.preventDefault();
          const delta = e.key === "ArrowDown" ? 1 : -1;
          const nextIdx = Math.max(0, Math.min(state.items.length - 1, (state.selectedResultIdx < 0 ? 0 : state.selectedResultIdx + delta)));
          state.selectedResultIdx = nextIdx;
          const item = state.items[nextIdx];
          clearTimeout(state.resultPreviewTimer);
          state.resultPreviewTimer = setTimeout(() => {
            openPageDetail(item.page_id, item.collection || (state.collection === "kec" ? "kec" : "spec"));
          }, 120);
        }
      } else if (e.key === "ArrowLeft" && state.activePage?.siblings?.prev_page_id) {
        e.preventDefault();
        openPageDetail(state.activePage.siblings.prev_page_id, state.activeCollection);
      } else if (e.key === "ArrowRight" && state.activePage?.siblings?.next_page_id) {
        e.preventDefault();
        openPageDetail(state.activePage.siblings.next_page_id, state.activeCollection);
      } else if (e.key === "Enter" && state.activePage?.highlight_boxes?.length) {
        e.preventDefault();
        focusHighlightBox(state.boxCursor + (e.shiftKey ? -1 : 1));
      } else if (e.key === "[") {
        e.preventDefault();
        state.sidebarOpen = !state.sidebarOpen;
        applyLayoutState();
      } else if (e.key === "]") {
        e.preventDefault();
        state.inspectorOpen = !state.inspectorOpen;
        applyLayoutState();
      } else if ((e.altKey && (e.key === "h" || e.key === "H"))) {
        e.preventDefault();
        state.topbarCollapsed = !state.topbarCollapsed;
        updateTopbarState();
      } else if ((e.altKey && (e.key === "f" || e.key === "F"))) {
        e.preventDefault();
        toggleFullscreen();
      } else if (!e.metaKey && !e.ctrlKey && !e.altKey && ["1", "2", "3", "4", "5"].includes(e.key)) {
        e.preventDefault();
        const map = { "1": "explore", "2": "read", "3": "analyze", "4": "spread", "5": "grid" };
        applyPreset(map[e.key]);
      }
    });

    document.addEventListener("keyup", (e) => {
      if (e.key === " ") {
        state.spaceDown = false;
        $("readerViewport").classList.remove("space-pan", "panning");
      }
    });

    // Mobile Lifecycle + BFCache + Online Sync (Rule 5 & 9)
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") checkLifecycleAndDate();
    });
    window.addEventListener("pageshow", checkLifecycleAndDate);
    window.addEventListener("focus", checkLifecycleAndDate);
    window.addEventListener("online", () => {
      if (state.user) loadMetaAndDocs().catch(() => null);
      else bootstrapSession();
    });
    setInterval(checkLifecycleAndDate, 120_000);
  }

  // ── Init ──
  initTheme();
  setupDialogsAndPopovers();
  setupPWA();
  setupPaneResizers();
  setupReaderGestures();
  bindEvents();
  updateTopbarState();
  bootstrapSession();
})();
