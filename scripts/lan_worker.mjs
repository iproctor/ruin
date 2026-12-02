#!/usr/bin/env node
/**
 * Self-updating Chaos/Ruin LAN worker daemon (pure Node.js ESM, zero deps).
 *
 * Works seamlessly in TWO ways without needing python3 on remote Macs:
 *   1. Auto-served at GET /worker.mjs to standing Macs already running ../1871's
 *      `curl -s http://<host>:8765/join.sh | bash` supervisor loop (ZERO restarts!).
 *   2. Directly via Chaos's own `curl -s http://<host>:8765/join.sh | bash`.
 *
 * Features:
 *   - Auto-syncs repo source via /api/bundle.tar.gz (preserving node_modules & data).
 *   - Auto-installs local pnpm into ~/.chaos-worker/tools if pnpm isn't installed.
 *   - Builds @ruin/engine & @ruin/ai, and compiles packages/ai/native/libmlp.dylib
 *     (or downloads a matching precompiled native lib from coordinator if no clang).
 *   - Incrementally syncs model weights, hof/, and ref/ by SHA-256.
 *   - Executes general queued jobs (`shell`, `collect`, `audit`, `bench_h2h`,
 *     `bench_baseline`) and continuous `coord_task` batches for distributed-coordinator.sh.
 *   - Cleanly returns to the outer supervisor on coordinator shutdown, project switch
 *     (e.g. back to 1871), or worker update.
 */

import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { cpus, homedir, hostname, platform, arch as osArch } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function ts() {
  return new Date().toTimeString().slice(0, 8);
}

function log(msg) {
  console.log(`[${ts()}] ${msg}`);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function readText(filePath) {
  return existsSync(filePath) ? readFileSync(filePath, 'utf8').trim() : '';
}

function writeText(filePath, val) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, String(val), 'utf8');
}

function parseCliArgs() {
  const argv = process.argv.slice(2);
  const opts = {
    server: '',
    dir: process.env.CHAOS_WORKER_DIR || join(homedir(), '.chaos-worker'),
    name: process.env.WORKER_NAME || hostname().replace(/\.local$/, ''),
    workers: 0,
    gamesPerBatch: Number(process.env.GAMES_PER_BATCH || '16'),
    token: process.env.LAN_TOKEN || '',
    exitOnOffline: false,
    expectedHash: '',
  };

  // Support 1871 positional invocation:
  //   node worker.mjs <serverUrl> [numWorkers] [bundleHash]
  if (argv[0] && !argv[0].startsWith('--')) {
    opts.server = argv[0].replace(/\/+$/, '');
    if (argv[1] && /^\d+$/.test(argv[1])) opts.workers = Number(argv[1]);
    if (argv[2]) opts.expectedHash = argv[2];
    opts.exitOnOffline = true;
    return opts;
  }

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--server') opts.server = (argv[++i] ?? '').replace(/\/+$/, '');
    else if (a === '--dir') opts.dir = argv[++i] ?? opts.dir;
    else if (a === '--name') opts.name = argv[++i] ?? opts.name;
    else if (a === '--workers') opts.workers = Number(argv[++i] ?? '0');
    else if (a === '--games-per-batch') opts.gamesPerBatch = Number(argv[++i] ?? '16');
    else if (a === '--token') opts.token = argv[++i] ?? '';
    else if (a === '--exit-on-offline') opts.exitOnOffline = true;
    else if (a === '--expected-hash') opts.expectedHash = argv[++i] ?? '';
  }
  if (!opts.workers && process.env.WORKERS && /^\d+$/.test(process.env.WORKERS)) {
    opts.workers = Number(process.env.WORKERS);
  }
  return opts;
}

const OPTS = parseCliArgs();
if (!OPTS.server) {
  console.error('Usage: node lan_worker.mjs --server http://<host>:8765');
  process.exit(1);
}

const SELF_PATH = fileURLToPath(import.meta.url);
const WORK_DIR = resolve(OPTS.dir);
const REPO_DIR = join(WORK_DIR, 'repo');
const DATA_DIR = join(REPO_DIR, 'packages', 'ai', 'data');
const STATE_DIR = join(WORK_DIR, 'state');
const TOOLS_DIR = join(WORK_DIR, 'tools');
mkdirSync(STATE_DIR, { recursive: true });

const NCPU = cpus().length || 4;
const PROCS = OPTS.workers > 0 ? OPTS.workers : NCPU <= 2 ? 1 : NCPU <= 4 ? NCPU - 1 : Math.max(2, NCPU - 2);
const ARCH_LABEL = `${platform()}-${osArch()}`;
const WORKER_REV = sha256File(SELF_PATH).slice(0, 16);

let workerId = (() => {
  const s = readText(join(STATE_DIR, 'worker_id'));
  return /^\d+$/.test(s) ? Number(s) : null;
})();
let codeRev = readText(join(STATE_DIR, 'code_rev'));
let activity = { status: 'idle', note: 'starting', current_job: null };
let activeChild = null;
let stopping = false;
const modelHashCache = new Map(); // rel -> { size, mtimeMs, sha }

function buildEnv(extra = {}) {
  const extraPaths = [
    join(REPO_DIR, 'packages', 'server', 'node_modules', '.bin'),
    join(REPO_DIR, 'node_modules', '.bin'),
    join(TOOLS_DIR, 'node_modules', '.bin'),
    dirname(process.execPath),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    join(homedir(), '.local', 'bin'),
    join(homedir(), '.volta', 'bin'),
  ];
  const nvmDir = join(homedir(), '.nvm', 'versions', 'node');
  if (existsSync(nvmDir)) {
    try {
      const vers = readdirSync(nvmDir).sort();
      if (vers.length > 0) extraPaths.push(join(nvmDir, vers[vers.length - 1], 'bin'));
    } catch {}
  }
  return {
    ...process.env,
    RUIN_MLP_BF16: '1',
    PATH: [...extraPaths, process.env.PATH ?? ''].filter(Boolean).join(':'),
    ...extra,
  };
}

function hasCmd(cmd, env) {
  try {
    execFileSync('/bin/sh', ['-c', `command -v "${cmd}" >/dev/null 2>&1`], { env, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function authHeaders(extra = {}) {
  const h = { connection: 'close', ...extra };
  if (OPTS.token) h['X-Lan-Token'] = OPTS.token;
  return h;
}

async function apiGetJson(path, timeoutMs = 20_000) {
  const res = await fetch(`${OPTS.server}${path}`, {
    headers: authHeaders(),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} GET ${path}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

async function apiPostJson(path, body, timeoutMs = 20_000) {
  const res = await fetch(`${OPTS.server}${path}`, {
    method: 'POST',
    headers: authHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    const err = new Error(`HTTP ${res.status} POST ${path}: ${txt}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

async function downloadFile(path, dest, timeoutMs = 180_000) {
  mkdirSync(dirname(dest), { recursive: true });
  const res = await fetch(`${OPTS.server}${path}`, {
    headers: authHeaders(),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} downloading ${path}`);
    err.status = res.status;
    throw err;
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const tmp = `${dest}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, buf);
  renameSync(tmp, dest);
  return buf.length;
}

async function uploadFile(path, src, timeoutMs = 300_000) {
  const buf = readFileSync(src);
  const res = await fetch(`${OPTS.server}${path}`, {
    method: 'POST',
    headers: authHeaders({
      'content-type': 'application/octet-stream',
      'content-length': String(buf.length),
    }),
    body: buf,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status} uploading ${basename(src)}: ${txt}`);
  }
  return res.json();
}

function runCmd(cmd, { cwd = REPO_DIR, env = {}, timeoutSec = 3600, shell = false, prefix = '' } = {}) {
  return new Promise((res) => {
    const fullEnv = buildEnv(env);
    const t0 = Date.now();
    const bin = shell ? '/bin/bash' : cmd[0];
    const args = shell ? ['-c', cmd] : cmd.slice(1);
    const child = spawn(bin, args, {
      cwd,
      env: fullEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    activeChild = child;

    const outLines = [];
    const errLines = [];
    const pushLines = (chunk, buf, isErr) => {
      const text = chunk.toString('utf8');
      buf.push(text);
      if (buf.length > 400) buf.splice(0, 100);
      if (prefix) {
        for (const line of text.split(/\r?\n/)) {
          if (line.trim()) console.log(`  [${isErr ? `${prefix}!` : prefix}] ${line}`);
        }
      }
    };
    child.stdout.on('data', (c) => pushLines(c, outLines, false));
    child.stderr.on('data', (c) => pushLines(c, errLines, true));

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      log(`command timed out after ${timeoutSec}s; killing process group...`);
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {}
      setTimeout(() => {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {}
      }, 5000);
    }, timeoutSec * 1000);

    child.on('error', (err) => {
      clearTimeout(timer);
      if (activeChild === child) activeChild = null;
      res({
        rc: 1,
        out: outLines.join('').slice(-8000),
        err: `${errLines.join('')}\n${err.message}`.slice(-8000),
        elapsed: (Date.now() - t0) / 1000,
      });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (activeChild === child) activeChild = null;
      const errStr = timedOut
        ? `${errLines.join('')}\n[worker] timed out after ${timeoutSec}s`
        : errLines.join('');
      res({
        rc: timedOut ? 124 : (code ?? 1),
        out: outLines.join('').slice(-8000),
        err: errStr.slice(-8000),
        elapsed: (Date.now() - t0) / 1000,
      });
    });
  });
}

async function ensurePnpm() {
  const env = buildEnv();
  if (hasCmd('pnpm', env)) return;
  log('  pnpm not found — installing local pnpm into ~/.chaos-worker/tools...');
  mkdirSync(TOOLS_DIR, { recursive: true });
  const r = await runCmd(['npm', '--prefix', TOOLS_DIR, 'install', '--no-audit', '--no-fund', 'pnpm'], {
    cwd: TOOLS_DIR,
    timeoutSec: 300,
  });
  if (r.rc !== 0) throw new Error(`failed to install local pnpm (rc=${r.rc}): ${r.err}`);
  log(`  local pnpm installed in ${r.elapsed.toFixed(1)}s`);
}

async function syncAndBuildCode(targetRev) {
  activity = { status: 'busy', note: `updating code → ${targetRev.slice(0, 8)}`, current_job: null };
  log(`syncing code bundle (${codeRev.slice(0, 8) || 'init'} → ${targetRev.slice(0, 8)})...`);
  mkdirSync(REPO_DIR, { recursive: true });
  const bundleTgz = join(STATE_DIR, 'bundle.tar.gz');
  const nbytes = await downloadFile('/api/bundle.tar.gz', bundleTgz);
  log(`  downloaded bundle (${Math.round(nbytes / 1024)} KB)`);

  const manifestPath = join(REPO_DIR, '.bundle_manifest.json');
  let oldFiles = new Set();
  if (existsSync(manifestPath)) {
    try {
      oldFiles = new Set(JSON.parse(readFileSync(manifestPath, 'utf8')).files ?? []);
    } catch {}
  }

  const tarRes = await runCmd(['tar', '-xzf', bundleTgz, '-C', REPO_DIR], { cwd: WORK_DIR, timeoutSec: 120 });
  if (tarRes.rc !== 0) throw new Error(`tar extract failed: ${tarRes.err}`);

  let newFiles = new Set();
  if (existsSync(manifestPath)) {
    try {
      newFiles = new Set(JSON.parse(readFileSync(manifestPath, 'utf8')).files ?? []);
    } catch {}
  }
  for (const stale of oldFiles) {
    if (!newFiles.has(stale)) {
      const p = join(REPO_DIR, stale);
      if (existsSync(p)) {
        try {
          unlinkSync(p);
        } catch {}
      }
    }
  }

  // 1. pnpm install only when lockfile changed or node_modules missing
  await ensurePnpm();
  const lockFile = join(REPO_DIR, 'pnpm-lock.yaml');
  const lockHash = existsSync(lockFile) ? sha256File(lockFile).slice(0, 16) : '';
  const prevLock = readText(join(STATE_DIR, 'lock_hash'));
  if (lockHash !== prevLock || !existsSync(join(REPO_DIR, 'node_modules'))) {
    log('  running pnpm install --frozen-lockfile...');
    const r = await runCmd(['pnpm', 'install', '--frozen-lockfile'], { cwd: REPO_DIR, timeoutSec: 600 });
    if (r.rc !== 0) throw new Error(`pnpm install failed (rc=${r.rc}):\n${r.out}\n${r.err}`);
    writeText(join(STATE_DIR, 'lock_hash'), lockHash);
    log(`  pnpm install done in ${r.elapsed.toFixed(1)}s`);
  }

  // 2. Build @ruin/engine and @ruin/ai
  log('  building @ruin/engine and @ruin/ai...');
  const br = await runCmd('pnpm --filter engine build && pnpm --filter ai build', {
    cwd: REPO_DIR,
    shell: true,
    timeoutSec: 300,
  });
  if (br.rc !== 0) throw new Error(`ts build failed (rc=${br.rc}):\n${br.out}\n${br.err}`);
  log(`  ts build done in ${br.elapsed.toFixed(1)}s`);

  // 3. Native libmlp (compile locally if clang/gcc works, else try prebuilt from coordinator)
  const nativeDir = join(REPO_DIR, 'packages', 'ai', 'native');
  const mlpC = join(nativeDir, 'mlp.c');
  const ext = platform() === 'darwin' ? 'dylib' : 'so';
  const libPath = join(nativeDir, `libmlp.${ext}`);
  if (existsSync(mlpC)) {
    const cHash = sha256File(mlpC).slice(0, 16);
    const prevC = readText(join(STATE_DIR, 'native_hash'));
    if (cHash !== prevC || !existsSync(libPath)) {
      let built = false;
      const env = buildEnv();
      if (hasCmd('make', env) && (hasCmd('clang', env) || hasCmd('gcc', env))) {
        log(`  compiling native libmlp.${ext}...`);
        const mr = await runCmd(['make', '-C', nativeDir, 'clean', 'all'], { cwd: REPO_DIR, timeoutSec: 120 });
        if (mr.rc === 0 && existsSync(libPath)) {
          built = true;
          log(`  native libmlp.${ext} built in ${mr.elapsed.toFixed(1)}s`);
        } else {
          log(`  local compile unavailable (${mr.err.trim().split('\n')[0] || 'no CLT'}); trying prebuilt from coordinator...`);
        }
      }
      if (!built) {
        try {
          await downloadFile(`/api/native/libmlp-${ARCH_LABEL}.${ext}`, libPath, 30_000);
          chmodSync(libPath, 0o755);
          built = true;
          log(`  downloaded prebuilt native libmlp-${ARCH_LABEL}.${ext}`);
        } catch {
          log('  warning: native libmlp unavailable (falling back to JS)');
        }
      }
      if (built) writeText(join(STATE_DIR, 'native_hash'), cHash);
    }
  }

  codeRev = targetRev;
  writeText(join(STATE_DIR, 'code_rev'), targetRev);
  log(`code ready at rev ${targetRev.slice(0, 8)}`);
}

function localModelSha(rel, filePath) {
  const st = statSync(filePath);
  const prev = modelHashCache.get(rel);
  if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs) return prev.sha;
  const sha = sha256File(filePath);
  modelHashCache.set(rel, { size: st.size, mtimeMs: st.mtimeMs, sha });
  return sha;
}

async function syncModels() {
  mkdirSync(join(DATA_DIR, 'hof'), { recursive: true });
  mkdirSync(join(DATA_DIR, 'ref'), { recursive: true });
  const manifest = (await apiGetJson('/api/models/manifest')).files ?? {};
  let downloaded = 0;

  for (const [rel, meta] of Object.entries(manifest)) {
    const dest = join(DATA_DIR, rel);
    if (existsSync(dest)) {
      try {
        if (localModelSha(rel, dest) === meta.sha256) continue;
      } catch {}
    }
    const encoded = rel.split('/').map(encodeURIComponent).join('/');
    await downloadFile(`/api/models/${encoded}`, dest);
    localModelSha(rel, dest);
    downloaded++;
  }

  for (const sub of ['hof', 'ref']) {
    const d = join(DATA_DIR, sub);
    if (!existsSync(d)) continue;
    // Recurse into subdirectories (e.g. hof/<power>/) so evicted HOF snapshots
    // are actually pruned instead of persisting forever on workers.
    for (const full of walkFiles(d)) {
      const rel = relative(DATA_DIR, full).split('\\').join('/');
      if (!manifest[rel]) {
        try {
          unlinkSync(full);
        } catch {}
      }
    }
  }
  for (const name of ['model.json', 'model_xarm.json', 'model_gormen.json', 'model_tenzen.json', 'model_lasha.json', 'hof_mix.txt']) {
    const p = join(DATA_DIR, name);
    if (existsSync(p) && !manifest[name]) {
      try {
        unlinkSync(p);
      } catch {}
    }
  }
  if (downloaded > 0) log(`  synced ${downloaded} updated model/config file(s)`);
  return downloaded;
}

async function downloadJobInputs(job) {
  for (const item of job.inputs ?? []) {
    const destRel = item.dest;
    if (destRel.startsWith('/') || destRel.split('/').includes('..')) {
      throw new Error(`Unsafe input dest: ${destRel}`);
    }
    const dest = join(REPO_DIR, destRel);
    const nbytes = await downloadFile(
      `/api/inputs/${encodeURIComponent(job.id)}/${encodeURIComponent(item.name)}`,
      dest,
    );
    log(`  staged input ${destRel} (${Math.round(nbytes / 1024)} KB)`);
  }
}

function walkFiles(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

async function uploadJobArtifacts(jid, outDir, explicitOutputs = []) {
  const uploaded = [];
  const seen = new Set();
  const sendOne = async (p, name) => {
    const rp = resolve(p);
    if (seen.has(rp) || !existsSync(rp)) return;
    seen.add(rp);
    await uploadFile(`/api/jobs/${encodeURIComponent(jid)}/artifact?filename=${encodeURIComponent(name)}`, rp);
    uploaded.push(name);
    log(`  uploaded artifact ${name} (${(statSync(rp).size / 1024).toFixed(1)} KB)`);
  };
  for (const p of walkFiles(outDir).sort()) {
    await sendOne(p, relative(outDir, p).split('\\').join('/'));
  }
  for (const rel of explicitOutputs) {
    const p = join(REPO_DIR, rel);
    if (existsSync(p)) await sendOne(p, basename(rel));
  }
  return uploaded;
}

async function runJob(job) {
  const jid = job.id;
  const jtype = job.type;
  const label = job.label || jtype;
  const timeoutSec = Number(job.timeout_sec || 3600);
  activity = { status: 'busy', note: `${jtype}:${label}`, current_job: jid };
  log(`▶ job ${jid} [${jtype}] ${label}`);

  const outDir = mkdtempSync(join(STATE_DIR, `job_${jid}_`));
  let rc = 1;
  let outTail = '';
  let errTail = '';
  let elapsed = 0;
  let artifacts = [];

  try {
    if (job.sync_models || ['collect', 'audit', 'bench_h2h', 'bench_baseline'].includes(jtype)) {
      await syncModels();
    }
    await downloadJobInputs(job);

    const env = {
      CHAOS_OUT_DIR: outDir,
      CHAOS_WORKERS: String(PROCS),
      CHAOS_WORKER_ID: String(workerId),
      CHAOS_JOB_ID: jid,
      RUIN_MLP_BF16: '1',
      ...Object.fromEntries(Object.entries(job.env ?? {}).map(([k, v]) => [k, String(v)])),
    };

    if (jtype === 'shell') {
      const r = await runCmd(job.cmd, { cwd: REPO_DIR, env, timeoutSec, shell: true, prefix: jid.slice(0, 8) });
      ({ rc, out: outTail, err: errTail, elapsed } = r);
      if (rc === 0) artifacts = await uploadJobArtifacts(jid, outDir, job.outputs ?? []);
    } else if (jtype === 'collect') {
      const games = Number(job.games || 16);
      const mctsIter = Number(job.iter || 1000);
      const seed = Number(job.seed || Math.floor(Date.now() / 1000));
      const outFile = join(outDir, `training_W${workerId}_${jid}_s${seed}.jsonl`);
      const cmd = [
        'pnpm',
        'collect:parallel',
        '--games',
        String(games),
        '--seed',
        String(seed),
        '--workers',
        String(PROCS),
        '--iter',
        String(mctsIter),
        '--dirichlet-weight',
        '0.25',
        '--hof-mix',
        '0.15',
        '--temp-rounds',
        '3',
        '--out',
        outFile,
        ...(job.extra_args ?? []),
      ];
      const r = await runCmd(cmd, { cwd: REPO_DIR, env, timeoutSec, prefix: jid.slice(0, 8) });
      ({ rc, out: outTail, err: errTail, elapsed } = r);
      if (rc === 0 && existsSync(outFile) && statSync(outFile).size > 0) {
        artifacts = await uploadJobArtifacts(jid, outDir, []);
      } else if (rc === 0) {
        rc = 1;
        errTail += '\n[worker] collect produced empty file';
      }
    } else if (jtype === 'audit') {
      const outs = job.outputs?.length ? job.outputs : [`audit_${jid}.jsonl`];
      const outFile = join(outDir, basename(outs[0]));
      const cmd = [
        'tsx',
        'packages/server/src/scripts/audit-games.ts',
        ...(job.extra_args ?? []),
        '--out',
        outFile,
      ];
      const r = await runCmd(cmd, { cwd: REPO_DIR, env, timeoutSec, prefix: jid.slice(0, 8) });
      ({ rc, out: outTail, err: errTail, elapsed } = r);
      if (rc === 0 && existsSync(outFile)) artifacts = await uploadJobArtifacts(jid, outDir, []);
    } else {
      errTail = `Unknown job type: ${jtype}`;
      rc = 2;
    }
  } catch (err) {
    errTail = `${errTail}\n[worker exception] ${err?.message ?? err}`;
    rc = 1;
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }

  log(`■ job ${jid} finished rc=${rc} in ${elapsed.toFixed(1)}s (artifacts=${artifacts.length})`);
  try {
    await apiPostJson(`/api/jobs/${encodeURIComponent(jid)}/complete`, {
      worker_id: workerId,
      exit_code: rc,
      elapsed_sec: elapsed,
      stdout_tail: outTail,
      stderr_tail: errTail,
      artifacts,
    });
  } catch (err) {
    log(`  ! failed to report completion: ${err?.message ?? err}`);
  }
  activity = { status: 'idle', note: `finished ${jid}`, current_job: null };
}

async function runCoordTask(claim) {
  const cfg = claim.config ?? {};
  const task = cfg.task || 'collect';
  const cfgIter = Number(cfg.iter || 0);
  const batch = Number(claim.batch || 0);
  const seed = Number(claim.seed || 1);
  const tsInt = Math.floor(Date.now() / 1000);

  activity = { status: 'busy', note: `coord:${task} iter=${cfgIter} b=${batch}`, current_job: null };
  await syncModels();

  const env = {
    RUIN_MLP_BF16: '1',
    HOF_MIX: '0.15',
    TEMP_ROUNDS: '3',
    XARM_SUPPRESSION_LAMBDA: String(cfg.xarm_suppression_lambda ?? 0),
    RANK_BLEND_WEIGHT: String(cfg.rank_blend_weight ?? 0),
    PROGRESS_TARGET_MODE: String(cfg.progress_target_mode ?? 'relative'),
    XARM_CLOCK_PENALTY: String(cfg.xarm_clock_penalty ?? 0.25),
    NON_XARM_FIELD_PENALTY: String(cfg.non_xarm_field_penalty ?? 0.125),
    RUIN_PRESSURE_LAMBDA: String(cfg.ruin_pressure_lambda ?? 0),
    RUIN_PRESSURE_MAX_ROUND: String(cfg.ruin_pressure_max_round ?? 3),
    XARM_TARGET_MODE: String(cfg.xarm_target_mode ?? 'rank'),
    WINNER_BONUS_WEIGHT: String(cfg.winner_bonus_weight ?? 0.2),
    ...(cfg.tenzen_lasha_field_penalty !== undefined ? { TENZEN_LASHA_FIELD_PENALTY: String(cfg.tenzen_lasha_field_penalty) } : {}),
    ...(cfg.tenzen_lasha_winner_bonus !== undefined ? { TENZEN_LASHA_WINNER_BONUS: String(cfg.tenzen_lasha_winner_bonus) } : {}),
    ...(cfg.relative_target_gain !== undefined ? { RELATIVE_TARGET_GAIN: String(cfg.relative_target_gain) } : {}),
  };

  const tmpDir = mkdtempSync(join(STATE_DIR, `coord_${task}_`));
  try {
    if (task === 'collect') {
      const games = OPTS.gamesPerBatch;
      const fname = `training_W${workerId}_b${String(batch).padStart(5, '0')}_t${tsInt}.jsonl`;
      const outFile = join(tmpDir, fname);
      log(`▶ coord collect b=${batch} (${games}g, seed=${seed}, iter=${cfgIter})`);
      const cmd = [
        'pnpm',
        'collect:parallel',
        '--games',
        String(games),
        '--seed',
        String(seed),
        '--workers',
        String(PROCS),
        '--epsilon',
        '0',
        '--league-size',
        '0',
        '--hof-mix',
        '0.15',
        '--temp-rounds',
        '3',
        '--dirichlet-weight',
        '0.25',
        '--full-search-prob',
        String(cfg.policy_full_search_prob_xarm ?? 0.1),
        '--full-search-important-bonus',
        String(cfg.policy_full_search_important_bonus_xarm ?? 0.2),
        '--full-search-prob-non-xarm',
        String(cfg.policy_full_search_prob_non_xarm ?? 0.22),
        '--full-search-important-bonus-non-xarm',
        String(cfg.policy_full_search_important_bonus_non_xarm ?? 0.35),
        '--iter',
        '1000',
        '--out',
        outFile,
      ];
      const r = await runCmd(cmd, { cwd: REPO_DIR, env, timeoutSec: 2400 });
      if (r.rc === 0 && existsSync(outFile) && statSync(outFile).size > 0) {
        const qs = new URLSearchParams({ dest: 'inbox', filename: fname, worker_id: String(workerId) });
        await uploadFile(`/api/coord/upload?${qs}`, outFile);
        log(`  ✓ uploaded ${fname} in ${r.elapsed.toFixed(1)}s`);
      } else {
        log(`  ! collect failed rc=${r.rc}: ${r.err.trim().slice(-300)}`);
        await sleep(10_000);
      }
    } else if (task === 'bench_h2h' || task === 'bench_baseline') {
      const isBase = task === 'bench_baseline';
      const power = cfg.current_power || '';
      if (!isBase && !power) {
        await sleep(5000);
        return;
      }
      const games = Number(cfg.games_per_box ?? 16);
      const mctsIter = Number(cfg.mcts_iter ?? 1000);
      const fname = isBase
        ? `bench_baseline_iter${cfgIter}_W${workerId}_b${String(batch).padStart(5, '0')}_t${tsInt}.json`
        : `bench_h2h_${power}_iter${cfgIter}_W${workerId}_b${String(batch).padStart(5, '0')}_t${tsInt}.json`;
      const outFile = join(tmpDir, fname);
      log(`▶ coord ${task} ${power} b=${batch} (${games}g, seed=${seed}, iter=${mctsIter})`);
      const cmd = [
        'tsx',
        'packages/server/src/scripts/bench-h2h-parallel.ts',
        ...(isBase ? ['--baseline'] : ['--current-power', power]),
        '--games',
        String(games),
        '--seed',
        String(seed),
        '--iter',
        String(mctsIter),
        '--workers',
        String(PROCS),
        '--ref-dir',
        join(DATA_DIR, 'ref'),
        '--out',
        outFile,
      ];
      const r = await runCmd(cmd, { cwd: REPO_DIR, env, timeoutSec: 2400 });
      if (r.rc === 0 && existsSync(outFile)) {
        const dest = isBase ? 'bench_inbox_baseline' : `bench_inbox_${power}`;
        const qs = new URLSearchParams({
          dest,
          filename: fname,
          worker_id: String(workerId),
          iter: String(cfgIter),
        });
        await uploadFile(`/api/coord/upload?${qs}`, outFile);
        log(`  ✓ uploaded ${fname} (${r.elapsed.toFixed(1)}s)`);
      } else {
        log(`  ! ${task} failed rc=${r.rc}: ${r.err.trim().slice(-300)}`);
        await sleep(10_000);
      }
    } else {
      await sleep(5000);
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    activity = { status: 'idle', note: 'waiting', current_job: null };
  }
}

async function register() {
  const res = await apiPostJson('/api/workers/register', {
    worker_id: workerId,
    name: OPTS.name,
    host: hostname(),
    arch: ARCH_LABEL,
    ncpu: NCPU,
    workers: PROCS,
    code_rev: codeRev,
    worker_rev: WORKER_REV,
  });
  workerId = Number(res.worker_id);
  writeText(join(STATE_DIR, 'worker_id'), String(workerId));
  log(`registered as W${workerId} (${OPTS.name}, ${ARCH_LABEL}, ${PROCS}/${NCPU} procs) ← ${OPTS.server}`);
}

async function checkUpdates() {
  const meta = await apiGetJson('/api/meta', 15_000);
  if (meta.worker_rev && meta.worker_rev !== WORKER_REV) {
    if (OPTS.exitOnOffline) {
      log(`worker update (${WORKER_REV.slice(0, 8)} → ${meta.worker_rev.slice(0, 8)}); exiting for supervisor reload...`);
      process.exit(0);
    }
    log(`worker update (${WORKER_REV.slice(0, 8)} → ${meta.worker_rev.slice(0, 8)}); downloading & restarting...`);
    await downloadFile('/worker.mjs', SELF_PATH);
    const child = spawn(process.execPath, [SELF_PATH, ...process.argv.slice(2)], { stdio: 'inherit' });
    child.on('exit', (c) => process.exit(c ?? 0));
    stopping = true;
    return;
  }
  if (meta.code_rev && (meta.code_rev !== codeRev || !existsSync(join(REPO_DIR, 'package.json')))) {
    await syncAndBuildCode(meta.code_rev);
  }
}

const hbTimer = setInterval(async () => {
  if (workerId === null || stopping) return;
  try {
    await apiPostJson(
      `/api/workers/${workerId}/heartbeat`,
      { ...activity, code_rev: codeRev, worker_rev: WORKER_REV },
      10_000,
    );
  } catch {}
}, 15_000);
hbTimer.unref();

async function shutdown(sig) {
  if (stopping) return;
  stopping = true;
  log(`received ${sig}; shutting down...`);
  if (activeChild && activeChild.pid) {
    try {
      process.kill(-activeChild.pid, 'SIGTERM');
    } catch {}
  }
  if (activity.current_job && workerId !== null) {
    try {
      await apiPostJson(
        `/api/jobs/${encodeURIComponent(activity.current_job)}/release`,
        { worker_id: workerId, reason: 'shutdown' },
        4000,
      );
    } catch {}
  }
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

let backoffMs = 3000;
let offlineStreak = 0;

while (!stopping) {
  try {
    if (workerId === null) await register();
    await checkUpdates();
    if (stopping) break;

    const claim = await apiPostJson('/api/work/claim', {
      worker_id: workerId,
      name: OPTS.name,
      host: hostname(),
      arch: ARCH_LABEL,
      ncpu: NCPU,
      workers: PROCS,
      code_rev: codeRev,
      worker_rev: WORKER_REV,
    });
    backoffMs = 3000;
    offlineStreak = 0;

    if (claim.kind === 'job') {
      await runJob(claim.job);
    } else if (claim.kind === 'coord_task') {
      await runCoordTask(claim);
    } else {
      activity = { status: 'idle', note: `waiting (${claim.mode || 'queue'} mode)`, current_job: null };
      await sleep(Number(claim.sleep || 4) * 1000);
    }
  } catch (err) {
    if (OPTS.exitOnOffline && err?.status === 404) {
      log('coordinator switched to another project (HTTP 404); returning to outer supervisor.');
      process.exit(0);
    }
    const isNet = !err?.status;
    if (isNet) {
      offlineStreak++;
      if (OPTS.exitOnOffline && offlineStreak >= 3) {
        log('coordinator offline; returning to 0%-CPU outer supervisor.');
        process.exit(0);
      }
    }
    log(`worker error: ${err?.message ?? err}; retrying in ${Math.round(backoffMs / 1000)}s...`);
    await sleep(backoffMs);
    backoffMs = Math.min(30_000, backoffMs * 1.5);
  }
}
