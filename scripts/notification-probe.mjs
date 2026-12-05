#!/usr/bin/env node
/**
 * T6a / W5 notification-activation probe — SKELETON with a real manual fallback.
 *
 * The open defect (card-db409715): clicking a toast that already sits in the
 * Action Center can take 30-60s because the click falls through to COM
 * activation (`-Embedding`) instead of the in-process handler. This probe
 * records the observed activation mode and latency so the fix can be accepted
 * or rejected with evidence instead of anecdote.
 *
 * It is deliberately a SKELETON: whether Windows UI Automation can locate and
 * invoke a toast is unverified (plan assumption ledger: 「不可验证」). Therefore:
 *   - `--uia` attempts UIA and fails LOUDLY with exit 2 when the toast/button
 *     cannot be located — it never reports a click it did not perform. From
 *     WSL it uses the Windows PowerShell interop when that binary is present
 *     (WSLENV is not relied on: values are passed as quoted PowerShell args);
 *   - `--watch-log` is the cross-platform manual fallback: the user clicks the
 *     toast once, the shell writes `toast in-process activated` /
 *     `activated(...)` into <app data>/dsh-desktop-session.log, and this probe
 *     measures the latency from a supplied --fired-at to the observed line;
 *   - `--record` records a user-supplied observation (fired/clicked/mode) to a
 *     JSONL report — the one-click manual path the plan already accepts.
 *
 * Privacy: the report contains only derived timing/mode fields and a probe id;
 * log lines (which can contain session ids) are never copied into the report.
 *
 * Usage:
 *   node scripts/notification-probe.mjs --self-test
 *   node scripts/notification-probe.mjs --watch-log --log <session.log> --fired-at <epoch|iso> --report latency.jsonl
 *   node scripts/notification-probe.mjs --record --fired-at ... --clicked-at ... --mode in-process --report latency.jsonl
 *   node scripts/notification-probe.mjs --uia --title "dsh 需要你"        # Windows only, unverified
 *   node scripts/notification-probe.mjs --notify --bridge-port 39411 --yes # raises a real toast
 *
 * Exit codes: 0 a valid observation was recorded within the threshold,
 *             1 invalid input/failure, 2 explicit coverage gap (UIA unavailable,
 *             no mode, refused --notify, or fired-but-not-measured),
 *             3 measured latency exceeds the acceptance threshold (a FINDING,
 *             never a pass).
 */
import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const DEFAULT_MAX_LATENCY_MS = 5000
export const ACTIVATION_MODES = ['in-process', 'embedding', 'plain-launch', 'unknown']
/** PowerShell used when the UIA attempt runs from WSL against the Windows host. */
export const POWERSHELL = process.env.DSH_POWERSHELL ?? '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'

/** PowerShell single-quoted literal (WSL interop does not forward env vars). */
export function psQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'"
}

/** Parse an epoch-ms number/string or an ISO timestamp; null when invalid. */
export function parseTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    if (/^[0-9]+$/.test(value.trim())) {
      const numeric = Number(value.trim())
      return Number.isFinite(numeric) ? numeric : null
    }
    const parsed = Date.parse(value)
    return Number.isNaN(parsed) ? null : parsed
  }
  return null
}

/**
 * Classify one shell log line. The shell writes:
 *   toast in-process activated: arg=...        -> in-process handler fired
 *   activated args: [...] / activated(...)     -> launch path (plain or COM)
 * A line containing `-Embedding` is the slow COM activation.
 * @param {string} line
 * @returns {'in-process'|'embedding'|'plain-launch'|null}
 */
export function classifyActivation(line) {
  const text = String(line)
  if (text.includes('toast in-process activated')) return 'in-process'
  if (text.includes('-Embedding') || text.toLowerCase().includes('-embedding')) return 'embedding'
  if (text.includes('activated args:') || text.includes('activated(plain launch)') || text.includes('activated(')) return 'plain-launch'
  return null
}

/** Derive activation events from complete log lines (no raw line is kept). */
export function parseActivationLog(lines) {
  const events = []
  const list = Array.isArray(lines) ? lines : String(lines).split(String.fromCharCode(10))
  for (let index = 0; index < list.length; index += 1) {
    const mode = classifyActivation(list[index])
    if (mode !== null) events.push({ lineIndex: index, mode })
  }
  return events
}

/**
 * Evaluate one observation. Missing/invalid/negative = failure, never "unknown
 * = pass"; a latency above the threshold is recorded but only fails when
 * --assert-max was requested (the probe's job is measurement).
 */
export function evaluateLatency({ firedAt, clickedAt, mode, maxMs = DEFAULT_MAX_LATENCY_MS } = {}) {
  const failures = []
  const fired = parseTime(firedAt)
  const clicked = parseTime(clickedAt)
  if (fired === null) failures.push('firedAt is missing or invalid')
  if (clicked === null) failures.push('clickedAt is missing or invalid')
  if (!ACTIVATION_MODES.includes(mode)) failures.push('activation mode is missing or not one of ' + ACTIVATION_MODES.join('/'))
  if (fired !== null && clicked !== null && clicked < fired) failures.push('clickedAt is before firedAt (negative latency)')
  const latencyMs = fired !== null && clicked !== null && clicked >= fired ? clicked - fired : null
  return {
    ok: failures.length === 0,
    failures,
    latencyMs,
    overThreshold: latencyMs !== null && latencyMs > maxMs,
    mode: mode ?? null,
    maxMs,
  }
}

/** Append one JSON line, creating the parent directory when needed. */
export function appendRecord(path, record) {
  writeFileSync(path, JSON.stringify(record) + String.fromCharCode(10), { flag: 'a' })
  return record
}

/**
 * Tail a session log for the next activation line and measure latency.
 * Reads only bytes appended after `offset`; a timeout is a failure, never a
 * pass. Returns derived fields only (the raw log line is not included).
 */
export async function watchLog({ logPath, offset, firedAt, timeoutMs = 120000, pollMs = 250, now = Date.now } = {}) {
  if (!existsSync(logPath)) throw new Error('log file does not exist: ' + logPath)
  let cursor = Number.isInteger(offset) ? offset : statSync(logPath).size
  let pending = ''
  let fired = parseTime(firedAt)
  let firedSource = fired === null ? null : 'argument'
  const started = now()
  const deadline = started + timeoutMs
  for (;;) {
    try {
      const size = statSync(logPath).size
      if (size > cursor) {
        const fd = openSync(logPath, 'r')
        try {
          const buffer = Buffer.alloc(size - cursor)
          const read = readSync(fd, buffer, 0, buffer.length, cursor)
          cursor += read
          pending += buffer.subarray(0, read).toString('utf8')
        } finally {
          closeSync(fd)
        }
      }
    } catch {
      // The log may be momentarily rotated/locked; retry until the deadline.
    }
    const lines = pending.split(String.fromCharCode(10))
    pending = lines.pop() ?? ''
    for (const line of lines) {
      if (firedSource === null && line.includes('notification session=')) {
        fired = now()
        firedSource = 'log'
      }
      const mode = classifyActivation(line)
      if (mode !== null) {
        if (fired === null) {
          return { ok: false, reason: 'an activation line was observed but firedAt is unknown; supply --fired-at or wait for a notification line first', activationMode: mode }
        }
        const clicked = now()
        return {
          ok: clicked >= fired,
          firedAt: fired,
          clickedAt: clicked,
          latencyMs: clicked - fired,
          mode,
          firedSource,
          watchedMs: clicked - started,
        }
      }
    }
    if (now() >= deadline) {
      return { ok: false, reason: 'timed out after ' + timeoutMs + 'ms without an activation line', activationMode: null }
    }
    await new Promise((done) => setTimeout(done, pollMs))
  }
}

/** Discover the bridge port from the last "bridge on 127.0.0.1:" log line. */
export function parseBridgePort(text) {
  const marker = 'bridge on 127.0.0.1:'
  const index = String(text).lastIndexOf(marker)
  if (index < 0) return null
  let digits = ''
  for (let position = index + marker.length; position < String(text).length; position += 1) {
    const char = String(text)[position]
    if (char < '0' || char > '9') break
    digits += char
  }
  const port = Number(digits)
  return Number.isInteger(port) && port > 0 ? port : null
}

/** Parse the CLI; throws on unknown/invalid arguments. */
export function parseArgs(argv) {
  const opts = {
    selfTest: false,
    help: false,
    uia: false,
    watchLog: false,
    record: false,
    notify: false,
    yes: false,
    title: null,
    firedAt: null,
    clickedAt: null,
    mode: null,
    maxMs: DEFAULT_MAX_LATENCY_MS,
    report: null,
    log: null,
    bridgePort: null,
    timeoutMs: 120000,
    pollMs: 250,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--self-test') opts.selfTest = true
    else if (arg === '--help' || arg === '-h') opts.help = true
    else if (arg === '--uia') opts.uia = true
    else if (arg === '--watch-log') opts.watchLog = true
    else if (arg === '--record') opts.record = true
    else if (arg === '--notify') opts.notify = true
    else if (arg === '--yes') opts.yes = true
    else if (arg === '--title') opts.title = argv[++index] ?? ''
    else if (arg === '--fired-at') opts.firedAt = argv[++index] ?? ''
    else if (arg === '--clicked-at') opts.clickedAt = argv[++index] ?? ''
    else if (arg === '--mode') opts.mode = argv[++index] ?? ''
    else if (arg === '--max-ms') opts.maxMs = Number.parseInt(argv[++index] ?? '', 10)
    else if (arg === '--assert-max') opts.maxMs = Number.parseInt(argv[++index] ?? '', 10)
    else if (arg === '--report') opts.report = argv[++index] ?? ''
    else if (arg === '--log') opts.log = argv[++index] ?? ''
    else if (arg === '--bridge-port') opts.bridgePort = Number.parseInt(argv[++index] ?? '', 10)
    else if (arg === '--timeout-ms') opts.timeoutMs = Number.parseInt(argv[++index] ?? '', 10)
    else if (arg === '--poll-ms') opts.pollMs = Number.parseInt(argv[++index] ?? '', 10)
    else throw new Error('unknown argument: ' + arg)
  }
  if (!Number.isInteger(opts.maxMs) || opts.maxMs <= 0) throw new Error('--max-ms must be a positive integer')
  if (!Number.isInteger(opts.timeoutMs) || opts.timeoutMs <= 0) throw new Error('--timeout-ms must be a positive integer')
  if (!Number.isInteger(opts.pollMs) || opts.pollMs <= 0) throw new Error('--poll-ms must be a positive integer')
  if (opts.bridgePort !== null && (!Number.isInteger(opts.bridgePort) || opts.bridgePort <= 0)) throw new Error('--bridge-port must be a positive integer')
  return opts
}

/** Default session-log candidates (production and dev identities). */
export function defaultLogPaths(env = process.env) {
  if (env.DSH_PROBE_SESSION_LOG !== undefined && env.DSH_PROBE_SESSION_LOG !== '') return [env.DSH_PROBE_SESSION_LOG]
  const appData = env.APPDATA
  if (appData === undefined || appData === '') return []
  return [
    join(appData, 'dsh.smoothly.desktop', 'dsh-desktop-session.log'),
    join(appData, 'dsh.smoothly.desktop.dev', 'dsh-desktop-session.log'),
  ]
}

/** The manual fallback instructions, printed on every coverage gap. */
function printManualFallback() {
  console.log(String.fromCharCode(10) + 'MANUAL FALLBACK (one click, accepted by the plan):')
  console.log('  1. Open the dev shell and trigger any notification (or run --notify --bridge-port <n> --yes).')
  console.log('  2. Immediately start: node scripts/notification-probe.mjs --watch-log --fired-at <epoch-ms> [--log <session.log>] --report <latency.jsonl>')
  console.log('  3. Click the toast ONCE in the Windows notification center; the probe waits for the shell activation line.')
  console.log('  4. Record the report path and the row in card-db409715 (owner Lead, review 2026-12-07).')
  console.log('  Session log (prod): %APPDATA%/dsh.smoothly.desktop/dsh-desktop-session.log; dev: .../dsh.smoothly.desktop.dev/dsh-desktop-session.log')
}

/** Pure checks plus an end-to-end watchLog test with a synthetic log. */
export async function selfTest() {
  const results = []
  const check = (name, fn) => {
    try {
      fn()
      results.push({ name, ok: true })
      console.log('ok   ' + name)
    } catch (error) {
      results.push({ name, ok: false, error: error.message })
      console.error('FAIL ' + name + ' — ' + error.message)
    }
  }
  const checkAsync = async (name, fn) => {
    try {
      await fn()
      results.push({ name, ok: true })
      console.log('ok   ' + name)
    } catch (error) {
      results.push({ name, ok: false, error: error.message })
      console.error('FAIL ' + name + ' — ' + error.message)
    }
  }
  const assert = (condition, message) => { if (!condition) throw new Error(message) }

  const good = evaluateLatency({ firedAt: 1000, clickedAt: 2234, mode: 'in-process' })
  check('latency: 1234ms in-process passes', () => assert(good.ok && good.latencyMs === 1234 && !good.overThreshold, JSON.stringify(good)))

  const slow = evaluateLatency({ firedAt: 1000, clickedAt: 73000, mode: 'embedding' })
  check('latency: 72s is flagged over the 5s threshold', () => assert(slow.ok && slow.overThreshold && slow.latencyMs === 72000, JSON.stringify(slow)))

  const negative = evaluateLatency({ firedAt: 5000, clickedAt: 4000, mode: 'in-process' })
  check('NEGATIVE CONTROL latency: a click before fire fails', () => assert(!negative.ok && negative.failures.some((failure) => failure.includes('negative')), 'negative latency passed'))

  const missing = evaluateLatency({ firedAt: 1000, mode: 'in-process' })
  check('NEGATIVE CONTROL latency: a missing click time fails', () => assert(!missing.ok, 'a missing click time passed'))

  const badMode = evaluateLatency({ firedAt: 1000, clickedAt: 2000, mode: 'vibes' })
  check('NEGATIVE CONTROL latency: an unknown mode fails', () => assert(!badMode.ok, 'an invalid mode passed'))

  check('parseTime: epoch-ms string and ISO both parse', () => {
    assert(parseTime('1700000000000') === 1700000000000, 'epoch string failed')
    assert(parseTime('2026-12-03T00:00:00.000Z') !== null, 'ISO failed')
    assert(parseTime('not-a-time') === null, 'invalid time parsed')
  })

  check('classifyActivation: in-process / embedding / plain-launch', () => {
    assert(classifyActivation('toast in-process activated: arg=dsh-session=x sid=Some("x")') === 'in-process', 'in-process not classified')
    assert(classifyActivation('activated args: ["dsh-desktop.exe", "-Embedding"]') === 'embedding', 'embedding not classified')
    assert(classifyActivation('activated(plain launch): pending-open=None') === 'plain-launch', 'plain launch not classified')
    assert(classifyActivation('some unrelated log line') === null, 'unrelated line classified')
  })

  check('parseActivationLog: only activation lines become events', () => {
    const events = parseActivationLog(['startup', 'activated args: ["x"]', 'noise'])
    assert(events.length === 1 && events[0].mode === 'plain-launch' && events[0].lineIndex === 1, JSON.stringify(events))
  })

  check('parseBridgePort: reads the last bridge line', () => {
    assert(parseBridgePort('bridge on 127.0.0.1:39123' + String.fromCharCode(10) + 'bridge on 127.0.0.1:40567 ready') === 40567, 'bridge port parse failed')
    assert(parseBridgePort('nothing here') === null, 'missing bridge port did not return null')
  })

  const dir = mkdtempSync(join(tmpdir(), 'notification-probe-'))
  const logPath = join(dir, 'session.log')
  try {
    writeFileSync(logPath, 'notification session=SECRET-TOKEN-123' + String.fromCharCode(10) + 'unrelated' + String.fromCharCode(10))
    const offset = statSync(logPath).size
    const firedAt = Date.now()
    const watching = watchLog({ logPath, offset, firedAt, timeoutMs: 8000, pollMs: 50 })
    await new Promise((done) => setTimeout(done, 300))
    writeFileSync(logPath, 'toast in-process activated: arg=SECRET-MARKER sid=SECRET-TOKEN-123' + String.fromCharCode(10), { flag: 'a' })
    const result = await watching
    check('watchLog: observes the activation and measures latency', () => {
      assert(result.ok === true && result.mode === 'in-process', JSON.stringify(result))
      assert(result.latencyMs >= 250, 'latency too small: ' + result.latencyMs)
      assert(!JSON.stringify(result).includes('SECRET-TOKEN-123') && !JSON.stringify(result).includes('SECRET-MARKER'), 'the raw log content leaked into the derived record')
    })
    const reportPath = join(dir, 'latency.jsonl')
    const record = {
      tool: 'notification-probe',
      probeId: 'selftest',
      firedAt: new Date(firedAt).toISOString(),
      clickedAt: new Date(result.clickedAt).toISOString(),
      latencyMs: result.latencyMs,
      mode: result.mode,
      overThreshold: result.latencyMs > DEFAULT_MAX_LATENCY_MS,
      thresholdMs: DEFAULT_MAX_LATENCY_MS,
      source: 'watch-log',
    }
    appendRecord(reportPath, record)
    const written = readFileSync(reportPath, 'utf8')
    check('report: JSONL row appended without raw log content', () => {
      const parsed = JSON.parse(written.trim())
      assert(parsed.latencyMs === result.latencyMs && parsed.mode === 'in-process', 'record did not round-trip')
      assert(!written.includes('SECRET-TOKEN-123') && !written.includes('SECRET-MARKER'), 'raw log content leaked into the report')
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  await checkAsync('watchLog NEGATIVE CONTROL: a timeout is a failure, not a pass', async () => {
    const dir2 = mkdtempSync(join(tmpdir(), 'notification-probe-timeout-'))
    try {
      const log2 = join(dir2, 'session.log')
      writeFileSync(log2, 'no activation here' + String.fromCharCode(10))
      const result = await watchLog({ logPath: log2, timeoutMs: 300, pollMs: 50 })
      assert(result.ok === false && String(result.reason).includes('timed out'), JSON.stringify(result))
    } finally {
      rmSync(dir2, { recursive: true, force: true })
    }
  })

  const failed = results.filter((entry) => !entry.ok)
  console.log(String.fromCharCode(10) + (failed.length === 0 ? 'PASS' : 'FAILED') + ': notification-probe self-test (' + (results.length - failed.length) + '/' + results.length + ')')
  return failed.length === 0 ? 0 : 1
}

/** Run the PowerShell UIA clicker. Unverified on Windows 11; fails loud. */
async function runUia(opts) {
  const viaInterop = process.platform !== 'win32' && existsSync(POWERSHELL)
  if (process.platform !== 'win32' && !viaInterop) {
    console.log('COVERAGE GAP: --uia requires Windows UI Automation and no PowerShell interop is available on this host (' + process.platform + ').')
    printManualFallback()
    return 2
  }
  const title = opts.title ?? ''
  if (title === '') {
    console.error('FAIL: --uia requires --title (the visible toast title to locate; use a unique probe title).')
    return 1
  }
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName UIAutomationClient',
    'Add-Type -AssemblyName UIAutomationTypes',
    '$title = ' + psQuote(title),
    '$root = [System.Windows.Automation.AutomationElement]::RootElement',
    '$windowCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Window)',
    '$windows = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $windowCond)',
    '$found = $false',
    '$clicked = $false',
    'foreach ($window in $windows) {',
    '  try {',
    '    if ($window.Current.Name -like "*$title*") {',
    '      $found = $true',
    '      $buttonCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)',
    '      $buttons = $window.FindAll([System.Windows.Automation.TreeScope]::Descendants, $buttonCond)',
    '      foreach ($button in $buttons) {',
    '        $pattern = $null',
    '        if ($button.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) { $pattern.Invoke(); $clicked = $true; break }',
    '      }',
    '    }',
    '  } catch {}',
    '}',
    '@{ found = $found; clicked = $clicked } | ConvertTo-Json -Compress',
  ].join(String.fromCharCode(10))
  const powershell = viaInterop ? POWERSHELL : 'powershell.exe'
  const result = await new Promise((resolvePromise) => {
    const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      cwd: viaInterop ? '/mnt/c/Windows/Temp' : undefined,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('error', (error) => resolvePromise({ error: error.message }))
    child.on('exit', () => resolvePromise({ stdout, stderr }))
    setTimeout(() => { child.kill(); resolvePromise({ error: 'UIA script timed out' }) }, 20000).unref?.()
  })
  if (result.error !== undefined) {
    console.log('COVERAGE GAP: UI Automation could not run (' + result.error + ').')
    printManualFallback()
    return 2
  }
  let parsed
  try { parsed = JSON.parse(result.stdout.trim()) } catch { parsed = null }
  if (parsed === null || parsed.found !== true || parsed.clicked !== true) {
    console.log('COVERAGE GAP: UI Automation did not locate and invoke the toast button (found=' + String(parsed?.found) + ' clicked=' + String(parsed?.clicked) + ').')
    console.log('This is the known unverified assumption, not a pass.')
    printManualFallback()
    return 2
  }
  console.log('UIA clicked the toast but this skeleton did NOT measure the activation latency.')
  console.log('COVERAGE GAP: run --watch-log (or --record with the click/activation times) to record the latency; exit 2 is not a pass.')
  printManualFallback()
  return 2
}

/** Record one observation (manual fallback). */
function runRecord(opts) {
  const verdict = evaluateLatency({ firedAt: opts.firedAt, clickedAt: opts.clickedAt, mode: opts.mode, maxMs: opts.maxMs })
  const record = {
    tool: 'notification-probe',
    probeId: 'manual-' + String(Date.now()),
    firedAt: opts.firedAt === null ? null : new Date(parseTime(opts.firedAt)).toISOString(),
    clickedAt: opts.clickedAt === null ? null : new Date(parseTime(opts.clickedAt)).toISOString(),
    latencyMs: verdict.latencyMs,
    mode: verdict.mode,
    overThreshold: verdict.overThreshold,
    thresholdMs: opts.maxMs,
    source: 'manual-record',
    recordedAt: new Date().toISOString(),
  }
  if (opts.report !== null) {
    appendRecord(opts.report, record)
    console.log('recorded: ' + opts.report)
  }
  console.log(JSON.stringify(record, null, 2))
  if (!verdict.ok) {
    console.error('FAIL: ' + verdict.failures.join('; '))
    return 1
  }
  if (verdict.overThreshold) {
    console.log('FINDING: latency ' + verdict.latencyMs + 'ms exceeds ' + opts.maxMs + 'ms (' + record.mode + '); this is not a pass.')
    return 3
  }
  console.log('PASS: latency ' + verdict.latencyMs + 'ms within ' + opts.maxMs + 'ms (' + record.mode + ').')
  return 0
}

/** Tail a log for one activation (manual fallback). */
async function runWatch(opts) {
  const candidates = opts.log === null ? defaultLogPaths() : [opts.log]
  const logPath = candidates.find((candidate) => existsSync(candidate))
  if (logPath === undefined) {
    console.log('COVERAGE GAP: no session log found (looked at: ' + (candidates.length === 0 ? 'no APPDATA' : candidates.join(', ')) + ').')
    printManualFallback()
    return 2
  }
  console.log('watching: ' + logPath + ' (only newly appended lines are read)')
  const result = await watchLog({ logPath, firedAt: opts.firedAt, timeoutMs: opts.timeoutMs, pollMs: opts.pollMs })
  if (!result.ok) {
    console.error('FAIL: ' + result.reason)
    return 1
  }
  const verdict = evaluateLatency({ firedAt: result.firedAt, clickedAt: result.clickedAt, mode: result.mode, maxMs: opts.maxMs })
  const record = {
    tool: 'notification-probe',
    probeId: 'watch-' + String(Date.now()),
    firedAt: new Date(result.firedAt).toISOString(),
    clickedAt: new Date(result.clickedAt).toISOString(),
    latencyMs: result.latencyMs,
    mode: result.mode,
    firedSource: result.firedSource,
    overThreshold: verdict.overThreshold,
    thresholdMs: opts.maxMs,
    source: 'watch-log',
    recordedAt: new Date().toISOString(),
  }
  if (opts.report !== null) {
    appendRecord(opts.report, record)
    console.log('recorded: ' + opts.report)
  }
  console.log(JSON.stringify(record, null, 2))
  if (verdict.overThreshold) {
    console.log('FINDING: latency ' + verdict.latencyMs + 'ms exceeds ' + opts.maxMs + 'ms (' + result.mode + '); this is not a pass.')
    return 3
  }
  console.log('PASS: latency ' + verdict.latencyMs + 'ms within ' + opts.maxMs + 'ms (' + result.mode + ').')
  return 0
}

/** Raise one real toast through the shell bridge (explicit --notify only). */
async function runNotify(opts) {
  if (!opts.yes) {
    console.log('COVERAGE GAP: --notify raises a REAL toast and is refused without --yes.')
    printManualFallback()
    return 2
  }
  let port = opts.bridgePort
  if (port === null) {
    const candidates = opts.log === null ? defaultLogPaths() : [opts.log]
    const logPath = candidates.find((candidate) => existsSync(candidate))
    if (logPath !== undefined) port = parseBridgePort(readFileSync(logPath, 'utf8'))
  }
  if (port === null) {
    console.log('COVERAGE GAP: no bridge port (pass --bridge-port or --log with a "bridge on 127.0.0.1:" line).')
    printManualFallback()
    return 2
  }
  const now = Date.now()
  const probeId = 'probe-' + String(now)
  const response = await fetch('http://127.0.0.1:' + String(port) + '/notify', {
    method: 'POST',
    // The shell bridge admits non-GET requests only with the shell header
    // (lib.rs bridge_request_decision: Host / Origin / X-DSH-Shell).
    headers: { 'content-type': 'application/json', 'x-dsh-shell': '1' },
    // No sessionId on purpose: a probe must not overwrite LAST_SESSION or stage
    // a FOCUS_OPEN target for a session that does not exist.
    body: JSON.stringify({ title: 'dsh notification probe', body: probeId }),
  })
  if (!response.ok) {
    console.error('FAIL: /notify returned HTTP ' + response.status)
    return 1
  }
  console.log('TOAST FIRED at ' + now + ' (probe ' + probeId + ').')
  console.log('Run --watch-log --fired-at <click epoch> now, or --uia --title "dsh notification probe"; click once if using the manual path.')
  console.log('COVERAGE GAP: firing a toast is not latency evidence; no record was written (exit 2 is not a pass).')
  printManualFallback()
  return 2
}

const USAGE = [
  'Usage: node scripts/notification-probe.mjs [options]',
  '',
  'Modes (choose one):',
  '  --watch-log          tail the session log for the activation line (manual one-click fallback)',
  '  --record             record --fired-at/--clicked-at/--mode (no log needed)',
  '  --uia                Windows UI Automation click attempt (unverified; fails loud)',
  '  --notify             raise a real toast through the shell bridge (needs --yes, --bridge-port)',
  '  --self-test          pure evaluator + watchLog integration controls (no Windows needed)',
  '',
  'Options: --fired-at <epoch|iso> --clicked-at <epoch|iso> --mode in-process|embedding|plain-launch',
  '         --log <session.log> --report <jsonl> --max-ms <n> --assert-max <n> --timeout-ms <n>',
  '         --title <text> --bridge-port <n> --yes',
].join(String.fromCharCode(10))

async function main(argv) {
  const opts = parseArgs(argv)
  if (opts.help) {
    console.log(USAGE)
    return 0
  }
  if (opts.selfTest) return selfTest()
  if (opts.record) return runRecord(opts)
  if (opts.watchLog) return runWatch(opts)
  if (opts.notify) {
    const notifyCode = await runNotify(opts)
    if (opts.uia) return runUia(opts)
    return notifyCode
  }
  if (opts.uia) return runUia(opts)
  console.log(USAGE)
  console.log(String.fromCharCode(10) + 'COVERAGE GAP: no probe mode selected, so no latency evidence was produced (exit 2 is not a pass).')
  printManualFallback()
  return 2
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  const code = await main(process.argv.slice(2))
  process.exit(code)
}
