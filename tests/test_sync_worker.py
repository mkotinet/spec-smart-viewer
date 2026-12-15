"""TDD 테스트: sync_worker 다중 컬렉션(spec + kec) 자동 동기화 및 격리 검증."""
from __future__ import annotations

import importlib
from pathlib import Path


def _reload_worker(monkeypatch, tmp_path: Path, extra_env: dict[str, str] | None = None):
    data_dir = tmp_path / "data"
    state_dir = tmp_path / "worker_state"
    env = {
        "DATA_DIR": str(data_dir),
        "WORKER_STATE_DIR": str(state_dir),
        "GDRIVE_REMOTE_PATH": "gdrive_personal:TEMP_PJT/NRDK2/시방서",
        "GDRIVE_ROOT_FOLDER_ID": "spec_folder_id",
        "PROJECT_NAME": "NRD-K2 제어(설비) 시방서",
        "ENABLE_OCR": "true",
        "SYNC_TOKEN": "test-token",
        "N8N_WEBHOOK_URL": "",
        "GDRIVE_KEC_REMOTE_PATH": "",
        "GDRIVE_KEC_ROOT_FOLDER_ID": "",
        "KEC_PROJECT_NAME": "한국전기설비규정 (KEC 2026)",
        "KEC_ENABLE_OCR": "false",
        "GDRIVE_ELEC_REMOTE_PATH": "",
        "GDRIVE_ELEC_ROOT_FOLDER_ID": "",
        "ELEC_PROJECT_NAME": "NRD-K2 전기 시방서",
        "ELEC_ENABLE_OCR": "false",
        "GDRIVE_SPEC_PREV_REMOTE_PATH": "",
        "GDRIVE_SPEC_PREV_ROOT_FOLDER_ID": "",
        "SPEC_PREV_PROJECT_NAME": "NRD-K2 제어(설비) 시방서 (이전)",
        "SPEC_PREV_ENABLE_OCR": "false",
    }
    if extra_env:
        env.update(extra_env)
    for k, v in env.items():
        monkeypatch.setenv(k, v)

    import worker.sync_worker as mod
    return importlib.reload(mod)


def test_build_sync_targets_spec_only_when_kec_unset(monkeypatch, tmp_path):
    mod = _reload_worker(monkeypatch, tmp_path)
    targets = mod.build_sync_targets()
    assert [t.collection for t in targets] == ["spec"]
    spec = targets[0]
    assert spec.out_dir == tmp_path / "data"
    assert spec.raw_cache_dir == tmp_path / "worker_state" / "raw_cache"
    assert spec.remote_path == "gdrive_personal:TEMP_PJT/NRDK2/시방서"
    assert spec.root_folder_id == "spec_folder_id"
    assert spec.enable_ocr is True


def test_build_sync_targets_includes_kec_with_isolated_dirs(monkeypatch, tmp_path):
    mod = _reload_worker(
        monkeypatch,
        tmp_path,
        {
            "GDRIVE_KEC_REMOTE_PATH": "gdrive_personal:TEMP_PJT/NRDK2/KEC",
            "GDRIVE_KEC_ROOT_FOLDER_ID": "kec_folder_id",
        },
    )
    targets = mod.build_sync_targets()
    assert [t.collection for t in targets] == ["spec", "kec"]
    kec = targets[1]
    assert kec.out_dir == tmp_path / "data" / "kec"
    assert kec.raw_cache_dir == tmp_path / "worker_state" / "kec_raw_cache"
    assert kec.remote_path == "gdrive_personal:TEMP_PJT/NRDK2/KEC"
    assert kec.root_folder_id == "kec_folder_id"
    assert kec.project_name == "한국전기설비규정 (KEC 2026)"
    assert kec.enable_ocr is False


def test_run_sync_cycle_syncs_spec_and_kec_independently(monkeypatch, tmp_path):
    mod = _reload_worker(
        monkeypatch,
        tmp_path,
        {
            "GDRIVE_KEC_REMOTE_PATH": "gdrive_personal:TEMP_PJT/NRDK2/KEC",
            "GDRIVE_KEC_ROOT_FOLDER_ID": "kec_folder_id",
        },
    )
    conf = tmp_path / "worker_state" / "rclone.conf"
    conf.parent.mkdir(parents=True, exist_ok=True)
    conf.write_text("[gdrive_personal]\ntype = drive\n", encoding="utf-8")

    rclone_calls = []
    indexer_calls = []
    alerts = []

    def fake_rclone(conf_path, started_at, target):
        rclone_calls.append((target.collection, target.remote_path, target.root_folder_id, target.raw_cache_dir))
        return {"rclone_elapsed_sec": 1.2}

    def fake_indexer(target):
        indexer_calls.append((target.collection, target.raw_cache_dir, target.out_dir, target.enable_ocr))
        if target.collection == "spec":
            return {
                "status": "no_changes",
                "added_pdfs": 0,
                "removed_pdfs": 0,
                "added_pages": 0,
                "removed_pages": 0,
                "total_docs": 8,
                "total_pages": 416,
                "ocr_pages": 0,
                "elapsed_sec": 0.4,
            }
        return {
            "status": "updated",
            "added_pdfs": 1,
            "removed_pdfs": 0,
            "added_pages": 1234,
            "removed_pages": 0,
            "total_docs": 1,
            "total_pages": 1234,
            "ocr_pages": 0,
            "elapsed_sec": 45.0,
        }

    def fake_notify(event, payload):
        alerts.append((event, payload))
        return {"sent": True}

    monkeypatch.setattr(mod, "ensure_rclone_config", lambda: conf)
    monkeypatch.setattr(mod, "_run_rclone_sync", fake_rclone)
    monkeypatch.setattr(mod, "_run_indexer_subprocess", fake_indexer)
    monkeypatch.setattr(mod, "notify_n8n", fake_notify)

    res = mod.run_sync_cycle(reason="manual")

    assert [c[0] for c in rclone_calls] == ["spec", "kec"]
    assert rclone_calls[0][3] != rclone_calls[1][3]
    assert [c[0] for c in indexer_calls] == ["spec", "kec"]
    assert indexer_calls[0][2] == tmp_path / "data"
    assert indexer_calls[1][2] == tmp_path / "data" / "kec"
    assert indexer_calls[0][3] is True
    assert indexer_calls[1][3] is False

    assert res["status"] == "updated"
    assert res["total_docs"] == 9
    assert res["total_pages"] == 1650
    assert res["collections"]["spec"]["total_pages"] == 416
    assert res["collections"]["kec"]["total_pages"] == 1234
    assert mod._status["collections"]["kec"]["status"] == "updated"
    assert mod._status["last_error"] is None
    assert len(alerts) == 1
    assert alerts[0][0] == "spec_sync_updated"


def test_run_sync_cycle_isolates_kec_failure_from_spec(monkeypatch, tmp_path):
    mod = _reload_worker(
        monkeypatch,
        tmp_path,
        {
            "GDRIVE_KEC_REMOTE_PATH": "gdrive_personal:TEMP_PJT/NRDK2/KEC",
            "GDRIVE_KEC_ROOT_FOLDER_ID": "kec_folder_id",
        },
    )
    conf = tmp_path / "worker_state" / "rclone.conf"
    conf.parent.mkdir(parents=True, exist_ok=True)
    conf.write_text("[gdrive_personal]\ntype = drive\n", encoding="utf-8")

    def fake_rclone(conf_path, started_at, target):
        if target.collection == "kec":
            raise RuntimeError("kec drive timeout")
        return {"rclone_elapsed_sec": 0.5}

    def fake_indexer(target):
        return {
            "status": "no_changes",
            "added_pdfs": 0,
            "removed_pdfs": 0,
            "added_pages": 0,
            "removed_pages": 0,
            "total_docs": 8,
            "total_pages": 416,
            "ocr_pages": 0,
            "elapsed_sec": 0.3,
        }

    monkeypatch.setattr(mod, "ensure_rclone_config", lambda: conf)
    monkeypatch.setattr(mod, "_run_rclone_sync", fake_rclone)
    monkeypatch.setattr(mod, "_run_indexer_subprocess", fake_indexer)
    monkeypatch.setattr(mod, "notify_n8n", lambda event, payload: {"sent": False})

    res = mod.run_sync_cycle(reason="scheduled")

    assert res["collections"]["spec"]["total_pages"] == 416
    assert res["collections"]["kec"]["status"] == "error"
    assert "kec drive timeout" in res["collections"]["kec"]["error"]
    assert mod._status["last_error"] is not None
    assert "kec" in mod._status["last_error"]


def test_build_sync_targets_includes_elec_and_spec_prev(monkeypatch, tmp_path):
    mod = _reload_worker(
        monkeypatch,
        tmp_path,
        {
            "GDRIVE_ELEC_REMOTE_PATH": "gdrive_personal:TEMP_PJT/NRDK2/전기",
            "GDRIVE_ELEC_ROOT_FOLDER_ID": "elec_folder_id",
            "GDRIVE_KEC_REMOTE_PATH": "gdrive_personal:TEMP_PJT/NRDK2/KEC",
            "GDRIVE_SPEC_PREV_REMOTE_PATH": "gdrive_personal:TEMP_PJT/NRDK2/시방서_이전버전",
            "GDRIVE_SPEC_PREV_ROOT_FOLDER_ID": "prev_folder_id",
        },
    )
    targets = mod.build_sync_targets()
    assert [t.collection for t in targets] == ["spec", "elec", "kec", "spec_prev"]
    by_col = {t.collection: t for t in targets}
    assert by_col["elec"].out_dir == tmp_path / "data" / "elec"
    assert by_col["elec"].raw_cache_dir == tmp_path / "worker_state" / "elec_raw_cache"
    assert by_col["elec"].enable_ocr is False
    assert by_col["spec_prev"].out_dir == tmp_path / "data" / "spec_prev"
    assert by_col["spec_prev"].raw_cache_dir == tmp_path / "worker_state" / "spec_prev_raw_cache"
    assert by_col["spec_prev"].enable_ocr is False
