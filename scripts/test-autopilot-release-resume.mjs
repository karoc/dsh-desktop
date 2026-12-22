#!/usr/bin/env node
// 负向/正向对照：`scripts/dsh-release-autopilot.mjs` 的「停摆版本 PR」兜底（2026-10-30）。
//
// 背景（实录）：autopilot 的入口恒为「本轮检测到新版」；适配 PR 合并后地板==target，dsh-watch 不再报它，
// ⑥–⑧ 就不会自动续走。一次无关 fix 合并留下的 release-please 版本 PR 会一直挂到下一次上游发版
// （#234 从 2026-10-24 停到 10-30，v0.21.0 之后 5 天没有任何新壳）。
//
// 本套件证明「无新版」早退路径上的兜底，以及「预发布目标不再早退」（2026-11-18 决策变更）的源码契约：
//   正向前置（用 GH_BIN 桩 + DSH_AUTOPILOT_WATCH_JSON 回放探测结果，全程不碰真仓库、不调真 gh）：
//     1. 无新版 + 停摆版本 PR（bot PR 无 check、写域合规）⇒ 合并 → 无构建运行才派发 build.yml → 资产 ≥3，exit 0
//     2. 无新版 + 没有版本 PR ⇒ 什么都不做，exit 0
//     3. 预发布通道目标（alpha）⇒ 通道解析为 alpha、不再出现「不自动适配」早退；源码契约断言跳过分支已移除
//     4. 无新版 + 已有构建运行 ⇒ 不重复派发（避免 cancel-in-progress 取消在跑的构建）
//     5. `--no-release-resume` ⇒ 不合并、不派发
//   负向对照（必须变红/不写）：
//     6. 版本 PR 写域越界（含 scripts/*）⇒ exit 1，绝不合并
//     7. 版本 PR 冲突 ⇒ exit 1，绝不合并
//     8. 查询版本 PR 时 gh 抖动 ⇒ 本轮按无操作处理（exit 0），**不**把无新版轮次记成失败
//     9. `--dry-run` ⇒ 只报告「会做什么」，不合并、不派发（且**不加 flock 锁**）
//   单实例锁 + 诊断（2026-11-16 新增：手工轮次与 timer 轮次并发 ⇒ 门禁假红；tail(3) 截掉根因首行）：
//    11. 另一个实例**真持锁** ⇒ 本轮打印「另一实例在跑」+ exit 0、零 gh 调用（不是失败、不写）
//    12. 子进程失败是多行 ssh 错误 ⇒ 文案含**首行**（旧实现只留末 3 行）、完整 stderr 落盘到
//        `<state-dir>/<tool>.detail.log` 并把路径打印出来
//   传输 / 幂等（2026-12-02）：
//    13. git fetch 抖动 ⇒ 3 次重试后放弃（2s/5s 退避由重试日志钉住，不再用墙钟），且不把版本
//        计入失败计数（git 桩，exit 3）
//    14. 非传输类 git 失败 ⇒ 仍计入失败计数（负向对照，证明判据没退化成「什么都不计」）
//    15. gh 读调用 proxyconnect 两次后成功 ⇒ 第 3 次清空四个 proxy 变量直连（stub 记录每次 proxy env）
//    16. 合并响应丢失（服务端已 MERGED，客户端只收到 proxyconnect）⇒ pr view 对账后按成功收尾，不重复 merge
//    17. 派发响应丢失（runCount 已 +1）⇒ buildRunCount>0 视为已派发，不重复 dispatch
//    18. 非传输错误（HTTP 404）⇒ 绝不重试（merge 只调用 1 次、零退避）
//   调用点 / 墙钟（2026-12-05 R5）：
//    13b. 逐字抽取 fetchWithRetry 在 vm 里跑：注入 sleep 收到 [2000,5000]、3 次 git 调用、耗尽后
//         transport=true；三个变异（sleep no-op / backoffs 全 0 / attempts=1）必须让断言不成立。
//    13 删除了 elapsed>=6500 墙钟断言（卡 a8eb1fee：WSL NTP 时钟 step 把 7s 读成 5.4s → 假红）。
//    rehearse 环境配置（2026-12-22）：warm-store / timeout 环境变量解析与参数生成；缺省时不得传
//    --warm-store，非法 timeout 必须置错；外层超时必须覆盖 rehearse 安装段+探针段上限。
//
// 退出码：0 = 全部断言通过；1 = 有断言失败。
// 只读仓库文件；所有桩、状态、日志都写在临时目录（`--keep` 保留现场）。

import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
// fetchWithRetry 的调用点测试要注入**与生产同一份**配置/重试实现（不复制常量）。
import { FETCH_RETRY, retryTransport } from './lib/transport-retry.mjs'
import { DEFAULT_REHEARSE_TIMEOUT_SEC, rehearseInstallArgs, rehearseOuterTimeoutMs, resolveRehearseConfig } from './lib/autopilot-rehearse-config.mjs'
import { installTimeoutMs, probeTimeoutMs } from './lib/rehearse-timeouts.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = join(ROOT, 'scripts', 'dsh-release-autopilot.mjs')
const KEEP = process.argv.includes('--keep')
const TMP = mkdtempSync(join(tmpdir(), 'dsh-auto-resume-'))
const STUB = join(TMP, 'gh-stub.mjs')

let pass = 0
let fail = 0
const check = (name, ok, detail = '') => {
  if (ok) { pass += 1; console.log(`  ✓ ${name}`) } else { fail += 1; console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`) }
}
const eq = (name, expected, actual) => check(name, JSON.stringify(expected) === JSON.stringify(actual), `expected ${JSON.stringify(expected)} / actual ${JSON.stringify(actual)}`)

// ── gh 桩：行为由 <case>/scenario.json 驱动，合并状态存 <case>/state.json，所有调用记进 calls.log ──
writeFileSync(STUB, `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const DIR = process.env.AUTOPILOT_STUB_DIR
const scenario = JSON.parse(readFileSync(join(DIR, 'scenario.json'), 'utf8'))
const statePath = join(DIR, 'state.json')
const state = JSON.parse(readFileSync(statePath, 'utf8'))
const argv = process.argv.slice(2)
// 可选：本调用先同步睡 N 毫秒（并发 flock 用例要一个"持锁且正在干活"的实例）。
// 用 Atomics.wait 同步睡眠，不依赖事件循环/定时器。
if (scenario.sleepMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(scenario.sleepMs))
// 逐调用记录 argv + 四个 proxy 变量：重试用例要断言"最后一次尝试清空了代理"。
const PROXIES = Object.fromEntries(['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy'].map((k) => [k, process.env[k] ?? null]))
appendFileSync(join(DIR, 'calls.log'), JSON.stringify({ argv, proxies: PROXIES }) + '\\n')
const out = (obj) => { process.stdout.write(JSON.stringify(obj) + '\\n'); process.exit(0) }
const die = (m) => { process.stderr.write(m + '\\n'); process.exit(1) }
// 传输失败注入：scenario.transportFail = { call: 'pr view', times: 2 }
// ⇒ 该 argv 前缀的前 times 次调用以 proxyconnect 错误退出（模拟代理端口死掉、响应丢失）。
const tf = scenario.transportFail
if (tf) {
  const key = argv.slice(0, 2).join(' ')
  if (key === tf.call) {
    state.counters = state.counters ?? {}
    const n = Number(state.counters[tf.call] ?? 0)
    if (n < Number(tf.times)) {
      state.counters[tf.call] = n + 1
      writeFileSync(statePath, JSON.stringify(state))
      die('proxyconnect tcp: dial tcp 127.0.0.1:44955: connect: connection refused')
    }
  }
}
const pr = scenario.pr ?? null
const files = (scenario.files ?? []).map((p) => ({ path: p }))
const checks = scenario.checks ?? []
if (argv[0] === 'pr' && argv[1] === 'list') {
  if (scenario.ghListFails) die('gh: Server Error (HTTP 502)')
  if (state.merged || !pr) out([])
  out([{ number: pr.number, title: pr.title, headRefName: pr.headRefName,
    mergeable: scenario.conflicting ? 'CONFLICTING' : 'MERGEABLE', statusCheckRollup: checks, url: pr.url ?? '',
    labels: (scenario.labels ?? []).map((name) => ({ name })) }])
}
if (argv[0] === 'pr' && argv[1] === 'view') {
  const n = Number(argv[2])
  if (!pr || n !== pr.number) die('gh: Not Found (HTTP 404)')
  out({ number: pr.number, title: pr.title, state: state.merged ? 'MERGED' : 'OPEN',
    mergeable: scenario.conflicting ? 'CONFLICTING' : 'MERGEABLE',
    mergeStateStatus: scenario.conflicting ? 'DIRTY' : 'CLEAN',
    statusCheckRollup: checks, url: pr.url ?? '', headRefName: pr.headRefName, files, body: '' })
}
if (argv[0] === 'pr' && argv[1] === 'merge') {
  if (scenario.conflicting) die('gh: pull request is not mergeable')
  // 非传输错误（404）：绝不能重试。
  if (scenario.merge404) die('gh: Not Found (HTTP 404)')
  state.merged = true
  writeFileSync(statePath, JSON.stringify(state))
  // 响应丢失：服务端已合并，客户端只收到 proxyconnect ⇒ autopilot 必须先 pr view 对账再决定是否重试。
  if (scenario.mergeTransportLoss) die('proxyconnect tcp: dial tcp 127.0.0.1:44955: connect: connection refused')
  out({ merged: true })
}
if (argv[0] === 'release' && argv[1] === 'list') out(state.merged ? [{ tagName: scenario.tag }] : [])
if (argv[0] === 'release' && argv[1] === 'view') out({ tagName: argv[2], assets: (scenario.assets ?? []).map((n) => ({ name: n, size: 1024, digest: 'sha256:' + 'a'.repeat(64) })) })
if (argv[0] === 'api') out({ total_count: Number(state.runCount ?? scenario.buildRuns ?? 0) })
if (argv[0] === 'workflow' && argv[1] === 'run') {
  // 诊断用例：派发构建失败时给一段多行 ssh 错误（首行是根因，末 3 行是"请确认权限"那类尾巴）。
  if (scenario.workflowRunStderr) die(scenario.workflowRunStderr)
  // 响应丢失：服务端已受理派发（runCount+1），客户端只收到 proxyconnect。
  if (scenario.workflowRunTransportLoss) {
    state.runCount = Number(state.runCount ?? scenario.buildRuns ?? 0) + 1
    writeFileSync(statePath, JSON.stringify(state))
    die('proxyconnect tcp: dial tcp 127.0.0.1:44955: connect: connection refused')
  }
  out({})
}
if (argv[0] === 'issue' && argv[1] === 'view') out({ comments: [] })
if (argv[0] === 'issue' && argv[1] === 'comment') out({})
die('stub: unsupported gh call: ' + argv.join(' '))
`, 'utf8')
chmodSync(STUB, 0o755)

const NO_TARGET = {
  target: null,
  floor: '0.2.1-rc.5',
  tags: { latest: '0.2.1-rc.5', next: '0.2.1-rc.5', alpha: '0.2.2-alpha.2' },
  kind: 'no-update',
  breached: false,
  threshold: null,
  deadline: null,
}
const ALPHA = {
  ...NO_TARGET,
  target: '0.2.2-alpha.2',
  channel: 'alpha',
  kind: 'SLA 6h（alpha 通道）',
  threshold: 6,
  breached: true,
}
const OK_FILES = ['package.json', 'CHANGELOG.md', '.release-please-manifest.json', 'src-tauri/Cargo.toml']
const releasePr = (over = {}) => ({
  pr: {
    number: 900,
    title: 'chore(main): release 0.21.2',
    headRefName: 'release-please--branches--main',
    url: 'https://example.invalid/pr/900',
  },
  files: OK_FILES,
  checks: [],
  tag: 'v0.21.2',
  assets: ['DSH.Smoothly.Desktop_0.21.3_x64-setup.exe', 'DSH.Smoothly.Desktop_0.21.3_amd64.AppImage', 'DSH.Smoothly.Desktop_0.21.3_amd64.deb'],
  buildRuns: 0,
  conflicting: false,
  ghListFails: false,
  ...over,
})

function runCase(name, { watch, scenario, extraArgs = [], stateDir = null, env = {} }) {
  const dir = join(TMP, name)
  mkdirSync(dir, { recursive: true })
  // 状态 / 锁 / 失败明细一律收进临时目录：测试不碰 ~/.dsh，也不与真实 timer 抢真实锁。
  const sd = stateDir ?? join(dir, 'state')
  writeFileSync(join(dir, 'scenario.json'), JSON.stringify(scenario, null, 2))
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ merged: false }))
  writeFileSync(join(dir, 'watch.json'), JSON.stringify(watch))
  const jsonPath = join(dir, 'result.json')
  const r = spawnSync(process.execPath, [SCRIPT, '--repo', 'karoc/dsh-desktop', '--poll-seconds', '1',
    '--no-backoff', '--state-dir', sd, '--json', jsonPath, ...extraArgs], {
    encoding: 'utf8',
    timeout: 120 * 1000,
    env: {
      ...process.env,
      GH_BIN: STUB,
      GIT_BIN: '/bin/false',
      DSH_AUTOPILOT_WATCH_JSON: join(dir, 'watch.json'),
      AUTOPILOT_STUB_DIR: dir,
      // 父进程可能是 autopilot（dsh-adapt 由它拉起），它用 DSH_AUTOPILOT_LOCK_HELD=1 表示
      // “本进程已在锁内”。子进程若继承该值，会跳过 flock，case11 的锁断言必红（实测 60/4）。
      DSH_AUTOPILOT_LOCK_HELD: '',
      NO_COLOR: '1',
      ...env,
    },
  })
  let result = null
  try { result = JSON.parse(readFileSync(jsonPath, 'utf8')) } catch { /* 留空，由断言报 */ }
  const calls = existsSync(join(dir, 'calls.log'))
    ? readFileSync(join(dir, 'calls.log'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : []
  const has = (cmd, sub) => calls.some((c) => c.argv[0] === cmd && (sub === undefined || c.argv[1] === sub))
  const output = `${r.stdout ?? ''}\n${r.stderr ?? ''}`
  return { status: r.status, output, result, calls, has }
}

// 同步等待：主线程跑 spawnSync 时事件循环不转 ⇒ 用 Atomics.wait 而不是 setTimeout/Promise。
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, ms))
function waitFor(fn, timeoutMs = 15000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try { if (fn()) return true } catch { /* 文件/行还没出现 */ }
    if (Date.now() >= deadline) return false
    sleepSync(stepMs)
  }
}

console.log(`test-autopilot-release-resume：仓库 ${ROOT}\n临时目录 ${TMP}\n`)

// 1. 无新版 + 停摆版本 PR ⇒ 合并 → 派发构建 → 资产核验
{
  console.log('[1] 无新版 + 停摆版本 PR ⇒ 续走 ⑥–⑧')
  const c = runCase('case1', { watch: NO_TARGET, scenario: releasePr() })
  eq('exit 0', 0, c.status)
  eq('stage = release-resumed', 'release-resumed', c.result?.stage)
  eq('resumed.version', '0.21.2', c.result?.resumed?.version)
  eq('resumed.tag', 'v0.21.2', c.result?.resumed?.tag)
  eq('资产 3 个', 3, c.result?.assets?.length)
  check('合并了版本 PR（pr merge --squash --admin）', c.has('pr', 'merge'))
  check('派发了 build.yml @ v0.21.2', c.calls.some((x) => x.argv[0] === 'workflow' && x.argv.includes('v0.21.2')))
  check('没有回帖 issue（无 target 可归因）', !c.has('issue', 'comment'))
  check('输出里说明是「停摆版本 PR」兜底', /停摆的版本 PR|续走 ⑥–⑧/.test(c.output), c.output.slice(-400))
}

// 2. 无新版 + 没有版本 PR ⇒ 无操作
{
  console.log('\n[2] 无新版 + 没有停摆版本 PR ⇒ 无操作')
  const c = runCase('case2', { watch: NO_TARGET, scenario: { ...releasePr(), pr: null } })
  eq('exit 0', 0, c.status)
  eq('stage = no-update', 'no-update', c.result?.stage)
  eq('resumed = null', null, c.result?.resumed ?? null)
  check('没有合并任何 PR', !c.has('pr', 'merge'))
  check('没有派发构建', !c.has('workflow', 'run'))
  check('输出里写明没有版本 PR', /没有 open 的 release-please 版本 PR/.test(c.output), c.output.slice(-300))
}

// 3. 预发布通道目标（alpha）⇒ 不再早退（2026-11-18：所有通道都适配）
{
  console.log('\n[3] 预发布通道目标（alpha）⇒ 不再早退')
  const c = runCase('case3', { watch: ALPHA, scenario: releasePr({ pr: null }), extraArgs: ['--dry-run'] })
  eq('exit 0', 0, c.status)
  check('dry-run 计划里通道解析为 alpha', /通道 alpha/.test(c.output), c.output.slice(-400))
  check('输出不再包含「不自动适配」早退', !/不自动适配|pre-release-skip/.test(c.output), c.output.slice(-300))
  const src = readFileSync(SCRIPT, 'utf8')
  check('源码契约：预发布跳过分支已移除', !/pre-release-skip/.test(src) && !/不自动适配/.test(src))
  check('源码契约：通道优先读 watch 的 channel 字段', /raw\.channel/.test(src))
}

// 4. 已有构建运行 ⇒ 不重复派发
{
  console.log('\n[4] 已有构建运行 ⇒ 不重复派发')
  const c = runCase('case4', { watch: NO_TARGET, scenario: releasePr({ buildRuns: 1 }) })
  eq('exit 0', 0, c.status)
  check('没有 workflow run', !c.has('workflow', 'run'))
  check('派发步骤如实报「已有构建运行」', /已有 1 次构建运行/.test(c.output), c.output.slice(-300))
  eq('资产仍核验到 3 个', 3, c.result?.assets?.length)
}

// 5. --no-release-resume ⇒ 不合并、不派发
{
  console.log('\n[5] --no-release-resume ⇒ 不合并、不派发')
  const c = runCase('case5', { watch: NO_TARGET, scenario: releasePr(), extraArgs: ['--no-release-resume'] })
  eq('exit 0', 0, c.status)
  eq('stage = no-update', 'no-update', c.result?.stage)
  check('没有合并', !c.has('pr', 'merge'))
  check('开关被如实报告', /--no-release-resume/.test(c.output), c.output.slice(-300))
}

// 6. 写域越界 ⇒ 必须拒绝合并（负向对照）
{
  console.log('\n[6] 版本 PR 写域越界 ⇒ exit 1，绝不合并')
  const c = runCase('case6', { watch: NO_TARGET, scenario: releasePr({ files: [...OK_FILES, 'scripts/evil.mjs'] }) })
  eq('exit 1', 1, c.status)
  check('没有合并', !c.has('pr', 'merge'))
  check('失败原因点名写域', /超出 release-please 写域/.test(c.output), c.output.slice(-400))
}

// 7. 冲突 ⇒ 必须拒绝合并（负向对照）
{
  console.log('\n[7] 版本 PR 冲突 ⇒ exit 1，绝不合并')
  const c = runCase('case7', { watch: NO_TARGET, scenario: releasePr({ conflicting: true }) })
  eq('exit 1', 1, c.status)
  check('没有合并', !c.has('pr', 'merge'))
  check('失败原因点名冲突', /冲突/.test(c.output), c.output.slice(-400))
}

// 8. gh 抖动 ⇒ 无新版轮次按无操作处理（不记失败）
{
  console.log('\n[8] 查询版本 PR 时 gh 抖动 ⇒ exit 0（不把无新版轮次记成失败）')
  const c = runCase('case8', { watch: NO_TARGET, scenario: releasePr({ ghListFails: true }) })
  eq('exit 0', 0, c.status)
  eq('stage = no-update', 'no-update', c.result?.stage)
  check('告警写明查询失败', /查询停摆版本 PR 失败/.test(c.output), c.output.slice(-300))
  check('没有合并/派发', !c.has('pr', 'merge') && !c.has('workflow', 'run'))
}

// 9. --dry-run ⇒ 只报告计划
{
  console.log('\n[9] --dry-run ⇒ 只报告「会做什么」')
  const c = runCase('case9', { watch: NO_TARGET, scenario: releasePr(), extraArgs: ['--dry-run'] })
  eq('exit 0', 0, c.status)
  check('没有合并', !c.has('pr', 'merge'))
  check('没有派发', !c.has('workflow', 'run'))
  check('dry-run 报告会合并版本 PR', /会合并它/.test(c.output), c.output.slice(-400))
  check('--dry-run 不加 flock 锁（输出里没有「已获取本机独占锁」）', !c.output.includes('已获取本机独占锁'), c.output.slice(-300))
}

// 10. release-hold 标签 ⇒ 不合并（人工批次刹车）
{
  console.log('\n[10] release-hold 标签 ⇒ 不合并、不派发（人工决定何时发版）')
  const c = runCase('case10', { watch: NO_TARGET, scenario: releasePr({ labels: ['release-hold'] }) })
  eq('exit 0', 0, c.status)
  eq('stage = no-update', 'no-update', c.result?.stage)
  check('没有合并', !c.has('pr', 'merge'))
  check('没有派发', !c.has('workflow', 'run'))
  check('输出点名 release-hold', /release-hold/.test(c.output), c.output.slice(-300))
}

// 11. 单实例 flock：另一个实例真持锁 ⇒ 打印「另一实例在跑」+ exit 0、零 gh 调用
{
  console.log('\n[11] 单实例 flock：另一个实例持锁 ⇒ 本轮打印跳过 + exit 0（不记失败）')
  const sd = join(TMP, 'case11-state')
  const aDir = join(TMP, 'case11-a')
  mkdirSync(aDir, { recursive: true })
  // A = 持锁实例：无新版 + `gh pr list` 桩里同步睡 4s ⇒ 整个 4s 都握着锁。
  writeFileSync(join(aDir, 'scenario.json'), JSON.stringify({ ...releasePr(), pr: null, sleepMs: 4000 }))
  writeFileSync(join(aDir, 'state.json'), JSON.stringify({ merged: false }))
  writeFileSync(join(aDir, 'watch.json'), JSON.stringify(NO_TARGET))
  const aOut = join(aDir, 'stdout.log')
  const aMarker = join(aDir, 'exit.code')
  const wrapper = join(aDir, 'run-and-mark.mjs')
  // A 是异步起的：主线程随后要跑 spawnSync(B)，等不到 'exit' 事件 ⇒ 用 wrapper 把退出码落到文件。
  writeFileSync(wrapper, "import { spawnSync } from 'node:child_process'\nimport { writeFileSync } from 'node:fs'\n"
    + "const [marker, ...rest] = process.argv.slice(2)\n"
    + "const r = spawnSync(process.execPath, rest, { stdio: 'inherit' })\n"
    + "writeFileSync(marker, String(r.status))\n")
  const fd = openSync(aOut, 'a')
  const holder = spawn(process.execPath, [wrapper, aMarker, SCRIPT, '--repo', 'karoc/dsh-desktop',
    '--poll-seconds', '1', '--no-backoff', '--state-dir', sd, '--json', join(aDir, 'result.json')], {
    cwd: ROOT,
    stdio: ['ignore', fd, fd],
    env: {
      ...process.env,
      GH_BIN: STUB,
      GIT_BIN: '/bin/false',
      DSH_AUTOPILOT_WATCH_JSON: join(aDir, 'watch.json'),
      AUTOPILOT_STUB_DIR: aDir,
      DSH_AUTOPILOT_LOCK_HELD: '',
      NO_COLOR: '1',
    },
  })
  // 判据是「A 真的在锁内」：那行只在 flock 子进程里打印。
  const gotLock = waitFor(() => readFileSync(aOut, 'utf8').includes('已获取本机独占锁'), 20000)
  const b = runCase('case11-b', { watch: NO_TARGET, scenario: { ...releasePr(), pr: null }, stateDir: sd })
  const aDone = waitFor(() => existsSync(aMarker), 30000)
  if (!aDone) holder.kill('SIGKILL')
  closeSync(fd)
  const aExit = aDone ? Number(readFileSync(aMarker, 'utf8')) : null
  const aText = readFileSync(aOut, 'utf8')
  eq('持锁实例 A 先拿到锁（flock 生效，不是测试假锁）', true, gotLock)
  eq('第二个实例 exit 0（锁被占不是失败，systemd 不该记红）', 0, b.status)
  check('第二个实例打印「另一实例在跑」+ skipped by lock', /skipped by lock/.test(b.output) && /另一实例在跑/.test(b.output), b.output.slice(-400))
  eq('第二个实例 stage = skipped-lock', 'skipped-lock', b.result?.stage)
  check('第二个实例零 gh 调用（没干活就没写）', b.calls.length === 0, JSON.stringify(b.calls.slice(0, 3)))
  eq('持锁实例 A 正常走完 exit 0', 0, aExit)
  check('A 明确打印持锁一行（证明走的是 flock 路径）', aText.includes('已获取本机独占锁'), aText.slice(0, 300))
}

// 12. 诊断不再截断：多行 ssh 错误 ⇒ 首行保留 + 完整 stderr 落 <state-dir>/<tool>.detail.log
{
  console.log('\n[12] 子进程失败诊断：首行保留 + 完整 stderr 落 <state-dir>/<tool>.detail.log')
  const sshErr = [
    'ssh: connect to host github.com port 22: Connection timed out',
    'debug1: Connecting to github.com [140.82.112.3] port 22.',
    'debug1: connect to address 140.82.112.3 port 22: Connection timed out',
    'fatal: Could not read from remote repository.',
    '',
    'Please make sure you have the correct access rights',
    'and the repository exists.',
  ].join('\n')
  const c = runCase('case12', { watch: NO_TARGET, scenario: releasePr({ workflowRunStderr: sshErr }) })
  eq('exit 1（派发构建真的失败了）', 1, c.status)
  check('错误文案含**首行**根因（旧实现只留末 3 行，正好把它截掉）', c.output.includes('ssh: connect to host github.com port 22'), c.output.slice(-600))
  check('中间省略用 … 标出（不假装这是全部输出）', c.output.includes('…'))
  check('末行仍在（末 3 行仍然保留）', c.output.includes('and the repository exists'))
  check('被省略的中间行不进摘要（证明是首行+末 3 行而不是全量）', !c.output.includes('debug1: connect to address'), c.output.slice(-600))
  const m = /完整输出：([^\s）]+)/.exec(c.output)
  check('错误文案打印了 detail.log 路径', Boolean(m), c.output.slice(-600))
  const detail = m ? m[1] : ''
  check('detail.log = <state-dir>/<tool>.detail.log（tool 取被调命令名）', /(^|[\\/])state[\\/]gh-stub\.detail\.log$/.test(detail), detail)
  const wrote = Boolean(detail) && existsSync(detail)
  check('detail.log 真的落盘了', wrote, detail)
  const text = wrote ? readFileSync(detail, 'utf8') : ''
  check('detail.log 含完整 stderr（含摘要省略掉的 debug1 行）',
    text.includes('debug1: connect to address 140.82.112.3 port 22')
      && text.includes('ssh: connect to host github.com port 22')
      && text.includes('and the repository exists'), text.slice(0, 300))
}

// 13. 传输类失败（git fetch 抖动）⇒ 有界重试 3 次 + 不计入目标失败计数（2026-12-02 P0 证据）
// 实测形态：00:33 / 00:43 两轮都停在 ② 的 `git fetch autopilot main`，exit=128、
// "Connection closed by UNKNOWN port 65535"；旧实现把它算成目标适配失败，3 次抖动就永久隔离版本。
{
  console.log('\n[13] git fetch 抖动 ⇒ 3 次重试后放弃，且不把版本计入失败计数')
  const dir = join(TMP, 'case13')
  mkdirSync(dir, { recursive: true })
  const gitStub = join(dir, 'git')
  writeFileSync(gitStub, [
    '#!/bin/bash',
    '# 只把 fetch 打断；其余 git 命令委托给真 git（clone 是 --local，不走网络）。',
    'if [[ "$*" == *" fetch "* ]]; then',
    '  echo "$*" >> "$GIT_STUB_LOG"',
    '  echo "Connection closed by UNKNOWN port 65535" >&2',
    '  exit 128',
    'fi',
    'exec git "$@"',
    '',
  ].join('\n'), 'utf8')
  chmodSync(gitStub, 0o755)
  const runtime = join(dir, 'runtime', 'node_modules', '@deepseek-ai', 'dsh')
  mkdirSync(runtime, { recursive: true })
  writeFileSync(join(runtime, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: ALPHA.target }))
  const c = runCase('case13', {
    watch: ALPHA,
    scenario: releasePr({ pr: null }),
    extraArgs: ['--issue', '123', '--runtime', join(dir, 'runtime')],
    env: { GIT_BIN: gitStub, GIT_STUB_LOG: join(dir, 'fetch.log') },
  })
  const fetchLog = existsSync(join(dir, 'fetch.log'))
    ? readFileSync(join(dir, 'fetch.log'), 'utf8').trim().split('\n').filter(Boolean)
    : []
  eq('fetch 一共尝试 3 次（有界重试，不是无限重试）', 3, fetchLog.length)
  eq('exit 3（适配前的环境失败）', 3, c.status)
  eq('stage = failed', 'failed', c.result?.stage)
  check('重试日志逐次打印（1/3、2/3）', c.output.includes('第 1/3 次失败') && c.output.includes('第 2/3 次失败'), c.output.slice(-800))
  check('日志明确「不计入目标失败计数」', c.output.includes('不计入目标失败计数'), c.output.slice(-800))
  eq('JSON error.transport = true', true, c.result?.error?.transport)
  check('目标失败计数文件没有被写（传输失败不计数）',
    !existsSync(join(dir, 'state', 'state', 'dsh-release-autopilot-attempts.json')))
  check('退避数值来自 FETCH_RETRY（2s、5s 各打印一次；墙钟断言已删除）',
    /2s 后重试/.test(c.output) && /5s 后重试/.test(c.output), c.output.slice(-1200))
  const detail = join(dir, 'state', 'git.detail.log')
  check('git fetch 完整输出落 <state-dir>/git.detail.log',
    existsSync(detail) && /Connection closed by UNKNOWN port 65535/.test(readFileSync(detail, 'utf8')), detail)
}

// 13b. fetchWithRetry **调用点**：注入 sleep 断言精确退避（2026-12-05 R5）
// ---------------------------------------------------------------------------
// 为什么不是只测 retryTransport：纯函数单测不覆盖 autopilot 的调用点（attempts/backoffs/sleep
// 接线、transport 错误、detail 落盘）。autopilot 是「import 即执行整条 flow」的脚本，不能 import；
// 这里逐字抽取**生产函数**（源码里的 R5_FETCH_RETRY_BEGIN/END 标记）在 vm 里跑，并注入记录毫秒数
// 的 sleep。标记缺失/漂移 ⇒ 本套件显式失败（fail-loud），不会静默跳过。
{
  console.log('\n[13b] fetchWithRetry 调用点：注入 sleep 收到 [2000,5000]、3 次 git 调用、transport=true')
  const src = readFileSync(SCRIPT, 'utf8')
  const BEGIN = '// R5_FETCH_RETRY_BEGIN'
  const END = '// R5_FETCH_RETRY_END'
  const b = src.indexOf(BEGIN)
  const e = src.indexOf(END)
  check('源码里有调用点抽取标记（R5_FETCH_RETRY_BEGIN/END）', b >= 0 && e > b)
  const fnText = b >= 0 && e > b ? src.slice(b + BEGIN.length, e).trim() : ''

  class FakeAutopilotError extends Error {
    constructor(exitCode, message, { waiting = false, transport = false } = {}) {
      super(message)
      this.exitCode = exitCode
      this.waiting = waiting
      this.transport = transport
    }
  }
  const failResult = () => ({
    status: 128, signal: null, error: null, stdout: '',
    stderr: 'Connection closed by UNKNOWN port 65535\nfatal: Could not read from remote repository.',
    cmd: 'git fetch autopilot main',
  })
  const okResult = () => ({ status: 0, signal: null, error: null, stdout: '', stderr: '', cmd: 'git fetch autopilot main' })
  // 每次新建一个 sandbox：sleep 记录、git 调用、日志、detail 调用都清零。
  const harness = (source, results) => {
    const sleeps = []
    const runCalls = []
    const logs = []
    const details = []
    const queue = [...results]
    const sandbox = {
      FETCH_RETRY,
      retryTransport,
      GIT: 'git',
      ROOT: '/fixture/repo',
      AutopilotError: FakeAutopilotError,
      sleepSync: (ms) => sleeps.push(ms),
      run: (cmd, args, opts) => {
        runCalls.push({ cmd, args, opts })
        return queue.length > 0 ? queue.shift() : failResult()
      },
      log: (...parts) => logs.push(parts.join(' ')),
      tail: (text) => String(text ?? '').trim().split('\n')[0],
      persistDetail: (tool, r) => { details.push({ tool, stderr: r?.stderr ?? '' }); return '/fixture/state/git.detail.log' },
      detailToolName: () => 'git',
    }
    const fn = runInNewContext(`${source}\n;fetchWithRetry`, sandbox)
    return { fn, sleeps, runCalls, logs, details }
  }
  const args = ['-C', '/fixture/clone', 'fetch', '--no-tags', 'autopilot', 'main']
  check('抽取到的 fetchWithRetry 是完整函数体（含 retryTransport 调用）',
    /function fetchWithRetry\(/.test(fnText) && fnText.includes('retryTransport('), fnText.slice(0, 120))
  const runDead = (source) => {
    const h = harness(source, [failResult(), failResult(), failResult()])
    let err = null
    try { h.fn(args, 'git fetch autopilot main') } catch (caught) { err = caught }
    return { ...h, err }
  }
  const dead = runDead(fnText)
  eq('调用点：git fetch 尝试 3 次（bounded retry，不是无限重试）', 3, dead.runCalls.length)
  eq('调用点：注入的 sleep 收到精确退避 [2000,5000]ms', [2000, 5000], dead.sleeps)
  check('调用点：每次 git 调用都带原参数（--no-tags autopilot main）',
    dead.runCalls.every((c) => c.cmd === 'git' && c.args.join(' ') === args.join(' ')), JSON.stringify(dead.runCalls[0]))
  check('调用点：最终错误 transport=true、exitCode=3', dead.err?.transport === true && dead.err?.exitCode === 3, String(dead.err?.message))
  check('调用点：错误文案含「重试 3 次仍失败」+ stderr 首行 + detail 路径',
    /重试 3 次仍失败/.test(dead.err?.message ?? '') && /Connection closed by UNKNOWN port 65535/.test(dead.err?.message ?? '') && /git\.detail\.log/.test(dead.err?.message ?? ''), dead.err?.message)
  check('调用点：detail 落盘收到完整 stderr（不是摘要）',
    dead.details.length === 1 && dead.details[0].tool === 'git' && /Could not read from remote repository/.test(dead.details[0].stderr), JSON.stringify(dead.details))
  check('调用点：重试日志逐次打印（1/3 带 2s；2/3 带 5s）',
    dead.logs.some((l) => l.includes('第 1/3 次失败') && l.includes('2s 后重试'))
      && dead.logs.some((l) => l.includes('第 2/3 次失败') && l.includes('5s 后重试')), dead.logs.join(' | '))
  const secondOk = (() => {
    const h = harness(fnText, [failResult(), okResult()])
    let returned = null
    try { returned = h.fn(args, 'git fetch autopilot main') } catch (caught) { returned = caught }
    return { ...h, returned }
  })()
  eq('调用点：第 2 次成功 ⇒ sleep 只收到 [2000]', [2000], secondOk.sleeps)
  check('调用点：成功时返回原始子进程结果', secondOk.returned?.status === 0 && secondOk.runCalls.length === 2)
  check('调用点：成功日志说明第 2 次恢复、不计目标失败',
    secondOk.logs.some((l) => /第 2 次成功/.test(l) && /不计目标失败/.test(l)), secondOk.logs.join(' | '))

  // ── 变异自证（R5）：把接线改坏 ⇒ 上面的断言必须不成立 ─────────────────────────
  // 直接改**抽取到的源码文本**（等价于改生产函数），不写仓库文件、不依赖墙钟。
  const mutations = [
    ['sleep 注入改成 no-op', 'sleep: sleepSync,', 'sleep: () => {},', (h) => h.sleeps.length !== 2],
    ['退避数组改成全 0（0 延迟连刷）', 'backoffsMs: FETCH_RETRY.backoffsMs,', 'backoffsMs: [0, 0, 0],', (h) => JSON.stringify(h.sleeps) !== '[2000,5000]'],
    ['尝试次数改成 1（抖动直接失败）', 'attempts: FETCH_RETRY.attempts,', 'attempts: 1,', (h) => h.runCalls.length !== 3],
  ]
  for (const [label, from, to, wouldRed] of mutations) {
    check(`变异：${label}（注入点仍与源码耦合）`, fnText.includes(from))
    const mutated = fnText.replace(from, to)
    const out = mutated === fnText ? null : runDead(mutated)
    check(`变异：${label} ⇒ 调用点断言会红`, out !== null && wouldRed(out),
      out ? `sleeps=${JSON.stringify(out.sleeps)} runCalls=${out.runCalls.length}` : '注入点未命中源码')
  }
}

// 14. 负向对照：非传输类 git 失败仍然计入目标失败计数
// 没有这条，「传输类不计数」可能退化成「什么都不计数」而测试照样全绿（恒真判据）。
{
  console.log('\n[14] 非传输类 git 失败 ⇒ 仍然计入目标失败计数（负向对照）')
  const dir = join(TMP, 'case14')
  mkdirSync(dir, { recursive: true })
  const gitStub = join(dir, 'git')
  writeFileSync(gitStub, [
    '#!/bin/bash',
    '# 克隆失败（非网络、非 SSH）——证明计数判据没有退化成「全部不计数」。',
    '# 注意：clone 是第一个参数（fetch 前面有 -C <dir>，两种形态要分别匹配）。',
    'if [[ "$1" == "clone" ]]; then',
    '  echo "fatal: destination path already exists and is not an empty directory." >&2',
    '  exit 1',
    'fi',
    'exec git "$@"',
    '',
  ].join('\n'), 'utf8')
  chmodSync(gitStub, 0o755)
  const runtime = join(dir, 'runtime', 'node_modules', '@deepseek-ai', 'dsh')
  mkdirSync(runtime, { recursive: true })
  writeFileSync(join(runtime, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: ALPHA.target }))
  const c = runCase('case14', {
    watch: ALPHA,
    scenario: releasePr({ pr: null }),
    extraArgs: ['--issue', '123', '--runtime', join(dir, 'runtime')],
    env: { GIT_BIN: gitStub },
  })
  const file = join(dir, 'state', 'state', 'dsh-release-autopilot-attempts.json')
  const attempts = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
  const entry = attempts?.[ALPHA.target]
  eq('exit 3', 3, c.status)
  check('非传输失败写入了目标失败计数（count=1）', entry?.count === 1, JSON.stringify(attempts))
  check('条目带当前根因指纹（64 位 hex）与失败时间',
    /^[0-9a-f]{64}$/.test(String(entry?.fingerprint)) && !Number.isNaN(Date.parse(String(entry?.lastFailureAt))), JSON.stringify(entry))
  check('日志打印连续失败 1 次', c.output.includes('连续失败 1 次'), c.output.slice(-600))
}

// 15. gh 读调用代理抖动 ⇒ 3 次重试、第 3 次直连（2026-12-02 事故：proxyconnect 44955 refused）
// 与 case13 的区别：这是 **gh**（HTTPS+代理）而不是 git fetch（SSH），且要证明「最后一次清空代理」真的
// 作用到子进程环境上（stub 逐调用记录四个 proxy 变量）。
{
  console.log('\n[15] gh 读调用 proxyconnect 两次后成功 ⇒ 第 3 次清空代理直连')
  const PROXY = 'http://127.0.0.1:44955'
  const c = runCase('case15', {
    watch: NO_TARGET,
    scenario: releasePr({ transportFail: { call: 'pr view', times: 2 } }),
    env: { HTTPS_PROXY: PROXY, HTTP_PROXY: PROXY, https_proxy: PROXY, http_proxy: PROXY },
  })
  eq('exit 0（抖动恢复，不是整轮失败）', 0, c.status)
  eq('stage = release-resumed', 'release-resumed', c.result?.stage)
  check('重试日志逐次打印（1/3、2/3）', /第 1\/3 次失败/.test(c.output) && /第 2\/3 次失败/.test(c.output), c.output.slice(-1200))
  check('日志明说第 3 次清空代理直连', /清空 HTTPS_PROXY\/HTTP_PROXY\/https_proxy\/http_proxy 直连/.test(c.output), c.output.slice(-1200))
  check('恢复后打印「第 3 次成功」', /第 3 次成功/.test(c.output), c.output.slice(-600))
  const views = c.calls.filter((x) => x.argv[0] === 'pr' && x.argv[1] === 'view').map((x) => x.proxies ?? {})
  const proxied = (p) => ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy'].some((k) => p[k] !== null && p[k] !== undefined)
  eq('前 2 次 pr view 仍走代理（不是一上手就直连）', 'true,true', [proxied(views[0]), proxied(views[1])].join(','))
  eq('第 3 次 pr view 的四个 proxy 变量全为空（直连）', 'null,null,null,null',
    ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy'].map((k) => String(views[2]?.[k])).join(','))
  check('合并/派发/资产核验照常完成', c.has('pr', 'merge') && c.calls.some((x) => x.argv[0] === 'workflow' && x.argv.includes('v0.21.2')))
  eq('资产 3 个', 3, c.result?.assets?.length)
}

// 16. 合并请求已被服务端执行，但客户端只收到传输错误 ⇒ 必须先对账（pr view=MERGED），不能重复 merge
{
  console.log('\n[16] 合并响应丢失（服务端已 MERGED）⇒ 对账后按成功收尾，不重复 merge')
  const c = runCase('case16', { watch: NO_TARGET, scenario: releasePr({ mergeTransportLoss: true }) })
  eq('exit 0', 0, c.status)
  eq('stage = release-resumed', 'release-resumed', c.result?.stage)
  eq('pr merge 只调用 1 次（对账发现已 MERGED，不重试）', 1,
    c.calls.filter((x) => x.argv[0] === 'pr' && x.argv[1] === 'merge').length)
  check('日志说明「传输失败但副作用已生效」', /传输失败但服务端副作用已生效/.test(c.output), c.output.slice(-800))
  eq('资产仍核验到 3 个', 3, c.result?.assets?.length)
}

// 17. 派发请求已被服务端受理（runCount+1），客户端只收到传输错误 ⇒ buildRunCount>0 即视为已派发
{
  console.log('\n[17] 派发响应丢失（已有构建运行）⇒ 不重复 dispatch')
  const c = runCase('case17', { watch: NO_TARGET, scenario: releasePr({ workflowRunTransportLoss: true }) })
  eq('exit 0', 0, c.status)
  eq('stage = release-resumed', 'release-resumed', c.result?.stage)
  eq('workflow run 只调用 1 次（不重复派发）', 1,
    c.calls.filter((x) => x.argv[0] === 'workflow' && x.argv[1] === 'run').length)
  check('日志说明「已有运行、不重复派发」', /不重复派发/.test(c.output), c.output.slice(-800))
  check('guard 真的查了 build runs（api 调用 ≥2 次：派发前 + 派发失败后）', c.calls.filter((x) => x.argv[0] === 'api').length >= 2,
    JSON.stringify(c.calls.filter((x) => x.argv[0] === 'api')))
  eq('资产核验到 3 个', 3, c.result?.assets?.length)
}

// 18. rehearse 环境可移植性：warm runtime / timeout 的环境变量解析与参数生成
{
  console.log('\n[18] rehearse 环境配置：warm-store / timeout 环境变量')
  const defaultCfg = resolveRehearseConfig({})
  eq('默认 timeout = 900', DEFAULT_REHEARSE_TIMEOUT_SEC, defaultCfg.timeoutSec)
  eq('默认不指定 warmStore', null, defaultCfg.warmStore)
  const defaultArgs = rehearseInstallArgs({ target: '0.3.0-rc.4', jsonPath: join(TMP, 'rehearse.json') })
  check('默认不传 --warm-store', !defaultArgs.includes('--warm-store'))
  eq('默认 --timeout 900', '900', defaultArgs[defaultArgs.indexOf('--timeout') + 1])

  const warmDir = resolve(TMP, 'warm-runtime-fixture')
  const envCfg = resolveRehearseConfig({
    DSH_REHEARSE_WARM_STORE: warmDir,
    DSH_AUTOPILOT_REHEARSE_TIMEOUT: '1200',
  })
  eq('env warmStore 已解析', warmDir, envCfg.warmStore)
  eq('env timeout = 1200', 1200, envCfg.timeoutSec)
  const envArgs = rehearseInstallArgs({ target: '0.3.0-rc.4', jsonPath: join(TMP, 'rehearse.json'), ...envCfg })
  eq('--warm-store 显式传入', warmDir, envArgs[envArgs.indexOf('--warm-store') + 1])
  eq('--timeout 使用 env 值', '1200', envArgs[envArgs.indexOf('--timeout') + 1])

  let badTimeout = false
  try { resolveRehearseConfig({ DSH_AUTOPILOT_REHEARSE_TIMEOUT: 'abc' }) } catch { badTimeout = true }
  check('非法 timeout 必须置错', badTimeout)
  let zeroTimeout = false
  try { resolveRehearseConfig({ DSH_AUTOPILOT_REHEARSE_TIMEOUT: '0' }) } catch { zeroTimeout = true }
  check('非正 timeout 必须置错', zeroTimeout)

  eq('外层 timeout 覆盖 install+probe 最坏路径（900+900+120）', 1920 * 1000, rehearseOuterTimeoutMs(900))
  eq('外层 timeout 保底 15 分钟（300+300+120 < 900）', 15 * 60 * 1000, rehearseOuterTimeoutMs(300))
  eq('外层 timeout 随配置线性增长（1200+1200+120）', 2520 * 1000, rehearseOuterTimeoutMs(1200))
  eq('安装段 timeout 与内部公式同源', 1200 * 1000, installTimeoutMs(1200))
  eq('探针段保底 300s', 300 * 1000, probeTimeoutMs(120))
  eq('探针段随 timeout 增长', 1200 * 1000, probeTimeoutMs(1200))

  const src = readFileSync(SCRIPT, 'utf8')
  check('源码契约：autopilot 使用 resolveRehearseConfig / rehearseInstallArgs',
    /resolveRehearseConfig\(/.test(src) && /rehearseInstallArgs\(/.test(src))
  check('源码契约：不再硬编码 --timeout 300', !/"--timeout",\s*'300'/.test(src))
  check('源码契约：外层超时走 rehearseOuterTimeoutMs（覆盖安装+探针）',
    /timeout:\s*rehearseOuterTimeoutMs\(REHEARSE\.timeoutSec\)/.test(src) && !/REHEARSE\.timeoutSec \+ 120/.test(src))

  // dsh-rehearse 的内部超时必须来自同一个纯模块，不能再次内联公式（否则测试的
  // 1920/2520 数值断言会与真实内部超时脱节；这里直接钉住两个使用点）。
  const rehearseSrc = readFileSync(join(ROOT, 'scripts', 'dsh-rehearse.mjs'), 'utf8')
  check('源码契约：dsh-rehearse 安装段走 installTimeoutMs',
    /installTimeoutMs\(opts\.timeoutSec\)/.test(rehearseSrc))
  check('源码契约：dsh-rehearse 探针段走 probeTimeoutMs（两处）',
    (rehearseSrc.match(/probeTimeoutMs\(opts\.timeoutSec\)/g) || []).length === 2)
  check('源码契约：dsh-rehearse 不再内联安装/探针超时公式',
    !/opts\.timeoutSec \* 1000/.test(rehearseSrc) && !/Math\.max\(300_000, opts\.timeoutSec \* 1000\)/.test(rehearseSrc))
}

// 19. 负向对照：非传输错误（404）绝不重试 —— 否则「有重试」会退化成「什么都重试」。
{
  console.log('\n[19] 非传输错误（HTTP 404）⇒ 绝不重试（merge 仅 1 次、零退避）')
  const c = runCase('case18', { watch: NO_TARGET, scenario: releasePr({ merge404: true }) })
  eq('exit 1（合并真的失败了）', 1, c.status)
  eq('pr merge 只调用 1 次（404 不重试）', 1,
    c.calls.filter((x) => x.argv[0] === 'pr' && x.argv[1] === 'merge').length)
  check('输出里没有任何「…后重试」行（零退避）', !/后重试/.test(c.output), c.output.slice(-600))
  check('失败原因点名合并失败', /合并失败/.test(c.output), c.output.slice(-600))
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail > 0) {
  console.log(`现场保留：${TMP}`)
  process.exit(1)
}
if (!KEEP) console.log('（临时目录随系统清理；--keep 可保留）')
console.log(`现场：${TMP}`)
