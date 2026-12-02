#!/usr/bin/env python3
"""
Local LAN distributed work server & CLI for Chaos/Ruin.

Run on your coordinator Mac:
    python3 scripts/lan_farm.py serve --port 8765

Then on each other Mac (run once; auto-updates code, models, and worker agent):
    curl -s http://<HOST_LAN_IP>:8765/join.sh | bash

Modes (switch live with `python3 scripts/lan_farm.py mode <queue|coord|idle>`):
  - queue (default): workers execute submitted jobs (`collect`, `bench_h2h`,
    `bench_baseline`, `audit`, or arbitrary `shell` commands) and return
    all output artifacts to this Mac.
  - coord: workers execute submitted jobs first; when the queue is empty they
    automatically serve `packages/ai/data/worker_config.json` from
    `scripts/distributed-coordinator.sh` and upload batches straight into
    `packages/ai/data/inbox/` or `bench_inbox_*/`.
  - idle: workers stay connected, keep updating code/agent, and wait.

Zero external dependencies — Python 3 standard library only.
"""

from __future__ import annotations

import argparse
import hashlib
import html
import io
import json
import mimetypes
import os
import posixpath
import shutil
import socket
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
WORKER_SCRIPT_PATH = REPO_ROOT / "scripts" / "lan_worker.mjs"
WORKER_PY_SCRIPT_PATH = REPO_ROOT / "scripts" / "lan_worker.py"
DEFAULT_PORT = 8765
DEFAULT_LEASE_SEC = 120.0

BUNDLE_ROOT_FILES = [
    "package.json",
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    "tsconfig.base.json",
]
BUNDLE_PKG_ROOTS = ["packages/engine", "packages/ai", "packages/server", "packages/client"]
BUNDLE_PKG_FILES = ["package.json", "tsconfig.json", "jest.config.js"]
BUNDLE_DIRS = [
    "packages/engine/src",
    "packages/ai/src",
    "packages/ai/native",
    "packages/ai/scripts",
    "packages/server/src",
    "scripts",
]
BUNDLE_SKIP_DIRNAMES = {"node_modules", "dist", ".git", "__pycache__", ".lan-farm", "packages"}
BUNDLE_SKIP_SUFFIXES = {".dylib", ".so", ".o", ".pyc", ".pyo", ".cpuprofile"}
BUNDLE_SKIP_NAMES = {".DS_Store"}

MODEL_TOP_FILES = {
    "model.json",
    "model_xarm.json",
    "model_gormen.json",
    "model_tenzen.json",
    "model_lasha.json",
    "worker_config.json",
    "hof_mix.txt",
}
MODEL_SUBDIRS = ("hof", "ref")


def detect_lan_ip() -> str:
    """Best-effort detection of this Mac's LAN IPv4 address."""
    # Try macOS ipconfig first (reliable on Wi-Fi / Ethernet).
    for iface in ("en0", "en1", "en2", "en3", "en4", "en5"):
        try:
            out = subprocess.check_output(
                ["ipconfig", "getifaddr", iface], stderr=subprocess.DEVNULL, text=True
            ).strip()
            if out and not out.startswith("127."):
                return out
        except Exception:
            pass
    # Fallback: UDP route probe (no packets actually sent).
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            s.connect(("8.8.8.8", 80))
            ip = s.getsockname()[0]
            if ip and not ip.startswith("127."):
                return ip
        finally:
            s.close()
    except Exception:
        pass
    return "127.0.0.1"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(1 << 20)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def safe_resolve(base: Path, rel: str) -> Path | None:
    """Resolve `rel` under `base`, rejecting traversal or absolute paths."""
    if not rel or rel.startswith("/") or "\\" in rel:
        return None
    norm = posixpath.normpath(rel)
    if norm in (".", "..") or norm.startswith("../") or "/../" in norm:
        return None
    target = (base / norm).resolve()
    base_res = base.resolve()
    try:
        target.relative_to(base_res)
    except ValueError:
        return None
    return target


def atomic_write_bytes(dest: Path, data: bytes) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".tmp_", dir=str(dest.parent))
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        os.replace(tmp, dest)
    except Exception:
        try:
            tmp.unlink(missing_ok=True)
        except Exception:
            pass
        raise


def atomic_stream_to_file(rfile: Any, length: int, dest: Path) -> int:
    dest.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".tmp_", dir=str(dest.parent))
    tmp = Path(tmp_name)
    written = 0
    try:
        with os.fdopen(fd, "wb") as f:
            rem = length
            while rem > 0:
                chunk = rfile.read(min(1 << 20, rem))
                if not chunk:
                    break
                f.write(chunk)
                written += len(chunk)
                rem -= len(chunk)
        os.replace(tmp, dest)
        return written
    except Exception:
        try:
            tmp.unlink(missing_ok=True)
        except Exception:
            pass
        raise


class BundleCache:
    """Builds and caches a lightweight tar.gz of the repo source tree."""

    def __init__(self, repo_root: Path, cache_dir: Path) -> None:
        self.repo_root = repo_root
        self.cache_dir = cache_dir
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self.bundle_path = cache_dir / "bundle.tar.gz"
        self._lock = threading.Lock()
        self._sig: tuple[tuple[str, int, int], ...] | None = None
        self._rev: str = ""
        self._size: int = 0

    def _collect_files(self) -> list[tuple[str, Path, int, int]]:
        entries: dict[str, tuple[Path, int, int]] = {}

        def add_file(rel: str, p: Path) -> None:
            if not p.is_file() or p.is_symlink():
                return
            if p.name in BUNDLE_SKIP_NAMES or p.suffix in BUNDLE_SKIP_SUFFIXES:
                return
            st = p.stat()
            entries[rel] = (p, st.st_size, st.st_mtime_ns)

        for rel in BUNDLE_ROOT_FILES:
            add_file(rel, self.repo_root / rel)

        for pkg in BUNDLE_PKG_ROOTS:
            for fname in BUNDLE_PKG_FILES:
                rel = f"{pkg}/{fname}"
                add_file(rel, self.repo_root / rel)

        for drel in BUNDLE_DIRS:
            root = self.repo_root / drel
            if not root.is_dir():
                continue
            for dirpath, dirnames, filenames in os.walk(root):
                # Prune skipped directories in-place.
                dirnames[:] = sorted(
                    d for d in dirnames if d not in BUNDLE_SKIP_DIRNAMES and not d.startswith(".")
                )
                dp = Path(dirpath)
                for fn in sorted(filenames):
                    p = dp / fn
                    rel = p.relative_to(self.repo_root).as_posix()
                    add_file(rel, p)

        return [(rel, p, sz, mt) for rel, (p, sz, mt) in sorted(entries.items())]

    def ensure_fresh(self) -> tuple[str, Path, int]:
        with self._lock:
            files = self._collect_files()
            sig = tuple((rel, sz, mt) for rel, _, sz, mt in files)
            if sig == self._sig and self.bundle_path.is_file() and self._rev:
                return self._rev, self.bundle_path, self._size

            content_hash = hashlib.sha256()
            manifest = [rel for rel, _, _, _ in files]
            fd, tmp_name = tempfile.mkstemp(prefix=".bundle_", suffix=".tar.gz", dir=str(self.cache_dir))
            os.close(fd)
            tmp_path = Path(tmp_name)
            try:
                with tarfile.open(tmp_path, "w:gz", compresslevel=5) as tf:
                    for rel, p, _, _ in files:
                        data = p.read_bytes()
                        content_hash.update(rel.encode("utf-8"))
                        content_hash.update(b"\0")
                        content_hash.update(data)
                        content_hash.update(b"\0")
                        info = tarfile.TarInfo(name=rel)
                        info.size = len(data)
                        st = p.stat()
                        info.mode = st.st_mode & 0o777
                        info.mtime = int(st.st_mtime)
                        tf.addfile(info, io.BytesIO(data))

                    manifest_bytes = json.dumps(
                        {"files": manifest}, indent=2, sort_keys=True
                    ).encode("utf-8")
                    minfo = tarfile.TarInfo(name=".bundle_manifest.json")
                    minfo.size = len(manifest_bytes)
                    minfo.mode = 0o644
                    minfo.mtime = int(time.time())
                    tf.addfile(minfo, io.BytesIO(manifest_bytes))

                os.replace(tmp_path, self.bundle_path)
            except Exception:
                tmp_path.unlink(missing_ok=True)
                raise

            self._sig = sig
            self._rev = content_hash.hexdigest()[:16]
            self._size = self.bundle_path.stat().st_size
            return self._rev, self.bundle_path, self._size


class ModelStore:
    """Serves model weights & worker_config.json with cached SHA-256 hashes."""

    def __init__(self, data_dir: Path) -> None:
        self.data_dir = data_dir
        self._lock = threading.Lock()
        self._cache: dict[str, tuple[int, int, str]] = {}

    def _hash_cached(self, rel: str, path: Path) -> dict[str, Any]:
        st = path.stat()
        prev = self._cache.get(rel)
        if prev and prev[0] == st.st_size and prev[1] == st.st_mtime_ns:
            digest = prev[2]
        else:
            digest = sha256_file(path)
            self._cache[rel] = (st.st_size, st.st_mtime_ns, digest)
        return {"sha256": digest, "size": st.st_size, "mtime": int(st.st_mtime)}

    def manifest(self) -> dict[str, dict[str, Any]]:
        with self._lock:
            out: dict[str, dict[str, Any]] = {}
            if not self.data_dir.is_dir():
                return out
            for name in sorted(MODEL_TOP_FILES):
                p = self.data_dir / name
                if p.is_file():
                    out[name] = self._hash_cached(name, p)
            for sub in MODEL_SUBDIRS:
                d = self.data_dir / sub
                if not d.is_dir():
                    continue
                for p in sorted(d.iterdir()):
                    if p.name.startswith("."):
                        continue
                    if p.is_file():
                        rel = f"{sub}/{p.name}"
                        out[rel] = self._hash_cached(rel, p)
                    elif sub == "hof" and p.is_dir():
                        # HOF models live per-power at hof/<power>/<file>.json
                        for f in sorted(p.iterdir()):
                            if f.is_file() and not f.name.startswith("."):
                                rel = f"{sub}/{p.name}/{f.name}"
                                out[rel] = self._hash_cached(rel, f)
            # Evict removed entries from cache
            for k in list(self._cache.keys()):
                if k not in out:
                    del self._cache[k]
            return out

    def resolve_file(self, rel: str) -> Path | None:
        parts = rel.split("/")
        if len(parts) == 1:
            if parts[0] not in MODEL_TOP_FILES:
                return None
        elif len(parts) == 2:
            if parts[0] not in MODEL_SUBDIRS or parts[1].startswith("."):
                return None
        elif len(parts) == 3:
            if (
                parts[0] != "hof"
                or parts[1] not in ("xarm", "gormen", "tenzen", "lasha")
                or parts[2].startswith(".")
            ):
                return None
        else:
            return None
        p = safe_resolve(self.data_dir, rel)
        if p and p.is_file():
            return p
        return None


class FarmState:
    """Thread-safe coordinator state: workers, job queue, coord batch seeds."""

    def __init__(
        self,
        repo_root: Path,
        data_dir: Path,
        state_dir: Path,
        mode: str = "queue",
        lease_sec: float = DEFAULT_LEASE_SEC,
        token: str = "",
    ) -> None:
        self.repo_root = repo_root
        self.data_dir = data_dir
        self.state_dir = state_dir
        self.inputs_dir = state_dir / "inputs"
        self.outputs_dir = state_dir / "outputs"
        self.state_file = state_dir / "state.json"
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self.inputs_dir.mkdir(parents=True, exist_ok=True)
        self.outputs_dir.mkdir(parents=True, exist_ok=True)

        self.mode = mode  # "queue" | "coord" | "idle"
        self.lease_sec = lease_sec
        self.token = token
        self.started_at = time.time()

        self.bundle = BundleCache(repo_root, state_dir / "cache")
        self.models = ModelStore(data_dir)

        self._lock = threading.RLock()
        self.next_worker_id = 1
        self.coord_batch_counter = 0
        self.workers: dict[str, dict[str, Any]] = {}
        self.jobs: dict[str, dict[str, Any]] = {}
        self.job_order: list[str] = []
        self.coord_uploads: list[dict[str, Any]] = []
        self._load_persisted()

    def _load_persisted(self) -> None:
        if not self.state_file.is_file():
            return
        try:
            raw = json.loads(self.state_file.read_text("utf-8"))
            self.next_worker_id = int(raw.get("next_worker_id", 1))
            self.coord_batch_counter = int(raw.get("coord_batch_counter", 0))
            for j in raw.get("jobs", []):
                # Re-queue any job that was running when the server stopped.
                if j.get("status") == "running":
                    j["status"] = "pending"
                    j["worker_id"] = None
                    j["lease_until"] = None
                self.jobs[j["id"]] = j
                self.job_order.append(j["id"])
        except Exception as e:
            print(f"[farm] warning: could not restore state.json: {e}", file=sys.stderr)

    def _save_persisted(self) -> None:
        payload = {
            "next_worker_id": self.next_worker_id,
            "coord_batch_counter": self.coord_batch_counter,
            "jobs": [self.jobs[jid] for jid in self.job_order if jid in self.jobs],
        }
        atomic_write_bytes(self.state_file, json.dumps(payload, indent=2).encode("utf-8"))

    def worker_script_rev(self) -> str:
        if WORKER_SCRIPT_PATH.is_file():
            return sha256_file(WORKER_SCRIPT_PATH)[:16]
        return "missing"

    def worker_py_script_rev(self) -> str:
        if WORKER_PY_SCRIPT_PATH.is_file():
            return sha256_file(WORKER_PY_SCRIPT_PATH)[:16]
        return "missing"

    def read_worker_config(self) -> dict[str, Any] | None:
        cfg_path = self.data_dir / "worker_config.json"
        if not cfg_path.is_file():
            return None
        try:
            return json.loads(cfg_path.read_text("utf-8"))
        except Exception:
            return None

    def register_worker(self, info: dict[str, Any], remote_ip: str) -> dict[str, Any]:
        with self._lock:
            req_id = info.get("worker_id")
            if req_id is not None and str(req_id).isdigit() and int(req_id) >= 1:
                wid = int(req_id)
                if wid >= self.next_worker_id:
                    self.next_worker_id = wid + 1
            else:
                wid = self.next_worker_id
                self.next_worker_id += 1
            wid_str = str(wid)
            prev = self.workers.get(wid_str, {})
            now = time.time()
            self.workers[wid_str] = {
                "worker_id": wid,
                "name": info.get("name") or f"mac-{wid}",
                "host": info.get("host") or remote_ip,
                "ip": remote_ip,
                "arch": info.get("arch") or "unknown",
                "ncpu": int(info.get("ncpu") or 1),
                "workers": int(info.get("workers") or 1),
                "code_rev": info.get("code_rev") or "",
                "worker_rev": info.get("worker_rev") or "",
                "status": "idle",
                "current_job": None,
                "note": "registered",
                "registered_at": prev.get("registered_at", now),
                "last_seen": now,
                "completed_jobs": prev.get("completed_jobs", 0),
                "coord_batches": prev.get("coord_batches", 0),
            }
            self._save_persisted()
            return {"worker_id": wid, "lease_sec": self.lease_sec}

    def heartbeat(self, wid_str: str, info: dict[str, Any], remote_ip: str) -> dict[str, Any]:
        with self._lock:
            now = time.time()
            w = self.workers.get(wid_str)
            if not w:
                self.register_worker({"worker_id": wid_str, **info}, remote_ip)
                w = self.workers[wid_str]
            w["last_seen"] = now
            w["ip"] = remote_ip
            for k in ("status", "note", "code_rev", "worker_rev", "current_job"):
                if k in info:
                    w[k] = info[k]
            cur_job = w.get("current_job")
            if cur_job and cur_job in self.jobs:
                job = self.jobs[cur_job]
                if job["status"] == "running" and str(job.get("worker_id")) == wid_str:
                    job["lease_until"] = now + self.lease_sec
            return {"ok": True, "mode": self.mode}

    def reap_stale(self) -> None:
        with self._lock:
            now = time.time()
            dirty = False
            for w in self.workers.values():
                if now - w["last_seen"] > self.lease_sec and w["status"] != "offline":
                    w["status"] = "offline"
                    w["note"] = "heartbeat timed out"
            for j in self.jobs.values():
                if j["status"] == "running" and j.get("lease_until") and now > j["lease_until"]:
                    old_w = j.get("worker_id")
                    j["attempts"] = int(j.get("attempts", 0)) + 1
                    if j["attempts"] <= int(j.get("max_retries", 2)):
                        j["status"] = "pending"
                        j["worker_id"] = None
                        j["lease_until"] = None
                        j["last_error"] = f"worker {old_w} lease expired; re-queued"
                        print(f"[farm] job {j['id']} lease expired on worker {old_w} → re-queued")
                    else:
                        j["status"] = "failed"
                        j["finished_at"] = now
                        j["last_error"] = f"worker {old_w} lease expired (max retries exceeded)"
                        print(f"[farm] job {j['id']} failed after max retries")
                    dirty = True
            if dirty:
                self._save_persisted()

    def create_job(self, spec: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            jid = spec.get("id") or f"j_{int(time.time())}_{uuid.uuid4().hex[:6]}"
            now = time.time()
            job = {
                "id": jid,
                "type": spec.get("type", "shell"),
                "label": spec.get("label") or spec.get("type", "job"),
                "cmd": spec.get("cmd", ""),
                "games": spec.get("games"),
                "iter": spec.get("iter"),
                "seed": spec.get("seed"),
                "extra_args": spec.get("extra_args") or [],
                "env": spec.get("env") or {},
                "sync_models": bool(spec.get("sync_models", False)),
                "inputs": spec.get("inputs") or [],  # list of {"name": ..., "dest": ...}
                "outputs": spec.get("outputs") or [],  # optional explicit repo-relative output paths
                "out_dir": spec.get("out_dir") or "",  # optional local host dir to copy artifacts into
                "dest_inbox": bool(spec.get("dest_inbox", False)),
                "timeout_sec": int(spec.get("timeout_sec") or 3600),
                "max_retries": int(spec.get("max_retries", 2)),
                "priority": int(spec.get("priority", 0)),
                "worker_filter": str(spec.get("worker_filter") or ""),
                "status": "pending",
                "worker_id": None,
                "attempts": 0,
                "created_at": now,
                "started_at": None,
                "finished_at": None,
                "lease_until": None,
                "exit_code": None,
                "elapsed_sec": None,
                "artifacts": [],
                "stdout_tail": "",
                "stderr_tail": "",
                "last_error": "",
            }
            self.jobs[jid] = job
            self.job_order.append(jid)
            self._save_persisted()
            return job

    def claim_work(self, info: dict[str, Any], remote_ip: str) -> dict[str, Any]:
        with self._lock:
            self.reap_stale()
            wid_str = str(info.get("worker_id") or "")
            if wid_str not in self.workers:
                reg = self.register_worker(info, remote_ip)
                wid_str = str(reg["worker_id"])
            w = self.workers[wid_str]
            now = time.time()
            w["last_seen"] = now
            w["ip"] = remote_ip
            if info.get("code_rev"):
                w["code_rev"] = info["code_rev"]
            if info.get("worker_rev"):
                w["worker_rev"] = info["worker_rev"]

            # 1. Explicit job queue always takes precedence (unless server is paused in idle mode).
            if self.mode != "idle":
                def matches_worker(j: dict[str, Any]) -> bool:
                    wf = str(j.get("worker_filter") or "").strip()
                    if not wf:
                        return True
                    return wf in (wid_str, f"W{wid_str}", str(w.get("name") or ""))

                pending = [
                    self.jobs[jid]
                    for jid in self.job_order
                    if jid in self.jobs and self.jobs[jid]["status"] == "pending" and matches_worker(self.jobs[jid])
                ]
                pending.sort(key=lambda j: (-int(j.get("priority", 0)), j["created_at"]))
                if pending:
                    job = pending[0]
                    job["status"] = "running"
                    job["worker_id"] = int(wid_str)
                    job["started_at"] = now
                    job["lease_until"] = now + self.lease_sec
                    w["status"] = "busy"
                    w["current_job"] = job["id"]
                    w["note"] = f"job:{job['label']}"
                    self._save_persisted()
                    print(f"[farm] assigned {job['id']} ({job['label']}) → worker {wid_str} ({w['name']})")
                    return {"kind": "job", "job": job}

            # 2. Coordinator mode: serve packages/ai/data/worker_config.json continuously.
            if self.mode == "coord":
                cfg = self.read_worker_config()
                if cfg and cfg.get("task", "idle") != "idle":
                    self.coord_batch_counter += 1
                    wid = int(wid_str)
                    ts = int(now)
                    seed = (wid * 100_000_000 + (ts % 1_000_000) * 100 + (self.coord_batch_counter % 100)) & 0x7FFFFFFF
                    w["status"] = "busy"
                    w["current_job"] = None
                    w["note"] = f"coord:{cfg.get('task')} iter={cfg.get('iter', 0)}"
                    self._save_persisted()
                    return {
                        "kind": "coord_task",
                        "config": cfg,
                        "batch": self.coord_batch_counter,
                        "seed": seed,
                    }

            w["status"] = "idle"
            w["current_job"] = None
            w["note"] = f"waiting ({self.mode} mode)"
            return {"kind": "idle", "sleep": 4, "mode": self.mode}

    def complete_job(self, jid: str, wid_str: str, payload: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            job = self.jobs.get(jid)
            if not job:
                return {"error": "unknown job"}
            # Guard against late completion reports from a timed-out/reassigned
            # worker or already-finished/cancelled jobs.
            if job.get("status") != "running":
                return {"ok": False, "ignored": "not_running", "status": job.get("status")}
            if job.get("worker_id") is not None and str(job.get("worker_id")) != wid_str:
                return {"ok": False, "ignored": "wrong_worker", "status": job.get("status")}
            now = time.time()
            rc = int(payload.get("exit_code", 1))
            job["exit_code"] = rc
            job["elapsed_sec"] = float(payload.get("elapsed_sec") or 0.0)
            job["stdout_tail"] = str(payload.get("stdout_tail") or "")[-8000:]
            job["stderr_tail"] = str(payload.get("stderr_tail") or "")[-8000:]
            job["finished_at"] = now
            job["lease_until"] = None
            if rc == 0:
                job["status"] = "done"
                job["last_error"] = ""
            else:
                job["attempts"] = int(job.get("attempts", 0)) + 1
                if job["attempts"] <= int(job.get("max_retries", 2)) and not payload.get("no_retry"):
                    job["status"] = "pending"
                    job["worker_id"] = None
                    job["last_error"] = f"exit {rc} on worker {wid_str}; retrying"
                else:
                    job["status"] = "failed"
                    job["last_error"] = f"exit {rc} on worker {wid_str}"

            w = self.workers.get(wid_str)
            if w:
                w["status"] = "idle"
                w["current_job"] = None
                w["last_seen"] = now
                w["note"] = f"finished {jid} (rc={rc})"
                if rc == 0:
                    w["completed_jobs"] = int(w.get("completed_jobs", 0)) + 1
            self._save_persisted()
            print(
                f"[farm] job {jid} ({job['label']}) → {job['status']} "
                f"(rc={rc}, {job['elapsed_sec']:.1f}s, worker={wid_str})"
            )
            return {"ok": True, "status": job["status"]}

    def release_job(self, jid: str, wid_str: str, reason: str = "") -> dict[str, Any]:
        with self._lock:
            job = self.jobs.get(jid)
            if job and job["status"] == "running" and str(job.get("worker_id")) == wid_str:
                job["status"] = "pending"
                job["worker_id"] = None
                job["lease_until"] = None
                job["last_error"] = reason or "worker released"
                self._save_persisted()
            w = self.workers.get(wid_str)
            if w:
                w["status"] = "offline" if reason == "shutdown" else "idle"
                w["current_job"] = None
                w["note"] = reason or "released"
            return {"ok": True}

    def cancel_jobs(self, target: str) -> int:
        with self._lock:
            n = 0
            for jid, j in self.jobs.items():
                if (target == "all" or jid == target) and j["status"] in ("pending", "running"):
                    j["status"] = "cancelled"
                    j["finished_at"] = time.time()
                    j["lease_until"] = None
                    n += 1
            if n:
                self._save_persisted()
            return n

    def record_artifact(self, jid: str, filename: str, saved_path: Path, size: int) -> None:
        with self._lock:
            job = self.jobs.get(jid)
            if not job:
                return
            copied_to = ""
            if job.get("out_dir"):
                out_dir = Path(job["out_dir"]).expanduser()
                if not out_dir.is_absolute():
                    out_dir = (self.repo_root / out_dir).resolve()
                out_dir.mkdir(parents=True, exist_ok=True)
                dest = out_dir / Path(filename).name
                tmp = out_dir / f".tmp_{uuid.uuid4().hex}_{dest.name}"
                shutil.copy2(saved_path, tmp)
                os.replace(tmp, dest)
                copied_to = str(dest)
            if job.get("dest_inbox") and filename.endswith(".jsonl"):
                inbox = self.data_dir / "inbox"
                inbox.mkdir(parents=True, exist_ok=True)
                dest = inbox / Path(filename).name
                tmp = inbox / f".tmp_{uuid.uuid4().hex}_{dest.name}"
                shutil.copy2(saved_path, tmp)
                os.replace(tmp, dest)
                copied_to = str(dest)
            job["artifacts"].append(
                {
                    "name": filename,
                    "size": size,
                    "stored": str(saved_path),
                    "copied_to": copied_to,
                }
            )
            self._save_persisted()

    def record_coord_upload(self, wid_str: str, dest_name: str, filename: str, size: int) -> None:
        with self._lock:
            now = time.time()
            w = self.workers.get(wid_str)
            if w:
                w["coord_batches"] = int(w.get("coord_batches", 0)) + 1
                w["last_seen"] = now
                w["note"] = f"uploaded {filename}"
            self.coord_uploads.append(
                {"ts": now, "worker_id": wid_str, "dest": dest_name, "filename": filename, "size": size}
            )
            if len(self.coord_uploads) > 100:
                self.coord_uploads = self.coord_uploads[-100:]

    def snapshot_status(self) -> dict[str, Any]:
        with self._lock:
            self.reap_stale()
            code_rev, _, bundle_size = self.bundle.ensure_fresh()
            inbox_dir = self.data_dir / "inbox"
            inbox_count = (
                len([p for p in inbox_dir.iterdir() if p.suffix == ".jsonl"])
                if inbox_dir.is_dir()
                else 0
            )
            cfg = self.read_worker_config() or {}
            counts = {"pending": 0, "running": 0, "done": 0, "failed": 0, "cancelled": 0}
            for j in self.jobs.values():
                s = j.get("status", "pending")
                counts[s] = counts.get(s, 0) + 1
            return {
                "mode": self.mode,
                "code_rev": code_rev,
                "bundle_bytes": bundle_size,
                "worker_rev": self.worker_script_rev(),
                "worker_py_rev": self.worker_py_script_rev(),
                "uptime_sec": round(time.time() - self.started_at, 1),
                "coord_task": cfg.get("task", "none"),
                "coord_iter": cfg.get("iter", 0),
                "inbox_batches": inbox_count,
                "job_counts": counts,
                "workers": sorted(self.workers.values(), key=lambda w: w["worker_id"]),
                "jobs": [self.jobs[jid] for jid in reversed(self.job_order[-50:]) if jid in self.jobs],
                "recent_coord_uploads": list(reversed(self.coord_uploads[-15:])),
            }


def render_join_script(server_url: str, token: str) -> str:
    token_line = f'LAN_TOKEN="${{LAN_TOKEN:-{token}}}"' if token else 'LAN_TOKEN="${LAN_TOKEN:-}"'
    return f"""#!/usr/bin/env bash
# Chaos/Ruin LAN worker one-liner installer & runner.
# Usage:
#   curl -s {server_url}/join.sh | bash
# Optional env overrides:
#   WORKERS=6 WORKER_NAME=mac-mini CAFFEINATE=1 curl -s {server_url}/join.sh | bash
set -euo pipefail

SERVER_URL="{server_url}"
INSTALL_DIR="${{CHAOS_WORKER_DIR:-$HOME/.chaos-worker}}"
{token_line}
WORKER_NAME="${{WORKER_NAME:-$(hostname -s 2>/dev/null || hostname)}}"
WORKERS="${{WORKERS:-}}"
CAFFEINATE="${{CAFFEINATE:-1}}"

# Make sure common macOS Homebrew / Node / nvm paths are on PATH.
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.volta/bin:$PATH"
if [ -d "$HOME/.nvm/versions/node" ]; then
  LATEST_NVM=$(ls -1 "$HOME/.nvm/versions/node" 2>/dev/null | sort -V | tail -1 || true)
  [ -n "$LATEST_NVM" ] && export PATH="$HOME/.nvm/versions/node/$LATEST_NVM/bin:$PATH"
fi

echo "════════════════════════════════════════════════════════"
echo "  Chaos LAN Worker Bootstrap"
echo "  Server:      $SERVER_URL"
echo "  Install dir: $INSTALL_DIR"
echo "  Worker name: $WORKER_NAME"
echo "════════════════════════════════════════════════════════"

need_cmd() {{
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "ERROR: '$1' is required on this Mac. $2" >&2
    exit 1
  fi
}}

need_cmd node    "Install Node.js (e.g. brew install node)."
need_cmd curl    "curl is missing."
need_cmd tar     "tar is missing."

mkdir -p "$INSTALL_DIR"

AUTH_HEADER=()
if [ -n "$LAN_TOKEN" ]; then
  AUTH_HEADER=(-H "X-Lan-Token: $LAN_TOKEN")
fi

echo "[join] downloading worker agent..."
curl -fsSL ${{AUTH_HEADER[@]+"${{AUTH_HEADER[@]}}"}} "$SERVER_URL/worker.mjs" -o "$INSTALL_DIR/worker.mjs.tmp"
mv "$INSTALL_DIR/worker.mjs.tmp" "$INSTALL_DIR/worker.mjs"
chmod +x "$INSTALL_DIR/worker.mjs"

cat > "$INSTALL_DIR/run.sh" <<'RUNEOF'
#!/usr/bin/env bash
set -euo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.volta/bin:$PATH"
DIR="$(cd "$(dirname "$0")" && pwd)"
source "$DIR/env.sh"
ARGS=(--server "$SERVER_URL" --dir "$DIR" --name "$WORKER_NAME")
[ -n "${{WORKERS:-}}" ] && ARGS+=(--workers "$WORKERS")
[ -n "${{LAN_TOKEN:-}}" ] && ARGS+=(--token "$LAN_TOKEN")
if [ "${{CAFFEINATE:-1}}" = "1" ] && command -v caffeinate >/dev/null 2>&1; then
  exec caffeinate -is node "$DIR/worker.mjs" "${{ARGS[@]}}" </dev/null
else
  exec node "$DIR/worker.mjs" "${{ARGS[@]}}" </dev/null
fi
RUNEOF
chmod +x "$INSTALL_DIR/run.sh"

cat > "$INSTALL_DIR/env.sh" <<ENVEOF
SERVER_URL="$SERVER_URL"
WORKER_NAME="$WORKER_NAME"
WORKERS="$WORKERS"
LAN_TOKEN="$LAN_TOKEN"
CAFFEINATE="$CAFFEINATE"
ENVEOF

echo "[join] starting worker (re-run anytime via: $INSTALL_DIR/run.sh)"
exec "$INSTALL_DIR/run.sh"
"""


def render_1871_worker_bridge_mjs(token: str) -> str:
    """
    Node ESM shim served at GET /worker.mjs so standing workers already running
    from ../1871 (`curl -s http://<host>:8765/join.sh | bash`) seamlessly pick
    up Chaos work with ZERO restarts, and cleanly return to 0%-CPU idle polling
    if this server stops (or if 1871's farm.mjs takes over port 8765 again).
    """
    tok_json = json.dumps(token)
    return f"""// Auto-served Chaos LAN worker bridge for standing 1871 farm-agent Macs.
import {{ spawn, execFileSync }} from 'node:child_process';
import {{ chmodSync, existsSync, mkdirSync, readdirSync, renameSync, writeFileSync }} from 'node:fs';
import {{ homedir, hostname }} from 'node:os';
import {{ join }} from 'node:path';

const serverUrl = (process.argv[2] ?? '').replace(/\\/+$/, '');
const argWorkers = process.argv[3] ?? '';
const token = process.env.LAN_TOKEN ?? {tok_json};
if (!serverUrl) {{
  console.error('[chaos-bridge] missing serverUrl arg');
  process.exit(1);
}}

const extraPaths = [
  '/opt/homebrew/bin',
  '/usr/local/bin',
  join(homedir(), '.local/bin'),
  join(homedir(), '.volta/bin'),
];
const nvmDir = join(homedir(), '.nvm/versions/node');
if (existsSync(nvmDir)) {{
  try {{
    const vers = readdirSync(nvmDir).sort();
    if (vers.length > 0) extraPaths.push(join(nvmDir, vers[vers.length - 1], 'bin'));
  }} catch {{}}
}}
const env = {{
  ...process.env,
  PATH: [...extraPaths, process.env.PATH ?? ''].filter(Boolean).join(':'),
}};

function isAppleSilicon() {{
  if (process.platform !== 'darwin') return false;
  try {{
    return execFileSync('sysctl', ['-n', 'hw.optional.arm64'], {{ encoding: 'utf8' }}).trim() === '1';
  }} catch {{
    return false;
  }}
}}

function pickPython() {{
  const arm64 = isAppleSilicon();
  const cands = arm64
    ? ['/opt/homebrew/bin/python3', '/usr/bin/python3', 'python3']
    : ['/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3', 'python3'];
  for (const c of cands) {{
    try {{
      const args = arm64 ? ['-arm64', c, '-c', 'import platform; print(platform.machine())'] : ['-c', 'import platform; print(platform.machine())'];
      const bin = arm64 ? 'arch' : c;
      const archOut = execFileSync(bin, args, {{ env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }}).trim();
      if (!arm64 || archOut === 'arm64') return {{ bin: c, useArchArm64: arm64 }};
    }} catch {{}}
  }}
  return {{ bin: 'python3', useArchArm64: false }};
}}

const installDir = process.env.CHAOS_WORKER_DIR || join(homedir(), '.chaos-worker');
mkdirSync(installDir, {{ recursive: true }});

const headers = {{ connection: 'close' }};
if (token) headers['X-Lan-Token'] = token;

const res = await fetch(`${{serverUrl}}/worker.py`, {{ headers }});
if (!res.ok) {{
  console.error(`[chaos-bridge] failed to download /worker.py: HTTP ${{res.status}}`);
  process.exit(1);
}}
const workerPy = await res.text();
const pyPath = join(installDir, 'worker.py');
const tmpPath = `${{pyPath}}.tmp.${{process.pid}}`;
writeFileSync(tmpPath, workerPy, 'utf8');
chmodSync(tmpPath, 0o755);
renameSync(tmpPath, pyPath);

const {{ bin: pyBin, useArchArm64 }} = pickPython();
const workerArgs = [
  '-u',
  pyPath,
  '--server',
  serverUrl,
  '--dir',
  installDir,
  '--name',
  process.env.WORKER_NAME || hostname().replace(/\\.local$/, ''),
  '--exit-on-offline',
];
if (argWorkers && argWorkers !== '') workerArgs.push('--workers', argWorkers);
else if (process.env.WORKERS) workerArgs.push('--workers', process.env.WORKERS);
if (token) workerArgs.push('--token', token);

const spawnBin = useArchArm64 ? 'arch' : pyBin;
const spawnArgs = useArchArm64 ? ['-arm64', pyBin, ...workerArgs] : workerArgs;

console.log(`[chaos-bridge] handing off to Chaos worker (${{spawnBin}}) -> ${{serverUrl}}`);
const child = spawn(spawnBin, spawnArgs, {{ env, stdio: 'inherit' }});

for (const sig of ['SIGINT', 'SIGTERM']) {{
  process.on(sig, () => {{
    try {{ child.kill(sig); }} catch {{}}
  }});
}}

child.on('exit', (code) => {{
  process.exit(code ?? 0);
}});
"""


def render_dashboard_html(status: dict[str, Any], server_url: str) -> str:
    join_cmd = f"curl -s {server_url}/join.sh | bash"
    now = time.time()

    worker_rows = []
    for w in status["workers"]:
        age = int(now - w["last_seen"])
        st = w["status"]
        color = {"busy": "#16a34a", "idle": "#2563eb", "offline": "#9ca3af"}.get(st, "#6b7280")
        worker_rows.append(
            f"<tr>"
            f"<td>W{w['worker_id']}</td>"
            f"<td><b>{html.escape(str(w['name']))}</b><br><small>{html.escape(str(w['ip']))} ({html.escape(str(w['arch']))})</small></td>"
            f"<td>{w['workers']}/{w['ncpu']}</td>"
            f"<td><span style='color:{color};font-weight:600'>{html.escape(st)}</span></td>"
            f"<td>{html.escape(str(w.get('note') or ''))}</td>"
            f"<td><code>{html.escape(str(w.get('code_rev') or '')[:8])}</code></td>"
            f"<td>{w.get('completed_jobs', 0)} jobs / {w.get('coord_batches', 0)} coord</td>"
            f"<td>{age}s ago</td>"
            f"</tr>"
        )
    if not worker_rows:
        worker_rows.append("<tr><td colspan='8' style='color:#6b7280'>No workers connected yet.</td></tr>")

    job_rows = []
    for j in status["jobs"][:30]:
        st = j["status"]
        color = {
            "done": "#16a34a",
            "running": "#d97706",
            "pending": "#2563eb",
            "failed": "#dc2626",
            "cancelled": "#9ca3af",
        }.get(st, "#6b7280")
        el = f"{j['elapsed_sec']:.1f}s" if j.get("elapsed_sec") is not None else (
            f"{now - j['started_at']:.0f}s..." if j.get("started_at") and st == "running" else "-"
        )
        arts = ", ".join(a["name"] for a in j.get("artifacts", []))
        job_rows.append(
            f"<tr>"
            f"<td><code>{html.escape(j['id'])}</code></td>"
            f"<td>{html.escape(str(j['type']))}: <b>{html.escape(str(j['label']))}</b></td>"
            f"<td><span style='color:{color};font-weight:600'>{html.escape(st)}</span></td>"
            f"<td>{('W' + str(j['worker_id'])) if j.get('worker_id') else '-'}</td>"
            f"<td>{el}</td>"
            f"<td>{html.escape(arts or j.get('last_error') or '')}</td>"
            f"</tr>"
        )
    if not job_rows:
        job_rows.append("<tr><td colspan='6' style='color:#6b7280'>No queued jobs yet.</td></tr>")

    jc = status["job_counts"]
    return f"""<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="refresh" content="5">
<title>Chaos LAN Farm</title>
<style>
  body {{ font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; margin: 24px; color: #111827; background: #f9fafb; }}
  .card {{ background: #fff; border: 1px solid #e5e7eb; border-radius: 10px; padding: 16px 20px; margin-bottom: 18px; }}
  code, pre {{ font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background: #f3f4f6; padding: 2px 6px; border-radius: 5px; }}
  pre {{ padding: 10px 12px; overflow-x: auto; }}
  table {{ width: 100%; border-collapse: collapse; font-size: 14px; }}
  th, td {{ text-align: left; padding: 8px 10px; border-bottom: 1px solid #e5e7eb; vertical-align: top; }}
  th {{ color: #4b5563; font-weight: 600; background: #f9fafb; }}
  .pill {{ display: inline-block; padding: 2px 8px; border-radius: 999px; background: #e0e7ff; color: #3730a3; font-size: 12px; font-weight: 600; margin-right: 8px; }}
</style>
</head>
<body>
  <h2 style="margin-top:0">Chaos LAN Farm</h2>
  <div class="card">
    <div>
      <span class="pill">mode: {html.escape(status['mode'])}</span>
      <span class="pill">code_rev: {html.escape(status['code_rev'][:8])}</span>
      <span class="pill">worker_rev: {html.escape(status['worker_rev'][:8])}</span>
      <span class="pill">coord_task: {html.escape(str(status['coord_task']))} (iter {status['coord_iter']})</span>
      <span class="pill">inbox: {status['inbox_batches']} batches</span>
    </div>
    <p style="margin:12px 0 6px"><b>Join a Mac worker:</b></p>
    <pre>{html.escape(join_cmd)}</pre>
  </div>

  <div class="card">
    <h3 style="margin-top:0">Workers ({len(status['workers'])})</h3>
    <table>
      <tr><th>ID</th><th>Host</th><th>Procs</th><th>Status</th><th>Activity</th><th>Code</th><th>Done</th><th>Seen</th></tr>
      {''.join(worker_rows)}
    </table>
  </div>

  <div class="card">
    <h3 style="margin-top:0">Jobs — pending:{jc['pending']} running:{jc['running']} done:{jc['done']} failed:{jc['failed']}</h3>
    <table>
      <tr><th>ID</th><th>Job</th><th>Status</th><th>Worker</th><th>Time</th><th>Artifacts / Error</th></tr>
      {''.join(job_rows)}
    </table>
  </div>
</body>
</html>
"""


def make_handler(state: FarmState, advertise_host: str, port: int):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *args: Any) -> None:
            # Keep server stdout readable — log errors & important actions via print().
            pass

        def _server_url(self) -> str:
            host_hdr = self.headers.get("Host")
            if host_hdr:
                return f"http://{host_hdr}"
            return f"http://{advertise_host}:{port}"

        def _check_auth(self, parsed: urllib.parse.ParseResult) -> bool:
            if not state.token:
                return True
            hdr = self.headers.get("X-Lan-Token", "")
            qs = urllib.parse.parse_qs(parsed.query)
            qtok = qs.get("token", [""])[0]
            if hdr == state.token or qtok == state.token:
                return True
            self._send_json({"error": "unauthorized"}, status=HTTPStatus.UNAUTHORIZED)
            return False

        def _send_bytes(
            self,
            data: bytes,
            content_type: str = "application/octet-stream",
            status: int = HTTPStatus.OK,
        ) -> None:
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(data)

        def _send_json(self, obj: Any, status: int = HTTPStatus.OK) -> None:
            raw = json.dumps(obj, indent=2).encode("utf-8")
            self._send_bytes(raw, "application/json; charset=utf-8", status)

        def _send_file(self, path: Path, content_type: str | None = None) -> None:
            if not path.is_file():
                self._send_json({"error": "not found"}, HTTPStatus.NOT_FOUND)
                return
            size = path.stat().st_size
            ctype = content_type or mimetypes.guess_type(str(path))[0] or "application/octet-stream"
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(size))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            with path.open("rb") as f:
                shutil.copyfileobj(f, self.wfile, length=1 << 20)

        def _read_json(self) -> dict[str, Any]:
            cl = int(self.headers.get("Content-Length") or "0")
            if cl <= 0:
                return {}
            raw = self.rfile.read(cl)
            return json.loads(raw.decode("utf-8"))

        def do_GET(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path

            if path == "/join.sh":
                if not self._check_auth(parsed):
                    return
                script = render_join_script(self._server_url(), state.token)
                self._send_bytes(script.encode("utf-8"), "text/x-shellscript; charset=utf-8")
                return

            if not self._check_auth(parsed):
                return

            if path == "/":
                status = state.snapshot_status()
                ua = (self.headers.get("User-Agent") or "").lower()
                if "curl" in ua or "httpie" in ua:
                    lines = [
                        f"Chaos LAN Farm  mode={status['mode']}  code_rev={status['code_rev'][:8]}  "
                        f"workers={len(status['workers'])}  inbox={status['inbox_batches']}",
                        f"Join: curl -s {self._server_url()}/join.sh | bash",
                    ]
                    for w in status["workers"]:
                        lines.append(
                            f"  W{w['worker_id']} {w['name']:16s} {w['status']:7s} "
                            f"procs={w['workers']}/{w['ncpu']} {w.get('note', '')}"
                        )
                    self._send_bytes(("\n".join(lines) + "\n").encode("utf-8"), "text/plain; charset=utf-8")
                else:
                    html_doc = render_dashboard_html(status, self._server_url())
                    self._send_bytes(html_doc.encode("utf-8"), "text/html; charset=utf-8")
                return

            if path == "/worker.py":
                self._send_file(REPO_ROOT / "scripts" / "lan_worker.py", "text/x-python; charset=utf-8")
                return

            # Compatibility endpoints for standing Macs already running ../1871's
            # `curl -s http://<host>:8765/join.sh | bash` supervisor loop.
            if path == "/manifest":
                self._send_json(
                    {
                        "bundleHash": f"chaos-{state.worker_script_rev()}",
                        "mode": state.mode,
                        "status": "collecting",
                        "project": "chaos",
                    }
                )
                return

            if path == "/engine.mjs":
                self._send_bytes(
                    b"// Chaos bridge placeholder for 1871 standing workers\nexport const project = 'chaos';\n",
                    "application/javascript; charset=utf-8",
                )
                return

            if path == "/worker.mjs":
                print(f"[farm] served /worker.mjs (rev={state.worker_script_rev()[:8]}) → {self.client_address[0]}")
                self._send_file(WORKER_SCRIPT_PATH, "application/javascript; charset=utf-8")
                return

            if path.startswith("/api/native/"):
                fname = path[len("/api/native/"):]
                import platform as _plat
                sys_name = _plat.system().lower()
                ext = "dylib" if sys_name == "darwin" else "so"
                lib_file = REPO_ROOT / "packages" / "ai" / "native" / f"libmlp.{ext}"
                if lib_file.is_file():
                    mach = _plat.machine().lower()
                    if sys_name == "darwin":
                        try:
                            out = subprocess.check_output(["file", str(lib_file)], text=True)
                            if "arm64" in out:
                                mach = "arm64"
                            elif "x86_64" in out:
                                mach = "x64"
                        except Exception:
                            pass
                    node_arch = {"arm64": "arm64", "x86_64": "x64", "aarch64": "arm64"}.get(mach, mach)
                    if fname == f"libmlp-{sys_name}-{node_arch}.{ext}":
                        self._send_file(lib_file, "application/octet-stream")
                        return
                self._send_json({"error": "no matching prebuilt native lib"}, HTTPStatus.NOT_FOUND)
                return

            if path == "/api/meta":
                code_rev, _, bundle_size = state.bundle.ensure_fresh()
                cfg = state.read_worker_config() or {}
                self._send_json(
                    {
                        "code_rev": code_rev,
                        "bundle_bytes": bundle_size,
                        "worker_rev": state.worker_script_rev(),
                        "worker_py_rev": state.worker_py_script_rev(),
                        "mode": state.mode,
                        "coord_task": cfg.get("task", "none"),
                        "server_time": time.time(),
                    }
                )
                return

            if path == "/api/status":
                self._send_json(state.snapshot_status())
                return

            if path == "/api/bundle.tar.gz":
                _, bpath, _ = state.bundle.ensure_fresh()
                self._send_file(bpath, "application/gzip")
                return

            if path == "/api/models/manifest":
                self._send_json({"files": state.models.manifest()})
                return

            if path.startswith("/api/models/"):
                rel = urllib.parse.unquote(path[len("/api/models/"):])
                fpath = state.models.resolve_file(rel)
                if not fpath:
                    self._send_json({"error": "model not found"}, HTTPStatus.NOT_FOUND)
                    return
                self._send_file(fpath)
                return

            if path == "/api/data/training_recent.jsonl":
                fpath = safe_resolve(state.data_dir, "training_recent.jsonl")
                if not fpath or not fpath.is_file():
                    self._send_json({"error": "training_recent.jsonl not found"}, HTTPStatus.NOT_FOUND)
                    return
                self._send_file(fpath, "application/x-ndjson")
                return

            if path.startswith("/api/inputs/"):
                rest = urllib.parse.unquote(path[len("/api/inputs/"):])
                fpath = safe_resolve(state.inputs_dir, rest)
                if not fpath or not fpath.is_file():
                    self._send_json({"error": "input not found"}, HTTPStatus.NOT_FOUND)
                    return
                self._send_file(fpath)
                return

            if path.startswith("/api/jobs/"):
                jid = path[len("/api/jobs/"):].strip("/")
                job = state.jobs.get(jid)
                if not job:
                    self._send_json({"error": "job not found"}, HTTPStatus.NOT_FOUND)
                    return
                self._send_json(job)
                return

            self._send_json({"error": "not found"}, HTTPStatus.NOT_FOUND)

        def do_POST(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            path = parsed.path
            if not self._check_auth(parsed):
                return
            remote_ip = self.client_address[0]

            try:
                if path == "/api/workers/register":
                    res = state.register_worker(self._read_json(), remote_ip)
                    print(f"[farm] worker W{res['worker_id']} registered from {remote_ip}")
                    self._send_json(res)
                    return

                if path.startswith("/api/workers/") and path.endswith("/heartbeat"):
                    wid = path.split("/")[3]
                    res = state.heartbeat(wid, self._read_json(), remote_ip)
                    self._send_json(res)
                    return

                if path == "/api/work/claim":
                    res = state.claim_work(self._read_json(), remote_ip)
                    self._send_json(res)
                    return

                if path == "/api/mode":
                    body = self._read_json()
                    new_mode = body.get("mode", "")
                    if new_mode not in ("queue", "coord", "idle"):
                        self._send_json({"error": "mode must be queue|coord|idle"}, HTTPStatus.BAD_REQUEST)
                        return
                    state.mode = new_mode
                    print(f"[farm] mode → {new_mode}")
                    self._send_json({"ok": True, "mode": state.mode})
                    return

                if path == "/api/jobs":
                    job = state.create_job(self._read_json())
                    print(f"[farm] queued {job['id']} ({job['type']}: {job['label']})")
                    self._send_json(job, HTTPStatus.CREATED)
                    return

                if path == "/api/jobs/cancel":
                    body = self._read_json()
                    n = state.cancel_jobs(str(body.get("target") or ""))
                    self._send_json({"ok": True, "cancelled": n})
                    return

                if path.startswith("/api/inputs/"):
                    rest = urllib.parse.unquote(path[len("/api/inputs/"):])
                    dest = safe_resolve(state.inputs_dir, rest)
                    if not dest:
                        self._send_json({"error": "invalid input path"}, HTTPStatus.BAD_REQUEST)
                        return
                    cl = int(self.headers.get("Content-Length") or "0")
                    written = atomic_stream_to_file(self.rfile, cl, dest)
                    self._send_json({"ok": True, "bytes": written})
                    return

                if path.startswith("/api/jobs/") and path.endswith("/artifact"):
                    jid = path.split("/")[3]
                    if jid not in state.jobs:
                        self._send_json({"error": "unknown job"}, HTTPStatus.NOT_FOUND)
                        return
                    qs = urllib.parse.parse_qs(parsed.query)
                    filename = qs.get("filename", ["artifact.bin"])[0]
                    dest = safe_resolve(state.outputs_dir / jid, filename)
                    if not dest:
                        self._send_json({"error": "invalid filename"}, HTTPStatus.BAD_REQUEST)
                        return
                    cl = int(self.headers.get("Content-Length") or "0")
                    written = atomic_stream_to_file(self.rfile, cl, dest)
                    state.record_artifact(jid, filename, dest, written)
                    self._send_json({"ok": True, "bytes": written})
                    return

                if path.startswith("/api/jobs/") and path.endswith("/complete"):
                    jid = path.split("/")[3]
                    body = self._read_json()
                    wid = str(body.get("worker_id") or "")
                    res = state.complete_job(jid, wid, body)
                    self._send_json(res)
                    return

                if path.startswith("/api/jobs/") and path.endswith("/release"):
                    jid = path.split("/")[3]
                    body = self._read_json()
                    wid = str(body.get("worker_id") or "")
                    res = state.release_job(jid, wid, str(body.get("reason") or ""))
                    self._send_json(res)
                    return

                if path == "/api/coord/upload":
                    qs = urllib.parse.parse_qs(parsed.query)
                    dest_name = qs.get("dest", ["inbox"])[0]
                    filename = qs.get("filename", [""])[0]
                    wid = qs.get("worker_id", ["?"])[0]
                    shard_iter_raw = qs.get("iter", [""])[0]
                    allowed_dests = {
                        "inbox",
                        "bench_inbox_baseline",
                        "bench_inbox_xarm",
                        "bench_inbox_gormen",
                        "bench_inbox_tenzen",
                        "bench_inbox_lasha",
                    }
                    if dest_name not in allowed_dests or not filename or "/" in filename or ".." in filename:
                        self._send_json({"error": "invalid dest or filename"}, HTTPStatus.BAD_REQUEST)
                        return
                    cl = int(self.headers.get("Content-Length") or "0")
                    # Reject stale in-flight bench shards from a prior iter/task
                    # so they cannot contaminate a newly started H2H or baseline cycle.
                    if dest_name.startswith("bench_inbox_") and shard_iter_raw.isdigit():
                        cfg = state.read_worker_config() or {}
                        active_iter = cfg.get("iter")
                        active_task = cfg.get("task", "")
                        active_power = cfg.get("current_power", "")
                        expected_dest = (
                            "bench_inbox_baseline" if active_task == "bench_baseline"
                            else (f"bench_inbox_{active_power}" if active_task == "bench_h2h" and active_power else "")
                        )
                        if active_iter is not None and (int(shard_iter_raw) != int(active_iter) or dest_name != expected_dest):
                            # Drain request body cleanly so keep-alive / client doesn't reset
                            remaining = cl
                            while remaining > 0:
                                chunk = self.rfile.read(min(65536, remaining))
                                if not chunk:
                                    break
                                remaining -= len(chunk)
                            print(
                                f"[farm] discarded stale bench shard ← W{wid}: {dest_name}/{filename} "
                                f"(shard_iter={shard_iter_raw}, active={active_task}/{active_power}/iter={active_iter})"
                            )
                            self._send_json({"ok": True, "ignored": "stale_bench_shard"})
                            return
                    dest_dir = state.data_dir / dest_name
                    dest_dir.mkdir(parents=True, exist_ok=True)
                    dest = safe_resolve(dest_dir, filename)
                    if not dest:
                        self._send_json({"error": "invalid filename"}, HTTPStatus.BAD_REQUEST)
                        return
                    written = atomic_stream_to_file(self.rfile, cl, dest)
                    state.record_coord_upload(wid, dest_name, filename, written)
                    print(f"[farm] coord upload ← W{wid}: {dest_name}/{filename} ({written:,} bytes)")
                    self._send_json({"ok": True, "bytes": written})
                    return

                self._send_json({"error": "not found"}, HTTPStatus.NOT_FOUND)
            except Exception as e:
                self._send_json({"error": str(e)}, HTTPStatus.INTERNAL_SERVER_ERROR)

    return Handler


# ── CLI HTTP helpers ─────────────────────────────────────────────────────────


def api_request(
    server: str,
    method: str,
    path: str,
    payload: Any = None,
    raw_bytes: bytes | None = None,
    token: str = "",
) -> Any:
    url = server.rstrip("/") + path
    headers: dict[str, str] = {}
    if token:
        headers["X-Lan-Token"] = token
    data: bytes | None = None
    if raw_bytes is not None:
        data = raw_bytes
        headers["Content-Type"] = "application/octet-stream"
    elif payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", errors="replace")
        raise SystemExit(f"HTTP {e.code} {url}: {body}")
    except urllib.error.URLError as e:
        raise SystemExit(f"Could not reach server at {server}: {e.reason}")


def cmd_serve(args: argparse.Namespace) -> None:
    data_dir = Path(args.data_dir).resolve()
    state_dir = Path(args.state_dir).resolve()
    state = FarmState(
        repo_root=REPO_ROOT,
        data_dir=data_dir,
        state_dir=state_dir,
        mode=args.mode,
        lease_sec=args.lease_sec,
        token=args.token,
    )
    code_rev, _, bundle_size = state.bundle.ensure_fresh()
    lan_ip = args.advertise_ip or detect_lan_ip()
    handler_cls = make_handler(state, lan_ip, args.port)
    httpd = ThreadingHTTPServer((args.host, args.port), handler_cls)
    httpd.daemon_threads = True

    join_url = f"http://{lan_ip}:{args.port}/join.sh"
    if args.token:
        join_url += f"?token={args.token}"

    print("════════════════════════════════════════════════════════════════")
    print("  Chaos LAN Farm Server")
    print(f"  Listening:   http://{args.host}:{args.port}  (dashboard: http://{lan_ip}:{args.port}/)")
    print(f"  Mode:        {state.mode}   (code_rev={code_rev[:8]}, bundle={bundle_size/1024:.0f} KB)")
    print(f"  Data dir:    {data_dir}")
    print("────────────────────────────────────────────────────────────────")
    print("  Run ONCE on each other Mac:")
    print(f"    curl -s {join_url} | bash")
    print("────────────────────────────────────────────────────────────────")
    print("  Tips:")
    print("    • Switch to training-loop mode: python3 scripts/lan_farm.py mode coord")
    print("    • Submit general work:          python3 scripts/lan_farm.py submit shell '...'")
    print("    • Live status:                  python3 scripts/lan_farm.py status")
    print("════════════════════════════════════════════════════════════════")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n[farm] shutting down.")
        httpd.shutdown()


def cmd_status(args: argparse.Namespace) -> None:
    st = api_request(args.server, "GET", "/api/status", token=args.token)
    jc = st["job_counts"]
    print(
        f"Mode: {st['mode']} | code_rev: {st['code_rev'][:8]} | worker_rev: {st['worker_rev'][:8]} | "
        f"coord: {st['coord_task']} (iter {st['coord_iter']}) | inbox: {st['inbox_batches']}"
    )
    print(
        f"Jobs: pending={jc['pending']} running={jc['running']} "
        f"done={jc['done']} failed={jc['failed']} cancelled={jc['cancelled']}"
    )
    print("\nWorkers:")
    if not st["workers"]:
        print("  (none connected)")
    now = time.time()
    for w in st["workers"]:
        age = int(now - w["last_seen"])
        print(
            f"  W{w['worker_id']:<2} {w['name']:<18} {w['status']:<7} "
            f"procs={w['workers']}/{w['ncpu']:<2} rev={str(w.get('code_rev',''))[:8]} "
            f"done={w.get('completed_jobs',0)}j/{w.get('coord_batches',0)}c  "
            f"seen={age}s  {w.get('note','')}"
        )
    if st["jobs"]:
        print("\nRecent jobs:")
        for j in st["jobs"][:15]:
            el = f"{j['elapsed_sec']:.1f}s" if j.get("elapsed_sec") is not None else "-"
            arts = ",".join(a["name"] for a in j.get("artifacts", []))
            print(
                f"  {j['id']}  {j['status']:<9}  W{str(j.get('worker_id') or '-'):<2}  "
                f"{el:>7}  [{j['type']}] {j['label']}  {arts or j.get('last_error','')}"
            )


def cmd_mode(args: argparse.Namespace) -> None:
    res = api_request(args.server, "POST", "/api/mode", {"mode": args.new_mode}, token=args.token)
    print(f"Mode set to: {res['mode']}")


def _stage_inputs(server: str, token: str, jid: str, input_specs: list[str]) -> list[dict[str, str]]:
    staged = []
    for spec in input_specs:
        if ":" in spec:
            local_str, dest_rel = spec.split(":", 1)
        else:
            local_str = spec
            dest_rel = Path(spec).name
        p = Path(local_str).expanduser().resolve()
        if not p.is_file():
            raise SystemExit(f"Input file not found: {p}")
        stage_name = f"{len(staged)}_{p.name}"
        api_request(
            server,
            "POST",
            f"/api/inputs/{urllib.parse.quote(jid)}/{urllib.parse.quote(stage_name)}",
            raw_bytes=p.read_bytes(),
            token=token,
        )
        staged.append({"name": stage_name, "dest": dest_rel})
    return staged


def cmd_submit(args: argparse.Namespace) -> None:
    created: list[str] = []
    base_env = {}
    for kv in args.env or []:
        if "=" not in kv:
            raise SystemExit(f"Invalid --env '{kv}' (expected KEY=VAL)")
        k, v = kv.split("=", 1)
        base_env[k] = v

    if args.job_kind == "shell":
        count = max(1, args.shards)
        for i in range(count):
            jid = f"j_{int(time.time())}_{uuid.uuid4().hex[:6]}"
            inputs = _stage_inputs(args.server, args.token, jid, args.input or [])
            env = dict(base_env)
            env["CHAOS_SHARD_IDX"] = str(i)
            env["CHAOS_SHARD_TOTAL"] = str(count)
            label = args.label or (f"shell[{i+1}/{count}]" if count > 1 else args.command[:40])
            spec = {
                "id": jid,
                "type": "shell",
                "label": label,
                "cmd": args.command,
                "env": env,
                "sync_models": args.sync_models,
                "inputs": inputs,
                "outputs": args.output or [],
                "out_dir": args.out_dir or "",
                "timeout_sec": args.timeout,
                "priority": args.priority,
                "worker_filter": args.worker or "",
            }
            job = api_request(args.server, "POST", "/api/jobs", spec, token=args.token)
            created.append(job["id"])
            print(f"Queued {job['id']}: {job['label']}")

    elif args.job_kind == "collect":
        base_seed = args.seed if args.seed is not None else int(time.time()) % 10_000_000
        for i in range(args.batches):
            jid = f"c_{int(time.time())}_{uuid.uuid4().hex[:6]}"
            seed = base_seed + i * 1000
            spec = {
                "id": jid,
                "type": "collect",
                "label": args.label or f"collect {args.games}g seed={seed}",
                "games": args.games,
                "iter": args.iter,
                "seed": seed,
                "extra_args": args.extra_arg or [],
                "env": base_env,
                "sync_models": True,
                "out_dir": args.out_dir or "",
                "dest_inbox": args.to_inbox,
                "timeout_sec": args.timeout,
                "priority": args.priority,
                "worker_filter": args.worker or "",
            }
            job = api_request(args.server, "POST", "/api/jobs", spec, token=args.token)
            created.append(job["id"])
            print(f"Queued {job['id']}: {job['label']}")

    elif args.job_kind == "audit":
        jid = f"a_{int(time.time())}_{uuid.uuid4().hex[:6]}"
        inputs = _stage_inputs(args.server, args.token, jid, args.input or [])
        extra = ["--seed", str(args.seed), "--games", str(args.games), "--iter", str(args.iter)]
        if args.lineup:
            extra += ["--lineup", args.lineup]
        if args.extra_arg:
            extra += args.extra_arg
        out_name = args.out_name or f"audit_{jid}.jsonl"
        spec = {
            "id": jid,
            "type": "audit",
            "label": args.label or out_name,
            "extra_args": extra,
            "env": {"RUIN_MLP_BF16": "1", **base_env},
            "sync_models": True,
            "inputs": inputs,
            "outputs": [out_name],
            "out_dir": args.out_dir or "",
            "timeout_sec": args.timeout,
            "priority": args.priority,
            "worker_filter": args.worker or "",
        }
        job = api_request(args.server, "POST", "/api/jobs", spec, token=args.token)
        created.append(job["id"])
        print(f"Queued {job['id']}: {job['label']}")

    if args.wait and created:
        _wait_for_jobs(args.server, args.token, set(created), poll=3.0)


def _wait_for_jobs(server: str, token: str, target_ids: set[str] | None, poll: float) -> None:
    while True:
        if target_ids is not None:
            # Poll each target job directly via /api/jobs/<jid> so jobs never
            # drop out of /api/status's 50-job tail.
            jobs = []
            for jid in sorted(target_ids):
                jobs.append(api_request(server, "GET", f"/api/jobs/{jid}", token=token))
        else:
            st = api_request(server, "GET", "/api/status", token=token)
            jobs = st["jobs"]
        active = [j for j in jobs if j["status"] in ("pending", "running")]
        done = [j for j in jobs if j["status"] == "done"]
        failed = [j for j in jobs if j["status"] not in ("pending", "running", "done")]
        if not active:
            print(f"All jobs finished: {len(done)} done, {len(failed)} failed/cancelled.")
            if failed:
                for j in failed:
                    print(f"  {j['status'].upper()} {j['id']} ({j['label']}): {j.get('last_error','')}")
                    if j.get("stderr_tail"):
                        print("    stderr:", j["stderr_tail"].splitlines()[-1])
                raise SystemExit(1)
            return
        print(
            f"[wait] active={len(active)} (running={sum(1 for j in active if j['status']=='running')}, "
            f"pending={sum(1 for j in active if j['status']=='pending')}) done={len(done)} failed={len(failed)}",
            flush=True,
        )
        time.sleep(poll)


def cmd_wait(args: argparse.Namespace) -> None:
    _wait_for_jobs(args.server, args.token, set(args.job_id) if args.job_id else None, poll=args.poll)


def cmd_cancel(args: argparse.Namespace) -> None:
    target = "all" if args.all else args.target
    if not target:
        raise SystemExit("Specify a job ID or --all")
    res = api_request(args.server, "POST", "/api/jobs/cancel", {"target": target}, token=args.token)
    print(f"Cancelled {res['cancelled']} job(s).")


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Chaos/Ruin LAN distributed farm server & CLI")
    p.add_argument("--server", default=f"http://127.0.0.1:{DEFAULT_PORT}", help="Server URL for CLI commands")
    p.add_argument("--token", default=os.environ.get("LAN_TOKEN", ""), help="Optional shared secret token")
    sub = p.add_subparsers(dest="cmd", required=True)

    sp = sub.add_parser("serve", help="Run the HTTP coordinator server")
    sp.add_argument("--host", default="0.0.0.0")
    sp.add_argument("--port", type=int, default=DEFAULT_PORT)
    sp.add_argument("--advertise-ip", default="", help="Override auto-detected LAN IP shown in join command")
    sp.add_argument("--mode", choices=["queue", "coord", "idle"], default="queue")
    sp.add_argument("--data-dir", default=str(REPO_ROOT / "packages/ai/data"))
    sp.add_argument("--state-dir", default=str(REPO_ROOT / ".lan-farm"))
    sp.add_argument("--lease-sec", type=float, default=DEFAULT_LEASE_SEC)
    sp.set_defaults(func=cmd_serve)

    st = sub.add_parser("status", help="Show connected Macs and job queue")
    st.set_defaults(func=cmd_status)

    md = sub.add_parser("mode", help="Switch server mode live (queue|coord|idle)")
    md.add_argument("new_mode", choices=["queue", "coord", "idle"])
    md.set_defaults(func=cmd_mode)

    wt = sub.add_parser("wait", help="Wait for active jobs to finish")
    wt.add_argument("job_id", nargs="*")
    wt.add_argument("--poll", type=float, default=3.0)
    wt.set_defaults(func=cmd_wait)

    cn = sub.add_parser("cancel", help="Cancel pending/running job(s)")
    cn.add_argument("target", nargs="?", default="")
    cn.add_argument("--all", action="store_true")
    cn.set_defaults(func=cmd_cancel)

    sb = sub.add_parser("submit", help="Submit general work to connected Macs")
    sb_sub = sb.add_subparsers(dest="job_kind", required=True)

    def add_common(subp: argparse.ArgumentParser) -> None:
        subp.add_argument("--label", default="")
        subp.add_argument("--env", action="append", help="KEY=VAL (repeatable)")
        subp.add_argument("--out-dir", default="", help="Copy returned artifacts into this local directory")
        subp.add_argument("--timeout", type=int, default=3600)
        subp.add_argument("--priority", type=int, default=0)
        subp.add_argument("--worker", default="", help="Pin job to a specific worker ID or name (e.g. 1 or Iains-MBP)")
        subp.add_argument("--wait", action="store_true", help="Block until submitted job(s) finish")

    sh = sb_sub.add_parser("shell", help="Run an arbitrary command in the synced repo")
    sh.add_argument("command", help="Shell command (write outputs to $CHAOS_OUT_DIR)")
    sh.add_argument("--sync-models", action="store_true", help="Sync packages/ai/data models before running")
    sh.add_argument("--input", action="append", help="Stage local file: local_path[:repo_rel_dest]")
    sh.add_argument("--output", action="append", help="Extra repo-relative output file(s) to return")
    sh.add_argument("--shards", type=int, default=1, help="Fan out into N jobs (sets CHAOS_SHARD_IDX/TOTAL)")
    add_common(sh)
    sh.set_defaults(func=cmd_submit)

    co = sb_sub.add_parser("collect", help="Submit self-play data collection batch(es)")
    co.add_argument("--games", type=int, default=16)
    co.add_argument("--batches", type=int, default=1)
    co.add_argument("--iter", type=int, default=1000)
    co.add_argument("--seed", type=int, default=None)
    co.add_argument("--to-inbox", action="store_true", help="Drop returned .jsonl straight into packages/ai/data/inbox/")
    co.add_argument("--extra-arg", action="append", help="Extra arg for collect:parallel (repeatable)")
    add_common(co)
    co.set_defaults(func=cmd_submit)

    au = sb_sub.add_parser("audit", help="Submit an audit-games.ts paired-seed evaluation arm")
    au.add_argument("--seed", type=int, required=True)
    au.add_argument("--games", type=int, default=24)
    au.add_argument("--iter", type=int, default=400)
    au.add_argument("--lineup", default="")
    au.add_argument("--out-name", default="", help="Output filename (e.g. graph_xarm.jsonl)")
    au.add_argument("--input", action="append", help="Stage local file: local_path[:repo_rel_dest]")
    au.add_argument("--extra-arg", action="append")
    add_common(au)
    au.set_defaults(func=cmd_submit)

    return p


def main() -> None:
    parser = build_parser()
    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
