#!/usr/bin/env python3
"""
Self-updating Chaos/Ruin LAN worker daemon.

Normally installed & started via one-liner on any Mac:
    curl -s http://<HOST_LAN_IP>:8765/join.sh | bash

Features:
  - Auto-updates itself when `scripts/lan_worker.py` changes on the server
    (downloads atomically and `os.execv`s in place).
  - Auto-syncs repo source changes via `/api/bundle.tar.gz`, preserving
    `node_modules/` and `packages/ai/data/`, running `pnpm install` only when
    `pnpm-lock.yaml` changes, rebuilding `@ruin/engine` & `@ruin/ai`, and
    recompiling `packages/ai/native/libmlp.dylib` only when `mlp.c` changes.
  - Incrementally syncs model weights, `hof/`, and `ref/` by SHA-256.
  - Executes both general queued jobs (`shell`, `collect`, `audit`,
    `bench_h2h`, `bench_baseline`) and continuous `coord_task` training/H2H
    batches for `distributed-coordinator.sh`.
  - Heartbeats every 15s and cleanly releases any running job on Ctrl-C.
"""

from __future__ import annotations

import argparse
import hashlib
import http.client
import json
import os
import platform
import shutil
import signal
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
from pathlib import Path
from typing import Any


def ts() -> str:
    return time.strftime("%H:%M:%S")


def log(msg: str) -> None:
    print(f"[{ts()}] {msg}", flush=True)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(1 << 20)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def default_worker_procs() -> int:
    ncpu = os.cpu_count() or 4
    if ncpu <= 2:
        return 1
    if ncpu <= 4:
        return ncpu - 1
    return max(2, ncpu - 2)


class HttpClient:
    def __init__(self, server: str, token: str = "") -> None:
        self.server = server.rstrip("/")
        self.token = token

    def _headers(self, extra: dict[str, str] | None = None) -> dict[str, str]:
        h: dict[str, str] = {}
        if self.token:
            h["X-Lan-Token"] = self.token
        if extra:
            h.update(extra)
        return h

    def get_json(self, path: str, timeout: float = 30.0) -> Any:
        req = urllib.request.Request(self.server + path, headers=self._headers(), method="GET")
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def post_json(self, path: str, payload: Any, timeout: float = 30.0) -> Any:
        raw = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(
            self.server + path,
            data=raw,
            headers=self._headers({"Content-Type": "application/json"}),
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def download_file(self, path: str, dest: Path, timeout: float = 180.0) -> int:
        dest.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(prefix=".dl_", dir=str(dest.parent))
        tmp = Path(tmp_name)
        req = urllib.request.Request(self.server + path, headers=self._headers(), method="GET")
        total = 0
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp, os.fdopen(fd, "wb") as out:
                while True:
                    chunk = resp.read(1 << 20)
                    if not chunk:
                        break
                    out.write(chunk)
                    total += len(chunk)
            os.replace(tmp, dest)
            return total
        except Exception:
            try:
                tmp.unlink(missing_ok=True)
            except Exception:
                pass
            raise

    def upload_file(self, path: str, src: Path, timeout: float = 300.0) -> Any:
        parsed = urllib.parse.urlparse(self.server)
        host = parsed.hostname or "127.0.0.1"
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        conn_cls = (
            http.client.HTTPSConnection if parsed.scheme == "https" else http.client.HTTPConnection
        )
        size = src.stat().st_size
        conn = conn_cls(host, port, timeout=timeout)
        try:
            conn.putrequest("POST", path)
            conn.putheader("Content-Type", "application/octet-stream")
            conn.putheader("Content-Length", str(size))
            conn.putheader("Connection", "close")
            if self.token:
                conn.putheader("X-Lan-Token", self.token)
            conn.endheaders()
            with src.open("rb") as f:
                while True:
                    chunk = f.read(1 << 20)
                    if not chunk:
                        break
                    conn.send(chunk)
            resp = conn.getresponse()
            body = resp.read().decode("utf-8", errors="replace")
            if resp.status >= 400:
                raise RuntimeError(f"HTTP {resp.status} uploading {src.name}: {body}")
            return json.loads(body) if body.strip() else {}
        finally:
            conn.close()


def needs_arm64_escape() -> bool:
    """True when running under Rosetta x86_64 Python on an Apple Silicon Mac."""
    if platform.system() != "Darwin" or platform.machine().lower() != "x86_64":
        return False
    try:
        out = subprocess.check_output(
            ["sysctl", "-n", "hw.optional.arm64"], stderr=subprocess.DEVNULL, text=True
        ).strip()
        return out == "1"
    except Exception:
        return False


class WorkerAgent:
    def __init__(self, args: argparse.Namespace) -> None:
        self.args = args
        self.client = HttpClient(args.server, args.token)
        self.work_dir = Path(args.dir).expanduser().resolve()
        self.repo_dir = self.work_dir / "repo"
        self.data_dir = self.repo_dir / "packages" / "ai" / "data"
        self.state_dir = self.work_dir / "state"
        self.work_dir.mkdir(parents=True, exist_ok=True)
        self.state_dir.mkdir(parents=True, exist_ok=True)

        self.name = args.name or socket.gethostname().split(".")[0]
        self.ncpu = os.cpu_count() or 4
        self.procs = args.workers if args.workers and args.workers > 0 else default_worker_procs()
        self._arm64_escape = needs_arm64_escape()
        machine = "arm64" if self._arm64_escape else platform.machine().lower()
        self.arch = f"{platform.system().lower()}-{machine}"

        self.worker_id: int | None = self._load_worker_id()
        self.worker_rev = sha256_file(Path(__file__).resolve())[:16]
        self.code_rev = self._read_text(self.state_dir / "code_rev")

        self._stop = threading.Event()
        self._lock = threading.Lock()
        self._status = "idle"
        self._note = "starting"
        self._current_job: str | None = None
        self._active_proc: subprocess.Popen[str] | None = None
        self._model_hashes: dict[str, tuple[int, int, str]] = {}

    def _read_text(self, path: Path) -> str:
        return path.read_text("utf-8").strip() if path.is_file() else ""

    def _write_text(self, path: Path, val: str) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(val, "utf-8")

    def _load_worker_id(self) -> int | None:
        s = self._read_text(self.state_dir / "worker_id")
        return int(s) if s.isdigit() else None

    def set_activity(self, status: str, note: str, job_id: str | None = None) -> None:
        with self._lock:
            self._status = status
            self._note = note
            self._current_job = job_id

    def _heartbeat_loop(self) -> None:
        while not self._stop.wait(15.0):
            if self.worker_id is None:
                continue
            with self._lock:
                payload = {
                    "status": self._status,
                    "note": self._note,
                    "current_job": self._current_job,
                    "code_rev": self.code_rev,
                    "worker_rev": self.worker_rev,
                }
            try:
                self.client.post_json(f"/api/workers/{self.worker_id}/heartbeat", payload, timeout=10.0)
            except Exception:
                pass

    def handle_signal(self, signum: int, _frame: Any) -> None:
        log(f"received signal {signum}; shutting down cleanly...")
        self._stop.set()
        with self._lock:
            proc = self._active_proc
            jid = self._current_job
        if proc and proc.poll() is None:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
            except Exception:
                try:
                    proc.terminate()
                except Exception:
                    pass
        if jid and self.worker_id is not None:
            try:
                self.client.post_json(
                    f"/api/jobs/{jid}/release",
                    {"worker_id": self.worker_id, "reason": "shutdown"},
                    timeout=5.0,
                )
            except Exception:
                pass
        sys.exit(0)

    def register(self) -> None:
        payload = {
            "worker_id": self.worker_id,
            "name": self.name,
            "host": socket.gethostname(),
            "arch": self.arch,
            "ncpu": self.ncpu,
            "workers": self.procs,
            "code_rev": self.code_rev,
            "worker_rev": self.worker_rev,
        }
        res = self.client.post_json("/api/workers/register", payload)
        self.worker_id = int(res["worker_id"])
        self._write_text(self.state_dir / "worker_id", str(self.worker_id))
        log(
            f"registered as W{self.worker_id} ({self.name}, {self.arch}, "
            f"{self.procs}/{self.ncpu} procs) ← {self.args.server}"
        )

    def _run_cmd(
        self,
        cmd: list[str] | str,
        cwd: Path,
        env: dict[str, str] | None = None,
        timeout: int = 3600,
        shell: bool = False,
        stream_prefix: str = "",
    ) -> tuple[int, str, str, float]:
        full_env = os.environ.copy()
        full_env.setdefault("RUIN_MLP_BF16", "1")
        local_bins = [
            str(self.repo_dir / "packages" / "server" / "node_modules" / ".bin"),
            str(self.repo_dir / "node_modules" / ".bin"),
            str(self.work_dir / "tools" / "node_modules" / ".bin"),
            "/opt/homebrew/bin",
            "/usr/local/bin",
        ]
        full_env["PATH"] = ":".join(local_bins) + ":" + full_env.get("PATH", "")
        if env:
            full_env.update({k: str(v) for k, v in env.items()})
        t0 = time.time()
        run_cmd: list[str] | str = cmd
        run_shell = shell
        if self._arm64_escape:
            if shell:
                run_cmd = ["arch", "-arm64", "/bin/bash", "-c", str(cmd)]
                run_shell = False
            else:
                run_cmd = ["arch", "-arm64", *list(cmd)]
        proc = subprocess.Popen(
            run_cmd,
            cwd=str(cwd),
            env=full_env,
            shell=run_shell,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
        )
        with self._lock:
            self._active_proc = proc

        out_lines: list[str] = []
        err_lines: list[str] = []

        def drain(stream: Any, buf: list[str], is_err: bool) -> None:
            try:
                for line in stream:
                    buf.append(line)
                    if len(buf) > 400:
                        del buf[:100]
                    if stream_prefix:
                        s = line.rstrip("\n")
                        if s:
                            tag = f"{stream_prefix}!" if is_err else stream_prefix
                            print(f"  [{tag}] {s}", flush=True)
            finally:
                try:
                    stream.close()
                except Exception:
                    pass

        t_out = threading.Thread(target=drain, args=(proc.stdout, out_lines, False), daemon=True)
        t_err = threading.Thread(target=drain, args=(proc.stderr, err_lines, True), daemon=True)
        t_out.start()
        t_err.start()

        timed_out = False
        try:
            rc = proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            timed_out = True
            log(f"command timed out after {timeout}s; killing process group...")
            try:
                os.killpg(proc.pid, signal.SIGTERM)
                proc.wait(timeout=10)
            except Exception:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except Exception:
                    pass
                proc.wait()
            rc = 124
        finally:
            with self._lock:
                self._active_proc = None

        t_out.join(timeout=5)
        t_err.join(timeout=5)
        elapsed = time.time() - t0
        stdout_tail = "".join(out_lines)[-8000:]
        stderr_tail = "".join(err_lines)[-8000:]
        if timed_out:
            stderr_tail = (stderr_tail + f"\n[worker] timed out after {timeout}s")[-8000:]
        return rc, stdout_tail, stderr_tail, elapsed

    def _ensure_pnpm(self) -> None:
        tools_bin = self.work_dir / "tools" / "node_modules" / ".bin" / "pnpm"
        if tools_bin.is_file() or shutil.which("pnpm"):
            return
        log("  pnpm not found — installing local pnpm into ~/.chaos-worker/tools...")
        tools_dir = self.work_dir / "tools"
        tools_dir.mkdir(parents=True, exist_ok=True)
        rc, out, err, el = self._run_cmd(
            ["npm", "--prefix", str(tools_dir), "install", "--no-audit", "--no-fund", "pnpm"],
            cwd=tools_dir,
            timeout=300,
        )
        if rc != 0 or not tools_bin.is_file():
            raise RuntimeError(f"failed to bootstrap pnpm via npm (rc={rc}):\n{out}\n{err}")
        log(f"  local pnpm installed in {el:.1f}s")

    def check_self_and_code_update(self) -> None:
        meta = self.client.get_json("/api/meta", timeout=15.0)
        srv_worker_rev = meta.get("worker_rev", "")
        if srv_worker_rev and srv_worker_rev != self.worker_rev:
            if self.args.exit_on_offline:
                log(
                    f"worker agent update available ({self.worker_rev[:8]} → {srv_worker_rev[:8]}); "
                    "exiting so outer supervisor refreshes..."
                )
                sys.exit(0)
            log(f"worker agent update available ({self.worker_rev[:8]} → {srv_worker_rev[:8]}), updating...")
            self_path = Path(__file__).resolve()
            self.client.download_file("/worker.py", self_path)
            os.chmod(self_path, 0o755)
            log("re-execing updated worker.py...")
            os.execv(sys.executable, [sys.executable, "-u", str(self_path), *sys.argv[1:]])

        srv_code_rev = meta.get("code_rev", "")
        if srv_code_rev and (srv_code_rev != self.code_rev or not (self.repo_dir / "package.json").is_file()):
            self.sync_and_build_code(srv_code_rev)

    def sync_and_build_code(self, target_rev: str) -> None:
        self.set_activity("busy", f"updating code → {target_rev[:8]}")
        log(f"syncing code bundle ({self.code_rev[:8] or 'init'} → {target_rev[:8]})...")
        self.repo_dir.mkdir(parents=True, exist_ok=True)
        bundle_tgz = self.state_dir / "bundle.tar.gz"
        nbytes = self.client.download_file("/api/bundle.tar.gz", bundle_tgz)
        log(f"  downloaded bundle ({nbytes / 1024:.0f} KB)")

        old_manifest_path = self.repo_dir / ".bundle_manifest.json"
        old_files: set[str] = set()
        if old_manifest_path.is_file():
            try:
                old_files = set(json.loads(old_manifest_path.read_text("utf-8")).get("files", []))
            except Exception:
                pass

        # Safe extraction into repo_dir (never touches node_modules/ or packages/ai/data/).
        with tarfile.open(bundle_tgz, "r:gz") as tf:
            for member in tf.getmembers():
                if member.name.startswith("/") or ".." in Path(member.name).parts:
                    continue
                if member.isfile():
                    dest = self.repo_dir / member.name
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    src_f = tf.extractfile(member)
                    if src_f is not None:
                        data = src_f.read()
                        # Only rewrite if bytes differ so tsc / make mtimes stay clean.
                        if not dest.is_file() or dest.read_bytes() != data:
                            dest.write_bytes(data)
                            os.chmod(dest, member.mode & 0o777 or 0o644)

        new_files: set[str] = set()
        if old_manifest_path.is_file():
            try:
                new_files = set(json.loads(old_manifest_path.read_text("utf-8")).get("files", []))
            except Exception:
                pass
        for stale in old_files - new_files:
            p = self.repo_dir / stale
            if p.is_file():
                p.unlink(missing_ok=True)

        # 1. pnpm install only when lockfile changed or node_modules missing.
        self._ensure_pnpm()
        lock_file = self.repo_dir / "pnpm-lock.yaml"
        lock_hash = sha256_file(lock_file)[:16] if lock_file.is_file() else ""
        prev_lock = self._read_text(self.state_dir / "lock_hash")
        if lock_hash != prev_lock or not (self.repo_dir / "node_modules").is_dir():
            log("  running pnpm install --frozen-lockfile...")
            rc, out, err, el = self._run_cmd(
                ["pnpm", "install", "--frozen-lockfile"], cwd=self.repo_dir, timeout=600
            )
            if rc != 0:
                raise RuntimeError(f"pnpm install failed (rc={rc}):\n{out}\n{err}")
            self._write_text(self.state_dir / "lock_hash", lock_hash)
            log(f"  pnpm install done in {el:.1f}s")

        # 2. Build @ruin/engine and @ruin/ai (fast incremental tsc).
        log("  building @ruin/engine and @ruin/ai...")
        rc, out, err, el = self._run_cmd(
            "pnpm --filter engine build && pnpm --filter ai build",
            cwd=self.repo_dir,
            shell=True,
            timeout=300,
        )
        if rc != 0:
            raise RuntimeError(f"ts build failed (rc={rc}):\n{out}\n{err}")
        log(f"  ts build done in {el:.1f}s")

        # 3. Build native libmlp (clang on macOS, gcc on Linux) if mlp.c changed or lib missing.
        native_dir = self.repo_dir / "packages" / "ai" / "native"
        mlp_c = native_dir / "mlp.c"
        ext = "dylib" if platform.system() == "Darwin" else "so"
        lib_path = native_dir / f"libmlp.{ext}"
        if mlp_c.is_file() and (shutil.which("clang") or shutil.which("gcc")):
            c_hash = sha256_file(mlp_c)[:16]
            prev_c = self._read_text(self.state_dir / "native_hash")
            if c_hash != prev_c or not lib_path.is_file():
                log(f"  compiling native {lib_path.name}...")
                rc, out, err, el = self._run_cmd(
                    ["make", "-C", str(native_dir), "clean", "all"],
                    cwd=self.repo_dir,
                    timeout=120,
                )
                if rc == 0 and lib_path.is_file():
                    self._write_text(self.state_dir / "native_hash", c_hash)
                    log(f"  native {lib_path.name} built in {el:.1f}s")
                else:
                    log(f"  warning: native build failed (falling back to JS): {err.strip()}")

        self.code_rev = target_rev
        self._write_text(self.state_dir / "code_rev", target_rev)
        log(f"code ready at rev {target_rev[:8]}")

    def _local_model_sha(self, rel: str, path: Path) -> str:
        st = path.stat()
        prev = self._model_hashes.get(rel)
        if prev and prev[0] == st.st_size and prev[1] == st.st_mtime_ns:
            return prev[2]
        d = sha256_file(path)
        self._model_hashes[rel] = (st.st_size, st.st_mtime_ns, d)
        return d

    def sync_models(self) -> int:
        self.data_dir.mkdir(parents=True, exist_ok=True)
        (self.data_dir / "hof").mkdir(exist_ok=True)
        (self.data_dir / "ref").mkdir(exist_ok=True)
        manifest: dict[str, dict[str, Any]] = self.client.get_json("/api/models/manifest")["files"]

        downloaded = 0
        for rel, meta in manifest.items():
            dest = self.data_dir / rel
            want_sha = meta["sha256"]
            if dest.is_file():
                try:
                    if self._local_model_sha(rel, dest) == want_sha:
                        continue
                except Exception:
                    pass
            url = "/api/models/" + urllib.parse.quote(rel, safe="/")
            self.client.download_file(url, dest)
            self._local_model_sha(rel, dest)
            downloaded += 1

        # Remove stale files in hof/, ref/, and top-level model_*.json that no longer exist on server.
        for sub in ("hof", "ref"):
            d = self.data_dir / sub
            if d.is_dir():
                for p in list(d.iterdir()):
                    if p.is_file() and f"{sub}/{p.name}" not in manifest:
                        p.unlink(missing_ok=True)
                    elif sub == "hof" and p.is_dir():
                        for f in list(p.iterdir()):
                            if f.is_file() and f"{sub}/{p.name}/{f.name}" not in manifest:
                                f.unlink(missing_ok=True)
        for name in (
            "model.json",
            "model_xarm.json",
            "model_gormen.json",
            "model_tenzen.json",
            "model_lasha.json",
            "hof_mix.txt",
        ):
            p = self.data_dir / name
            if p.is_file() and name not in manifest:
                p.unlink(missing_ok=True)

        if downloaded:
            log(f"  synced {downloaded} updated model/config file(s)")
        return downloaded

    def _download_job_inputs(self, job: dict[str, Any]) -> None:
        jid = job["id"]
        for item in job.get("inputs") or []:
            stage_name = item["name"]
            dest_rel = item["dest"]
            if dest_rel.startswith("/") or ".." in Path(dest_rel).parts:
                raise ValueError(f"Unsafe input dest: {dest_rel}")
            dest = self.repo_dir / dest_rel
            url = f"/api/inputs/{urllib.parse.quote(jid)}/{urllib.parse.quote(stage_name)}"
            nbytes = self.client.download_file(url, dest)
            log(f"  staged input {dest_rel} ({nbytes / 1024:.0f} KB)")

    def _upload_job_artifacts(self, jid: str, out_dir: Path, explicit_outputs: list[str]) -> list[str]:
        uploaded: list[str] = []
        seen: set[Path] = set()

        def send_one(path: Path, name: str) -> None:
            res_p = path.resolve()
            if res_p in seen or not path.is_file():
                return
            seen.add(res_p)
            url = f"/api/jobs/{urllib.parse.quote(jid)}/artifact?filename={urllib.parse.quote(name)}"
            self.client.upload_file(url, path)
            uploaded.append(name)
            log(f"  uploaded artifact {name} ({path.stat().st_size / 1024:.1f} KB)")

        if out_dir.is_dir():
            for p in sorted(out_dir.rglob("*")):
                if p.is_file() and not p.name.startswith("."):
                    rel = p.relative_to(out_dir).as_posix()
                    send_one(p, rel)

        for rel in explicit_outputs:
            p = self.repo_dir / rel
            if p.is_file():
                send_one(p, Path(rel).name)
        return uploaded

    def run_job(self, job: dict[str, Any]) -> None:
        jid = job["id"]
        jtype = job["type"]
        label = job.get("label") or jtype
        timeout = int(job.get("timeout_sec") or 3600)
        self.set_activity("busy", f"{jtype}:{label}", job_id=jid)
        log(f"▶ job {jid} [{jtype}] {label}")

        out_dir = Path(tempfile.mkdtemp(prefix=f"job_{jid}_", dir=str(self.state_dir)))
        rc = 1
        out_tail = ""
        err_tail = ""
        elapsed = 0.0
        artifacts: list[str] = []

        try:
            if job.get("sync_models") or jtype in ("collect", "audit", "bench_h2h", "bench_baseline"):
                self.sync_models()
            self._download_job_inputs(job)

            env = {
                "CHAOS_OUT_DIR": str(out_dir),
                "CHAOS_WORKERS": str(self.procs),
                "CHAOS_WORKER_ID": str(self.worker_id),
                "CHAOS_JOB_ID": jid,
                "RUIN_MLP_BF16": "1",
            }
            env.update({k: str(v) for k, v in (job.get("env") or {}).items()})

            if jtype == "shell":
                rc, out_tail, err_tail, elapsed = self._run_cmd(
                    job["cmd"],
                    cwd=self.repo_dir,
                    env=env,
                    timeout=timeout,
                    shell=True,
                    stream_prefix=jid[:8],
                )
                if rc == 0:
                    artifacts = self._upload_job_artifacts(jid, out_dir, job.get("outputs") or [])

            elif jtype == "collect":
                games = int(job.get("games") or 16)
                mcts_iter = int(job.get("iter") or 1000)
                seed = int(job.get("seed") or int(time.time()))
                out_file = out_dir / f"training_W{self.worker_id}_{jid}_s{seed}.jsonl"
                cmd = [
                    "pnpm",
                    "collect:parallel",
                    "--games",
                    str(games),
                    "--seed",
                    str(seed),
                    "--workers",
                    str(self.procs),
                    "--iter",
                    str(mcts_iter),
                    "--dirichlet-weight",
                    "0.25",
                    "--hof-mix",
                    "0.15",
                    "--temp-rounds",
                    "3",
                    "--out",
                    str(out_file),
                    *(job.get("extra_args") or []),
                ]
                rc, out_tail, err_tail, elapsed = self._run_cmd(
                    cmd, cwd=self.repo_dir, env=env, timeout=timeout, stream_prefix=jid[:8]
                )
                if rc == 0 and out_file.is_file() and out_file.stat().st_size > 0:
                    artifacts = self._upload_job_artifacts(jid, out_dir, [])
                elif rc == 0:
                    rc = 1
                    err_tail += "\n[worker] collect produced empty file"

            elif jtype == "audit":
                outs = job.get("outputs") or [f"audit_{jid}.jsonl"]
                out_file = out_dir / Path(outs[0]).name
                cmd = [
                    "tsx",
                    "packages/server/src/scripts/audit-games.ts",
                    *(job.get("extra_args") or []),
                    "--out",
                    str(out_file),
                ]
                rc, out_tail, err_tail, elapsed = self._run_cmd(
                    cmd, cwd=self.repo_dir, env=env, timeout=timeout, stream_prefix=jid[:8]
                )
                if rc == 0 and out_file.is_file():
                    artifacts = self._upload_job_artifacts(jid, out_dir, [])

            else:
                err_tail = f"Unknown job type: {jtype}"
                rc = 2
        except Exception as e:
            err_tail = f"{err_tail}\n[worker exception] {e}"
            rc = 1
        finally:
            shutil.rmtree(out_dir, ignore_errors=True)

        log(f"■ job {jid} finished rc={rc} in {elapsed:.1f}s (artifacts={len(artifacts)})")
        try:
            self.client.post_json(
                f"/api/jobs/{urllib.parse.quote(jid)}/complete",
                {
                    "worker_id": self.worker_id,
                    "exit_code": rc,
                    "elapsed_sec": elapsed,
                    "stdout_tail": out_tail,
                    "stderr_tail": err_tail,
                    "artifacts": artifacts,
                },
            )
        except Exception as e:
            log(f"  ! failed to report job completion: {e}")
        self.set_activity("idle", f"finished {jid}")

    def run_coord_task(self, claim: dict[str, Any]) -> None:
        cfg: dict[str, Any] = claim["config"]
        task = cfg.get("task", "collect")
        cfg_iter = int(cfg.get("iter", 0))
        batch = int(claim["batch"])
        seed = int(claim["seed"])
        ts_int = int(time.time())

        self.set_activity("busy", f"coord:{task} iter={cfg_iter} b={batch}")
        self.sync_models()

        env = {
            "RUIN_MLP_BF16": "1",
            "HOF_MIX": "0.15",
            "TEMP_ROUNDS": "3",
            "XARM_SUPPRESSION_LAMBDA": str(cfg.get("xarm_suppression_lambda", 0)),
            "RANK_BLEND_WEIGHT": str(cfg.get("rank_blend_weight", 0)),
            "PROGRESS_TARGET_MODE": str(cfg.get("progress_target_mode", "relative")),
            "XARM_CLOCK_PENALTY": str(cfg.get("xarm_clock_penalty", 0.25)),
            "NON_XARM_FIELD_PENALTY": str(cfg.get("non_xarm_field_penalty", 0.125)),
            "RUIN_PRESSURE_LAMBDA": str(cfg.get("ruin_pressure_lambda", 0.08)),
            "RUIN_PRESSURE_MAX_ROUND": str(cfg.get("ruin_pressure_max_round", 3)),
            "XARM_TARGET_MODE": str(cfg.get("xarm_target_mode", "rank")),
            "WINNER_BONUS_WEIGHT": str(cfg.get("winner_bonus_weight", 0.2)),
        }
        tmp_dir = Path(tempfile.mkdtemp(prefix=f"coord_{task}_", dir=str(self.state_dir)))
        try:
            if task == "collect":
                games = int(self.args.games_per_batch)
                fname = f"training_W{self.worker_id}_b{batch:05d}_t{ts_int}.jsonl"
                out_file = tmp_dir / fname
                log(f"▶ coord collect b={batch} ({games}g, seed={seed}, iter={cfg_iter})")
                cmd = [
                    "pnpm",
                    "collect:parallel",
                    "--games",
                    str(games),
                    "--seed",
                    str(seed),
                    "--workers",
                    str(self.procs),
                    "--epsilon",
                    "0",
                    "--league-size",
                    "0",
                    "--hof-mix",
                    "0.15",
                    "--temp-rounds",
                    "3",
                    "--dirichlet-weight",
                    "0.25",
                    "--full-search-prob",
                    str(cfg.get("policy_full_search_prob_xarm", 0.10)),
                    "--full-search-important-bonus",
                    str(cfg.get("policy_full_search_important_bonus_xarm", 0.20)),
                    "--full-search-prob-non-xarm",
                    str(cfg.get("policy_full_search_prob_non_xarm", 0.22)),
                    "--full-search-important-bonus-non-xarm",
                    str(cfg.get("policy_full_search_important_bonus_non_xarm", 0.35)),
                    "--iter",
                    "1000",
                    "--out",
                    str(out_file),
                ]
                rc, _, err, el = self._run_cmd(cmd, cwd=self.repo_dir, env=env, timeout=2400)
                if rc == 0 and out_file.is_file() and out_file.stat().st_size > 0:
                    lines = sum(1 for _ in out_file.open("rb"))
                    q = urllib.parse.urlencode({"dest": "inbox", "filename": fname, "worker_id": self.worker_id})
                    self.client.upload_file(f"/api/coord/upload?{q}", out_file)
                    log(f"  ✓ uploaded {fname} ({lines} samples in {el:.1f}s)")
                else:
                    log(f"  ! collect failed rc={rc}: {err.strip()[-300:]}")
                    time.sleep(10)

            elif task == "bench_h2h":
                power = cfg.get("current_power", "")
                if not power:
                    time.sleep(5)
                    return
                games = int(cfg.get("games_per_box", 16))
                mcts_iter = int(cfg.get("mcts_iter", 1000))
                fname = f"bench_h2h_{power}_W{self.worker_id}_b{batch:05d}_t{ts_int}.json"
                out_file = tmp_dir / fname
                log(f"▶ coord bench_h2h {power} b={batch} ({games}g, seed={seed}, iter={mcts_iter})")
                cmd = [
                    "tsx",
                    "packages/server/src/scripts/bench-h2h-parallel.ts",
                    "--current-power",
                    power,
                    "--games",
                    str(games),
                    "--seed",
                    str(seed),
                    "--iter",
                    str(mcts_iter),
                    "--workers",
                    str(self.procs),
                    "--ref-dir",
                    str(self.data_dir / "ref"),
                    "--out",
                    str(out_file),
                ]
                rc, _, err, el = self._run_cmd(cmd, cwd=self.repo_dir, env=env, timeout=2400)
                if rc == 0 and out_file.is_file():
                    q = urllib.parse.urlencode(
                        {"dest": f"bench_inbox_{power}", "filename": fname, "worker_id": self.worker_id}
                    )
                    self.client.upload_file(f"/api/coord/upload?{q}", out_file)
                    log(f"  ✓ uploaded {fname} ({el:.1f}s)")
                else:
                    log(f"  ! bench_h2h failed rc={rc}: {err.strip()[-300:]}")
                    time.sleep(10)

            elif task == "bench_baseline":
                games = int(cfg.get("games_per_box", 16))
                mcts_iter = int(cfg.get("mcts_iter", 1000))
                fname = f"bench_baseline_W{self.worker_id}_b{batch:05d}_t{ts_int}.json"
                out_file = tmp_dir / fname
                log(f"▶ coord bench_baseline b={batch} ({games}g, seed={seed}, iter={mcts_iter})")
                cmd = [
                    "tsx",
                    "packages/server/src/scripts/bench-h2h-parallel.ts",
                    "--baseline",
                    "--games",
                    str(games),
                    "--seed",
                    str(seed),
                    "--iter",
                    str(mcts_iter),
                    "--workers",
                    str(self.procs),
                    "--ref-dir",
                    str(self.data_dir / "ref"),
                    "--out",
                    str(out_file),
                ]
                rc, _, err, el = self._run_cmd(cmd, cwd=self.repo_dir, env=env, timeout=2400)
                if rc == 0 and out_file.is_file():
                    q = urllib.parse.urlencode(
                        {"dest": "bench_inbox_baseline", "filename": fname, "worker_id": self.worker_id}
                    )
                    self.client.upload_file(f"/api/coord/upload?{q}", out_file)
                    log(f"  ✓ uploaded {fname} ({el:.1f}s)")
                else:
                    log(f"  ! bench_baseline failed rc={rc}: {err.strip()[-300:]}")
                    time.sleep(10)
            else:
                time.sleep(5)
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)
            self.set_activity("idle", "waiting")

    def run_forever(self) -> None:
        signal.signal(signal.SIGINT, self.handle_signal)
        signal.signal(signal.SIGTERM, self.handle_signal)

        hb = threading.Thread(target=self._heartbeat_loop, daemon=True)
        hb.start()

        backoff = 3.0
        offline_streak = 0
        while not self._stop.is_set():
            try:
                if self.worker_id is None:
                    self.register()
                self.check_self_and_code_update()
                claim = self.client.post_json(
                    "/api/work/claim",
                    {
                        "worker_id": self.worker_id,
                        "name": self.name,
                        "host": socket.gethostname(),
                        "arch": self.arch,
                        "ncpu": self.ncpu,
                        "workers": self.procs,
                        "code_rev": self.code_rev,
                        "worker_rev": self.worker_rev,
                    },
                    timeout=20.0,
                )
                backoff = 3.0
                offline_streak = 0
                kind = claim.get("kind", "idle")
                if kind == "job":
                    self.run_job(claim["job"])
                elif kind == "coord_task":
                    self.run_coord_task(claim)
                else:
                    self.set_activity("idle", f"waiting ({claim.get('mode', 'queue')} mode)")
                    self._stop.wait(float(claim.get("sleep", 4)))
            except urllib.error.HTTPError as e:
                if self.args.exit_on_offline and e.code == 404:
                    log("coordinator switched to another project (HTTP 404); returning to outer supervisor.")
                    return
                log(f"coordinator HTTP {e.code}; retrying in {backoff:.0f}s...")
                self._stop.wait(backoff)
                backoff = min(30.0, backoff * 1.5)
            except urllib.error.URLError as e:
                offline_streak += 1
                if self.args.exit_on_offline and offline_streak >= 3:
                    log("coordinator offline; returning to 0%-CPU outer supervisor.")
                    return
                log(f"coordinator unreachable ({e.reason}); retrying in {backoff:.0f}s...")
                self._stop.wait(backoff)
                backoff = min(30.0, backoff * 1.5)
            except Exception as e:
                log(f"error in worker loop: {e}; retrying in {backoff:.0f}s...")
                self._stop.wait(backoff)
                backoff = min(30.0, backoff * 1.5)


def main() -> None:
    p = argparse.ArgumentParser(description="Chaos/Ruin LAN worker daemon")
    p.add_argument("--server", required=True, help="Coordinator URL (e.g. http://192.168.1.42:8765)")
    p.add_argument("--dir", default=str(Path.home() / ".chaos-worker"), help="Worker install directory")
    p.add_argument("--name", default="", help="Display name for this Mac")
    p.add_argument("--workers", type=int, default=0, help="Local parallel game workers (0 = auto ncpu-2)")
    p.add_argument("--games-per-batch", type=int, default=16, help="Games per coord-mode collection batch")
    p.add_argument("--token", default="", help="Optional shared secret token")
    p.add_argument(
        "--exit-on-offline",
        action="store_true",
        help="Exit cleanly if coordinator goes offline or switches projects (for outer 1871 supervisor)",
    )
    args = p.parse_args()
    WorkerAgent(args).run_forever()


if __name__ == "__main__":
    main()
