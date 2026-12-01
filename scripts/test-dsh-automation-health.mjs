#!/usr/bin/env node
// test-dsh-automation-health —— dsh-automation-health（本机 watchdog）的可失败测试套件。
//
// 为什么单独一套：watchdog 的判据全部是“时间 + systemd 状态 + GitHub issue 生命周期”，
// 而 2026-10-24 的四份审计给出的硬事实是——这些读数**很容易被误读**：
//   · systemd 255 的 LastTriggerUSecMonotonic 是 timespan 串、缺失 unit 返回 0/exit 0；
//   · Node 直接 Date.parse('... CST') 偏 14h（本套件用 TZ=Asia/Shanghai + 真实形状的 CST 夹具钉住）；
//   · systemctl show 多 -p 的行序不保证（夹具刻意打乱行序）。
// 所以本套件用**真实形状的 systemctl 输出文本** + 有状态 gh 桩跑端到端，不用 mock 函数：
//   · scripts/test-dsh-automation-health.mjs 里没有“把被测物自己算出来的值再断言一遍”的自证；
//   · 每条断言都能被**变异**打红（见 [13]：把 active 豁免/disabled 判定/last-run 判定/run 新鲜度
//     任意一处改成恒假，对应场景的结论必须翻转）。
//
// 覆盖：fresh 静默、stale 开单、disable 开单、autopilot active 不报、部分恢复不关单、digest 去重、
//       写后复核、gh 失败 exit1、PAUSE 零写、not-found 不报/声明后报/见过后报、从未触发宽限、
//       service 上次失败、tag-dispatch run 陈旧、--json、--print-unit/--install-unit（不执行 systemctl）。
//
// 纪律：纯 Node、零依赖；所有状态落 mkdtemp；不碰真实 ~/.dsh / 真实 systemd / 真实 GitHub（gh 是桩）；
//       systemctl 是 PATH 桩；busctl 显式指向不存在的路径（走审计要求的 date -d 兜底路径）。
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SELF = fileURLToPath(import.meta.url)
const ROOT = dirname(dirname(SELF))
const SCRIPT = join(ROOT, 'scripts', 'dsh-automation-health.mjs')

if (process.platform === 'win32') {
  console.log('SKIP: 本套件需要 shebang 可执行的 systemctl/gh 桩（POSIX）；Windows 上未执行 —— 这不是通过。')
  process.exit(0)
}

const TMP = mkdtempSync(join(tmpdir(), 'dsh-health-test-'))
const BIN = join(TMP, 'bin')
mkdirSync(BIN, { recursive: true })
const NOW_ISO = '2026-12-01T11:00:00.000Z'
const NOW_MS = Date.parse(NOW_ISO)
const UPTIME = '3600'
// systemd 用本机时区打印 realtime；夹具用 Asia/Shanghai 的 CST 形状（审计实测的偏 14h 现场）。
// 本套件把子进程 TZ 钉成 Asia/Shanghai，于是 date -d / 本地解析都必须得到同一个 epoch。
function cst(ms) {
  const d = new Date(ms + 8 * 3600 * 1000)
  const iso = d.toISOString()
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getUTCDay()]
  return wd + ' ' + iso.slice(0, 10) + ' ' + iso.slice(11, 19) + ' CST'
}

const SYSTEMCTL_STUB = [
  '#!/usr/bin/env node',
  'const fs = require("fs")',
  'const argv = process.argv.slice(2)',
  'const unit = argv[2]',
  'if (process.env.STUB_SYSTEMCTL_CALLS) fs.appendFileSync(process.env.STUB_SYSTEMCTL_CALLS, unit + "\\n")',
  'const db = JSON.parse(fs.readFileSync(process.env.STUB_UNITS, "utf8"))',
  'const text = db[unit]',
  'if (text == null) { process.stderr.write("stub systemctl: unknown unit " + unit + "\\n"); process.exit(1) }',
  'process.stdout.write(text)',
  '',
].join('\n')

const GH_STUB = [
  '#!/usr/bin/env node',
  'const fs = require("fs")',
  'const st = JSON.parse(fs.readFileSync(process.env.STUB_GH_STATE, "utf8"))',
  'const argv = process.argv.slice(2)',
  'const flag = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null }',
  'const save = () => fs.writeFileSync(process.env.STUB_GH_STATE, JSON.stringify(st, null, 2))',
  'const at = process.env.STUB_NOW',
  'const out = (o) => { process.stdout.write((typeof o === "string" ? o : JSON.stringify(o)) + "\\n"); save(); process.exit(0) }',
  'const die = (m) => { process.stderr.write(m + "\\n"); save(); process.exit(1) }',
  'st.calls = st.calls || []',
  'st.calls.push({ argv, at })',
  'const url = (n) => "https://github.com/o/r/issues/" + n',
  'const issue = (n) => (st.issues || []).find((i) => Number(i.number) === Number(n))',
  'const labelNames = (i) => (i.labels || []).map((l) => (typeof l === "string" ? l : l.name))',
  'const cmd = argv[0] + " " + (argv[1] || "")',
  'if (cmd === "run list") {',
  '  if (process.env.STUB_FAIL_RUN_LIST) return die("HTTP 403: Resource not accessible by personal access token (actions:read)")',
  '  const minutes = Number(process.env.STUB_RUN_MINUTES || "3")',
  '  return out([{ createdAt: new Date(Date.parse(at) - minutes * 60000).toISOString(), conclusion: "success", databaseId: 1 }])',
  '}',
  'if (cmd === "issue list") {',
  '  if (process.env.STUB_FAIL_LIST) return die("HTTP 500: could not read issues")',
  '  return out((st.issues || []).map((i) => ({ number: i.number, title: i.title, body: i.body, state: i.state, createdAt: i.createdAt, assignees: (i.assignees || []).map((a) => ({ login: a })), labels: labelNames(i).map((l) => ({ name: l })) })))',
  '}',
  'if (cmd === "issue view") {',
  '  const i = issue(argv[2])',
  '  if (!i) return die("gh: Not Found (HTTP 404)")',
  '  return out({ number: i.number, title: i.title, body: i.body, state: i.state, createdAt: i.createdAt, assignees: (i.assignees || []).map((a) => ({ login: a })), labels: labelNames(i).map((l) => ({ name: l })) })',
  '}',
  'if (cmd === "issue create") {',
  '  if (process.env.STUB_FAIL_CREATE) return die("HTTP 403: Resource not accessible by personal access token (createIssue)")',
  '  const n = (st.nextIssue = (st.nextIssue || 1))',
  '  st.nextIssue = n + 1',
  '  const bodyFile = flag("--body-file")',
  '  st.issues = st.issues || []',
  '  st.issues.push({ number: n, title: flag("--title"), body: bodyFile ? fs.readFileSync(bodyFile, "utf8") : "", state: "OPEN", createdAt: at, assignees: flag("--assignee") ? [flag("--assignee")] : [], labels: flag("--label") ? [flag("--label")] : [], comments: [] })',
  '  return out(url(n))',
  '}',
  'if (cmd === "issue edit") {',
  '  const i = issue(argv[2])',
  '  if (!i) return die("no such issue")',
  '  st.edits = st.edits || []',
  '  st.edits.push(argv.join(" "))',
  '  const bodyFile = flag("--body-file")',
  '  if (bodyFile && !process.env.STUB_DROP_BODY) i.body = fs.readFileSync(bodyFile, "utf8")',
  '  const add = flag("--add-label")',
  '  if (add && labelNames(i).indexOf(add) < 0) i.labels = (i.labels || []).concat([add])',
  '  const rem = flag("--remove-label")',
  '  if (rem) i.labels = (i.labels || []).filter((l) => (typeof l === "string" ? l : l.name) !== rem)',
  '  const asg = flag("--add-assignee")',
  '  if (asg && (i.assignees || []).indexOf(asg) < 0) i.assignees = (i.assignees || []).concat([asg])',
  '  return out(url(i.number))',
  '}',
  'if (cmd === "issue comment") {',
  '  const i = issue(argv[2])',
  '  if (!i) return die("no such issue")',
  '  const bodyFile = flag("--body-file")',
  '  i.comments = i.comments || []',
  '  i.comments.push({ id: (st.nextCommentId = (st.nextCommentId || 1000) + 1), body: bodyFile ? fs.readFileSync(bodyFile, "utf8") : (flag("--body") || ""), createdAt: at })',
  '  return out(url(i.number) + "#issuecomment-" + st.nextCommentId)',
  '}',
  'if (cmd === "issue close") { const i = issue(argv[2]); if (!i) return die("no such issue"); i.state = "CLOSED"; return out(url(i.number)) }',
  'if (cmd === "issue reopen") { const i = issue(argv[2]); if (!i) return die("no such issue"); i.state = "OPEN"; return out(url(i.number)) }',
  'if (cmd === "label create") { return out("label created") }',
  'return die("stub gh: unsupported command: " + argv.join(" "))',
  '',
].join('\n')

writeFileSync(join(BIN, 'systemctl'), SYSTEMCTL_STUB)
writeFileSync(join(BIN, 'gh'), GH_STUB)
chmodSync(join(BIN, 'systemctl'), 0o755)
chmodSync(join(BIN, 'gh'), 0o755)

let nPass = 0
const failures = []
const check = (name, cond, detail = '') => {
  if (cond) { nPass += 1; console.log('  ok   ' + name) }
  else { failures.push(name + (detail ? '：' + detail : '')); console.log('  FAIL ' + name + (detail ? ' —— ' + detail : '')) }
}
const eq = (name, expected, actual) => check(name, String(expected) === String(actual), '期望 ' + JSON.stringify(String(expected)) + '，实际 ' + JSON.stringify(String(actual)))

// ── 夹具：真实 systemd 输出形状（行序刻意打乱；缺失 unit 是 6 行、Result=success、exit 0）──
function block(lines) { return lines.join('\n') + '\n' }
function timerBlock(unit, { loadState = 'loaded', activeState = 'active', result = 'success', lastTriggerMs = null, activeEnterMs = null }) {
  return block([
    'LastTriggerUSec=' + (lastTriggerMs == null ? '' : cst(lastTriggerMs)),
    'Unit=' + unit.replace('.timer', '.service'),
    'Result=' + result,
    'Id=' + unit,
    'ActiveState=' + activeState,
    'LoadState=' + loadState,
    'ActiveEnterTimestamp=' + (activeEnterMs == null ? '' : cst(activeEnterMs)),
  ])
}
function serviceBlock({ loadState = 'loaded', activeState = 'inactive', result = 'success', execMainStatus = '0', activeEnterMs = null }) {
  return block([
    'LoadState=' + loadState,
    'ActiveState=' + activeState,
    'Result=' + result,
    'ExecMainStatus=' + execMainStatus,
    'ActiveEnterTimestamp=' + (activeEnterMs == null ? '' : cst(activeEnterMs)),
  ])
}
const FRESH = { watch: {}, tagdispatch: {}, autopilot: {}, doctor: {} }
function unitsFixture(over = {}) {
  const spec = {
    watch: { trigger: NOW_MS - 10 * 60 * 1000, timer: 'active', service: 'inactive', ...(over.watch || {}) },
    tagdispatch: { trigger: NOW_MS - 8 * 60 * 1000, timer: 'active', service: 'inactive', ...(over.tagdispatch || {}) },
    autopilot: { trigger: NOW_MS - 7 * 60 * 1000, timer: 'active', service: 'inactive', ...(over.autopilot || {}) },
    doctor: { trigger: NOW_MS - 12 * 3600 * 1000, timer: 'active', service: 'inactive', ...(over.doctor || {}) },
  }
  const out = {}
  for (const key of Object.keys(spec)) {
    const s = spec[key]
    const unit = 'dsh-' + key + '.timer'
    out[unit] = timerBlock(unit, { loadState: s.loadState || 'loaded', activeState: s.timer, result: s.timerResult || 'success', lastTriggerMs: s.trigger, activeEnterMs: s.timerEnter == null ? NOW_MS - 3600000 : s.timerEnter })
    const service = unit.replace('.timer', '.service')
    out[service] = serviceBlock({ loadState: s.serviceLoad || 'loaded', activeState: s.service, result: s.result || 'success', execMainStatus: s.execMainStatus || '0', activeEnterMs: s.serviceEnter == null ? NOW_MS - 3600000 : s.serviceEnter })
    if (s.noService) delete out[service]
  }
  return out
}

let scenarioId = 0
function newScenario(units, ghSeed = {}) {
  scenarioId += 1
  const dir = join(TMP, 's-' + scenarioId)
  mkdirSync(dir, { recursive: true })
  const unitsFile = join(dir, 'units.json')
  const ghFile = join(dir, 'gh.json')
  writeFileSync(unitsFile, JSON.stringify(units, null, 2))
  writeFileSync(ghFile, JSON.stringify({ repo: 'o/r', issues: ghSeed.issues || [], nextIssue: (ghSeed.issues || []).length + 1, nextCommentId: 1000, calls: [], edits: [], labels: [] }, null, 2))
  return { dir, unitsFile, ghFile, pause: join(dir, 'PAUSE') }
}
function ghState(s) { return JSON.parse(readFileSync(s.ghFile, 'utf8')) }
function writeCalls(s) {
  return ghState(s).calls.filter((c) => {
    const a = c.argv
    if (a[0] === 'label') return true
    return a[0] === 'issue' && ['create', 'edit', 'comment', 'close', 'reopen'].indexOf(a[1]) >= 0
  })
}
function run(s, args = [], env = {}, scriptPath = SCRIPT) {
  const full = [scriptPath, '--state-dir', s.dir, '--pause-file', s.pause, '--now', NOW_ISO, '--repo', 'o/r', '--assignee', 'karoc', '--systemctl-bin', join(BIN, 'systemctl'), '--busctl-bin', join(TMP, 'no-busctl'), '--gh-bin', join(BIN, 'gh'), '--json', '-', ...args]
  const baseEnv = {
    ...process.env,
    PATH: BIN + ':' + (process.env.PATH || ''),
    TZ: 'Asia/Shanghai',
    HOME: join(TMP, 'home'),
    STUB_UNITS: s.unitsFile,
    STUB_GH_STATE: s.ghFile,
    STUB_NOW: NOW_ISO,
    DSH_HEALTH_UPTIME_SECONDS: UPTIME,
  }
  const r = spawnSync(process.execPath, full, { encoding: 'utf8', env: { ...baseEnv, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  return { status: typeof r.status === 'number' ? r.status : 1, stdout: String(r.stdout ?? ''), stderr: String(r.stderr ?? '') }
}
function jsonOf(r) { try { return JSON.parse(r.stdout) } catch { return null } }
function seedIssue(s) {
  const st = ghState(s)
  st.issues = [{ number: 1, title: '[automation-health] 本机自动化停摆（watchdog）', body: 'old\n<!-- dsh-automation-health: state=ok digest=deadbeef bad= observed-at=2026-12-01T10:00:00.000Z -->\n', state: 'OPEN', createdAt: '2026-12-01T10:00:00.000Z', assignees: ['karoc'], labels: ['priority:high'], comments: [] }]
  st.nextIssue = 2
  writeFileSync(s.ghFile, JSON.stringify(st, null, 2))
}

console.log('dsh-automation-health 测试（PATH 桩 systemctl/gh；真实形状的 systemd 输出；零外部依赖）')

// [1] fresh ⇒ 静默
console.log('\n[1] fresh ⇒ 静默（exit 0、零写、状态文件前进）')
{
  const s = newScenario(unitsFixture())
  const r = run(s)
  const j = jsonOf(r)
  eq('exit 0', 0, r.status)
  check('JSON 可解析（--json - 的 stdout 是纯 JSON）', Boolean(j), r.stdout.slice(0, 120) + r.stderr.slice(0, 120))
  eq('bad 为空', 0, j ? j.bad.length : -1)
  eq('零 GitHub 写调用', 0, writeCalls(s).length)
  eq('没有建 issue', 0, ghState(s).issues.length)
  const st = JSON.parse(readFileSync(join(s.dir, 'automation-health.json'), 'utf8'))
  eq('状态文件 lastSuccessAt = 观察时刻', NOW_ISO, st.lastSuccessAt)
  eq('状态文件 lastError 为空', 'null', JSON.stringify(st.lastError))
  eq('状态文件记录了 4 个 unit', 4, Object.keys(st.units || {}).length)
}

// [2] stale ⇒ 开单；同摘要第二次 ⇒ digest 去重（不评论、不重复建单）
console.log('\n[2] stale ⇒ 开单 + 第二次 digest 去重（静默 edit、不重复评论）')
{
  const s = newScenario(unitsFixture({ watch: { trigger: NOW_MS - 60 * 60 * 1000 } }))
  const r = run(s)
  eq('exit 3（已报警）', 3, r.status)
  const st = ghState(s)
  eq('只建 1 条 issue', 1, st.issues.length)
  eq('issue 标题用固定前缀', true, st.issues[0].title.startsWith('[automation-health]'))
  check('正文首行 @owner', st.issues[0].body.split('\n')[0].startsWith('@karoc'), st.issues[0].body.split('\n')[0])
  check('正文包含异常 unit 与状态', st.issues[0].body.includes('dsh-watch.timer') && st.issues[0].body.includes('stale'), '')
  eq('assignee 落地', true, (st.issues[0].assignees || []).indexOf('karoc') >= 0)
  eq('priority:high 落地', true, (st.issues[0].labels || []).indexOf('priority:high') >= 0)
  eq('发现时没有多余 comment（建单本身就是通知）', 0, (st.issues[0].comments || []).length)
  check('正文 marker 带 digest 与 bad', /state=alert digest=[0-9a-f]+ bad=dsh-watch\.timer:stale/.test(st.issues[0].body), '')
  const r2 = run(s, [], {})
  eq('第二次仍 exit 3', 3, r2.status)
  const st2 = ghState(s)
  eq('第二次没有新建 issue', 1, st2.issues.length)
  eq('第二次没有新增 comment（digest 去重）', 0, (st2.issues[0].comments || []).length)
  check('第二次是静默 edit（有 issue edit 调用）', st2.calls.some((c) => c.argv[0] === 'issue' && c.argv[1] === 'edit'), '')
}

// [3] disabled（timer inactive，触发时间新鲜）⇒ 必须报警
console.log('\n[3] timer 被 disable/stop（ActiveState=inactive，LastTrigger 新鲜）⇒ 必须报警')
{
  const s = newScenario(unitsFixture({ tagdispatch: { timer: 'inactive', trigger: NOW_MS - 2 * 60 * 1000 } }))
  const r = run(s)
  const j = jsonOf(r)
  eq('exit 3', 3, r.status)
  const bad = j ? j.bad.find((b) => b.unit === 'dsh-tagdispatch.timer') : null
  check('异常状态是 inactive（不是 stale）', Boolean(bad) && bad.status === 'inactive', bad ? bad.status : '缺失')
  eq('建 1 条 issue', 1, ghState(s).issues.length)
}

// [4] autopilot 长任务 active ⇒ 不误报
console.log('\n[4] autopilot 触发已 40 分钟但 service 正在跑（activating）⇒ 不误报')
{
  const s = newScenario(unitsFixture({ autopilot: { trigger: NOW_MS - 40 * 60 * 1000, service: 'activating', serviceEnter: NOW_MS - 5 * 60 * 1000 } }))
  const r = run(s)
  const j = jsonOf(r)
  eq('exit 0', 0, r.status)
  const auto = j ? j.units.find((u) => u.unit === 'dsh-autopilot.timer') : null
  check('autopilot 判定为 fresh', Boolean(auto) && auto.fresh && auto.status === 'fresh', auto ? auto.status : '缺失')
  eq('零写', 0, writeCalls(s).length)
}

// [5] 部分恢复不关单；全部恢复才关单 + 一条恢复评论
console.log('\n[5] 部分恢复不关单；全部 unit 新鲜才关闭 + 一条恢复评论')
{
  const s = newScenario(unitsFixture({ watch: { trigger: NOW_MS - 60 * 60 * 1000 }, doctor: { timer: 'inactive' } }))
  const r1 = run(s)
  eq('首次 exit 3', 3, r1.status)
  eq('首次建 1 条 issue', 1, ghState(s).issues.length)
  const r2 = run(s)
  eq('同样的两个异常 ⇒ 仍 exit 3 且不关单', 3, r2.status)
  eq('issue 仍 OPEN', 'OPEN', ghState(s).issues[0].state)
  const s2 = newScenario(unitsFixture({ watch: { trigger: NOW_MS - 60 * 60 * 1000 } }), { issues: [] })
  writeFileSync(s2.ghFile, readFileSync(s.ghFile))
  const r3 = run(s2)
  eq('只剩一个异常 ⇒ exit 3、不关单', 3, r3.status)
  eq('issue 仍 OPEN（部分恢复不关单）', 'OPEN', ghState(s2).issues[0].state)
  const s3 = newScenario(unitsFixture())
  writeFileSync(s3.ghFile, readFileSync(s.ghFile))
  const r4 = run(s3)
  eq('全部恢复 ⇒ exit 0', 0, r4.status)
  eq('issue 被关闭', 'CLOSED', ghState(s3).issues[0].state)
  eq('恢复评论 1 条', 1, (ghState(s3).issues[0].comments || []).length)
  check('恢复评论提到“已恢复”', String((ghState(s3).issues[0].comments || [])[0].body).includes('已恢复'), '')
}

// [6] 写后复核：edit 返回成功但正文没落地 ⇒ exit 1，不重复建单、不推进 lastSuccessAt
console.log('\n[6] 写后复核：gh stub 假装成功但正文不落地 ⇒ exit 1（不重复建单、不推进 lastSuccessAt）')
{
  const s = newScenario(unitsFixture({ watch: { trigger: NOW_MS - 60 * 60 * 1000 } }))
  seedIssue(s)
  const r = run(s, [], { STUB_DROP_BODY: '1' })
  eq('exit 1（写后复核失败）', 1, r.status)
  eq('没有新建第二条 issue', 1, ghState(s).issues.length)
  const st = existsSync(join(s.dir, 'automation-health.json')) ? JSON.parse(readFileSync(join(s.dir, 'automation-health.json'), 'utf8')) : {}
  eq('lastSuccessAt 未推进', null, st.lastSuccessAt == null ? null : st.lastSuccessAt)
  check('lastError 记录了复核失败', String(st.lastError || '').includes('复核'), String(st.lastError || ''))
}

// [7] gh 读失败 ⇒ exit 1、零写
console.log('\n[7] gh run list 失败 ⇒ exit 1（自身故障）、零 GitHub 写')
{
  const s = newScenario(unitsFixture())
  const r = run(s, [], { STUB_FAIL_RUN_LIST: '1' })
  eq('exit 1', 1, r.status)
  eq('零写调用', 0, writeCalls(s).length)
  const st = JSON.parse(readFileSync(join(s.dir, 'automation-health.json'), 'utf8'))
  check('lastError 记录 run 列表失败', String(st.lastError || '').includes('run 列表'), String(st.lastError || ''))
  eq('lastSuccessAt 为空（不伪造心跳）', 'null', JSON.stringify(st.lastSuccessAt))
}

// [8] PAUSE ⇒ 零写
console.log('\n[8] PAUSE ⇒ 零 GitHub 写（仍探测并打印“会报警”）')
{
  const s = newScenario(unitsFixture({ watch: { trigger: NOW_MS - 60 * 60 * 1000 } }))
  writeFileSync(s.pause, '')
  const r = run(s)
  eq('exit 0（PAUSE 不是失败）', 0, r.status)
  eq('零写调用', 0, writeCalls(s).length)
  eq('没有建 issue', 0, ghState(s).issues.length)
  check('输出说明 PAUSE 与“会报警”', (r.stdout + r.stderr).includes('PAUSE') && (r.stdout + r.stderr).includes('会报警'), (r.stdout + r.stderr).split('\n').slice(-3).join(' | '))
}

// [9] not-found：未声明不报 / 声明后报 / 此前见过后报（被删除）
console.log('\n[9] not-found：未声明不报；expected-units.json 声明后报；此前见过（被删除）报')
{
  const units = unitsFixture({ watch: { loadState: 'not-found', trigger: null, noService: true } })
  const s = newScenario(units)
  const r1 = run(s)
  const j1 = jsonOf(r1)
  eq('未安装且未声明 ⇒ exit 0', 0, r1.status)
  const w1 = j1 ? j1.units.find((u) => u.unit === 'dsh-watch.timer') : null
  check('状态是 not-installed 且 fresh', Boolean(w1) && w1.status === 'not-installed' && w1.fresh, w1 ? w1.status : '缺失')
  eq('零写', 0, writeCalls(s).length)
  writeFileSync(join(s.dir, 'expected-units.json'), JSON.stringify({ units: ['dsh-watch.timer'] }), 'utf8')
  const r2 = run(s)
  const j2 = jsonOf(r2)
  eq('声明后缺失 ⇒ exit 3', 3, r2.status)
  const w2 = j2 ? j2.units.find((u) => u.unit === 'dsh-watch.timer') : null
  check('状态是 missing', Boolean(w2) && w2.status === 'missing', w2 ? w2.status : '缺失')
  const s2 = newScenario(units)
  writeFileSync(join(s2.dir, 'automation-health.json'), JSON.stringify({ observedAt: '2026-12-01T10:00:00.000Z', lastSuccessAt: '2026-12-01T10:00:00.000Z', units: { 'dsh-watch.timer': { lastTriggerAt: '2026-12-01T10:00:00.000Z', status: 'fresh', checkedAt: '2026-12-01T10:00:00.000Z' } } }, null, 2))
  const r3 = run(s2)
  const j3 = jsonOf(r3)
  eq('此前见过、现在 not-found ⇒ exit 3', 3, r3.status)
  const w3 = j3 ? j3.units.find((u) => u.unit === 'dsh-watch.timer') : null
  check('状态是 missing（被删除）', Boolean(w3) && w3.status === 'missing', w3 ? w3.status : '缺失')
}

// [10] 从未触发 + 开机宽限
console.log('\n[10] timer 从未触发：刚启动 ⇒ 宽限；已过宽限 ⇒ 报警')
{
  const units = unitsFixture({ watch: { trigger: null, timerEnter: NOW_MS - 2 * 60 * 1000 } })
  const s = newScenario(units)
  const r1 = run(s, [], { DSH_HEALTH_UPTIME_SECONDS: '120' })
  const j1 = jsonOf(r1)
  eq('刚启动 ⇒ exit 0', 0, r1.status)
  const w1 = j1 ? j1.units.find((u) => u.unit === 'dsh-watch.timer') : null
  check('状态是 grace', Boolean(w1) && w1.status === 'grace', w1 ? w1.status : '缺失')
  const s2 = newScenario(unitsFixture({ watch: { trigger: null, timerEnter: NOW_MS - 3 * 3600 * 1000 } }))
  const r2 = run(s2, [], { DSH_HEALTH_UPTIME_SECONDS: '10800' })
  const j2 = jsonOf(r2)
  eq('宽限已过 ⇒ exit 3', 3, r2.status)
  const w2 = j2 ? j2.units.find((u) => u.unit === 'dsh-watch.timer') : null
  check('状态是 never-triggered', Boolean(w2) && w2.status === 'never-triggered', w2 ? w2.status : '缺失')
}

// [11] service 上次运行失败 ⇒ 报警（timer 触发不等于工作成功）
console.log('\n[11] timer 新鲜但 service 上次运行失败 ⇒ 必须报警')
{
  const s = newScenario(unitsFixture({ watch: {} }))
  const st = JSON.parse(readFileSync(s.unitsFile, 'utf8'))
  st['dsh-watch.service'] = serviceBlock({ activeState: 'failed', result: 'exit-code', execMainStatus: '1' })
  writeFileSync(s.unitsFile, JSON.stringify(st, null, 2))
  const r = run(s)
  const j = jsonOf(r)
  eq('exit 3', 3, r.status)
  const w = j ? j.bad.find((b) => b.unit === 'dsh-watch.timer') : null
  check('异常状态是 last-run-failed', Boolean(w) && w.status === 'last-run-failed', w ? w.status : '缺失')
}

// [12] tag-dispatch 最近 run 陈旧 ⇒ 报警（dispatch 成功 ≠ workflow 跑了）
console.log('\n[12] timer 都新鲜但最近一次 tag-dispatch run 已 2 小时 ⇒ 必须报警')
{
  const s = newScenario(unitsFixture())
  const r = run(s, [], { STUB_RUN_MINUTES: '120' })
  const j = jsonOf(r)
  eq('exit 3', 3, r.status)
  check('异常项是 tag-dispatch 的 run', Boolean(j) && j.bad.some((b) => b.unit.startsWith('tag-dispatch.yml')), j ? j.bad.map((b) => b.unit).join(',') : '无 JSON')
}

// [13] unit 模板：--print-unit / --install-unit（只写文件 + 打印，绝不执行 systemctl）
console.log('\n[13] unit 模板：--print-unit / --install-unit')
{
  const printed = execFileSync(process.execPath, [SCRIPT, '--print-unit'], { encoding: 'utf8' })
  for (const needle of ['[Timer]', 'OnCalendar=*:0/5', 'Persistent=true', 'Environment=GH_BIN=', 'Restart=no', 'SuccessExitStatus=3', 'TimeoutStartSec=180', 'dsh-automation-health.log', 'WorkingDirectory=']) {
    check('--print-unit 含 ' + needle, printed.includes(needle), '')
  }
  const dir = join(TMP, 'units')
  const callsFile = join(TMP, 'systemctl-calls.txt')
  const r = execFileSync(process.execPath, [SCRIPT, '--install-unit', '--unit-dir', dir], { encoding: 'utf8', env: { ...process.env, STUB_SYSTEMCTL_CALLS: callsFile } })
  check('--install-unit 写入 .service', existsSync(join(dir, 'dsh-automation-health.service')))
  check('--install-unit 写入 .timer', existsSync(join(dir, 'dsh-automation-health.timer')))
  check('打印了启用命令（用户动作）', r.includes('systemctl --user daemon-reload && systemctl --user enable --now dsh-automation-health.timer'), r)
  check('没有执行 systemctl（没有产生调用记录）', !existsSync(callsFile), 'systemctl 被调用了：' + (existsSync(callsFile) ? readFileSync(callsFile, 'utf8') : ''))
}

// [14] 变异对照：判据改成恒假 ⇒ 对应场景必须翻转（证明 [3][4][11][12] 不是恒真断言）
console.log('\n[14] 变异对照（从副本跑；判据改坏 ⇒ 结论必须翻转）')
const MUTATIONS = [
  { name: '去掉 autopilot 长任务豁免', from: '  if (cfg.longRun && (svcActive || activeEnterFresh)) {', to: '  if (false) {', scenario: () => unitsFixture({ autopilot: { trigger: NOW_MS - 40 * 60 * 1000, service: 'activating', serviceEnter: NOW_MS - 5 * 60 * 1000 } }), expectReal: 0, expectMutant: 3 },
  { name: '去掉 timer 调度状态判定（inactive 被当新鲜）', from: "  if (timer.activeState !== 'active' && timer.activeState !== 'activating') {", to: '  if (false) {', scenario: () => unitsFixture({ tagdispatch: { timer: 'inactive', trigger: NOW_MS - 2 * 60 * 1000 } }), expectReal: 3, expectMutant: 0 },
  { name: '去掉 service 上次运行失败判定', from: '  if (runFailed) {', to: '  if (false) {', scenario: () => { const f = unitsFixture(); f['dsh-watch.service'] = serviceBlock({ activeState: 'failed', result: 'exit-code', execMainStatus: '1' }); return f }, expectReal: 3, expectMutant: 0 },
  { name: '去掉 tag-dispatch run 新鲜度判定', from: '  if (age > TAG_DISPATCH_RUN_STALE_MS) {', to: '  if (false) {', scenario: () => unitsFixture(), env: { STUB_RUN_MINUTES: '120' }, expectReal: 3, expectMutant: 0 },
]
const source = readFileSync(SCRIPT, 'utf8')
for (const m of MUTATIONS) {
  const hits = source.split(m.from).length - 1
  check('注入点唯一（' + m.name + '）', hits === 1, '命中 ' + hits + ' 次（应为 1）')
  if (hits !== 1) continue
  const dir = join(TMP, 'mut-' + scenarioId + '-' + Math.random().toString(36).slice(2, 6))
  mkdirSync(dir, { recursive: true })
  const mutant = join(dir, 'dsh-automation-health.mjs')
  writeFileSync(mutant, source.replace(m.from, m.to))
  const real = newScenario(m.scenario())
  const mut = newScenario(m.scenario())
  const rReal = run(real, [], m.env || {})
  const rMut = run(mut, [], m.env || {}, mutant)
  eq('对照：未注入时如实报警/静默（' + m.name + '）', m.expectReal, rReal.status)
  eq('注入后结论翻转（' + m.name + '）', m.expectMutant, rMut.status)
}

// 汇总
const total = nPass + failures.length
console.log('\n测试结果：' + nPass + '/' + total + ' 通过，' + failures.length + ' 失败')
if (failures.length) {
  for (const f of failures) console.error('  - ' + f)
  console.error('临时目录（保留供排障）：' + TMP)
  process.exit(1)
}
console.log('临时目录：' + TMP)
process.exit(0)

