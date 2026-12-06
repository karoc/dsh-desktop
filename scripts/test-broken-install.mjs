#!/usr/bin/env node
// Test the broken-install auto-repair in server-manager.mjs end-to-end:
//   * runtime has a HALF-EXTRACTED dsh (package.json present, lib/bin.js
//     missing — a killed reify, exactly the 0.3.1 bug);
//   * a fake registry serves the packument for `npm view`; the dsh install
//     itself runs through the bundled pnpm, which is stubbed to copy a
//     pre-built fake dsh package (lib/bin.js included) into the runtime;
//   * the manager must detect "installed but broken", remove it, reinstall,
//     and successfully LAUNCH dsh.
//   * P0 privacy regression (2026-12-06): the launched dsh announces a URL with
//     a bearer token query. That token must never reach manager.log / log events,
//     while the {t:'url'} protocol event and report-url re-emit it unchanged —
//     navigation and the watchdog need the real credential.
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync, existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const NODE = process.env.TEST_NODE || process.execPath
const MANAGER = resolve(process.cwd(), 'scripts/server-manager.mjs')
const RESOURCES = resolve(process.cwd(), 'src-tauri/resources')

const tmp = mkdtempSync(join(tmpdir(), 'dsh-broken-test-'))
const fakeHome = join(tmp, 'home')
mkdirSync(fakeHome, { recursive: true })

// ── pre-built fake @deepseek-ai/dsh package (what the fake pnpm installs) ────
const fakeDshDir = join(tmp, 'fakedsh')
mkdirSync(join(fakeDshDir, 'lib'), { recursive: true })
writeFileSync(join(fakeDshDir, 'package.json'), JSON.stringify({
  name: '@deepseek-ai/dsh',
  version: '9.9.9-new',
  type: 'module',
  bin: { dsh: 'lib/bin.js' },
}, null, 2))
// 合成 token：manager.log 必须把它打码，而 {t:'url'} / report-url 必须保留原值。
const SYNTHETIC_TOKEN = 'BROKEN-INSTALL-SYNTHETIC-TOKEN'
const LIVE_URL = `http://127.0.0.1:12345/?token=${SYNTHETIC_TOKEN}`
writeFileSync(join(fakeDshDir, 'lib', 'bin.js'), `console.log('dsh web: ${LIVE_URL}')\nsetInterval(() => {}, 1000)\n`)

// ── fake pnpm: `pnpm install @deepseek-ai/dsh@X` copies the fake package ─────
// Seeded at the runtime pnpm entry so ensurePnpm skips its npm bootstrap.
const FAKE_PNPM = `
const { cpSync } = require('node:fs')
const { join } = require('node:path')
const i = process.argv.indexOf('install')
const spec = i >= 0 ? process.argv[i + 1] : ''
if (spec && spec.startsWith('@deepseek-ai/dsh')) {
  const src = process.env.DSH_TEST_FAKE_DSH_PKG
  if (src) cpSync(src, join(process.cwd(), 'node_modules', '@deepseek-ai', 'dsh'), { recursive: true })
  console.log('fake pnpm installed ' + spec)
}
process.exit(0)
`

// ── fake registry: valid packument (for npm view) ────────────────────────────
const registry = createServer((req, res) => {
  const url = req.url || ''
  if (url.includes('/@deepseek-ai%2fdsh') && !url.endsWith('.tgz')) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      name: '@deepseek-ai/dsh',
      'dist-tags': { latest: '9.9.9-new' },
      versions: {
        '9.9.9-new': {
          name: '@deepseek-ai/dsh',
          version: '9.9.9-new',
          bin: { dsh: 'lib/bin.js' },
          dist: { tarball: `http://127.0.0.1:${registry.address().port}/dsh.tgz` },
        },
      },
    }))
    return
  }
  res.writeHead(404)
  res.end('not found')
})

// ── runtime with a BROKEN dsh: package.json yes, lib/bin.js no ──────────────
const runtime = join(tmp, 'runtime')
mkdirSync(join(runtime, 'node_modules', '@deepseek-ai', 'dsh'), { recursive: true })
writeFileSync(join(runtime, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
  JSON.stringify({ name: '@deepseek-ai/dsh', version: '9.9.9-broken' }))
writeFileSync(join(runtime, 'package.json'), JSON.stringify({ name: 'dsh-runtime', private: true, version: '0.0.0' }))
// Seed the fake pnpm at the runtime pnpm entry (ensurePnpm detects it and
// skips its npm bootstrap; the pnpm install is then our stub).
mkdirSync(join(runtime, 'node_modules', 'pnpm', 'bin'), { recursive: true })
writeFileSync(join(runtime, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'), FAKE_PNPM)
writeFileSync(join(tmp, 'patch.json'), '{}')
if (existsSync(join(runtime, 'node_modules', '@deepseek-ai', 'dsh', 'lib'))) {
  console.error('test setup broken: lib must be absent for a broken install')
  process.exit(2)
}

await new Promise((r) => registry.listen(0, '127.0.0.1', r))

const child = spawn(NODE, [
  MANAGER,
  '--runtime-dir', runtime,
  '--resource-dir', RESOURCES,
  '--patch', join(tmp, 'patch.json'),
  '--cwd', tmp,
  '--home', fakeHome,
  '--registry', `http://127.0.0.1:${registry.address().port}`,
  '--bridge-port', '0',
], {
  stdio: ['pipe', 'pipe', 'pipe'],
  // POSIX：自成进程组，便于整树回收（manager 被 SIGKILL 时它的假 dsh 子进程
  // 不会自己退出 —— 曾实测泄漏两个常驻 node 进程）。
  detached: process.platform !== 'win32',
  env: childEnv(),
})

/**
 * 子进程环境必须 hermetic（2026-10-31 实测）：
 * 宿主用 `npm test` 启动本套件时，npm 会注入 `npm_config_*`（本机是 npm_config_cache=~/.npm、
 * npm_config_proxy=http://127.0.0.1:20172）。manager 的 auto-install 要跑 `npm view` 子进程，
 * 它继承这些变量后：cache 只读 ⇒ npm 写缓存失败退出 1、proxy 指向 harness 且无 noproxy ⇒ 本地
 * fake registry 被代理。表现是 `auto-install dsh failed: 无法查询最新版本：npm 退出码 1`，
 * install 路径根本走不到 pnpm 桩（本套件在 npm test 下因此假红，直接跑却是绿的）。
 * 修法：清掉 npm 注入的配置，并把 cache 指到本套件的临时目录（可写）。
 */
function childEnv() {
  const env = { ...process.env, HOME: fakeHome, DSH_DESKTOP_NO_UPDATE: '1', DSH_TEST_FAKE_DSH_PKG: fakeDshDir }
  for (const key of Object.keys(env)) if (/^npm_config_/i.test(key) || /^npm_lifecycle_/i.test(key)) delete env[key]
  env.npm_config_cache = join(tmp, 'npm-cache')
  return env
}

/** 杀掉 manager 及其全部子进程（POSIX 用进程组，Windows 用 taskkill /T）。 */
function killTree(pid) {
  if (!pid) return
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
    else process.kill(-pid, 'SIGKILL')
  } catch { /* already gone */ }
}
// 兜底：任何提前退出（异常/断言失败）都不留孤儿进程。
process.on('exit', () => killTree(child.pid))

let output = ''
// stdout = JSON 协议行（用于断言 url/log 事件）；stderr = 人类可读噪声。
const events = []
let stdoutBuf = ''
child.stdout.on('data', (b) => {
  const chunk = String(b)
  output += chunk
  stdoutBuf += chunk
  let nl
  while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
    const line = stdoutBuf.slice(0, nl).trim()
    stdoutBuf = stdoutBuf.slice(nl + 1)
    if (!line) continue
    try { events.push(JSON.parse(line)) } catch { /* 非协议噪声：不中断，但不会参与断言 */ }
  }
})
child.stderr.on('data', (b) => { output += String(b) })

const urlEvents = () => events.filter((e) => e.t === 'url' && typeof e.url === 'string')
const waitFor = async (pred, timeoutMs) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return true
    await new Promise((r) => setTimeout(r, 50))
  }
  return pred()
}

// Wait long enough for: gate → remove → pnpm install → launch → dsh "running".
// The url event is the authoritative "dsh is up" signal; on timeout the
// assertions below turn red (no fake green).
const liveSeen = await waitFor(() => urlEvents().length >= 1, 30_000)
// 壳首启可能丢首个 url 事件 ⇒ 主动索要 report-url；重发必须带真实 token
// （导航/看护依赖它，只有写日志的文本被打码）。同时证明 currentUrl 未被改写。
if (liveSeen) {
  child.stdin.write('{"cmd":"report-url"}\n')
  await waitFor(() => urlEvents().length >= 2, 3_000)
}
killTree(child.pid)
registry.close()

let pass = true
const show = (k, v) => console.log(`${k}: ${v}`)
show('gate fired (dsh missing or broken)', /dsh missing or broken — installing automatically/.test(output))
show('repair log (broken entry detected)', /dsh 安装不完整（缺启动入口），将重新安装/.test(output))
show('reinstall succeeded (updated to 9.9.9-new)', /updated to 9\.9\.9-new/.test(output))
show('fake pnpm ran', /fake pnpm installed/.test(output))
show('lib/bin.js re-extracted', existsSync(join(runtime, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')))
show('no launch failure', !/launch failed:/.test(output))
show('dsh stays running (URL reached)', /dsh web: http:\/\/127\.0\.0\.1:12345/.test(output))

// ── P0 privacy: only the LOG text may be redacted; the URL event must be real ──
const managerLogPath = join(runtime, 'manager.log')
const managerLogText = existsSync(managerLogPath) ? readFileSync(managerLogPath, 'utf8') : ''
const logEvents = events.filter((e) => e.t === 'log' && typeof e.line === 'string')
const liveEvent = urlEvents()[0]
const reEmitted = urlEvents()[1]
show('url event keeps the real token URL (navigation state)', liveEvent?.url === LIVE_URL)
show('report-url re-emits the real token URL (currentUrl)', reEmitted?.url === LIVE_URL)
show('manager.log exists', managerLogText.length > 0)
show('manager.log redacts the token', managerLogText.includes('?<redacted>') && !managerLogText.includes(SYNTHETIC_TOKEN) && !managerLogText.includes('token='))
show('{t:"log"} events redact the token', logEvents.length > 0 && logEvents.every((e) => !e.line.includes(SYNTHETIC_TOKEN) && !e.line.includes('token=')))

if (!/dsh missing or broken — installing automatically/.test(output)) { pass = false; console.error('FAIL: broken install was NOT treated as missing') }
if (!/dsh 安装不完整（缺启动入口），将重新安装/.test(output)) { pass = false; console.error('FAIL: no repair log') }
if (!/updated to 9\.9\.9-new/.test(output)) { pass = false; console.error('FAIL: reinstall did not succeed') }
if (!/fake pnpm installed/.test(output)) { pass = false; console.error('FAIL: pnpm install stub never ran') }
if (!existsSync(join(runtime, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'))) { pass = false; console.error('FAIL: lib/bin.js not re-extracted') }
if (/launch failed:/.test(output)) { pass = false; console.error('FAIL: launch still failed after repair') }
if (liveEvent?.url !== LIVE_URL) { pass = false; console.error('FAIL: first url event lost the real token URL (navigation state regressed)') }
if (reEmitted?.url !== LIVE_URL) { pass = false; console.error('FAIL: report-url did not re-emit the real token URL (currentUrl regressed)') }
if (managerLogText.includes(SYNTHETIC_TOKEN)) { pass = false; console.error('FAIL: manager.log leaked the start token (P0)') }
if (!managerLogText.includes('?<redacted>') || managerLogText.includes('token=')) { pass = false; console.error('FAIL: manager.log still carries a token query fragment (redaction incomplete)') }
if (logEvents.some((e) => e.line.includes(SYNTHETIC_TOKEN) || e.line.includes('token='))) { pass = false; console.error('FAIL: a {t:"log"} event leaked the start token (P0)') }

if (pass) console.log('\nPASS: broken install auto-repairs (pnpm), dsh launches, and manager.log redacts the start token')
else console.error('\n--- manager output (tail) ---\n' + output.slice(-2500))
process.exit(pass ? 0 : 1)
