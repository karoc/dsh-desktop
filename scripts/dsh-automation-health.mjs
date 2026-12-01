#!/usr/bin/env node
// dsh-automation-health —— 本机自动化 watchdog（“没有告警的告警”，2026-12-01，PR2）
//
// 它回答的问题（docs/2026-10-24-alerting-and-idempotency-patterns.md §2.3–2.4 / §4）：
//   dsh 的自动化链路（dsh-watch / dsh-tagdispatch / dsh-autopilot / dsh-doctor）每 5/10 分钟一轮，
//   但“脚本自己知道自己失败”（systemd Restart / 退出码 / 日志）**不等于**“有人被叫醒”。
//   机器关机、timer 被 disable/mask/删除、timer 触发但脚本每轮失败、dispatch 触发了但 workflow 没跑，
//   这四种都不产生任何 issue。本脚本是那一层 dead man's switch 的**本机**实现：
//     · 每 5 分钟探测**全部** expected timer（只读 systemctl/busctl/gh，不 start/stop/enable/disable）；
//     · 判定“timer 仍在调度 + 最近触发新鲜 + 上一次服务运行成功 + 最近一次 tag-dispatch run 新鲜”；
//     · 异常时维护**唯一一条** issue（标题前缀 + 正文 marker 去重，不用 label 做去重键）；
//     · 恢复时只发一条评论并关闭；PAUSE 时零 GitHub 写。
//   云端兜底在 scripts/dsh-doctor.mjs：它把 timers-at/timers-bad 写进 canary 正文，
//   --heartbeat-check 用 AND 判据兜底本脚本自己死亡（最坏 ~1–2 天，见 README/技能）。
//
// 用法：
//   node scripts/dsh-automation-health.mjs [--dry-run] [--json <out>|-] [--state-dir <dir>]
//                                          [--now <iso>] [--repo <owner/name>] [--assignee <login>]
//                                          [--pause-file <path>] [--systemctl-bin <path>]
//                                          [--busctl-bin <path>] [--date-bin <path>] [--timeout <sec>]
//   node scripts/dsh-automation-health.mjs --self-test      # 纯函数自测（无 systemd / 无 gh / 无网络）
//   node scripts/dsh-automation-health.mjs --print-unit      # 原样打印两个 systemd unit（模板在头注释里）
//   node scripts/dsh-automation-health.mjs --install-unit --unit-dir <dir>
//       只**写文件**到 dir，并打印 systemctl --user daemon-reload && systemctl --user enable --now ...
//       **绝不执行** systemctl（安装是用户动作；本仓库不托管 .service/.timer 文件）。
//
// 探测口径（按四份审计的实测修正，别“顺手优化”）：
//   · **只查 .timer**；时间源用 **realtime** LastTriggerUSec：
//       首选 busctl --user get-property ... Timer LastTriggerUSec（微秒 epoch，无时区歧义）；
//       兜底 GNU date -d '<systemd 本地时间串>' +%s（本机实测正确）；
//       再兜底把时区缩写剥掉按**本地时区**解析。
//     **不用** LastTriggerUSecMonotonic（systemd 255 返回 timespan 串、缺失 unit 返回 0）、
//     **不用** list-timers --json（不存在）、**不用** Node 直接 Date.parse CST（偏 14h，实测）。
//   · systemctl show 多 -p 的**行序不保证** ⇒ 一律按 Key=Value 解析，不按行序取值；
//     --value 多属性同理（缺失 unit 会退化成空/0 且 exit 0），所以不用 --value。
//   · LoadState / ActiveState / Result / ExecMainStatus 分开读：not-found（删除/未装）、masked、
//     inactive（disable/stop）、failed、service 上次运行失败，都是**不同的**信号，都可能是“停摆”。
//   · 阈值：10 分钟 unit = 20 分钟；doctor（日频）= 27h；tag-dispatch 最近 run = 40 分钟；本脚本周期 5 分钟
//     ⇒ 本机检测上界约 20 + 5 + 1(accuracy) + gh 延迟 ≈ 26–30 分钟。云端兜底最坏 ~1–2 天（诚实上限）。
//   · autopilot 是长任务：service ActiveState 为 active/activating 或 ActiveEnterTimestamp 在阈值内
//     ⇒ 以“正在运行”为新鲜（否则 25 分钟一轮会被误报）。**只对 autopilot 开这个豁免**，其它 unit 不豁免。
//   · 开机/恢复宽限**只对“从未触发”生效**，且永远不掩盖 inactive/masked/failed（先判调度状态，再判新鲜度）。
//     resume 判定：LastTriggerUSec 早于 now - uptime（realtime 与 boot 时间差）⇒ 给 2 个周期宽限，
//     之后如实报警 —— 机器睡了一小时，自动化确实没在跑。
//   · timer 触发 != 工作成功：额外看 service 的 Result/ExecMainStatus，以及
//     gh run list --workflow tag-dispatch.yml --limit 1 --json createdAt,conclusion 的**新鲜度**
//     （dispatch 成功但 workflow 没被派发，是审计列出的盲区）。
//   · 本脚本**不监视自己**（否则 exit 3 会被自己判成失败）：它的存活由 doctor 读
//     ~/.dsh/state/automation-health.json 的 lastSuccessAt（>30 分钟报警）+ 云端 AND 兜底。
//
// issue 生命周期（沿用 dsh-watch 的纪律）：
//   · 单写者 flock -n -E 75 <state-dir>/locks/dsh-automation-health.lock（进程退出自动释放；
//     --dry-run/PAUSE 不加锁；flock 缺失只告警后继续）。
//   · 查找：gh issue list --state all（不是只看 open）按**标题前缀** + 正文 marker 匹配；
//     **不用 label 作去重键**（2026-10-24 事故：PAT 缺 Issues:write 时 label 从未落地）。
//   · 正文首行 @owner，并尽量设 assignee（解析失败仍建单，不 exit 2 丢告警）。
//   · 静默 edit 正文；只在**发现**（重新发现/重开）与**恢复**各发一条 comment，不刷屏。
//   · 写后 gh issue view --json title,body,state,assignees **复核**；读不回/不一致 ⇒ exit 1，且**不重复建单**。
//   · 手工关闭后仍异常 ⇒ reopen 并注明（不新建第二条）。
//   · PAUSE（默认 ~/.dsh/PAUSE，DSH_PAUSE_FILE 可覆盖）⇒ 零 GitHub 写，只打印“会做什么”。
//   · 拿不到锁（75）⇒ 打印跳过一行、exit 0（不是失败）；与 dsh-watch 一致。
//
// 退出码（与 dsh-watch / doctor 同一套口径）：
//   0 = 静默（健康 / 已恢复 / PAUSE / 拿不到锁）
//   3 = **已报警**（异常，且 issue 写入完成；这是“报警”不是“job 坏了”——unit 里配 SuccessExitStatus=3）
//   1 = 自身故障（systemctl 不可用 / gh 读失败 / 报警写不出去 / 写后复核失败；不更新 lastSuccessAt）
//   2 = 用法错误（不写任何东西）
//
// 测试注入点：SYSTEMCTL_BIN / BUSCTL_BIN / DATE_BIN（默认 systemctl / busctl / date）、
//   GH_BIN（默认 scripts/gh —— 项目专用 PAT，**不要**裸 gh）、--now（钉住“现在”）、
//   --state-dir（锁/状态/expected-units.json 收在一处）、--pause-file、DSH_HEALTH_UPTIME_SECONDS
//   （测试用：替代 /proc/uptime）、DSH_HEALTH_SELF（负向对照用：测试从副本跑本脚本）。
//   expected-units.json（state-dir 下，{"units":[...]}）用于声明“这些 unit 必须已安装”：
//   未安装且从未见过的 unit 一律 **not-installed 不报警**（安装是用户动作）；声明了却没装 ⇒ 报警。
//
// 负面保证（写在这里，防止后来者“顺手优化掉”）：
//   · 不 start/stop/enable/disable/mask 任何 unit；只 show/get-property 只读查询。
//   · 不写 ~/.dsh/state/automation-health.json 之外的任何本机文件（--install-unit 只写用户显式给的 dir）。
//   · 不在 --dry-run / PAUSE 下写 GitHub；不在健康时写 issue（恢复只在全部 unit + run 都新鲜时关闭）。
//   · 不因为“timer 新鲜”就推断“工作成功”（service Result / tag-dispatch run 是独立判据）。
//   · 不把 label/assignee 当去重键；不重复建第二条 issue；不自动删除别人的 issue。
//   · 不打印 token；gh 只出现在 argv 的子命令里，错误信息原样打印（不含 token）。
//
// ── unit 模板（--print-unit 原样输出；安装是用户动作）────────────────────────────
// 为什么模板在脚本头注释：仓库纪律是**不托管** .service/.timer 文件（真正的 unit 是用户资产）。
// 文件名：dsh-automation-health.service / dsh-automation-health.timer
// 要点：GH_BIN 指向项目专用包装；node 用绝对路径（nvm）；WorkingDirectory 指向常驻 main 的
//       ~/dsh-automation checkout；Restart=no（timer 驱动，重试交给 timer 而不是 Restart 退避）；
//       SuccessExitStatus=3（exit 3 = 已报警，不是 unit 失败）；日志名进 scripts/logrotate.dsh.conf。
// @@UNIT-SERVICE-BEGIN@@
// [Unit]
// Description=dsh 本机自动化 watchdog（每 5 分钟探测 timer/最近 run，异常时维护一条 issue）
// Documentation=file:///%h/dsh-automation/docs/2026-10-24-alerting-and-idempotency-patterns.md
// After=network-online.target
//
// [Service]
// Type=oneshot
// Restart=no
// SuccessExitStatus=3
// WorkingDirectory=%h/dsh-automation
// Environment=PATH=%h/.nvm/versions/node/v24.22.1/bin:/usr/local/bin:/usr/bin:/bin
// Environment=GH_BIN=%h/dsh-automation/scripts/gh
// Environment=NO_COLOR=1
// ExecStart=%h/dsh-automation/scripts/automation-runner.sh %h/.nvm/versions/node/v24.22.1/bin/node %h/dsh-automation/scripts/dsh-automation-health.mjs
// StandardOutput=append:%h/.dsh/logs/dsh-automation-health.log
// StandardError=append:%h/.dsh/logs/dsh-automation-health.log
// TimeoutStartSec=180
// @@UNIT-SERVICE-END@@
// @@UNIT-TIMER-BEGIN@@
// [Unit]
// Description=每 5 分钟跑一次 dsh 本机自动化 watchdog
//
// [Timer]
// OnCalendar=*:0/5
// Persistent=true
// AccuracySec=1min
// Unit=dsh-automation-health.service
//
// [Install]
// WantedBy=timers.target
// @@UNIT-TIMER-END@@
//
// 安装（**用户动作**；本仓库不改你的 systemd）：
//   node scripts/dsh-automation-health.mjs --print-unit            # 先看
//   node scripts/dsh-automation-health.mjs --install-unit --unit-dir ~/.config/systemd/user
//   systemctl --user daemon-reload && systemctl --user enable --now dsh-automation-health.timer
//   日志：~/.dsh/logs/dsh-automation-health.log（已加入 scripts/logrotate.dsh.conf）
//   状态：~/.dsh/state/automation-health.json（doctor 读 lastSuccessAt 作“watchdog 活着”的心跳）

import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SELF = fileURLToPath(import.meta.url)
const ROOT = dirname(dirname(SELF))
const IS_MAIN = (() => {
  try { return resolve(process.argv[1] ?? '') === SELF } catch { return false }
})()

// ── 常量（被 doctor 复用；改阈值 = 同时改云端判据，见 dsh-doctor 的 --heartbeat-check）──
export const INTERVAL_MS = 5 * 60 * 1000
export const UNIT_STALE_MS = 20 * 60 * 1000
export const DOCTOR_STALE_MS = 27 * 60 * 60 * 1000
export const TAG_DISPATCH_RUN_STALE_MS = 40 * 60 * 1000
export const SNAPSHOT_STALE_MS = 30 * 60 * 60 * 1000
/** canary 正文里 timers-* 字段的兼容截止日（之后缺失 = fail-loud，见 doctor --heartbeat-check）。 */
export const TIMERS_FIELD_GRACE_UNTIL = '2027-01-31T00:00:00Z'

export const DEFAULT_UNITS = Object.freeze([
  { unit: 'dsh-watch.timer', label: 'dsh-watch（10 分钟心跳）', thresholdMs: UNIT_STALE_MS, longRun: false },
  { unit: 'dsh-tagdispatch.timer', label: 'dsh-tagdispatch（10 分钟心跳）', thresholdMs: UNIT_STALE_MS, longRun: false },
  { unit: 'dsh-autopilot.timer', label: 'dsh-autopilot（10 分钟心跳 / 长任务）', thresholdMs: UNIT_STALE_MS, longRun: true },
  { unit: 'dsh-doctor.timer', label: 'dsh-doctor（每日 canary）', thresholdMs: DOCTOR_STALE_MS, longRun: false },
])

export const ISSUE_TITLE = '[automation-health] 本机自动化停摆（watchdog）'
export const ISSUE_TITLE_PREFIX = '[automation-health]'
export const MARKER_PREFIX = '<!-- dsh-automation-health:'
export const STATE_FILE_NAME = 'automation-health.json'
export const EXPECTED_UNITS_FILE_NAME = 'expected-units.json'
export const DISPLAY_UNIT_FOR_RUN = 'tag-dispatch.yml（最近一次 run）'

// ── 小工具 ──────────────────────────────────────────────────────────────────
const toIso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null)
export function parseIsoMs(raw) {
  if (raw == null) return null
  const t = Date.parse(String(raw))
  return Number.isNaN(t) ? null : t
}
export function fmtDur(ms) {
  const abs = Math.abs(Number(ms) || 0)
  if (abs < 60 * 1000) return Math.round(abs / 1000) + 's'
  if (abs < 3600 * 1000) return Math.round(abs / 60000) + 'min'
  if (abs < 86400 * 1000) return (abs / 3600000).toFixed(1) + 'h'
  return (abs / 86400000).toFixed(1) + 'd'
}
const firstLine = (v) => String(v ?? '').split('\n')[0].trim().slice(0, 240)

/** systemd 的 unit 名 → D-Bus 对象路径（非字母数字按字节转 _hex；dsh-watch.timer → dsh_2dwatch_2etimer）。 */
export function busctlUnitPath(unit) {
  let out = ''
  for (const ch of String(unit)) {
    const ok = (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '_'
    if (ok) out += ch
    else for (let i = 0; i < ch.length; i++) out += '_' + ch.charCodeAt(i).toString(16)
  }
  return '/org/freedesktop/systemd1/unit/' + out
}

/**
 * systemd 的 realtime 时间串 → epoch ms。
 * 审计实测：Node 的 Date.parse 把 CST 当 UTC-6（偏 14h）⇒ 先剥时区缩写，再用 GNU date -d 让系统时区解释；
 * 最后才退回本地时区解析。空 / 0 / n/a = 从未触发。
 */
export function parseSystemdTimestamp(raw, { dateBin = 'date', timeoutMs = 10000 } = {}) {
  const text = String(raw ?? '').trim()
  if (!text || text === '0' || text === 'n/a' || text === '-') return { ms: null, how: 'empty' }
  if (text.startsWith('@')) {
    const n = Number(text.slice(1))
    return Number.isFinite(n) && n > 0 ? { ms: Math.round(n * 1000), how: 'epoch' } : { ms: null, how: 'epoch-zero' }
  }
  const parts = text.split(' ')
  const last = parts[parts.length - 1] ?? ''
  const looksAbbrev = parts.length > 1 && last.length >= 2 && last.length <= 5 && last === last.toUpperCase()
  if (!looksAbbrev) {
    const direct = Date.parse(text)
    if (!Number.isNaN(direct)) return { ms: direct, how: 'parse' }
  }
  const clean = looksAbbrev ? parts.slice(0, -1).join(' ') : text
  try {
    const out = execFileSync(dateBin, ['-d', clean, '+%s'], { encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] })
    const n = Number(String(out).trim())
    if (Number.isFinite(n) && n > 0) return { ms: n * 1000, how: 'date-d' }
  } catch { /* 非 GNU date / 解析失败 ⇒ 走本地时区分量 */ }
  const local = Date.parse(clean)
  if (!Number.isNaN(local)) return { ms: local, how: 'local' }
  return { ms: null, how: 'unparsable' }
}

/** marker 解析（<!-- dsh-automation-health: state=alert digest=… bad=a:stale,b:inactive observed-at=… -->）。 */
export function parseMarker(body) {
  const text = String(body ?? '')
  const start = text.indexOf(MARKER_PREFIX)
  if (start < 0) return null
  const end = text.indexOf('-->', start)
  const inner = (end < 0 ? text.slice(start + MARKER_PREFIX.length) : text.slice(start + MARKER_PREFIX.length, end)).trim()
  const fields = {}
  for (const part of inner.split(' ')) {
    const i = part.indexOf('=')
    if (i > 0) fields[part.slice(0, i)] = part.slice(i + 1)
  }
  return {
    state: fields.state ?? null,
    digest: fields.digest ?? null,
    bad: fields.bad ? fields.bad.split(',').filter(Boolean) : [],
    observedAt: fields['observed-at'] ?? null,
  }
}

/** canary 正文里的 timers 快照（doctor 写、doctor --heartbeat-check 读）。 */
export function parseTimerSnapshot(body) {
  const lines = String(body ?? '').split('\n')
  const get = (key) => {
    const hit = lines.find((l) => l.startsWith(key + '='))
    return hit ? hit.slice(key.length + 1).trim() : null
  }
  const at = get('timers-at')
  const badRaw = get('timers-bad')
  const units = []
  for (const line of lines) {
    if (!line.startsWith('timers=')) continue
    const value = line.slice('timers='.length).trim()
    const i = value.indexOf(':')
    if (i > 0) units.push({ unit: value.slice(0, i), at: value.slice(i + 1) })
  }
  return {
    present: at !== null || badRaw !== null || units.length > 0,
    at,
    atMs: at ? parseIsoMs(at) : null,
    bad: badRaw === null ? null : badRaw.split(',').map((s) => s.trim()).filter(Boolean),
    units,
  }
}

export function thresholdForUnit(unit) {
  const hit = DEFAULT_UNITS.find((u) => u.unit === unit)
  return hit ? hit.thresholdMs : UNIT_STALE_MS
}

/**
 * 云端 AND 判据的**纯函数**部分（doctor --heartbeat-check 调用）：
 * 全部相对 timers-at 计算（不相对云端 now），只有“快照本身年龄”相对 now。
 * 返回 problems（非空 ⇒ 要报警）与 notes（兼容期的说明）。
 */
export function evaluateTimerSnapshot({ snapshot, nowMs, graceUntilMs = parseIsoMs(TIMERS_FIELD_GRACE_UNTIL) }) {
  const problems = []
  const notes = []
  if (!snapshot.present) {
    if (nowMs < graceUntilMs) {
      notes.push('canary 正文没有 timers-at/timers-bad（老版本 doctor 写的）—— 本次按旧逻辑只判 last-ok；兼容截止 ' + TIMERS_FIELD_GRACE_UNTIL + ' 之后将 fail-loud')
    } else {
      problems.push('canary 正文没有 timers-at/timers-bad，且已过兼容截止 ' + TIMERS_FIELD_GRACE_UNTIL + ' ⇒ 无法证明本机 timer 活着（fail-loud）')
    }
    return { problems, notes }
  }
  if (snapshot.atMs == null) {
    problems.push('timers-at 无法解析：' + JSON.stringify(snapshot.at))
  } else {
    const age = nowMs - snapshot.atMs
    if (age > SNAPSHOT_STALE_MS) problems.push('timers-at 距今 ' + fmtDur(age) + ' > ' + fmtDur(SNAPSHOT_STALE_MS) + '（快照本身陈旧：本机 doctor 没在跑）')
    if (age < -60 * 1000) problems.push('timers-at 在未来 ' + fmtDur(-age) + '（时钟可疑）')
  }
  if (snapshot.bad === null) {
    problems.push('timers-at 存在但 timers-bad 字段缺失（新版本 doctor 必须同时写两者）')
  } else if (snapshot.bad.length) {
    problems.push('timers-bad 非空：' + snapshot.bad.join(','))
  }
  for (const entry of snapshot.units) {
    const ms = parseIsoMs(entry.at)
    if (ms == null) { problems.push('timers=' + entry.unit + ' 的时间无法解析：' + JSON.stringify(entry.at)); continue }
    if (snapshot.atMs == null) continue
    const age = snapshot.atMs - ms
    const threshold = thresholdForUnit(entry.unit)
    if (age > threshold) problems.push('timers=' + entry.unit + ' 相对快照已 ' + fmtDur(age) + ' 陈旧（阈值 ' + fmtDur(threshold) + '）')
  }
  return { problems, notes }
}


// ── 判定（纯函数；负向对照靠它）─────────────────────────────────────────────
/**
 * 单个 unit 的判定。输入是**事实**（systemctl/busctl 的读数），输出是 fresh/bad + 人读理由。
 * 顺序刻意是：不存在 → mask → 调度状态 → service 是否存在 → 上次运行是否失败 → 新鲜度。
 * “新鲜度”永远不能推翻前面的“不健康”（否则 disabled/mask 会被 LastTrigger 的时间掩盖）。
 */
export function judgeUnit({ cfg, timer, service, probeError = null, nowMs, uptimeMs = null, previouslySeen = false, declared = false }) {
  const out = {
    unit: cfg.unit, label: cfg.label, thresholdMs: cfg.thresholdMs,
    fresh: true, status: 'fresh', reasons: [], detail: '',
    lastTriggerAt: null,
  }
  const bad = (status, reason, detail = '') => {
    out.fresh = false
    out.status = status
    out.reasons.push(reason)
    if (detail) out.detail = detail
    return out
  }
  if (probeError || !timer) return bad('probe-failed', '读不到该 unit 的状态：' + (probeError ?? 'systemctl 无输出'))
  if (timer.lastTriggerMs != null) out.lastTriggerAt = toIso(timer.lastTriggerMs)

  if (timer.loadState === 'not-found') {
    if (declared) return bad('missing', 'expected-units.json 声明应安装，但系统里 not-found')
    if (previouslySeen) return bad('missing', '此前观察到它在跑，现在 not-found（被删除？）')
    out.status = 'not-installed'
    out.detail = '未安装（是用户动作；未在 expected-units.json 声明 ⇒ 不报警）'
    return out
  }
  if (timer.loadState === 'masked' || timer.loadState === 'masked-runtime') return bad('masked', 'LoadState=' + timer.loadState + '（被 mask）')
  if (timer.loadState !== 'loaded') return bad('load-error', 'LoadState=' + timer.loadState)

  if (timer.activeState !== 'active' && timer.activeState !== 'activating') {
    return bad(timer.activeState === 'failed' ? 'failed' : 'inactive', 'timer ActiveState=' + timer.activeState + '（被 disable/stop：timer 不会再触发）')
  }
  if (!service || service.loadState === 'not-found') return bad('service-missing', 'timer 指向的 service not-found（' + (service?.serviceName ?? '?') + '）')

  const runFailed = service.result && service.result !== 'success'
  if (runFailed) {
    const exitInfo = service.execMainStatus != null && service.execMainStatus !== '' ? '，ExecMainStatus=' + service.execMainStatus : ''
    return bad('last-run-failed', '上一次运行失败：Result=' + service.result + exitInfo + '（timer 触发了但工作没成功）')
  }

  const svcActive = service.activeState === 'active' || service.activeState === 'activating'
  const activeEnterFresh = Number.isFinite(service.activeEnterMs) && nowMs - service.activeEnterMs <= cfg.thresholdMs
  if (cfg.longRun && (svcActive || activeEnterFresh)) {
    out.detail = '长任务：service ' + service.activeState + '（ActiveEnterTimestamp ' + (Number.isFinite(service.activeEnterMs) ? fmtDur(nowMs - service.activeEnterMs) + ' 前' : '未知') + '）⇒ 以“正在运行”为新鲜'
    if (svcActive && Number.isFinite(timer.lastTriggerMs) && nowMs - timer.lastTriggerMs > cfg.thresholdMs) {
      out.detail += '；上次触发 ' + fmtDur(nowMs - timer.lastTriggerMs) + ' 前'
    }
    return out
  }

  if (timer.lastTriggerMs == null) {
    const basis = Number.isFinite(timer.activeEnterMs) ? timer.activeEnterMs : (uptimeMs != null ? nowMs - uptimeMs : null)
    const grace = cfg.thresholdMs + INTERVAL_MS
    if (basis != null && nowMs - basis <= grace) {
      out.status = 'grace'
      out.detail = '从未触发，但 timer/系统启动于 ' + fmtDur(nowMs - basis) + ' 前（开机宽限 ' + fmtDur(grace) + '）'
      return out
    }
    return bad('never-triggered', '从未触发且已超过开机宽限（Persistent=true 也应补跑过）')
  }

  const age = nowMs - timer.lastTriggerMs
  if (age <= cfg.thresholdMs) {
    out.detail = '最近触发 ' + fmtDur(age) + ' 前（阈值 ' + fmtDur(cfg.thresholdMs) + '）'
    return out
  }
  // resume 宽限：realtime 触发时间早于“本次启动”的时刻 ⇒ 机器可能挂起/恢复过；给 2 个周期补跑。
  if (uptimeMs != null && timer.lastTriggerMs < nowMs - uptimeMs && age <= 2 * cfg.thresholdMs + INTERVAL_MS) {
    out.status = 'grace'
    out.detail = '挂起/恢复疑似（最近触发早于本次启动），仍在 2 周期宽限内：' + fmtDur(age) + ' 前'
    return out
  }
  return bad('stale', '最近触发 ' + fmtDur(age) + ' 前 > 阈值 ' + fmtDur(cfg.thresholdMs))
}

/** tag-dispatch 最近一次 run 的新鲜度（触发成功 != workflow 被派发）。 */
export function judgeTagDispatchRun({ createdAt, conclusion, error = null, nowMs }) {
  if (error) return { ok: false, status: 'probe-failed', reason: '读不到 tag-dispatch run 列表：' + error }
  if (!createdAt) return { ok: false, status: 'missing', reason: 'gh run list 没有返回任何 tag-dispatch run（dispatch 从没跑成？）' }
  const ms = parseIsoMs(createdAt)
  if (ms == null) return { ok: false, status: 'unparsable', reason: '最近一次 run 的 createdAt 无法解析：' + JSON.stringify(createdAt) }
  const age = nowMs - ms
  if (age > TAG_DISPATCH_RUN_STALE_MS) {
    return { ok: false, status: 'stale', reason: '最近一次 tag-dispatch run 在 ' + fmtDur(age) + ' 前 > 阈值 ' + fmtDur(TAG_DISPATCH_RUN_STALE_MS) + '（timer 触发了但 workflow 没跑）', ranAt: toIso(ms) }
  }
  return { ok: true, status: 'fresh', reason: '最近一次 run ' + fmtDur(age) + ' 前（conclusion=' + (conclusion || '空（运行中/未结束）') + '）', ranAt: toIso(ms) }
}

/** 汇总：units + 最近 run ⇒ bad 列表（issue 正文与退出码都只看它）。 */
export function assessAll({ unitFacts, nowMs, uptimeMs = null, previousUnits = {}, declaredUnits = [], tagDispatch }) {
  const units = unitFacts.map((f) => judgeUnit({
    cfg: f.cfg, timer: f.timer, service: f.service, probeError: f.error,
    nowMs, uptimeMs, previouslySeen: Boolean(previousUnits[f.cfg.unit]), declared: declaredUnits.includes(f.cfg.unit),
  }))
  const badUnits = units.filter((u) => !u.fresh)
  const bad = badUnits.map((u) => ({ unit: u.unit, status: u.status, reasons: u.reasons }))
  if (tagDispatch && !tagDispatch.ok) bad.push({ unit: DISPLAY_UNIT_FOR_RUN, status: tagDispatch.status, reasons: [tagDispatch.reason] })
  return { units, badUnits, bad }
}

// ── systemctl / busctl 探测 ──────────────────────────────────────────────────
function parseKeyValue(text) {
  const map = {}
  for (const line of String(text ?? '').split('\n')) {
    if (!line || line.startsWith('#')) continue
    const i = line.indexOf('=')
    if (i > 0) map[line.slice(0, i)] = line.slice(i + 1)
  }
  return map
}

function showProps(bin, unit, props, { timeoutMs }) {
  const args = ['--user', 'show', unit]
  for (const p of props) args.push('-p', p)
  try {
    const out = execFileSync(bin, args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
    return { ok: true, props: parseKeyValue(out) }
  } catch (e) {
    return { ok: false, error: firstLine(e?.stderr ?? e?.message ?? e) }
  }
}

function busctlTriggerMs(bin, unit, { timeoutMs }) {
  try {
    const out = execFileSync(bin, ['--user', 'get-property', 'org.freedesktop.systemd1', busctlUnitPath(unit), 'org.freedesktop.systemd1.Timer', 'LastTriggerUSec'], {
      encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'],
    })
    const text = String(out ?? '').trim()
    if (!text.startsWith('t ')) return null
    const us = Number(text.slice(2).trim())
    return Number.isFinite(us) && us > 0 ? Math.round(us / 1000) : null
  } catch { return null }
}

function readUptimeMs() {
  const env = process.env.DSH_HEALTH_UPTIME_SECONDS
  if (env != null && env !== '') {
    const n = Number(env)
    return Number.isFinite(n) && n >= 0 ? n * 1000 : null
  }
  try {
    const first = readFileSync('/proc/uptime', 'utf8').trim().split(' ')[0]
    const n = Number(first)
    return Number.isFinite(n) && n >= 0 ? n * 1000 : null
  } catch { return null }
}

export function probeSystemdUnits({ nowMs, units = DEFAULT_UNITS, systemctlBin = 'systemctl', busctlBin = 'busctl', dateBin = 'date', timeoutMs = 20000 }) {
  const facts = []
  let available = false
  for (const cfg of units) {
    const timerShow = showProps(systemctlBin, cfg.unit, ['Id', 'LoadState', 'ActiveState', 'Result', 'Unit', 'LastTriggerUSec', 'ActiveEnterTimestamp'], { timeoutMs })
    if (!timerShow.ok) {
      facts.push({ cfg, timer: null, service: null, error: timerShow.error })
      continue
    }
    available = true
    const p = timerShow.props
    const loadState = p.LoadState ?? ''
    let lastTriggerMs = null
    let triggerHow = 'none'
    if (loadState !== 'not-found') {
      // 先问 busctl（µs epoch，无时区歧义）；systemctl 的 pretty 串可能是空的（stub / 某些版本），
      // 所以不能拿“pretty 为空”推断“从未触发”。
      const viaBusctl = busctlTriggerMs(busctlBin, cfg.unit, { timeoutMs })
      if (viaBusctl != null) { lastTriggerMs = viaBusctl; triggerHow = 'busctl' }
      else if (p.LastTriggerUSec) {
        const parsed = parseSystemdTimestamp(p.LastTriggerUSec, { dateBin, timeoutMs })
        lastTriggerMs = parsed.ms
        triggerHow = parsed.how
      }
    }
    const timer = {
      loadState,
      activeState: p.ActiveState ?? '',
      result: p.Result ?? '',
      lastTriggerMs,
      triggerHow,
      activeEnterMs: parseSystemdTimestamp(p.ActiveEnterTimestamp, { dateBin, timeoutMs }).ms,
    }
    const serviceName = p.Unit || cfg.unit.replace('.timer', '.service')
    let service = { loadState: 'not-found', activeState: '', result: '', execMainStatus: null, activeEnterMs: null, serviceName }
    if (loadState !== 'not-found') {
      const svcShow = showProps(systemctlBin, serviceName, ['LoadState', 'ActiveState', 'Result', 'ExecMainStatus', 'ActiveEnterTimestamp'], { timeoutMs })
      if (svcShow.ok) {
        service = {
          serviceName,
          loadState: svcShow.props.LoadState ?? '',
          activeState: svcShow.props.ActiveState ?? '',
          result: svcShow.props.Result ?? '',
          execMainStatus: svcShow.props.ExecMainStatus ?? null,
          activeEnterMs: parseSystemdTimestamp(svcShow.props.ActiveEnterTimestamp, { dateBin, timeoutMs }).ms,
        }
      } else {
        service = { serviceName, loadState: 'probe-failed', activeState: '', result: '', execMainStatus: null, activeEnterMs: null, error: svcShow.error }
      }
    }
    facts.push({ cfg, timer, service, error: service.loadState === 'probe-failed' ? 'service 查询失败：' + service.error : null })
  }
  return { facts, available }
}

// ── gh 调用与 issue 生命周期 ────────────────────────────────────────────────
function ghRunner({ ghBin, timeoutMs, cwd = ROOT }) {
  return (args) => {
    try {
      const out = execFileSync(ghBin, args, { encoding: 'utf8', cwd, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
      return { ok: true, stdout: String(out ?? ''), stderr: '', status: 0 }
    } catch (e) {
      const stderr = e?.stderr != null ? String(e.stderr) : ''
      return { ok: false, stdout: e?.stdout != null ? String(e.stdout) : '', stderr, status: typeof e?.status === 'number' ? e.status : null, error: firstLine(stderr || e?.message || e) }
    }
  }
}

function resolveRepo(argRepo) {
  if (argRepo) return { repo: argRepo, source: '--repo' }
  const envRepo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY
  if (envRepo) return { repo: envRepo, source: 'GH_REPO/GITHUB_REPOSITORY' }
  try {
    const url = execFileSync('git', ['config', '--get', 'remote.origin.url'], { cwd: ROOT, encoding: 'utf8' }).trim()
    let rest = null
    if (url.includes('github.com:')) rest = url.split('github.com:')[1]
    else if (url.includes('github.com/')) rest = url.split('github.com/')[1]
    if (rest) {
      const clean = rest.endsWith('.git') ? rest.slice(0, -4) : rest
      const parts = clean.split('/')
      if (parts.length >= 2 && parts[0] && parts[1]) return { repo: parts[0] + '/' + parts[1], source: 'git remote origin' }
    }
  } catch { /* 非 git 树 / 无 origin */ }
  return { repo: 'karoc/dsh-desktop', source: '内置默认' }
}

function resolveGhBin(arg) {
  const raw = arg || process.env.GH_BIN || 'scripts/gh'
  if (isAbsolute(raw) || raw === 'gh') return raw
  return join(ROOT, raw)
}

function sha16(text) {
  return createHash('sha256').update(String(text)).digest('hex').slice(0, 16)
}

function readState(file) {
  if (!existsSync(file)) return { state: null, corrupt: false }
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    return { state: data && typeof data === 'object' ? data : null, corrupt: false }
  } catch (e) {
    return { state: null, corrupt: true, error: firstLine(e.message) }
  }
}

function writeStateAtomic(file, payload) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = file + '.tmp-' + process.pid
  writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n')
  renameSync(tmp, file)
}

function readExpectedUnits(stateDir, log) {
  const file = join(stateDir, EXPECTED_UNITS_FILE_NAME)
  if (!existsSync(file)) return []
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    const arr = Array.isArray(data) ? data : Array.isArray(data?.units) ? data.units : []
    return arr.map((v) => String(v)).filter(Boolean)
  } catch (e) {
    log('!! expected-units.json 不是合法 JSON（' + firstLine(e.message) + '）—— 本次忽略声明（不因此报警）')
    return []
  }
}

function findHealthIssue(issues) {
  const matches = (issues ?? []).filter((i) => String(i?.title ?? '').startsWith(ISSUE_TITLE_PREFIX) && parseMarker(i?.body))
  matches.sort((a, b) => Number(a.number) - Number(b.number))
  return { match: matches[0] ?? null, duplicates: matches.slice(1) }
}

// issueBody/recoveryBody 用模块级临时值（避免把长参数串到处传）；只在单进程内使用。
let OWNER = 'karoc'
let DIGEST = ''
let MARKER_BAD = ''
void ISSUE_TITLE

function issueBody({ observedAt, units, badUnits, tagDispatch, repo }) {
  const rows = units.map((u) => {
    const mark = u.fresh ? '✓' : '✗'
    const detail = u.reasons.length ? u.reasons.join('；') : (u.detail || '')
    return '| ' + u.unit + ' | ' + mark + ' ' + u.status + ' | ' + (u.lastTriggerAt ?? '—') + ' | ' + detail.split('|').join('/') + ' |'
  })
  const badLines = badUnits.length
    ? badUnits.map((b) => '- ' + b.unit + '：' + b.status + ' —— ' + b.reasons.join('；')).join('\n')
    : '- （无）'
  return '@' + OWNER + '（负责人；自动化告警：assignee + 正文提及双保险）\n'
    + '\n**本机自动化停摆/不健康** —— 由 scripts/dsh-automation-health.mjs（watchdog）检测。\n'
    + '云端 scripts/dsh-doctor.mjs --heartbeat-check 的 AND 判据会兜底本脚本自己死亡（最坏 ~1–2 天）。\n'
    + '\n- 观察时刻（UTC）：' + observedAt + '\n'
    + '- 周期：5 分钟；阈值：10 分钟 unit=20 分钟、doctor=27h、最近 tag-dispatch run=40 分钟\n'
    + '- 仓库：' + repo + '\n'
    + '\n| unit | 判定 | 最近触发（UTC） | 说明 |\n|---|---|---|---|\n' + rows.join('\n') + '\n'
    + '\n**异常项**：\n' + badLines + '\n'
    + '\n- 最近一次 tag-dispatch run：' + (tagDispatch?.ranAt ?? '—') + '（' + (tagDispatch?.reason ?? '未知') + '）\n'
    + '\n**怎么修**（按顺序）：\n'
    + '1. systemctl --user list-timers --all | grep dsh 看 NEXT / LAST；\n'
    + '2. systemctl --user status <unit> 看 ActiveState/Result，tail -50 ~/.dsh/logs/<对应日志>；\n'
    + '3. 被 disable/stop 的：systemctl --user daemon-reload && systemctl --user enable --now <unit>（**用户动作**）；\n'
    + '4. 上一次运行失败的：先修脚本/凭据，再等下一次 timer 轮次（Restart=no 是刻意配置）。\n'
    + '\n**恢复**：全部 unit 与最近 run 重新新鲜后，本脚本会评论一条并关闭本 issue；手工关闭后若仍异常会重开并注明。\n'
    + '\n<!-- dsh-automation-health: state=alert digest=' + DIGEST + ' bad=' + MARKER_BAD + ' observed-at=' + observedAt + ' -->\n'
}

function recoveryBody({ observedAt, units, repo }) {
  const rows = units.map((u) => '| ' + u.unit + ' | ' + (u.fresh ? '✓' : '✗') + ' ' + u.status + ' | ' + (u.lastTriggerAt ?? '—') + ' |')
  return '@' + OWNER + '（负责人；自动化恢复通知）\n'
    + '\n**已恢复**：全部被监视的 unit 与最近一次 tag-dispatch run 都重新新鲜（观察时刻 ' + observedAt + '）。\n'
    + '\n- 仓库：' + repo + '\n'
    + '\n| unit | 判定 | 最近触发（UTC） |\n|---|---|---|\n' + rows.join('\n') + '\n'
    + '\n<!-- dsh-automation-health: state=ok digest=' + DIGEST + ' bad= observed-at=' + observedAt + ' -->\n'
}


// ── 自测（纯函数；不碰 systemd / gh / 网络）──────────────────────────────────
function selfTest() {
  let pass = 0
  const fails = []
  const check = (name, cond, detail = '') => {
    if (cond) { pass += 1; console.log('  ok   ' + name) }
    else { fails.push(name + (detail ? '：' + detail : '')); console.log('  FAIL ' + name + (detail ? ' —— ' + detail : '')) }
  }
  const now = Date.parse('2026-12-01T11:00:00Z')
  const cfg = { unit: 'dsh-watch.timer', label: 'x', thresholdMs: UNIT_STALE_MS, longRun: false }
  const timerFresh = { loadState: 'loaded', activeState: 'active', result: 'success', lastTriggerMs: now - 2 * 60000, activeEnterMs: now - 3600000 }
  const serviceOk = { loadState: 'loaded', activeState: 'inactive', result: 'success', execMainStatus: '0', activeEnterMs: now - 10 * 60000 }
  const judge = ({ timer: t = {}, service: s = {}, ...rest } = {}) => judgeUnit({
    cfg, timer: { ...timerFresh, ...t }, service: { ...serviceOk, ...s }, nowMs: now, uptimeMs: 10 * 3600000, ...rest,
  })

  check('新鲜 ⇒ fresh', judge().fresh && judge().status === 'fresh')
  check('触发 40 分钟前 ⇒ stale', judge({ timer: { lastTriggerMs: now - 40 * 60000 } }).status === 'stale')
  check('inactive 的 timer ⇒ 报警（即使触发时间新鲜）', judge({ timer: { activeState: 'inactive' } }).status === 'inactive')
  check('masked ⇒ 报警', judge({ timer: { loadState: 'masked' } }).status === 'masked')
  check('service 上次运行失败 ⇒ 报警', judge({ service: { result: 'exit-code', execMainStatus: '1' } }).status === 'last-run-failed')
  const autoCfg = { unit: 'dsh-autopilot.timer', label: 'a', thresholdMs: UNIT_STALE_MS, longRun: true }
  const auto = judgeUnit({ cfg: autoCfg, timer: { ...timerFresh, lastTriggerMs: now - 35 * 60000 }, service: { ...serviceOk, activeState: 'activating', activeEnterMs: now - 5 * 60000 }, nowMs: now, uptimeMs: 10 * 3600000 })
  check('autopilot 长任务 active ⇒ fresh（不因 35 分钟前的触发误报）', auto.fresh)
  const autoIdle = judgeUnit({ cfg: autoCfg, timer: { ...timerFresh, lastTriggerMs: now - 35 * 60000 }, service: { ...serviceOk, activeState: 'inactive', activeEnterMs: now - 35 * 60000 }, nowMs: now, uptimeMs: 10 * 3600000 })
  check('autopilot 长任务已结束且触发陈旧 ⇒ stale（豁免只对“正在运行”）', autoIdle.status === 'stale')
  const notInstalled = judge({ timer: { loadState: 'not-found', activeState: 'inactive', lastTriggerMs: null } })
  check('not-found 且未声明/从未见过 ⇒ not-installed（不报警）', notInstalled.fresh && notInstalled.status === 'not-installed')
  const declared = judge({ timer: { loadState: 'not-found', activeState: 'inactive', lastTriggerMs: null }, declared: true })
  check('not-found 但 expected-units.json 声明应装 ⇒ missing', declared.status === 'missing')
  const seen = judge({ timer: { loadState: 'not-found', activeState: 'inactive', lastTriggerMs: null }, previouslySeen: true })
  check('not-found 但此前见过 ⇒ missing（被删除）', seen.status === 'missing')
  const never = judgeUnit({ cfg, timer: { ...timerFresh, lastTriggerMs: null, activeEnterMs: now - 2 * 60000 }, service: serviceOk, nowMs: now, uptimeMs: 2 * 60000 })
  check('从未触发 + 刚启动 ⇒ grace', never.fresh && never.status === 'grace')
  const neverOld = judgeUnit({ cfg, timer: { ...timerFresh, lastTriggerMs: null, activeEnterMs: now - 3 * 3600000 }, service: serviceOk, nowMs: now, uptimeMs: 3 * 3600000 })
  check('从未触发 + 已过宽限 ⇒ never-triggered', neverOld.status === 'never-triggered')
  const resumed = judgeUnit({ cfg, timer: { ...timerFresh, lastTriggerMs: now - 25 * 60000 }, service: serviceOk, nowMs: now, uptimeMs: 5 * 60000 })
  check('挂起/恢复 2 周期内 ⇒ grace（不立即误报）', resumed.fresh && resumed.status === 'grace')
  const resumedLate = judgeUnit({ cfg, timer: { ...timerFresh, lastTriggerMs: now - 3 * 3600000 }, service: serviceOk, nowMs: now, uptimeMs: 5 * 60000 })
  check('挂起/恢复超过 2 周期 ⇒ stale（如实报警）', resumedLate.status === 'stale')

  const p1 = parseSystemdTimestamp('@1796122206')
  check('epoch 形式可解析', p1.ms === 1796122206000 && p1.how === 'epoch')
  const p2 = parseSystemdTimestamp('2026-12-01T10:50:06Z')
  check('ISO-Z 形式可解析', p2.ms === Date.parse('2026-12-01T10:50:06Z'))
  const p3 = parseSystemdTimestamp('')
  check('空串 = 从未触发', p3.ms === null && p3.how === 'empty')
  check('unit 名 → D-Bus 路径转义', busctlUnitPath('dsh-watch.timer') === '/org/freedesktop/systemd1/unit/dsh_2dwatch_2etimer', busctlUnitPath('dsh-watch.timer'))

  check('tag-dispatch run 新鲜 ⇒ ok', judgeTagDispatchRun({ createdAt: new Date(now - 5 * 60000).toISOString(), conclusion: 'success', nowMs: now }).ok)
  check('tag-dispatch run 陈旧 ⇒ 报警', judgeTagDispatchRun({ createdAt: new Date(now - 2 * 3600000).toISOString(), conclusion: 'success', nowMs: now }).status === 'stale')
  check('tag-dispatch 没有 run ⇒ 报警', judgeTagDispatchRun({ createdAt: null, nowMs: now }).status === 'missing')

  const marker = parseMarker('x\n<!-- dsh-automation-health: state=alert digest=abc bad=a:stale,b:inactive observed-at=2026-12-01T11:00:00.000Z -->\n')
  check('marker 可解析', Boolean(marker) && marker.state === 'alert' && marker.digest === 'abc' && marker.bad.length === 2)
  const snapBad = parseTimerSnapshot('x\ntimers-at=2026-12-01T11:00:00.000Z\ntimers-bad=dsh-watch.timer\ntimers=dsh-watch.timer:2026-12-01T10:50:00.000Z\n')
  check('timers-bad 非空 ⇒ problems', evaluateTimerSnapshot({ snapshot: snapBad, nowMs: now }).problems.some((p) => p.includes('timers-bad')))
  const snapOk = parseTimerSnapshot('timers-at=2026-12-01T11:00:00.000Z\ntimers-bad=\ntimers=dsh-watch.timer:2026-12-01T10:55:00.000Z\n')
  const evalOk = evaluateTimerSnapshot({ snapshot: snapOk, nowMs: now })
  check('全部新鲜 ⇒ 无 problems', evalOk.problems.length === 0, evalOk.problems.join('；'))
  const evalOld = evaluateTimerSnapshot({ snapshot: parseTimerSnapshot('timers-at=2026-11-29T00:00:00.000Z\ntimers-bad=\n'), nowMs: now })
  check('timers-at >30h ⇒ problems', evalOld.problems.some((p) => p.includes('timers-at')))
  const evalUnitOld = evaluateTimerSnapshot({ snapshot: parseTimerSnapshot('timers-at=2026-12-01T11:00:00.000Z\ntimers-bad=\ntimers=dsh-watch.timer:2026-12-01T09:00:00.000Z\n'), nowMs: now })
  check('timers=<unit> 相对快照陈旧 ⇒ problems（即使 timers-bad 为空）', evalUnitOld.problems.some((p) => p.includes('timers=dsh-watch.timer')))
  const evalMissing = evaluateTimerSnapshot({ snapshot: parseTimerSnapshot('last-ok=2026-12-01T10:00:00.000Z\n'), nowMs: now })
  check('字段缺失 + 兼容期内 ⇒ 只有 note 不报警', evalMissing.problems.length === 0 && evalMissing.notes.length === 1)
  const evalMissingLate = evaluateTimerSnapshot({ snapshot: parseTimerSnapshot('last-ok=2026-12-01T10:00:00.000Z\n'), nowMs: Date.parse('2027-03-01T00:00:00Z') })
  check('字段缺失 + 已过兼容截止 ⇒ problems（fail-loud）', evalMissingLate.problems.length > 0)

  const total = pass + fails.length
  console.log('\n自测结果：' + pass + '/' + total + ' 通过，' + fails.length + ' 失败')
  if (fails.length) { for (const f of fails) console.error('  - ' + f); return 1 }
  return 0
}

// ── unit 模板打印 / 安装（只写文件 + 打印，不执行 systemctl）──────────────────
function unitBlock(marker) {
  const lines = readFileSync(SELF, 'utf8').split('\n')
  const begin = lines.findIndex((l) => l.includes('@@' + marker + '-BEGIN@@'))
  if (begin < 0) return null
  const out = []
  for (let i = begin + 1; i < lines.length; i++) {
    if (lines[i].includes('@@' + marker + '-END@@')) break
    out.push(lines[i].replace(/^\/\/ ?/, ''))
  }
  return out.join('\n') + '\n'
}

function printUnit() {
  const service = unitBlock('UNIT-SERVICE')
  const timer = unitBlock('UNIT-TIMER')
  if (!service || !timer) {
    console.error('内部错误：头注释里的 unit 模板标记缺失（@@UNIT-SERVICE-BEGIN@@ / @@UNIT-TIMER-BEGIN@@）')
    return 1
  }
  process.stdout.write('# ~/.config/systemd/user/dsh-automation-health.service\n' + service + '\n# ~/.config/systemd/user/dsh-automation-health.timer\n' + timer)
  return 0
}

function installUnit(unitDir) {
  if (!unitDir) {
    console.error('--install-unit 需要 --unit-dir <dir>（例如 ~/.config/systemd/user）；不带 dir 时请用 --print-unit')
    return 2
  }
  const dir = isAbsolute(unitDir) ? unitDir : resolve(unitDir)
  const service = unitBlock('UNIT-SERVICE')
  const timer = unitBlock('UNIT-TIMER')
  if (!service || !timer) {
    console.error('内部错误：头注释里的 unit 模板标记缺失')
    return 1
  }
  mkdirSync(dir, { recursive: true })
  const servicePath = join(dir, 'dsh-automation-health.service')
  const timerPath = join(dir, 'dsh-automation-health.timer')
  writeFileSync(servicePath, service)
  writeFileSync(timerPath, timer)
  console.log('已写入（**未执行任何 systemctl**）：')
  console.log('  ' + servicePath)
  console.log('  ' + timerPath)
  console.log('\n启用（复制执行；这是用户动作）：')
  console.log('  systemctl --user daemon-reload && systemctl --user enable --now dsh-automation-health.timer')
  console.log('\n日志：~/.dsh/logs/dsh-automation-health.log（已加入 scripts/logrotate.dsh.conf）')
  return 0
}

// ── CLI ─────────────────────────────────────────────────────────────────────
const FLAGS = new Set(['--dry-run', '--self-test', '--print-unit', '--install-unit', '--help', '-h'])
const VALUED = new Set(['--json', '--state-dir', '--now', '--repo', '--assignee', '--pause-file', '--systemctl-bin', '--busctl-bin', '--date-bin', '--gh-bin', '--timeout', '--unit-dir'])

function parseArgs(argv) {
  const out = { dryRun: false, selfTest: false, printUnit: false, installUnit: false, help: false, values: {} }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('-')) return { error: '不认识的参数：' + arg + '（只接受 flag 或 --key value）' }
    if (FLAGS.has(arg)) {
      if (arg === '--dry-run') out.dryRun = true
      else if (arg === '--self-test') out.selfTest = true
      else if (arg === '--print-unit') out.printUnit = true
      else if (arg === '--install-unit') out.installUnit = true
      else out.help = true
      continue
    }
    if (!VALUED.has(arg)) return { error: '未知参数：' + arg }
    const value = argv[i + 1]
    if (value == null || value.startsWith('--')) return { error: arg + ' 需要一个值' }
    out.values[arg] = value
    i += 1
  }
  return out
}

function makeLog(jsonOut) {
  return (msg = '') => {
    if (jsonOut === '-') process.stderr.write(String(msg) + '\n')
    else process.stdout.write(String(msg) + '\n')
  }
}

function emitJson(out, payload, log) {
  const text = JSON.stringify(payload, null, 2) + '\n'
  if (out === '-') process.stdout.write(text)
  else if (out) {
    try { mkdirSync(dirname(resolve(out)), { recursive: true }); writeFileSync(out, text); log('JSON 已写：' + out) }
    catch (e) { log('!! JSON 写失败（' + firstLine(e.message) + '）—— 输出不受影响') }
  }
}

const STATUS_TEXT = {
  fresh: '新鲜', grace: '宽限', stale: '停摆', inactive: 'timer 未调度（disable/stop）', failed: 'timer failed',
  masked: '被 mask', 'not-installed': '未安装（不报警）', missing: '应装却缺失/被删除', 'service-missing': 'service 缺失',
  'last-run-failed': '上一次运行失败', 'never-triggered': '从未触发', 'load-error': 'LoadState 异常',
  'probe-failed': '探测失败', unparsable: '时间无法解析',
}

function renderFinding(unit) {
  const mark = unit.fresh ? (unit.status === 'fresh' ? '✓' : '·') : '✗'
  const text = unit.reasons.length ? unit.reasons.join('；') : (unit.detail || STATUS_TEXT[unit.status] || unit.status)
  return '  ' + mark + ' ' + unit.unit + ' —— ' + text
}

function mkdtempSafe() {
  const base = join(process.env.TMPDIR || '/tmp', 'dsh-health-' + process.pid + '-' + Math.random().toString(36).slice(2, 8))
  mkdirSync(base, { recursive: true })
  return base
}

function ensurePriorityLabel(runGH) {
  return runGH(['label', 'create', 'priority:high', '--description', '高优先级：自动化告警（dsh 升级 / SLA 未达标 / 心跳缺失 / 本机停摆）', '--color', 'b60205', '--force']).ok
}

function writeIssueBody(runGH, number, body) {
  const dir = mkdtempSafe()
  const file = join(dir, 'body.md')
  writeFileSync(file, body)
  const r = runGH(['issue', 'edit', String(number), '--body-file', file])
  return r.ok ? { ok: true } : { ok: false, error: r.error }
}

function parseIssueNumber(stdout) {
  const part = String(stdout ?? '').split('/issues/')[1]
  if (!part) return null
  const n = Number(part.trim().split(' ')[0].split('\n')[0])
  return Number.isFinite(n) && n > 0 ? n : null
}

function createIssue(runGH, body, log) {
  const dir = mkdtempSafe()
  const file = join(dir, 'body.md')
  writeFileSync(file, body)
  const labelOk = ensurePriorityLabel(runGH)
  const args = ['issue', 'create', '--title', ISSUE_TITLE, '--body-file', file, '--assignee', OWNER]
  if (labelOk) args.push('--label', 'priority:high')
  let r = runGH(args)
  if (!r.ok && labelOk) {
    log('!! 带 label 建单失败（' + r.error + '）—— 去掉 label 重试一次（label 不是去重键）')
    r = runGH(['issue', 'create', '--title', ISSUE_TITLE, '--body-file', file, '--assignee', OWNER])
  }
  if (!r.ok) return { ok: false, error: r.error }
  const number = parseIssueNumber(r.stdout)
  return number ? { ok: true, number } : { ok: false, error: '创建成功但没解析出 issue 号：' + firstLine(r.stdout) }
}

function verifyIssue(runGH, number, want) {
  const r = runGH(['issue', 'view', String(number), '--json', 'number,title,body,state,assignees,labels'])
  if (!r.ok) return { ok: false, error: '读不回来：' + r.error }
  let data = null
  try { data = JSON.parse(r.stdout) } catch (e) { return { ok: false, error: '返回的不是 JSON：' + firstLine(e.message) } }
  if (want.state && String(data.state).toUpperCase() !== want.state) return { ok: false, error: 'state 期望 ' + want.state + '，实际 ' + data.state }
  const marker = parseMarker(data.body)
  if (want.markerState && (!marker || marker.state !== want.markerState)) return { ok: false, error: '正文 marker 期望 state=' + want.markerState + '，实际 ' + (marker?.state ?? '缺失') }
  if (want.digest && (!marker || marker.digest !== want.digest)) return { ok: false, error: '正文 marker digest 期望 ' + want.digest + '，实际 ' + (marker?.digest ?? '缺失') }
  const missing = []
  const assignees = (data.assignees ?? []).map((a) => (typeof a === 'string' ? a : a?.login)).filter(Boolean)
  if (OWNER && !assignees.includes(OWNER)) missing.push('assignee:' + OWNER)
  const labels = (data.labels ?? []).map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean)
  if (!labels.includes('priority:high')) missing.push('label:priority:high')
  let how = 'title+marker+state 已复核'
  if (missing.length) {
    // label/assignee 不是去重键：补一次幂等修复，仍失败只告警（不因此判红、不重复建单）。
    const fix = runGH(['issue', 'edit', String(number), '--add-label', 'priority:high', '--add-assignee', OWNER])
    how += '；label/assignee 缺失（' + missing.join('、') + '）' + (fix.ok ? '，已尝试补齐（未复核）' : '，补齐失败：' + fix.error)
  }
  return { ok: true, how }
}

function main(argv) {
  const parsed = parseArgs(argv)
  if (parsed.error) {
    console.error(parsed.error + '\n用 --help 看用法（退出码 2 = 用法错误，不写任何东西）')
    return 2
  }
  const v = parsed.values
  if (parsed.help) {
    console.log(readFileSync(SELF, 'utf8').split('\n').slice(0, 122).join('\n'))
    return 0
  }
  if (parsed.selfTest) return selfTest()
  if (parsed.printUnit) return printUnit()
  if (parsed.installUnit) return installUnit(v['--unit-dir'] ?? null)

  const out = v['--json'] ?? null
  const log = makeLog(out)
  const nowArg = v['--now']
  const now = nowArg ? new Date(nowArg) : new Date()
  if (Number.isNaN(now.getTime())) { console.error('--now 不是合法时间：' + nowArg); return 2 }
  const nowMs = now.getTime()
  const nowIso = now.toISOString()
  const timeoutMs = Number(v['--timeout'] ?? '60') * 1000
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) { console.error('--timeout 必须是正数（秒）'); return 2 }

  const stateDir = v['--state-dir'] || process.env.DSH_STATE_DIR || join(homedir(), '.dsh/state')
  const stateFile = join(stateDir, STATE_FILE_NAME)
  const lockFile = join(stateDir, 'locks', 'dsh-automation-health.lock')
  const pauseFile = v['--pause-file'] || process.env.DSH_PAUSE_FILE || join(homedir(), '.dsh/PAUSE')
  const paused = existsSync(pauseFile)
  const dry = parsed.dryRun
  const underLock = process.env.DSH_HEALTH_LOCK_HELD === '1'
  const systemctlBin = v['--systemctl-bin'] || process.env.SYSTEMCTL_BIN || 'systemctl'
  const busctlBin = v['--busctl-bin'] || process.env.BUSCTL_BIN || 'busctl'
  const dateBin = v['--date-bin'] || process.env.DATE_BIN || 'date'
  const ghBin = resolveGhBin(v['--gh-bin'])
  const repoInfo = resolveRepo(v['--repo'])
  const REPO = repoInfo.repo
  OWNER = String(v['--assignee'] || process.env.DSH_ISSUE_ASSIGNEE || REPO.split('/')[0]).trim().replace(/^@/, '')
  const runGH = ghRunner({ ghBin, timeoutMs })

  // 单写者：与 dsh-watch 相同的 re-exec flock（进程退出自动释放；dry-run/PAUSE 不加锁）。
  if (!dry && !paused && !underLock) {
    try { mkdirSync(dirname(lockFile), { recursive: true }) } catch (e) { log('!! 无法创建锁目录 ' + dirname(lockFile) + '：' + firstLine(e.message) + ' —— 放弃本机互斥继续') }
    const r = spawnSync('flock', ['-n', '-E', '75', lockFile, process.execPath, SELF, ...argv], { stdio: 'inherit', env: { ...process.env, DSH_HEALTH_LOCK_HELD: '1' } })
    if (r.error?.code === 'ENOENT') {
      log('!! 找不到 flock（util-linux）：无法保证本机单写者 ⇒ 继续执行（写操作仍是收敛式的：标题前缀 + marker + 写后复核）')
    } else if (r.status === 75) {
      log('已跳过本轮（skipped by lock）：另一个 dsh-automation-health 实例持有 ' + lockFile)
      return 0
    } else if (typeof r.status !== 'number') {
      log('!! flock 执行失败（' + (r.error?.message ?? '未知原因') + '）—— 本轮放弃（不带着未知的互斥状态去写）')
      return 1
    } else {
      return r.status
    }
  }

  log('dsh-automation-health —— 本机自动化 watchdog（探测只读；仅异常时维护一条 issue）')
  log('  观察时刻：' + nowIso + '；周期 ' + fmtDur(INTERVAL_MS) + '；状态文件：' + stateFile)
  log('  仓库：' + REPO + '（来源：' + repoInfo.source + '）；gh：' + ghBin)
  if (dry) log('  模式：--dry-run（只读；不写 issue、不写状态文件）')
  if (paused) log('  PAUSE：' + pauseFile + ' 存在 —— 零 GitHub 写（只探测 + 打印会做什么）')

  const prevRead = readState(stateFile)
  const prev = prevRead.state ?? {}
  if (prevRead.corrupt) log('!! 状态文件损坏（' + prevRead.error + '）—— 忽略旧内容、重建（fail-open）')
  const declaredUnits = readExpectedUnits(stateDir, log)
  const uptimeMs = readUptimeMs()

  // ① timer 探测
  const probe = probeSystemdUnits({ nowMs, units: DEFAULT_UNITS, systemctlBin, busctlBin, dateBin, timeoutMs })
  if (!probe.available) {
    const message = 'systemctl 不可用（' + systemctlBin + '）：无法探测任何 timer'
    log('✗ ' + message)
    if (!dry) {
      try { writeStateAtomic(stateFile, { ...prev, observedAt: nowIso, lastError: message }) } catch { /* 状态写失败不覆盖主判定 */ }
    }
    emitJson(out, { mode: 'automation-health', at: nowIso, verdict: 'self-error', error: message, exitCode: 1 }, log)
    return 1
  }

  // ② tag-dispatch 最近 run 新鲜度（gh 只读）
  let tagDispatch = null
  let selfError = null
  {
    const r = runGH(['run', 'list', '--workflow', 'tag-dispatch.yml', '--limit', '1', '--json', 'createdAt,conclusion', '--repo', REPO])
    if (!r.ok) {
      selfError = '读 tag-dispatch run 列表失败：' + r.error
      tagDispatch = { ok: false, status: 'probe-failed', reason: selfError, ranAt: null, conclusion: null }
    } else {
      let runs = []
      try { runs = JSON.parse(r.stdout) } catch (e) { selfError = 'gh run list 返回的不是 JSON：' + firstLine(e.message) }
      if (!Array.isArray(runs)) runs = []
      const latest = runs[0] ?? null
      tagDispatch = { ...judgeTagDispatchRun({ createdAt: latest?.createdAt ?? null, conclusion: latest?.conclusion ?? null, nowMs }), conclusion: latest?.conclusion ?? null }
    }
  }

  // ③ 汇总判定
  const assessment = assessAll({ unitFacts: probe.facts, nowMs, uptimeMs, previousUnits: prev.units ?? {}, declaredUnits, tagDispatch })
  const { units, badUnits, bad } = assessment
  DIGEST = sha16(bad.map((b) => b.unit + ':' + b.status).sort().join('|'))
  MARKER_BAD = bad.map((b) => b.unit + ':' + b.status).join(',')
  log('')
  for (const u of units) log(renderFinding(u))
  log('  最近一次 tag-dispatch run —— ' + tagDispatch.reason)

  // ④ issue 生命周期（先读，再决定；读失败 = 自身故障，不盲目建单）
  let issue = null
  let duplicates = []
  if (!selfError) {
    const listing = runGH(['issue', 'list', '--state', 'all', '--limit', '200', '--json', 'number,title,body,state,createdAt,assignees,labels'])
    if (!listing.ok) {
      selfError = '读 issue 列表失败：' + listing.error
    } else {
      try {
        const issues = JSON.parse(listing.stdout)
        const found = findHealthIssue(issues)
        issue = found.match
        duplicates = found.duplicates
      } catch (e) {
        selfError = 'issue 列表不是 JSON：' + firstLine(e.message)
      }
    }
  }

  let exitCode = 0
  let action = 'none'
  let issueNumber = issue?.number ?? null
  let verified = 'n/a'
  const alertRequested = bad.length > 0

  if (selfError) {
    exitCode = 1
    log('\n✗ 自身故障：' + selfError + '（不写 issue、不更新 lastSuccessAt；doctor 会在 30 分钟后按 lastSuccessAt 报警）')
  } else if (paused) {
    action = 'paused'
    verified = 'skipped-pause'
    log('\nPAUSE 生效：本轮零 GitHub 写。' + (alertRequested ? '**会报警**（' + bad.map((b) => b.unit).join('、') + '），恢复后请人工处理。' : '当前健康。'))
  } else if (!alertRequested) {
    // 恢复：只在「所有 unit + 最近 run 都新鲜」时关闭；已有 open issue 才需要写。
    if (issue && String(issue.state).toUpperCase() === 'OPEN') {
      const marker = parseMarker(issue.body)
      if (dry) { action = 'would-close'; log('\n[dry-run] 会：编辑正文为 state=ok、' + (marker?.state === 'alert' ? '发一条恢复评论、' : '') + '关闭 #' + issue.number) }
      else {
        const body = recoveryBody({ observedAt: nowIso, units, repo: REPO })
        const edit = writeIssueBody(runGH, issue.number, body)
        if (!edit.ok) { selfError = '恢复时改正文失败：' + edit.error; exitCode = 1 }
        else {
          if (marker?.state === 'alert') {
            const c = runGH(['issue', 'comment', String(issue.number), '--body', '@' + OWNER + ' 已恢复：全部 unit 与最近一次 tag-dispatch run 重新新鲜（观察时刻 ' + nowIso + '）。关闭本单。'])
            if (!c.ok) log('!! 恢复评论写入失败（继续关闭；不影响判定）：' + c.error)
          }
          const close = runGH(['issue', 'close', String(issue.number), '--reason', 'completed'])
          if (!close.ok) { selfError = '恢复时关闭 issue 失败：' + close.error; exitCode = 1 }
          else {
            const check = verifyIssue(runGH, issue.number, { state: 'CLOSED', markerState: 'ok' })
            if (!check.ok) { selfError = '关闭后复核失败：' + check.error; exitCode = 1 } else { verified = check.how; action = 'closed' }
          }
        }
      }
    } else {
      action = 'silent'
      log('\n结论：静默 —— 全部 unit 与最近一次 tag-dispatch run 都新鲜，不写 issue。')
    }
  } else {
    // 异常：新建 / 重开 / 静默 edit（只在发现/恢复各一条评论）
    const body = issueBody({ observedAt: nowIso, units, badUnits, tagDispatch, repo: REPO })
    if (!issue) {
      if (dry) { action = 'would-create'; log('\n[dry-run] 会新建 issue：' + ISSUE_TITLE + '（bad=' + MARKER_BAD + '）') }
      else {
        const created = createIssue(runGH, body, log)
        if (!created.ok) { selfError = '建 issue 失败：' + created.error; exitCode = 1 }
        else {
          issueNumber = created.number
          const check = verifyIssue(runGH, issueNumber, { state: 'OPEN', markerState: 'alert', digest: DIGEST })
          if (!check.ok) { selfError = '建 issue 后复核失败：' + check.error; exitCode = 1 } else { verified = check.how; action = 'created' }
        }
      }
    } else if (String(issue.state).toUpperCase() !== 'OPEN') {
      if (dry) { action = 'would-reopen'; log('\n[dry-run] 会重开 #' + issue.number + ' + 一条“再次发现”评论') }
      else {
        const re = runGH(['issue', 'reopen', String(issue.number)])
        if (!re.ok) { selfError = '重开 issue 失败：' + re.error; exitCode = 1 }
        else {
          writeIssueBody(runGH, issue.number, body)
          const c = runGH(['issue', 'comment', String(issue.number), '--body', '@' + OWNER + ' 本单此前被手工关闭，但看门狗仍然看到异常（' + MARKER_BAD + '，观察时刻 ' + nowIso + '）⇒ 已重开。'])
          if (!c.ok) log('!! 重开后的说明评论失败（issue 已重开）：' + c.error)
          const check = verifyIssue(runGH, issue.number, { state: 'OPEN', markerState: 'alert', digest: DIGEST })
          if (!check.ok) { selfError = '重开后复核失败：' + check.error; exitCode = 1 } else { verified = check.how; action = 'reopened' }
        }
      }
    } else {
      const marker = parseMarker(issue.body)
      if (dry) { action = 'would-edit'; log('\n[dry-run] 会静默更新 #' + issue.number + (marker?.state === 'alert' ? '（不评论）' : ' + 一条“再次发现”评论')) }
      else {
        const edit = writeIssueBody(runGH, issue.number, body)
        if (!edit.ok) { selfError = '更新 issue 正文失败：' + edit.error; exitCode = 1 }
        else {
          if (marker?.state !== 'alert') {
            const c = runGH(['issue', 'comment', String(issue.number), '--body', '@' + OWNER + ' 再次发现异常：' + MARKER_BAD + '（观察时刻 ' + nowIso + '）。后续静默更新正文，不再逐轮评论。'])
            if (!c.ok) log('!! “再次发现”评论失败（正文已更新）：' + c.error)
          }
          const check = verifyIssue(runGH, issue.number, { state: 'OPEN', markerState: 'alert', digest: DIGEST })
          if (!check.ok) { selfError = '更新后复核失败：' + check.error; exitCode = 1 } else { verified = check.how; action = 'updated' }
        }
      }
    }
  }

  if (alertRequested && !selfError) {
    if (action === 'created' || action === 'updated' || action === 'reopened') {
      exitCode = 3
      log('\n结论：**已报警** —— ' + bad.length + ' 项异常（issue #' + issueNumber + '，' + action + '，复核=' + verified + '）')
      log('  异常：' + bad.map((b) => b.unit + '(' + b.status + ')').join('、'))
    } else if (dry || paused) {
      log('\n结论：' + (paused ? 'PAUSE（未写）' : 'dry-run（未写）') + ' —— 有 ' + bad.length + ' 项异常会被报警：' + bad.map((b) => b.unit).join('、'))
    }
  }
  if (duplicates.length) log('  ⚠️ 另有 ' + duplicates.length + ' 条同前缀 issue 未被使用（#' + duplicates.map((d) => d.number).join('、#') + '）—— 需人工关闭（本脚本不删/不关别人的单）')

  // ⑤ 状态文件（最后写；成功/报警都算“watchdog 活着”，自身故障不推进 lastSuccessAt）
  const runOk = !selfError
  const unitState = {}
  for (const u of units) {
    unitState[u.unit] = { lastTriggerAt: u.lastTriggerAt ?? null, status: u.status, thresholdMs: u.thresholdMs, checkedAt: nowIso }
  }
  const nextState = {
    ...prev,
    observedAt: nowIso,
    lastSuccessAt: runOk ? nowIso : (prev.lastSuccessAt ?? null),
    lastError: runOk ? null : selfError,
    units: { ...(prev.units ?? {}), ...unitState },
    tagDispatch: { ranAt: tagDispatch.ranAt ?? null, conclusion: tagDispatch.conclusion ?? null, ok: Boolean(tagDispatch.ok) },
    issue: issueNumber ? { number: issueNumber, phase: alertRequested ? 'alert' : 'ok', action } : (prev.issue ?? null),
  }
  if (!dry) {
    try { writeStateAtomic(stateFile, nextState) }
    catch (e) { log('!! 写状态文件失败（' + firstLine(e.message) + '）—— 判定不受影响，但 doctor 的 lastSuccessAt 心跳会陈旧') }
  }

  emitJson(out, {
    mode: 'automation-health',
    at: nowIso,
    dryRun: dry,
    paused,
    repo: REPO,
    gh: ghBin,
    stateFile,
    units: units.map((u) => ({ unit: u.unit, status: u.status, fresh: u.fresh, lastTriggerAt: u.lastTriggerAt, thresholdMs: u.thresholdMs, reasons: u.reasons, detail: u.detail })),
    tagDispatch,
    bad,
    issue: issueNumber ? { number: issueNumber, action, verified } : null,
    duplicates: duplicates.map((d) => d.number),
    lastSuccessAt: nextState.lastSuccessAt,
    error: selfError,
    exitCode,
  }, log)

  return exitCode
}

if (IS_MAIN) process.exit(main(process.argv.slice(2)))

