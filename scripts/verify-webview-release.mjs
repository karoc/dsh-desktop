#!/usr/bin/env node
// Release-build WebView2 CDP rejection gate (0.29.4 W3).
//
// Threat: runtime devMode=true (dsh.json) must NEVER expose a remote-debugging
// port. The dev CDP port lives behind the compile-time Cargo feature
// `webview-debug`, which release packaging (`npm run bundle`) does not pass.
//
// This script proves it on a REAL release binary (Windows only for the runtime
// step):
//   1. write devMode=true into <APPDATA>/dsh.smoothly.desktop/runtime/dsh.json;
//   2. launch src-tauri/target/release/dsh-desktop.exe with
//      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9333;
//   3. wait until the shell log proves the WebView2 page actually loaded
//      (a crash would otherwise make "port closed" a vacuous pass);
//   4. assert 127.0.0.1:9333 never accepts a TCP connection or a CDP response;
//   5. kill ONLY the process tree this script started and restore dsh.json.
//
// --self-test is cross-platform: it proves the port probe can fail (a stub CDP
// server MUST be detected as open) and that the verdict rejects missing
// startup evidence / a dead process. scripts/test-webview-debug.mjs runs it.
//
// Usage:
//   node scripts/verify-webview-release.mjs --self-test
//   node scripts/verify-webview-release.mjs                    # CI windows job
//   node scripts/verify-webview-release.mjs --exe <path-to-exe>
//
// The script refuses to run against an existing (non-CI) shell profile unless
// --allow-user-profile is passed, and refuses while another dsh-desktop.exe
// instance is running (single-instance plugin would make the launch vacuous).
import { execFileSync, spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import net from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const DEBUG_PORT = 9333
export const PROD_IDENTIFIER = 'dsh.smoothly.desktop'
export const STARTUP_MARKERS = ['bridge on 127.0.0.1:', 'main page load:']

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

export function isPortOpen(host, port, timeoutMs = 300) {
  return new Promise((done) => {
    const socket = net.connect({ host, port })
    let settled = false
    const finish = (open) => {
      if (settled) return
      settled = true
      socket.destroy()
      done(open)
    }
    socket.setTimeout(timeoutMs, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

// A debug port is "open" if either the TCP listener exists OR the CDP HTTP
// endpoint answers -- a listener that is not answering /json/version is still a
// violation.
export async function probePort(port, { host = '127.0.0.1', timeoutMs = 500 } = {}) {
  const tcpOpen = await isPortOpen(host, port, timeoutMs)
  let httpStatus = null
  let cdpBody = null
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await fetch(`http://${host}:${port}/json/version`, { signal: controller.signal })
      httpStatus = res.status
      cdpBody = (await res.text()).slice(0, 400)
    } finally {
      clearTimeout(timer)
    }
  } catch {
    // Connection refused / timeout: the HTTP probe is supplementary.
  }
  const httpOpen = httpStatus !== null && httpStatus >= 200 && httpStatus < 500
  return { open: tcpOpen || httpOpen, tcpOpen, httpStatus, cdpBody }
}

export async function checkPortStaysClosed(port, { host = '127.0.0.1', durationMs = 5000, intervalMs = 250 } = {}) {
  const observations = []
  const deadline = Date.now() + Math.max(1, durationMs)
  for (;;) {
    const probe = await probePort(port, { host })
    observations.push(probe)
    if (probe.open) return { ok: false, open: true, observations }
    if (Date.now() >= deadline) break
    await sleep(Math.max(1, intervalMs))
  }
  return { ok: true, open: false, observations }
}

export function evaluateReleaseRun({ startupEvidence, portCheck, processAlive, port = DEBUG_PORT } = {}) {
  const failures = []
  if (!startupEvidence) {
    failures.push('startup evidence missing: could not prove the release shell/WebView2 started (a crash would make "port closed" vacuous)')
  }
  if (!portCheck) {
    failures.push('port check did not run')
  } else if (portCheck.open) {
    failures.push(`SECURITY: 127.0.0.1:${port} accepted connections/CDP while the release build ran with devMode=true`)
  }
  if (!processAlive) failures.push('release process exited before the check completed')
  return { ok: failures.length === 0, failures }
}

export function parseArgs(argv) {
  const opts = {
    selfTest: false,
    allowUserProfile: false,
    exe: null,
    timeoutMs: 120000,
    portProbeMs: 5000,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--self-test') opts.selfTest = true
    else if (arg === '--allow-user-profile') opts.allowUserProfile = true
    else if (arg === '--exe') opts.exe = argv[++i]
    else if (arg === '--timeout-ms') opts.timeoutMs = Number.parseInt(argv[++i], 10)
    else if (arg === '--port-probe-ms') opts.portProbeMs = Number.parseInt(argv[++i], 10)
    else throw new Error(`unknown argument: ${arg}`)
  }
  if (!Number.isInteger(opts.timeoutMs) || opts.timeoutMs <= 0) throw new Error('--timeout-ms must be > 0')
  if (!Number.isInteger(opts.portProbeMs) || opts.portProbeMs <= 0) throw new Error('--port-probe-ms must be > 0')
  return opts
}

export async function selfTest() {
  const checks = []
  const check = async (name, fn) => {
    try {
      await fn()
      checks.push({ name, ok: true })
      console.log(`ok   ${name}`)
    } catch (err) {
      checks.push({ name, ok: false, error: err.message })
      console.error(`FAIL ${name}\n     ${err.message}`)
    }
  }
  const assert = (condition, message) => { if (!condition) throw new Error(message) }

  let stub = null
  let stubPort = 0
  try {
    // Negative control: an actually-open CDP endpoint MUST be caught.
    stub = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ Browser: 'Edg/1.0.0.0', 'Protocol-Version': '1.3' }))
    })
    await new Promise((done) => stub.listen(0, '127.0.0.1', done))
    stubPort = stub.address().port
    await check('negative control: open CDP stub is detected as a violation', async () => {
      const result = await checkPortStaysClosed(stubPort, { durationMs: 400, intervalMs: 50 })
      assert(result.ok === false && result.open === true, `expected open=true, got ${JSON.stringify(result)}`)
    })
    await check('verdict rejects an open debug port', async () => {
      const verdict = evaluateReleaseRun({ startupEvidence: true, portCheck: { open: true }, processAlive: true })
      assert(verdict.ok === false, 'open port must fail the verdict')
    })
  } finally {
    if (stub) await new Promise((done) => stub.close(done))
  }

  await check('closed port passes the port check', async () => {
    const result = await checkPortStaysClosed(stubPort, { durationMs: 250, intervalMs: 50 })
    assert(result.ok === true && result.open === false, `expected ok=true, got ${JSON.stringify({ ok: result.ok, open: result.open })}`)
  })
  await check('verdict rejects missing startup evidence (crash must not look like a pass)', async () => {
    const verdict = evaluateReleaseRun({ startupEvidence: false, portCheck: { open: false }, processAlive: true })
    assert(verdict.ok === false, 'missing startup evidence must fail')
  })
  await check('verdict rejects a dead release process', async () => {
    const verdict = evaluateReleaseRun({ startupEvidence: true, portCheck: { open: false }, processAlive: false })
    assert(verdict.ok === false, 'dead process must fail')
  })
  await check('verdict passes only when startup is proven, port closed and process alive', async () => {
    const verdict = evaluateReleaseRun({ startupEvidence: true, portCheck: { open: false }, processAlive: true })
    assert(verdict.ok === true, `expected pass, got ${JSON.stringify(verdict.failures)}`)
  })

  const failed = checks.filter((entry) => !entry.ok)
  console.log(`\n${failed.length === 0 ? 'PASS' : 'FAILED'}: verify-webview-release self-test (${checks.length - failed.length}/${checks.length})`)
  return failed.length === 0 ? 0 : 1
}

function assertNoRunningShell() {
  let output = ''
  try {
    output = execFileSync('tasklist', ['/FI', 'IMAGENAME eq dsh-desktop.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true })
  } catch (err) {
    throw new Error(`cannot check for a running dsh-desktop.exe (refusing to launch blind): ${err.message}`)
  }
  if (/dsh-desktop\.exe/i.test(output)) {
    throw new Error('a dsh-desktop.exe instance is already running; close it first (single-instance would make this check vacuous)')
  }
}

async function waitForStartup({ logPath, fromSize, isAlive, timeoutMs, markers = STARTUP_MARKERS }) {
  const deadline = Date.now() + timeoutMs
  let text = ''
  let offset = fromSize
  let lastReason = 'timeout waiting for startup markers'
  while (Date.now() < deadline) {
    if (existsSync(logPath)) {
      const size = statSync(logPath).size
      if (size > offset) {
        const fd = openSync(logPath, 'r')
        try {
          const buffer = Buffer.alloc(Math.min(size - offset, 4 * 1024 * 1024))
          const read = readSync(fd, buffer, 0, buffer.length, offset)
          text += buffer.subarray(0, read).toString('utf8')
          offset += read
        } finally {
          closeSync(fd)
        }
      }
    }
    const missing = markers.filter((marker) => !text.includes(marker))
    if (missing.length === 0) return { ok: true, evidence: markers }
    if (!isAlive()) {
      lastReason = `release process exited before startup markers appeared (missing: ${missing.join(', ')})`
      return { ok: false, reason: lastReason, missing }
    }
    await sleep(500)
  }
  return { ok: false, reason: lastReason, missing: markers.filter((marker) => !text.includes(marker)) }
}

function killStartedTree(pid) {
  if (!pid) return
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
  } catch {
    // Already exited, or taskkill unavailable: cleanup must never mask the verdict.
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.selfTest) return selfTest()
  if (process.platform !== 'win32') {
    console.error('FAIL: the runtime release check launches a Windows WebView2 app; run it on Windows (CI windows job). Use --self-test on other platforms.')
    return 2
  }

  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const exe = opts.exe ? resolve(opts.exe) : join(repoRoot, 'src-tauri', 'target', 'release', 'dsh-desktop.exe')
  if (!existsSync(exe)) {
    console.error(`FAIL: release binary not found at ${exe}; run 'npm run bundle' first or pass --exe`)
    return 1
  }
  try {
    assertNoRunningShell()
  } catch (err) {
    console.error(`FAIL: ${err.message}`)
    return 1
  }

  const appData = process.env.APPDATA
  if (!appData) {
    console.error('FAIL: APPDATA is not set (cannot locate the shell profile)')
    return 1
  }
  const appDir = join(appData, PROD_IDENTIFIER)
  const runtimeDir = join(appDir, 'runtime')
  const dshJson = join(runtimeDir, 'dsh.json')
  const logPath = join(appDir, 'dsh-desktop-session.log')
  const appDirExisted = existsSync(appDir)
  const previousDshJson = existsSync(dshJson) ? readFileSync(dshJson, 'utf8') : null
  if (appDirExisted && !opts.allowUserProfile) {
    console.error(`FAIL: existing shell profile found at ${appDir}; refusing to touch user data.`)
    console.error('      Run on a clean CI profile, or pass --allow-user-profile for a throwaway machine.')
    return 1
  }

  let child = null
  let exitCode = 1
  try {
    mkdirSync(runtimeDir, { recursive: true })
    writeFileSync(dshJson, JSON.stringify({ devMode: true }, null, 2) + '\n')
    const logStart = existsSync(logPath) ? statSync(logPath).size : 0
    let spawnError = null
    child = spawn(exe, [], {
      cwd: dirname(exe),
      env: {
        ...process.env,
        // Even if a WebView2 runtime prefers this env var over the wry
        // AdditionalBrowserArguments property, the release binary must ignore
        // it: the debug arg builder is cfg'd out and GPU-on removes the var.
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${DEBUG_PORT}`,
      },
      stdio: 'ignore',
      windowsHide: true,
    })
    // A missing/broken exe emits 'error' asynchronously; without this the
    // process would crash with an uncaught exception instead of failing the gate.
    child.on('error', (err) => { spawnError = err })
    const isAlive = () => child !== null && child.exitCode === null && spawnError === null
    const startup = await waitForStartup({ logPath, fromSize: logStart, isAlive, timeoutMs: opts.timeoutMs })
    // Give WebView2 a moment to finish environment creation after the page load
    // marker, then prove the port never opens.
    if (startup.ok) await sleep(2000)
    const portCheck = startup.ok
      ? await checkPortStaysClosed(DEBUG_PORT, { durationMs: opts.portProbeMs, intervalMs: 250 })
      : { ok: false, open: false, observations: [], skipped: 'startup not proven' }
    const processAlive = isAlive()
    const verdict = evaluateReleaseRun({ startupEvidence: startup.ok, portCheck, processAlive })
    const evidence = {
      exe,
      identifier: PROD_IDENTIFIER,
      devMode: true,
      port: DEBUG_PORT,
      startupEvidence: startup.ok,
      startupReason: spawnError ? `spawn failed: ${spawnError.message}` : (startup.reason ?? null),
      portProbes: Array.isArray(portCheck.observations) ? portCheck.observations.length : 0,
      portOpen: Boolean(portCheck.open),
      processAlive,
      result: verdict.ok ? 'PASS' : 'FAIL',
      failures: verdict.failures,
    }
    console.log(JSON.stringify(evidence, null, 2))
    exitCode = verdict.ok ? 0 : 1
  } catch (err) {
    console.error(`FAIL: release verification error: ${err.stack || err.message}`)
    exitCode = 1
  } finally {
    if (child) killStartedTree(child.pid)
    try {
      if (previousDshJson === null) rmSync(dshJson, { force: true })
      else writeFileSync(dshJson, previousDshJson)
    } catch (err) {
      console.error(`WARN: could not restore ${dshJson}: ${err.message}`)
    }
    // Only empty directories we may have created; never recursive -- the shell
    // writes dsh-home/sessions next to these and those must not be deleted.
    for (const dir of [runtimeDir, appDirExisted ? null : appDir]) {
      if (!dir) continue
      try { rmdirSync(dir) } catch { /* not empty / already gone: leave it */ }
    }
  }
  return exitCode
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  process.exit(await main())
}
