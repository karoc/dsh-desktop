#!/usr/bin/env node
// dsh-desktop 72h Windows soak probe — one-shot, Task Scheduler driven (0.29.4 W4).
//
// Why this exists: the 72h soak must be measured by a process that can fail, not by a
// human skimming logs. The probe runs every 5 minutes, records only derived evidence and
// stops itself after the valid window (or the hard lifetime). It never starts a timer in
// code, never installs anything and never mutates the dev app.
//
// Hard rules encoded here (each has a matching self-test):
//   * liveness is read-only: GET /shell/status only (the bridge port comes from the
//     manager command line's --bridge-port). Nothing else is ever requested; in
//     particular the readiness route that writes CLIENT_READY and clears the upgrade
//     marker is out of bounds.
//   * process set = dev shell + manager + node descendants of the manager +
//     msedgewebview2 descendants of the shell (renderers/GPU are not node children, so
//     omitting them under-counts memory and hides renderer death).
//   * logs are scanned from a byte offset, complete lines only; no raw line, fragment or
//     path is ever persisted. Log offsets are the only cross-run log state.
//   * any new runtime/reports entry inside the window is a failure.
//   * a valid window is 72h; probe lifetime is 120h and extends when a reset reopens
//     the window. Boot id / login session changes reopen the window; only a user-declared
//     restart may whitelist one.
//   * usage counts only allowlisted workspaces, excludes agent/Lead/test sessions and
//     test-title fixtures, and fails closed on an unknown workspace with in-window
//     activity.
//   * scope/state/restarts/summary files are 0600 (owner-only; on Windows the data dir
//     ACL is restricted once and later files inherit it).
//   * GET /shell/status is the ONLY HTTP request in this file. Self-tests pin that.
//
// Usage (production, after the user authorizes the scheduled task):
//   node scripts/dev-soak-probe.mjs --scope <state-dir>/soak-scope.json \
//     --task-name DSH-Desktop-Soak --json
// Test/simulation flags (--processes-file, --status-file, --now) mark every record
// `simulated: true` and can never produce a PASS verdict.
//
// Exit codes: 0 = run fine, 1 = alert detected, 2 = probe/config error.
import { execFile, execFileSync } from 'node:child_process'
import {
  appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync,
  readFileSync, readSync, renameSync, statSync, writeFileSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import * as soak from './soak-parse.mjs'

const execFileAsync = promisify(execFile)
const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..')
const DEFAULT_APP_IDENTIFIER = 'dsh.smoothly.desktop.dev'
const DEFAULT_SHELL_EXE = 'dsh-desktop-dev.exe'
const SCOPE_FILE = 'soak-scope.json'
const RESTARTS_FILE = 'soak-restarts.json'
const STATE_FILE = 'soak-state.json'
const JSONL_FILE = 'soak.jsonl'
const SUMMARY_JSON = 'soak-summary.json'
const SUMMARY_MD = 'soak-summary.md'
const POWERSHELL_TIMEOUT_MS = 45_000
const MAX_STATE_BYTES = 8 * 1024 * 1024

const USAGE = `dsh-desktop soak probe (one-shot)

  node scripts/dev-soak-probe.mjs [options]

Options:
  --scope <file>        soak-scope.json (default: <data-dir>/soak-scope.json)
  --restarts <file>     soak-restarts.json (default: <data-dir>/soak-restarts.json)
  --data-dir <dir>      state/JSONL/summary dir (default: %LOCALAPPDATA%\\dsh-desktop-soak)
  --app-data <dir>      app data dir (default: %APPDATA%\\dsh.smoothly.desktop.dev)
  --runtime-dir <dir>   runtime dir (default: <app-data>\\runtime)
  --shell-exe <name>    dev shell exe name (default: dsh-desktop-dev.exe)
  --task-name <name>    Task Scheduler task to end after a completed soak
  --no-self-stop        never call schtasks, even at completion
  --liveness-only       skip usage (summary can only be IDLE, never PASS)
  --final               write the summary now (early stop, still INCOMPLETE if <72h)
  --dry-run             collect and evaluate, write nothing, never self-stop
  --json                print the sanitized run record as one JSON line
  --processes-file <f>  TEST ONLY: process snapshot instead of PowerShell (marks simulated)
  --status-file <f>     TEST ONLY: /shell/status payload instead of HTTP (marks simulated)
  --now <iso>           TEST ONLY: fixed clock (marks simulated)
  --help                this text

Never requests anything except GET /shell/status. See scripts/soak/README.md.`

function isMain() {
  const entry = process.argv[1]
  if (!entry) return false
  return resolve(entry) === fileURLToPath(import.meta.url)
}

function parseIsoMs(value, flag) {
  const parsed = Date.parse(String(value))
  if (!Number.isFinite(parsed)) throw new Error(`${flag} must be an ISO timestamp`)
  return parsed
}

export function parseArgs(argv) {
  const opts = {
    scope: null,
    restarts: null,
    dataDir: null,
    appData: null,
    runtimeDir: null,
    shellExe: DEFAULT_SHELL_EXE,
    taskName: null,
    selfStop: true,
    livenessOnly: false,
    final: false,
    dryRun: false,
    json: false,
    processesFile: null,
    statusFile: null,
    nowMs: null,
    help: false,
  }
  const value = (index, flag) => {
    const next = argv[index + 1]
    if (next === undefined || next.startsWith('--')) throw new Error(`${flag} requires a value`)
    return next
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--scope') { opts.scope = value(i, arg); i += 1 }
    else if (arg === '--restarts') { opts.restarts = value(i, arg); i += 1 }
    else if (arg === '--data-dir') { opts.dataDir = value(i, arg); i += 1 }
    else if (arg === '--app-data') { opts.appData = value(i, arg); i += 1 }
    else if (arg === '--runtime-dir') { opts.runtimeDir = value(i, arg); i += 1 }
    else if (arg === '--shell-exe') { opts.shellExe = value(i, arg); i += 1 }
    else if (arg === '--task-name') { opts.taskName = value(i, arg); i += 1 }
    else if (arg === '--processes-file') { opts.processesFile = value(i, arg); i += 1 }
    else if (arg === '--status-file') { opts.statusFile = value(i, arg); i += 1 }
    else if (arg === '--now') { opts.nowMs = parseIsoMs(value(i, arg), arg); i += 1 }
    else if (arg === '--no-self-stop') opts.selfStop = false
    else if (arg === '--liveness-only') opts.livenessOnly = true
    else if (arg === '--final') opts.final = true
    else if (arg === '--dry-run') opts.dryRun = true
    else if (arg === '--json') opts.json = true
    else if (arg === '--help' || arg === '-h') opts.help = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  if (opts.taskName !== null && !/^[A-Za-z0-9 ._-]{1,120}$/.test(opts.taskName)) {
    throw new Error('--task-name may contain letters, digits, spaces, dots, dashes and underscores only')
  }
  opts.simulated = Boolean(opts.processesFile || opts.statusFile || opts.nowMs !== null)
  return opts
}

function defaultAppDataDir() {
  if (process.platform === 'win32' && process.env.APPDATA) {
    return join(process.env.APPDATA, DEFAULT_APP_IDENTIFIER)
  }
  return null
}

function defaultDataDir() {
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return join(process.env.LOCALAPPDATA, 'dsh-desktop-soak')
  }
  return resolve(REPO_ROOT, '.soak')
}

function iso(ms) {
  return new Date(ms).toISOString()
}

function hours(ms) {
  return Number((ms / 3_600_000).toFixed(2))
}

function sanitize(value) {
  if (typeof value === 'string') return soak.redactSecrets(value)
  if (Array.isArray(value)) return value.map((entry) => sanitize(entry))
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const [key, entry] of Object.entries(value)) out[key] = sanitize(entry)
    return out
  }
  return value
}

function secureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    chmodSync(dir, 0o700)
    const mode = statSync(dir).mode & 0o777
    if (mode !== 0o700) throw new Error(`data dir mode is 0${mode.toString(8)}, expected 0700`)
    return
  }
  const marker = join(dir, '.acl-ok')
  if (existsSync(marker)) return
  // One-time owner-only ACL; afterwards every file the probe creates inherits it.
  setOwnerOnlyAcl(dir, { directory: true })
  writeFileSync(marker, 'owner-only\n', { mode: 0o600 })
  try { chmodSync(marker, 0o600) } catch { /* Windows chmod only toggles read-only */ }
}

// Owner-only ACL. `/inheritance:r` alone keeps *explicit* ACEs (CodexSandboxUsers and
// an unresolved sandbox SID were observed on the first soak machine), so first `/reset`
// (drop every explicit ACE, re-inherit parent defaults), then disable inheritance and
// grant only the current user. `/T` is deliberately NOT used: it emptied child DACLs
// on this machine. Children created later inherit the directory grant.
function windowsIdentity() {
  if (process.env.USERDOMAIN && process.env.USERNAME) return `${process.env.USERDOMAIN}\\${process.env.USERNAME}`
  if (process.env.USERNAME) return process.env.USERNAME
  throw new Error('cannot determine Windows identity for ACL')
}

function setOwnerOnlyAcl(target, { directory }) {
  const identity = windowsIdentity()
  const commands = [
    ['icacls', String(target), '/reset'],
    ['icacls', String(target), '/inheritance:r', '/grant:r', directory ? `${identity}:(OI)(CI)F` : `${identity}:F`],
  ]
  for (const argv of commands) {
    try {
      execFileSync(argv[0], argv.slice(1), { encoding: 'utf8', timeout: 20_000, windowsHide: true })
    } catch {
      throw new Error('owner-only ACL failed')
    }
  }
}

// Scope/restarts contain workspace paths and are required to be 0600 (W4.5). They are
// created by the operator (possibly outside the data dir), so secure them on read.
function secureExistingFile(file) {
  if (!existsSync(file)) return
  if (process.platform !== 'win32') {
    chmodSync(file, 0o600)
    const mode = statSync(file).mode & 0o777
    if (!soak.modeIsSecure(mode)) throw new Error(`${file} is not 0600`)
    return
  }
  setOwnerOnlyAcl(file, { directory: false })
}

function writeSecureFile(file, content) {
  secureDir(dirname(file))
  const temp = `${file}.tmp-${process.pid}`
  writeFileSync(temp, content, { mode: 0o600 })
  try { chmodSync(temp, 0o600) } catch { /* Windows: ACL inherited from the secured dir */ }
  renameSync(temp, file)
  try { chmodSync(file, 0o600) } catch { /* Windows: ACL inherited from the secured dir */ }
  if (process.platform !== 'win32') {
    const mode = statSync(file).mode & 0o777
    if (!soak.modeIsSecure(mode)) throw new Error(`${file} mode is 0${mode.toString(8)}, expected 0600`)
  }
}

function writeJsonSecure(file, value) {
  writeSecureFile(file, `${JSON.stringify(sanitize(value), null, 2)}\n`)
}

function appendJsonl(file, record) {
  secureDir(dirname(file))
  const line = JSON.stringify(sanitize(record))
  if (soak.containsSecret(line)) throw new Error('refusing to write a JSONL record with credential material')
  appendFileSync(file, `${line}\n`, { mode: 0o600 })
  try { chmodSync(file, 0o600) } catch { /* see writeSecureFile */ }
  if (process.platform !== 'win32' && !soak.modeIsSecure(statSync(file).mode & 0o777)) {
    throw new Error(`${file} is not 0600`)
  }
}

function readJsonFile(file) {
  if (!existsSync(file)) return { exists: false, value: null, error: null }
  const raw = readFileSync(file, 'utf8')
  if (raw.length > MAX_STATE_BYTES) return { exists: true, value: null, error: 'file-too-large' }
  try {
    return { exists: true, value: JSON.parse(raw), error: null }
  } catch {
    return { exists: true, value: null, error: 'invalid-json' }
  }
}

function readLogDelta(file, offset) {
  if (!existsSync(file)) return { missing: true, size: 0, offset, text: '', nextOffset: offset, reset: false }
  const size = statSync(file).size
  const base = Number.isInteger(offset) && offset >= 0 ? offset : 0
  if (size < base) {
    // Truncated/rotated: start over and say so (derived status, not an alert).
    const fresh = readLogDelta(file, 0)
    return { ...fresh, reset: true }
  }
  const length = Math.min(size - base, soak.MAX_LOG_CHUNK_BYTES)
  if (length <= 0) return { missing: false, size, offset: base, text: '', nextOffset: base, reset: false }
  const buffer = Buffer.allocUnsafe(length)
  const fd = openSync(file, 'r')
  let bytesRead = 0
  try { bytesRead = readSync(fd, buffer, 0, length, base) } finally { closeSync(fd) }
  const chunk = buffer.subarray(0, bytesRead)
  const lastNewline = chunk.lastIndexOf(0x0a)
  if (lastNewline < 0) {
    if (bytesRead < size - base) {
      return { missing: false, size, offset: base, text: '', nextOffset: base, reset: false, oversizedLine: true }
    }
    return { missing: false, size, offset: base, text: '', nextOffset: base, reset: false }
  }
  const consumed = lastNewline + 1
  return {
    missing: false,
    size,
    offset: base,
    text: chunk.subarray(0, consumed).toString('utf8'),
    nextOffset: base + consumed,
    reset: false,
  }
}

function listReportEntries(runtimeDir) {
  const dir = join(runtimeDir, 'reports')
  if (!existsSync(dir)) return { ok: true, entries: [], missing: true }
  try {
    const entries = []
    const stack = [{ absolute: dir, relative: '' }]
    let visited = 0
    while (stack.length > 0) {
      const current = stack.pop()
      for (const entry of readdirSync(current.absolute, { withFileTypes: true })) {
        visited += 1
        if (visited > 2_000) return { ok: false, entries, missing: false, error: 'reports-too-many-entries' }
        const name = current.relative === '' ? entry.name : `${current.relative}/${entry.name}`
        let mtimeMs = 0
        try { mtimeMs = statSync(join(current.absolute, entry.name)).mtimeMs } catch { mtimeMs = 0 }
        // Persist a short hash, never the report name: plenty of report paths contain
        // long opaque segments that the redactor would rewrite, which would make every
        // report look new on the next run (observed on the first real Windows run).
        const id = createHash('sha256').update(name).digest('hex').slice(0, 16)
        entries.push({ id, kind: entry.isDirectory() ? 'dir' : entry.isFile() ? 'file' : 'other', mtimeMs })
        if (entry.isDirectory()) stack.push({ absolute: join(current.absolute, entry.name), relative: name })
      }
    }
    return { ok: true, entries, missing: false }
  } catch {
    return { ok: false, entries: [], missing: false, error: 'reports-unreadable' }
  }
}

function newestMtimeUnder(dir, budget = { remaining: 4_000 }) {
  if (budget.remaining <= 0) return null
  let newest = null
  const stack = [dir]
  while (stack.length > 0 && budget.remaining > 0) {
    const current = stack.pop()
    let entries
    try { entries = readdirSync(current, { withFileTypes: true }) } catch { return null }
    for (const entry of entries) {
      budget.remaining -= 1
      if (budget.remaining <= 0) break
      const full = join(current, entry.name)
      let stats
      try { stats = statSync(full) } catch { continue }
      if (newest === null || stats.mtimeMs > newest) newest = stats.mtimeMs
      if (entry.isDirectory()) stack.push(full)
    }
  }
  return newest
}

function listSessionProjects(runtimeDir) {
  const root = join(runtimeDir, 'dsh-home', 'sessions')
  if (!existsSync(root)) return { ok: true, projects: [], missing: true }
  try {
    const projects = []
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const latestActivityAt = newestMtimeUnder(join(root, entry.name))
      projects.push({ key: entry.name, latestActivityAt })
    }
    return { ok: true, projects, missing: false }
  } catch {
    return { ok: false, projects: [], missing: false, error: 'sessions-unreadable' }
  }
}

function readBoard(workspace) {
  const file = join(workspace, 'KANBAN.json')
  const read = readJsonFile(file)
  if (read.error) return { ok: false, error: `board-${read.error}` }
  if (!read.exists) return { ok: true, board: { version: 1, cards: [] } }
  return { ok: true, board: read.value }
}

// dsh-kanban moves excess done cards to <workspace>/.agents/notes/archive.json; a card
// updated during the soak may legitimately live there, so usage counts both documents.
function readArchive(workspace) {
  const file = join(workspace, '.agents', 'notes', 'archive.json')
  const read = readJsonFile(file)
  if (read.error) return { ok: false, error: `archive-${read.error}` }
  if (!read.exists) return { ok: true, cards: [] }
  const value = read.value
  if (value === null || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.archived)) {
    return { ok: false, error: 'archive-shape' }
  }
  return { ok: true, cards: value.archived }
}

async function collectWindowsSnapshot({ runtimeDir, shellExe }) {
  const quoted = (value) => String(value).replace(/'/g, "''")
  const script = [
    "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8",
    "$ErrorActionPreference='Stop'",
    '$ws=@{}',
    'Get-Process -ErrorAction SilentlyContinue | ForEach-Object { try { $ws[([int]$_.Id)]=[int64]$_.WorkingSet64 } catch {} }',
    "$boot=''",
    "try { $boot=[string](Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Memory Management\\PrefetchParameters' -Name BootId -ErrorAction Stop).BootId } catch {}",
    "$lastBoot=''",
    "try { $lastBoot=[string](Get-CimInstance Win32_OperatingSystem -ErrorAction Stop).LastBootUpTime.ToString('o') } catch {}",
    '$sessionId=[string](Get-Process -Id $PID).SessionId',
    "$logon=''",
    "try { $logon=((whoami.exe /logonid) -split ':' | Select-Object -Last 1).Trim() } catch {}",
    `$wanted=@('node.exe','msedgewebview2.exe','${quoted(shellExe)}')`,
    `$procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $wanted -contains $_.Name -or $_.Name -in @('dsh-desktop-dev.exe','dsh-desktop.exe') } | ForEach-Object { [pscustomobject]@{ pid=[int]$_.ProcessId; ppid=[int]$_.ParentProcessId; name=[string]$_.Name; cmd=[string]$_.CommandLine; start=[string]$_.CreationDate; ws=[int64]($ws[([int]$_.ProcessId)]) } }`,
    "$identity=$(if ($logon) { $logon } else { $sessionId })",
    '[pscustomobject]@{ bootId=$boot; lastBoot=$lastBoot; loginSession=$identity; processes=@($procs) } | ConvertTo-Json -Compress -Depth 5',
  ].join('; ')
  const result = await execFileAsync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script,
  ], { timeout: POWERSHELL_TIMEOUT_MS, windowsHide: true, maxBuffer: 64 * 1024 * 1024 })
  const stdout = String(result.stdout ?? '').trim()
  if (stdout === '') throw new Error('probe-error: process snapshot is empty')
  let parsed
  try { parsed = JSON.parse(stdout) } catch { throw new Error('probe-error: process snapshot is not JSON') }
  if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.processes)) {
    throw new Error('probe-error: process snapshot has no processes array')
  }
  return {
    bootId: typeof parsed.bootId === 'string' ? parsed.bootId : '',
    lastBoot: typeof parsed.lastBoot === 'string' ? parsed.lastBoot : '',
    loginSession: typeof parsed.loginSession === 'string' ? parsed.loginSession : '',
    processes: parsed.processes,
  }
}

function collectFixtureSnapshot(file) {
  const read = readJsonFile(file)
  if (!read.exists) throw new Error('probe-error: --processes-file does not exist')
  if (read.error) throw new Error(`probe-error: --processes-file ${read.error}`)
  const value = read.value
  if (value === null || typeof value !== 'object' || !Array.isArray(value.processes)) {
    throw new Error('probe-error: --processes-file must contain { processes: [...] }')
  }
  return {
    bootId: typeof value.bootId === 'string' ? value.bootId : '',
    lastBoot: typeof value.lastBoot === 'string' ? value.lastBoot : '',
    loginSession: typeof value.loginSession === 'string' ? value.loginSession : '',
    processes: value.processes,
  }
}

export async function fetchShellStatus(port, { timeoutMs = soak.STATUS_TIMEOUT_MS } = {}) {
  if (!Number.isInteger(port) || port <= 0) return { httpStatus: null, payload: null, error: 'unreachable' }
  const url = `http://127.0.0.1:${port}/shell/status`
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    })
    let payload = null
    try { payload = await response.json() } catch { payload = null }
    return { httpStatus: response.status, payload, error: null }
  } catch (err) {
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError'
    return { httpStatus: null, payload: null, error: timedOut ? 'timeout' : 'unreachable' }
  }
}

function readStatusFixture(file) {
  const read = readJsonFile(file)
  if (!read.exists) return { httpStatus: null, payload: null, error: 'unreachable' }
  if (read.error) return { httpStatus: null, payload: null, error: 'unreachable' }
  const value = read.value
  if (value && typeof value === 'object' && typeof value.__soakError === 'string') {
    return { httpStatus: null, payload: null, error: value.__soakError === 'timeout' ? 'timeout' : 'unreachable' }
  }
  if (value && typeof value === 'object' && '__soakStatus' in value) {
    return { httpStatus: Number(value.__soakStatus), payload: value.body ?? null, error: null }
  }
  return { httpStatus: 200, payload: value, error: null }
}


async function runCommand(argv) {
  await execFileAsync(argv[0], argv.slice(1), { timeout: 20_000, windowsHide: true, maxBuffer: 1024 * 1024 })
}

function addToken(map, token, count = 1) {
  if (typeof token !== 'string' || token === '') return
  map[token] = (map[token] ?? 0) + count
}

function tokenTotal(map) {
  return Object.values(map ?? {}).reduce((sum, value) => sum + value, 0)
}

function makeInitialState({ nowMs, bootRef, loginSession }) {
  return {
    version: soak.STATE_VERSION,
    firstRunMs: nowMs,
    lastRunMs: nowMs,
    runs: 0,
    probeErrors: 0,
    window: {
      startMs: null,
      pendingSinceMs: nowMs,
      bootRef,
      loginSession,
      resetCount: 0,
      bootChanges: 0,
      resets: [],
    },
    process: { shellPid: null, shellStart: null, managerPid: null, managerStart: null, bridgePort: null },
    logs: {},
    reports: { baseline: [], baselineAtMs: nowMs },
    memory: { samples: [], alerted: false },
    alerts: { total: 0, byToken: {}, whitelisted: 0 },
    lastExitAtMs: 0,
    lastErrorSeen: null,
    recentLifecycle: [],
    rendererSeen: false,
    restartsInvalidSeen: false,
    scopeCounts: { workspaces: 0, fixtureRoots: 0, excludeSessionIds: 0, excludeSessionPrefixes: 0, excludeTitlePrefixes: 0 },
    completedAtMs: null,
    summaryAtMs: null,
    selfStop: null,
  }
}

function loadScope(file) {
  secureExistingFile(file)
  const read = readJsonFile(file)
  if (!read.exists) return { ok: false, errors: ['scope-missing'], scope: null }
  if (read.error) return { ok: false, errors: [`scope-${read.error}`], scope: null }
  const validated = soak.validateScope(read.value)
  return { ok: validated.ok, errors: validated.errors, scope: validated.scope }
}

function loadRestarts(file) {
  secureExistingFile(file)
  const read = readJsonFile(file)
  if (!read.exists) return { ok: true, entries: [], missing: true, errors: [] }
  if (read.error) return { ok: false, entries: [], missing: false, errors: [`restarts-${read.error}`] }
  const parsed = soak.parseRestartFile(read.value)
  return { ok: parsed.ok, entries: parsed.entries, missing: false, errors: parsed.errors }
}

function normalizeState(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  raw.runs ??= 0
  raw.probeErrors ??= 0
  raw.lastRunMs ??= raw.firstRunMs
  if (isObject(raw.window)) {
    raw.window.pendingSinceMs ??= raw.window.startMs ?? raw.firstRunMs
    raw.window.resetCount ??= 0
    raw.window.bootChanges ??= 0
    raw.window.resets ??= []
    raw.window.loginSession ??= ''
  }
  if (raw.process === undefined) raw.process = { shellPid: null, shellStart: null, managerPid: null, managerStart: null, bridgePort: null }
  if (raw.logs === undefined) raw.logs = {}
  if (raw.reports === undefined) raw.reports = { baseline: [], baselineAtMs: raw.window?.startMs ?? raw.firstRunMs }
  else if (isObject(raw.reports)) {
    raw.reports.baseline ??= []
    raw.reports.baselineAtMs ??= raw.window?.startMs ?? raw.firstRunMs
  }
  if (raw.memory === undefined) raw.memory = { samples: [], alerted: false }
  else if (isObject(raw.memory)) {
    raw.memory.samples ??= []
    raw.memory.alerted ??= false
  }
  if (raw.alerts === undefined) raw.alerts = { total: 0, byToken: {}, whitelisted: 0 }
  else if (isObject(raw.alerts)) {
    raw.alerts.total ??= 0
    raw.alerts.byToken ??= {}
    raw.alerts.whitelisted ??= 0
  }
  raw.lastExitAtMs ??= 0
  raw.lastErrorSeen ??= null
  raw.recentLifecycle ??= []
  raw.rendererSeen ??= false
  raw.restartsInvalidSeen ??= false
  raw.completedAtMs ??= null
  raw.summaryAtMs ??= null
  raw.selfStop ??= null
  return raw
}

function loadState(file) {
  const read = readJsonFile(file)
  if (!read.exists) return { ok: true, state: null, error: null }
  if (read.error) return { ok: false, state: null, error: `state-${read.error}` }
  const normalized = normalizeState(read.value)
  const validated = soak.validateState(normalized)
  if (!validated.ok) return { ok: false, state: null, error: `state-${validated.error}` }
  return { ok: true, state: normalized, error: null }
}

function resetWindow(state, { nowMs, bootRef, loginSession, decision, entries }) {
  const bootChanged = decision.reasons.includes('boot-changed') || decision.reasons.includes('login-session-changed')
  state.window.startMs = null
  state.window.pendingSinceMs = nowMs
  state.window.bootRef = bootRef
  state.window.loginSession = loginSession
  state.window.resetCount += 1
  if (bootChanged) state.window.bootChanges += 1
  state.window.resets = [...(state.window.resets ?? []), {
    at: nowMs,
    reasons: [...decision.reasons],
    whitelisted: decision.whitelisted === true,
  }].slice(-20)
  state.memory = { samples: [], alerted: false }
  state.rendererSeen = false
  state.alerts.total = 0
  state.alerts.byToken = {}
  state.reports.baseline = []
  state.reports.baselineAtMs = nowMs
}

function collectLogs({ state, logFiles, nowMs }) {
  const alerts = {}
  const managerExits = []
  const lifecycle = []
  let lines = 0
  let excluded = 0
  let files = 0
  let rotated = 0
  let backlog = false
  const oversized = []
  const missing = []
  for (const { label, path } of logFiles) {
    const key = label
    const previous = state.logs[key] && Number.isInteger(state.logs[key].offset) ? state.logs[key] : { offset: 0, size: 0 }
    let offset = previous.offset
    let budget = soak.MAX_LOG_BYTES_PER_RUN
    let scannedThisFile = false
    while (budget > 0) {
      const delta = readLogDelta(path, offset)
      if (delta.missing) {
        missing.push(label)
        offset = 0
        break
      }
      if (delta.reset === true) rotated += 1
      if (delta.oversizedLine === true) {
        oversized.push(label)
        // A single line larger than the read cap cannot be classified without reading
        // it; skipping to EOF avoids an infinite loop, and the probe error is recorded.
        offset = delta.size
        state.logs[key] = { offset, size: delta.size }
        break
      }
      if (delta.text === '') {
        offset = delta.nextOffset
        break
      }
      const scan = soak.scanLogText(delta.text)
      lines += scan.lines
      excluded += scan.excluded
      files += 1
      scannedThisFile = true
      for (const [token, count] of Object.entries(scan.byToken)) addToken(alerts, token, count)
      for (const alert of scan.alerts) {
        if (alert.token === 'manager-exit') managerExits.push({ at: alert.at })
      }
      lifecycle.push(...scan.lifecycle)
      const consumed = delta.nextOffset - offset
      offset = delta.nextOffset
      budget -= consumed
      state.logs[key] = { offset, size: delta.size }
      if (consumed <= 0) break
    }
    if (!scannedThisFile && !missing.includes(label)) {
      // Keep the offset at the last complete line even when nothing was consumed.
      const size = existsSync(path) ? statSync(path).size : 0
      state.logs[key] = { offset, size }
    }
    if (existsSync(path) && statSync(path).size - offset > 0) backlog = true
  }
  return { alerts, managerExits, lifecycle, lines, excluded, files, rotated, backlog, oversized, missing }
}

function applyManagerExitWhitelist({ alerts, managerExits, lifecycle, entries, state, nowMs }) {
  const whitelisted = { count: 0, via: {} }
  if (!alerts['manager-exit']) return whitelisted
  const merged = [...(state.recentLifecycle ?? []), ...lifecycle]
  for (const exit of managerExits ?? []) {
    const decision = soak.isWhitelistedManagerExit({
      exitAt: Number.isFinite(exit?.at) ? exit.at : null,
      lifecycle: merged,
      entries,
      nowMs,
    })
    if (!decision.whitelisted) continue
    whitelisted.count += 1
    whitelisted.via[decision.via] = (whitelisted.via[decision.via] ?? 0) + 1
    alerts['manager-exit'] -= 1
    if (alerts['manager-exit'] <= 0) delete alerts['manager-exit']
  }
  return whitelisted
}


function round1(value) {
  return Number.isFinite(value) ? Number(value.toFixed(1)) : null
}

function round2(value) {
  return Number.isFinite(value) ? Number(value.toFixed(2)) : null
}

function mergeTokenMaps(...maps) {
  const out = {}
  for (const map of maps) {
    for (const [token, count] of Object.entries(map ?? {})) out[token] = (out[token] ?? 0) + count
  }
  return out
}

function bootRefOf(snapshot) {
  const bootId = String(snapshot?.bootId ?? '').trim()
  if (bootId !== '') return `bootid:${bootId}`
  const lastBoot = String(snapshot?.lastBoot ?? '').trim()
  if (lastBoot !== '') return `lastboot:${lastBoot}`
  return ''
}

function groupMiB(processes) {
  return round1(soak.sumWorkingSets(processes ?? []).totalBytes / soak.MIB)
}

function processAlertForError(error) {
  const mapping = {
    'process-list-empty': 'process-list-empty',
    'manager-not-found': 'manager-missing',
    'manager-ambiguous': 'manager-ambiguous',
    'shell-not-found': 'shell-missing',
    'shell-ambiguous': 'shell-ambiguous',
    'bridge-port-missing': 'bridge-port-missing',
  }
  return mapping[error] ?? null
}

async function runOnce(options) {
  const nowMs = options.nowMs ?? Date.now()
  const simulated = options.simulated === true
  const appDataDir = options.appData ?? defaultAppDataDir()
  if (!appDataDir) throw new Error('probe-error: --app-data is required on this platform')
  const runtimeDir = options.runtimeDir ?? join(appDataDir, 'runtime')
  const dataDir = options.dataDir ?? defaultDataDir()
  const scopePath = options.scope ?? join(dataDir, SCOPE_FILE)
  const restartsPath = options.restarts ?? join(dataDir, RESTARTS_FILE)
  const statePath = join(dataDir, STATE_FILE)
  const jsonlPath = join(dataDir, JSONL_FILE)
  const summaryJsonPath = join(dataDir, SUMMARY_JSON)
  const summaryMdPath = join(dataDir, SUMMARY_MD)
  const probeErrors = []

  const stateRead = loadState(statePath)
  if (!stateRead.ok) {
    return { exitCode: 2, record: { ts: iso(nowMs), result: 'probe-error', error: stateRead.error, simulated } }
  }
  let state = stateRead.state
  const restartsRead = loadRestarts(restartsPath)
  const restartsInvalid = !restartsRead.ok
  const entries = restartsRead.ok ? restartsRead.entries : []
  if (state) state.restartsInvalidSeen = state.restartsInvalidSeen === true || restartsInvalid
  const scopeRead = loadScope(scopePath)
  if (!scopeRead.ok) {
    const record = {
      ts: iso(nowMs),
      result: 'probe-error',
      error: 'scope-invalid',
      details: scopeRead.errors.slice(0, 10),
      simulated,
    }
    if (state) {
      // A config error is a failed probe run, not a silent gap: keep it in the
      // state so the final summary cannot look clean.
      state.runs += 1
      state.probeErrors += 1
      state.lastRunMs = nowMs
      state.lastResult = 'probe-error'
      if (!options.dryRun) writeJsonSecure(statePath, state)
    }
    if (!options.dryRun) appendJsonl(jsonlPath, record)
    return { exitCode: 2, record }
  }
  const scope = scopeRead.scope
  if (state?.completedAtMs && !options.final) {
    // A previous completion may have failed to disable the task; retry here instead of
    // re-running the probe every 5 minutes until the 240h task duration ends.
    if (state.selfStop?.status === 'failed' && options.selfStop && options.taskName && !options.dryRun && !simulated) {
      const commands = soak.formatSelfStopCommands(options.taskName)
      try {
        await runCommand(commands.disable)
        state.selfStop = { status: 'disabled', taskName: options.taskName, retried: true }
        writeJsonSecure(statePath, state)
        const summaryRead = readJsonFile(summaryJsonPath)
        if (summaryRead.exists && summaryRead.value && typeof summaryRead.value === 'object') {
          writeJsonSecure(summaryJsonPath, { ...summaryRead.value, selfStop: state.selfStop })
        }
      } catch { /* keep 'failed'; the next run retries */ }
    }
    return {
      exitCode: 0,
      record: {
        ts: iso(nowMs),
        result: 'already-complete',
        completedAt: iso(state.completedAtMs),
        windowHours: state.window.startMs === null ? 0 : hours(nowMs - state.window.startMs),
        simulated,
      },
    }
  }

  let snapshot
  try {
    snapshot = options.processesFile
      ? collectFixtureSnapshot(options.processesFile)
      : await collectWindowsSnapshot({ runtimeDir, shellExe: options.shellExe })
  } catch (err) {
    const record = {
      ts: iso(nowMs),
      result: 'probe-error',
      error: 'process-snapshot',
      detail: soak.redactSecrets(`${String(err?.stderr ?? '')}\n${String(err?.message ?? err)}`.trim()).slice(0, 500),
      simulated,
    }
    if (state) {
      state.runs += 1
      state.probeErrors += 1
      state.lastRunMs = nowMs
      state.lastResult = 'probe-error'
      if (!options.dryRun) writeJsonSecure(statePath, state)
    }
    if (!options.dryRun) appendJsonl(jsonlPath, record)
    return { exitCode: 2, record }
  }

  const bootRef = bootRefOf(snapshot)
  const loginSession = String(snapshot.loginSession ?? '').trim()
  if (bootRef === '') {
    return { exitCode: 2, record: { ts: iso(nowMs), result: 'probe-error', error: 'boot-ref-missing', simulated } }
  }
  if (loginSession === '') {
    return { exitCode: 2, record: { ts: iso(nowMs), result: 'probe-error', error: 'login-session-missing', simulated } }
  }

  let windowDecision
  if (!state) {
    state = makeInitialState({ nowMs, bootRef, loginSession })
    windowDecision = { reset: true, windowStartMs: nowMs, reasons: ['initialize'], unexpected: false, whitelisted: true }
  } else {
    windowDecision = soak.decideWindow({
      previous: {
        windowStartMs: state.window.startMs,
        bootRef: state.window.bootRef,
        loginSession: state.window.loginSession,
        lastRunMs: state.lastRunMs,
      },
      current: { nowMs, bootRef, loginSession, entries },
    })
    if (windowDecision.reset) resetWindow(state, { nowMs, bootRef, loginSession, decision: windowDecision, entries })
  }
  const runAlerts = {}
  let whitelistedRun = 0

  const selection = soak.selectSoakProcesses(snapshot, { runtimeDir, shellExe: options.shellExe })
  const port = selection.bridgePort ?? state.process.bridgePort ?? null
  let liveness
  if (options.statusFile) {
    liveness = readStatusFixture(options.statusFile)
  } else if (port !== null) {
    liveness = await fetchShellStatus(port)
  } else {
    liveness = { httpStatus: null, payload: null, error: 'unreachable' }
  }
  const status = soak.summarizeShellStatus(liveness)
  const appRunning = Boolean(selection.shell && selection.manager && status.reachable && status.managerAlive === true)
  let windowStartedNow = false
  if (state.window.startMs === null && appRunning) {
    // The valid window starts when the dev app is actually running: after a user
    // reboot the probe may fire before the app is relaunched, and counting that
    // gap as a liveness failure would turn a normal restart into a crash.
    state.window.startMs = nowMs
    state.window.pendingSinceMs = null
    state.memory = { samples: [], alerted: false }
    state.rendererSeen = false
    state.reports.baseline = []
    state.reports.baselineAtMs = nowMs
    // Baseline the shell's last-error/last-exit state: they may refer to events from
    // before the soak and must not be attributed to this window.
    state.lastErrorSeen = status.lastErrorPresent ? status.lastErrorBytes : null
    if (status.lastManagerExit) state.lastExitAtMs = Math.max(state.lastExitAtMs ?? 0, status.lastManagerExit.at)
    windowStartedNow = true
  }
  const windowPending = state.window.startMs === null
  if (windowDecision.unexpected) addToken(runAlerts, 'window-reset-unexpected')

  for (const error of selection.errors) {
    if (error === 'runtime-dir-invalid') {
      probeErrors.push(error)
      continue
    }
    if (windowPending) continue
    const token = processAlertForError(error)
    if (token) addToken(runAlerts, token)
    else probeErrors.push(`process:${error}`)
  }

  const restartDeclared = soak.isWithinRestartWindow(nowMs, entries)
  const knownLastErrorBytes = state.lastErrorSeen
  let newLastError = false
  for (const token of status.alerts) {
    if (windowPending) continue
    if (token === 'last-error-present') {
      // A persistent lastError with the same size is the same (pre-soak) error; a
      // changed size means a new error and is counted once.
      if (knownLastErrorBytes !== null && status.lastErrorBytes === knownLastErrorBytes) continue
      newLastError = true
    }
    const livenessToken = token.startsWith('liveness-') || token === 'manager-not-alive' || token === 'manager-pid-missing'
    if (restartDeclared && livenessToken) whitelistedRun += 1
    else addToken(runAlerts, token)
  }
  if (!windowPending) {
    if (newLastError) state.lastErrorSeen = status.lastErrorBytes
    else if (!status.lastErrorPresent) state.lastErrorSeen = null
  }
  if (!windowPending && selection.manager && status.managerPid !== null && status.managerPid !== selection.manager.pid) {
    addToken(runAlerts, 'manager-pid-mismatch')
  }
  let pendingStatusExit = null
  if (status.lastManagerExit && status.lastManagerExit.at > (state.lastExitAtMs ?? 0)) {
    pendingStatusExit = status.lastManagerExit
    state.lastExitAtMs = status.lastManagerExit.at
  }

  const reports = listReportEntries(runtimeDir)
  if (!reports.ok) probeErrors.push('reports-unreadable')
  let newReportEntries = []
  if (reports.ok) {
    const baseline = new Set(state.reports.baseline ?? [])
    const baselineInitialized = state.window.startMs !== null
      && Number.isFinite(state.reports.baselineAtMs)
      && state.reports.baselineAtMs >= state.window.startMs
    if (!windowPending && !windowStartedNow && baselineInitialized) {
      newReportEntries = reports.entries.filter((entry) => !baseline.has(entry.id))
      if (newReportEntries.length > 0) addToken(runAlerts, 'new-report-entry', newReportEntries.length)
    }
    state.reports.baseline = reports.entries.map((entry) => entry.id).slice(0, 500)
    state.reports.baselineAtMs = windowPending || windowStartedNow ? nowMs : (state.reports.baselineAtMs ?? nowMs)
  }

  const logFiles = [
    { label: 'manager.log', path: join(runtimeDir, 'manager.log') },
    { label: 'session.log', path: join(appDataDir, 'dsh-desktop-session.log') },
  ]
  // A soak starts from "now": historical log lines (previous crashes, restarts) must
  // not be attributed to this run. While the window is still waiting for the dev app,
  // keep the offsets at EOF for the same reason.
  if (windowStartedNow || windowPending) {
    for (const file of logFiles) {
      let size = 0
      try { size = statSync(file.path).size } catch { size = 0 }
      state.logs[file.label] = { offset: size, size }
    }
  }
  const logResult = collectLogs({ state, logFiles, nowMs })
  for (const [token, count] of Object.entries(logResult.alerts)) addToken(runAlerts, token, count)
  for (const label of logResult.oversized) probeErrors.push(`log-oversized:${label}`)
  const exitWhitelist = applyManagerExitWhitelist({
    alerts: runAlerts,
    managerExits: logResult.managerExits,
    lifecycle: logResult.lifecycle,
    entries,
    state,
    nowMs,
  })
  whitelistedRun += exitWhitelist.count
  if (pendingStatusExit) {
    const decision = soak.isWhitelistedManagerExit({
      exitAt: pendingStatusExit.at,
      lifecycle: [...(state.recentLifecycle ?? []), ...logResult.lifecycle],
      entries,
      nowMs,
    })
    if (decision.whitelisted) whitelistedRun += 1
    else addToken(runAlerts, 'manager-exit-status')
  }
  state.recentLifecycle = [...(state.recentLifecycle ?? []), ...logResult.lifecycle].slice(-20)

  const lifecycleRestart = logResult.lifecycle.some((entry) =>
    (entry.action === 'restart' || entry.action === 'quit')
    && Number.isFinite(entry.at)
    && Math.abs(nowMs - entry.at) <= soak.RESTART_MATCH_MS)
  const restartDeclaredNow = restartDeclared || lifecycleRestart
  if (!windowDecision.reset && !windowStartedNow) {
    const changed = (previousPid, previousStart, current) => {
      if (previousPid === null || !current) return false
      if (current.pid !== previousPid) return true
      return typeof previousStart === 'string' && previousStart !== ''
        && typeof current.start === 'string' && current.start !== ''
        && current.start !== previousStart
    }
    if (changed(state.process.shellPid, state.process.shellStart, selection.shell)) {
      if (restartDeclaredNow) whitelistedRun += 1
      else addToken(runAlerts, 'shell-restarted')
    }
    if (changed(state.process.managerPid, state.process.managerStart, selection.manager)) {
      if (restartDeclaredNow) whitelistedRun += 1
      else addToken(runAlerts, 'manager-restarted')
    }
  }
  if (selection.shell) {
    state.process.shellPid = selection.shell.pid
    state.process.shellStart = typeof selection.shell.start === 'string' ? selection.shell.start : null
  }
  if (selection.manager) {
    state.process.managerPid = selection.manager.pid
    state.process.managerStart = typeof selection.manager.start === 'string' ? selection.manager.start : null
  }
  if (port !== null) state.process.bridgePort = port

  if ((windowStartedNow || windowDecision.reset) && selection.shell && selection.rendererCount === 0) {
    addToken(runAlerts, 'webview-renderer-missing')
  }
  if (selection.rendererCount > 0) state.rendererSeen = true

  let memorySample = null
  if (!windowPending && selection.selected.length > 0) {
    const shellWsOk = !selection.shell || (Number.isFinite(selection.shell.ws) && selection.shell.ws > 0)
    const managerWsOk = !selection.manager || (Number.isFinite(selection.manager.ws) && selection.manager.ws > 0)
    if (!shellWsOk) probeErrors.push('memory-shell-ws')
    if (!managerWsOk) probeErrors.push('memory-manager-ws')
    if (shellWsOk && managerWsOk) {
      const sums = soak.sumWorkingSets(selection.selected)
      memorySample = {
        at: nowMs,
        totalMiB: sums.totalBytes / soak.MIB,
        shellMiB: groupMiB([selection.shell].filter(Boolean)),
        managerMiB: groupMiB([selection.manager].filter(Boolean)),
        nodeMiB: groupMiB(selection.nodeProcesses),
        webviewMiB: groupMiB(selection.webviewProcesses),
      }
      state.memory.samples.push(memorySample)
      if (state.memory.samples.length > soak.MAX_MEMORY_SAMPLES) {
        state.memory.samples = state.memory.samples.slice(-soak.MAX_MEMORY_SAMPLES)
      }
    }
  }
  const memory = soak.evaluateMemory({
    samples: state.memory.samples,
    windowStartMs: state.window.startMs ?? nowMs,
    nowMs,
  })
  if (memory.status === 'exceeded' && !state.memory.alerted) {
    addToken(runAlerts, 'memory-threshold')
    state.memory.alerted = true
  }

  let usage = null
  if (!options.livenessOnly && !windowPending) {
    const boards = []
    for (const workspace of scope.workspaces) {
      const read = readBoard(workspace.path)
      if (!read.ok) {
        boards.push({ workspaceClass: 'allow', result: { ok: false, error: read.error } })
        continue
      }
      const context = { workspaceClass: 'allow', scope, windowStartMs: state.window.startMs, nowMs }
      const liveResult = soak.countUsageFromBoard(read.board, context)
      if (!liveResult.ok) {
        boards.push({ workspaceClass: 'allow', result: liveResult })
        continue
      }
      const archive = readArchive(workspace.path)
      if (!archive.ok) {
        boards.push({ workspaceClass: 'allow', result: { ok: false, error: archive.error } })
        continue
      }
      const combined = { version: 1, cards: [...read.board.cards, ...archive.cards] }
      boards.push({ workspaceClass: 'allow', result: soak.countUsageFromBoard(combined, context) })
    }
    const sessions = listSessionProjects(runtimeDir)
    if (!sessions.ok) probeErrors.push('sessions-unreadable')
    const observed = soak.classifyObservedWorkspaces({
      scope,
      sessionProjects: sessions.projects,
      windowStartMs: state.window.startMs,
    })
    usage = soak.evaluateUsage({ boards, scope, observed, enabled: true })
  }
  state.scopeCounts = {
    workspaces: scope.workspaces.length,
    fixtureRoots: scope.fixtureRoots.length,
    excludeSessionIds: scope.excludeSessionIds.length,
    excludeSessionPrefixes: scope.excludeSessionPrefixes.length,
    excludeTitlePrefixes: scope.excludeTitlePrefixes.length,
  }

  const completion = soak.decideWindowCompletion({ windowStartMs: state.window.startMs ?? nowMs, nowMs })
  const lifetime = soak.decideLifetime({ firstRunMs: state.firstRunMs, windowStartMs: state.window.startMs ?? state.firstRunMs, nowMs })
  const finalize = completion.complete || lifetime.expired || options.final
  const stopDue = completion.complete || lifetime.expired
  const mergedByToken = mergeTokenMaps(state.alerts.byToken, runAlerts)
  const totalAlerts = tokenTotal(mergedByToken)
  const totalProbeErrors = state.probeErrors + probeErrors.length
  const rendererSeen = state.rendererSeen === true
  const restartsInvalidNow = restartsInvalid || state.restartsInvalidSeen === true
  const verdict = finalize
    ? soak.evaluateVerdict({
      simulated,
      probeErrors: totalProbeErrors,
      alertsTotal: totalAlerts,
      windowComplete: completion.complete,
      lifetimeExpired: lifetime.expired,
      memoryStatus: memory.status,
      usage,
      usageEnabled: !options.livenessOnly,
      rendererSeen,
      restartsInvalid: restartsInvalidNow,
    })
    : null

  let summary = null
  let selfStop = null
  if (finalize) {
    if (stopDue) {
      if (!options.selfStop) selfStop = { status: 'disabled' }
      else if (options.dryRun) selfStop = { status: 'dry-run-suppressed' }
      else if (simulated) selfStop = { status: 'simulated-suppressed' }
      else if (!options.taskName) selfStop = { status: 'required' }
      else {
        const commands = soak.formatSelfStopCommands(options.taskName)
        try {
          await runCommand(commands.disable)
        } catch {
          selfStop = { status: 'failed', taskName: options.taskName, step: 'disable' }
        }
        if (!selfStop) selfStop = { status: 'disabled', taskName: options.taskName }
      }
    } else {
      selfStop = { status: 'not-due' }
    }
    summary = soak.buildSummary({
      nowMs,
      simulated,
      verdict,
      window: {
        startedAtMs: state.window.startMs,
        resetCount: state.window.resetCount,
        bootChanges: state.window.bootChanges,
        validElapsedMs: state.window.startMs === null ? 0 : Math.min(completion.elapsedMs, soak.VALID_WINDOW_MS),
      },
      lifetime: {
        firstRunAtMs: state.firstRunMs,
        endAtMs: lifetime.lifetimeEndMs,
        extended: lifetime.extended,
      },
      alerts: {
        total: totalAlerts,
        byToken: mergedByToken,
        whitelisted: state.alerts.whitelisted + whitelistedRun,
      },
      memory,
      usage,
      usageEnabled: !options.livenessOnly,
      probeErrors: totalProbeErrors,
      runs: state.runs + 1,
      rendererSeen,
      reportEntries: (state.reports.baseline ?? []).length,
      scopeCounts: state.scopeCounts,
    })
    summary.selfStop = selfStop
  }

  const runAlertCount = tokenTotal(runAlerts)
  const result = probeErrors.length > 0 ? 'probe-error' : runAlertCount > 0 ? 'alert' : finalize ? 'complete' : 'ok'
  let exitCode = result === 'probe-error' ? 2 : result === 'alert' ? 1 : 0
  if (finalize) exitCode = probeErrors.length > 0 ? 2 : verdict.passed ? 0 : 1

  state.runs += 1
  state.lastRunMs = nowMs
  state.lastResult = result
  state.probeErrors = totalProbeErrors
  state.alerts.byToken = mergedByToken
  state.alerts.total = totalAlerts
  state.alerts.whitelisted += whitelistedRun
  state.restartsInvalidSeen = restartsInvalidNow
  if (finalize) {
    state.summaryAtMs = nowMs
    if (stopDue) state.completedAtMs = nowMs
    state.selfStop = selfStop
  }

  const record = {
    ts: iso(nowMs),
    run: state.runs,
    simulated,
    result,
    verdict: verdict ? verdict.verdict : null,
    window: {
      started: state.window.startMs !== null,
      startedAt: state.window.startMs === null ? null : iso(state.window.startMs),
      pendingHours: state.window.startMs === null ? hours(nowMs - (state.window.pendingSinceMs ?? state.lastRunMs)) : 0,
      elapsedHours: state.window.startMs === null ? 0 : hours(nowMs - state.window.startMs),
      resetCount: state.window.resetCount,
      reset: windowDecision.reset && !(windowDecision.reasons.length === 1 && windowDecision.reasons[0] === 'initialize')
        ? { reasons: windowDecision.reasons, whitelisted: windowDecision.whitelisted }
        : null,
    },
    lifetime: {
      firstRunAt: iso(state.firstRunMs),
      elapsedHours: hours(nowMs - state.firstRunMs),
      endAt: iso(lifetime.lifetimeEndMs),
      extended: lifetime.extended,
      expired: lifetime.expired,
    },
    liveness: {
      source: options.statusFile ? 'fixture' : 'http',
      httpStatus: status.httpStatus,
      reachable: status.reachable,
      error: status.error,
      managerAlive: status.managerAlive,
      managerPidMatches: selection.manager && status.managerPid !== null ? status.managerPid === selection.manager.pid : null,
      phase: status.phase,
      lastErrorPresent: status.lastErrorPresent,
      lastManagerExitPresent: pendingStatusExit !== null,
    },
    processes: {
      shell: Boolean(selection.shell),
      manager: Boolean(selection.manager),
      nodeChildren: selection.nodeProcesses.length,
      webview: selection.webviewProcesses.length,
      renderer: selection.rendererCount,
      gpu: selection.gpuCount,
      errors: [...selection.errors],
      warnings: [...selection.warnings],
    },
    memory: memorySample
      ? {
        available: true,
        totalMiB: round1(memorySample.totalMiB),
        shellMiB: memorySample.shellMiB,
        managerMiB: memorySample.managerMiB,
        nodeMiB: memorySample.nodeMiB,
        webviewMiB: memorySample.webviewMiB,
        baselineMiB: round1(memory.baselineMiB),
        maxMiB: round1(memory.maxMiB),
        slopeMiBPerDay: round2(memory.slopeMiBPerDay),
        status: memory.status,
      }
      : { available: false, status: memory.status },
    logs: {
      files: logResult.files,
      lines: logResult.lines,
      excluded: logResult.excluded,
      rotated: logResult.rotated,
      backlog: logResult.backlog,
      missing: [...logResult.missing],
    },
    reports: {
      newEntries: newReportEntries.length,
      newDirs: newReportEntries.filter((entry) => entry.kind === 'dir').length,
      newFiles: newReportEntries.filter((entry) => entry.kind === 'file').length,
      baselineEntries: (state.reports.baseline ?? []).length,
    },
    usage: usage
      ? {
        cards: usage.cards,
        distinctSessions: usage.distinctSessions,
        valid: usage.valid,
        pass: usage.pass,
        boards: usage.boards,
        excludedCards: usage.excludedCards,
        unattributedCards: usage.unattributedCards,
        unknownActive: usage.unknownActive,
        unknownUnverifiable: usage.unknownUnverifiable,
        scopeConfirmed: usage.scopeConfirmed,
        errors: [...usage.errors],
      }
      : null,
    alerts: {
      run: { ...runAlerts },
      total: totalAlerts,
      whitelisted: state.alerts.whitelisted,
    },
    probeErrors: [...probeErrors],
    selfStop,
  }

  if (!options.dryRun) {
    if (summary) {
      writeJsonSecure(summaryJsonPath, summary)
      writeSecureFile(summaryMdPath, `${soak.redactSecrets(soak.renderSummaryMarkdown(summary))}\n`)
    }
    appendJsonl(jsonlPath, record)
    writeJsonSecure(statePath, state)
  }

  if (!options.json) {
    console.log(`soak ${result} alerts=${totalAlerts} window=${hours(nowMs - (state.window.startMs ?? nowMs))}h`
      + `${verdict ? ` verdict=${verdict.verdict}` : ''}${simulated ? ' (simulated)' : ''}`)
  }
  if (selfStop?.status === 'required') {
    console.log('soak: completion reached; end the scheduled task after reviewing soak-summary.md')
  }
  return { exitCode, record }
}

export async function main(argv) {
  let options
  try {
    options = parseArgs(argv)
  } catch (err) {
    console.error(`soak: ${soak.redactSecrets(String(err?.message ?? err)).slice(0, 300)}`)
    return 2
  }
  if (options.help) {
    console.log(USAGE)
    return 0
  }
  try {
    const { exitCode, record } = await runOnce(options)
    if (options.json) console.log(JSON.stringify(sanitize(record)))
    return exitCode
  } catch (err) {
    console.error(`soak: probe-error: ${soak.redactSecrets(String(err?.message ?? err)).slice(0, 300)}`)
    return 2
  }
}

if (isMain()) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code }).catch(() => { process.exitCode = 2 })
}
