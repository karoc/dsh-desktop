#!/usr/bin/env node
// Soak probe self-test (0.29.4 W4).
//
// What this pins, and why each gate has a negative control:
//   * every error token has a one-line fixture that must ALERT; a clean fixture must stay
//     OK, and the NODE_OPTIONS preamble (which contains 'fatal' and 'uncaught') must be
//     excluded -- otherwise every run is a false alarm.
//   * a synthetic token in a log/status fixture must never reach JSONL/state/summary; the
//     fixture itself is asserted to contain the token, so the redaction test cannot pass
//     vacuously.
//   * scope/restarts/state validation, usage counting, memory thresholds, window reset,
//     lifetime extension and the verdict all have a happy path AND a must-fail mutation.
//   * the probe source audit is run against the real sources and against deliberately
//     broken copies (POST, /alive, fs import in the pure module, 0o644); each break must
//     turn the audit red.
//   * integration runs the real CLI against temp fixtures: alert -> exit 1, clean -> 0,
//     config error -> 2, 72h completion writes a summary, dry-run writes nothing, and
//     file modes are 0600.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as soak from './soak-parse.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PROBE = join(ROOT, 'scripts', 'dev-soak-probe.mjs')
const PARSE = join(ROOT, 'scripts', 'soak-parse.mjs')
const FIXTURES = join(ROOT, 'scripts', 'soak', 'fixtures')
const fixture = (...parts) => readFileSync(join(FIXTURES, ...parts), 'utf8')
const TMP_DIRS = []

let failures = 0
const check = (label, fn) => {
  try {
    fn()
    console.log('ok   ' + label)
  } catch (err) {
    failures += 1
    console.error('FAIL ' + label + '\n     ' + (err && err.message ? err.message : String(err)))
  }
}
const makeTemp = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  TMP_DIRS.push(dir)
  return dir
}
const cleanup = () => {
  for (const dir of TMP_DIRS.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
  }
}

const START = Date.parse('2026-12-02T00:00:00Z')
const HOUR = 3_600_000
const MINUTE = 60_000

// ── 1. constants and log predicates ────────────────────────────────────────
check('阈值常数与计划一致（120h 寿命 / 72h 窗口 / 24h 斜率 / 10 卡 3 会话）', () => {
  assert.equal(soak.LIFETIME_MS, 120 * HOUR)
  assert.equal(soak.VALID_WINDOW_MS, 72 * HOUR)
  assert.equal(soak.BASELINE_OFFSET_MS, 1 * HOUR)
  assert.equal(soak.SLOPE_WINDOW_MS, 24 * HOUR)
  assert.equal(soak.MEMORY_SLOPE_MAX_MIB_PER_DAY, 25)
  assert.equal(soak.MEMORY_MAX_OVER_BASELINE_MIB, 200)
  assert.equal(soak.USAGE_MIN_CARDS, 10)
  assert.equal(soak.USAGE_MIN_SESSIONS, 3)
  assert.equal(soak.STATUS_TIMEOUT_MS, 5_000)
  assert.deepEqual([...soak.ERROR_TOKENS], ['manager-exit', 'watchdog-unresponsive', 'pageerror', 'status-error', 'panic', 'fatal', 'uncaught'])
})

const tokenFixtures = [
  ['status-error.log', 'status-error'],
  ['fatal.log', 'fatal'],
  ['panic.log', 'panic'],
  ['uncaught.log', 'uncaught'],
  ['pageerror.log', 'pageerror'],
  ['watchdog-unresponsive.log', 'watchdog-unresponsive'],
  ['manager-exit.log', 'manager-exit'],
]
for (const [file, token] of tokenFixtures) {
  check(`fixture ${file} ⇒ ALERT ${token}`, () => {
    const scan = soak.scanLogText(fixture('logs', file))
    assert.equal(scan.alerts.length, 1, 'each one-line fixture must produce exactly one alert')
    assert.equal(scan.alerts[0].token, token)
    assert.equal(scan.byToken[token], 1)
    assert.equal(scan.excluded, 0)
  })
}
check('clean fixture ⇒ OK（检测器负向对照）', () => {
  const scan = soak.scanLogText(fixture('logs', 'clean.log'))
  assert.deepEqual(scan.alerts, [])
  assert.equal(scan.excluded, 0)
  assert.equal(scan.lines, 6)
})
check('NODE_OPTIONS --report-on-fatalerror 整行排除（否则每次启动都误报）', () => {
  const line = fixture('logs', 'node-options.log')
  // Prove the fixture is meaningful: the raw predicates DO match without the exclusion.
  assert.match(line, /fatal/i)
  assert.match(line, /uncaught/i)
  const cls = soak.classifyErrorLine(line)
  assert.equal(cls.alert, false)
  assert.equal(cls.excluded, true)
  assert.equal(cls.reason, 'node-options-report-flag')
  assert.deepEqual(soak.scanLogText(line).alerts, [])
  // Negative control: the same tokens outside NODE_OPTIONS must alert.
  assert.equal(soak.classifyErrorLine('fatal: boom').alert, true)
  assert.equal(soak.classifyErrorLine('uncaughtException: boom').alert, true)
})
check('一行多个 token ⇒ 只记优先级最高的一条（不膨胀计数）', () => {
  const cls = soak.classifyErrorLine('fatal: uncaughtException panic')
  assert.equal(cls.token, 'panic')
  assert.deepEqual(cls.tokens, ['panic', 'fatal', 'uncaught'])
  const scan = soak.scanLogText('fatal: uncaughtException panic\n')
  assert.equal(scan.alerts.length, 1)
  assert.equal(scan.byToken.panic, 1)
})
check('空行/空白不产生告警', () => {
  const scan = soak.scanLogText('\n\n   \n')
  assert.deepEqual(scan.alerts, [])
  assert.equal(scan.excluded, 0)
})
check('时间戳：ISO / [epoch 秒] / 缺失', () => {
  assert.equal(soak.parseTimestampMs('2026-12-03T00:00:00.000Z hello'), Date.parse('2026-12-03T00:00:00.000Z'))
  assert.equal(soak.parseTimestampMs('[1796256000] manager exit:'), 1796256000 * 1000)
  assert.equal(soak.parseTimestampMs('[1796256000123] x'), 1796256000123)
  assert.equal(soak.parseTimestampMs('no timestamp here'), null)
})
check('splitLinesWithCarry：完整行 + 残行 carry（不丢行、不重复）', () => {
  const first = soak.splitLinesWithCarry('a\nb\r\nc')
  assert.deepEqual(first.lines, ['a', 'b'])
  assert.equal(first.carry, 'c')
  const second = soak.splitLinesWithCarry('ontinued\nd\n', first.carry)
  assert.deepEqual(second.lines, ['continued', 'd'])
  assert.equal(second.carry, '')
})
check('lifecycle / manager-exit 解析（派生字段，不含原文）', () => {
  const life = soak.parseLifecycleLine('[1796256000] restart requested by tray path=tray:restart')
  assert.deepEqual(life, { at: 1796256000 * 1000, action: 'restart', source: 'tray' })
  const exit = soak.parseManagerExit('[1796256001] manager exit: gen=3 pid=4242 code=Some(1) detectedBy=stdout-eof evidence=Some("C:\\x")')
  assert.equal(exit.generation, 3)
  assert.equal(exit.pid, 4242)
  assert.equal(exit.code, 1)
  assert.equal(exit.detectedBy, 'stdout-eof')
  assert.equal(soak.parseManagerExit('no exit'), null)
})

// ── 2. redaction and privacy ───────────────────────────────────────────────
const SECRET = 'SYNTHETIC_SOAK_TOKEN_9f3a2b7c'
check('redaction：token=/Bearer/URL query/gh token/PEM/长 hex 全被打码', () => {
  const cases = [
    [`token=${SECRET}`, '[redacted]'],
    [`Bearer ${SECRET}`, 'Bearer [redacted]'],
    [`Authorization: Bearer ${SECRET}`, '[redacted]'],
    [`https://x.test/shell/status?token=${SECRET}&x=1`, 'token=[redacted]'],
    ['ghp_' + 'A'.repeat(30), '[redacted-key]'],
    ['-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----', '[redacted-pem]'],
    ['a'.repeat(40), '[redacted-hex]'],
    ['https://user:pass@example.test/x', '[redacted]@'],
  ]
  for (const [input, marker] of cases) {
    const out = soak.redactSecrets(input)
    assert.ok(out.includes(marker), `${input} -> ${out} must contain ${marker}`)
    assert.ok(!out.includes(SECRET), 'synthetic token must not survive')
  }
})
check('redaction 负向对照：普通诊断文本原样保留（不能把一切都打码）', () => {
  for (const text of [
    'managerAlive=true phase=running at 127.0.0.1:54321',
    'window elapsed 72.00h alerts=0',
    'ds h version 0.29.5',
  ]) assert.equal(soak.redactSecrets(text), text)
  assert.equal(soak.containsSecret('plain text'), false)
  assert.equal(soak.containsSecret(`token=${SECRET}`), true)
})
check('合成 token fixture：告警照常产生，但报告序列化后不含 token', () => {
  const raw = fixture('logs', 'synthetic-token.log')
  assert.ok(raw.includes(SECRET), 'fixture must really contain the token')
  const scan = soak.scanLogText(raw)
  assert.equal(scan.alerts[0].token, 'fatal')
  const report = soak.redactSecrets(JSON.stringify({
    lastError: `plugin tree failed token=${SECRET}`,
    derived: scan.alerts[0],
  }))
  assert.ok(!report.includes(SECRET), 'serialized report must not contain the token')
  assert.equal(soak.containsSecret(report), false)
  // The primary boundary is that raw lines are never copied; the redactor is the
  // second line of defence for structured credentials (token=/Bearer/?token=/...).
})

// ── 3. restart whitelist ──────────────────────────────────────────────────
check('soak-restarts.json：合法条目 + 默认 2h 窗口 + ISO/epoch 两种时间', () => {
  const parsed = soak.parseRestartFile({
    version: 1,
    restarts: [
      { from: '2026-12-02T00:00:00Z', to: '2026-12-02T01:00:00Z', reason: 'user reboot' },
      { from: 1796083200, reason: 'app restart' },
    ],
  })
  assert.equal(parsed.ok, true)
  assert.equal(parsed.entries.length, 2)
  assert.equal(parsed.entries[0].fromMs, START)
  assert.equal(parsed.entries[0].toMs, START + HOUR)
  assert.equal(parsed.entries[1].toMs - parsed.entries[1].fromMs, soak.RESTART_DEFAULT_WINDOW_MS)
})
check('soak-restarts.json 负向：缺 reason / to<=from / 非数组 / 坏时间全部 fail-closed', () => {
  const bad = [
    null,
    {},
    { restarts: 'x' },
    { restarts: [] },
    { restarts: [{ from: '2026-12-02T00:00:00Z' }] },
    { restarts: [{ from: 'nope', to: '2026-12-02T01:00:00Z', reason: 'x' }] },
    { restarts: [{ from: '2026-12-02T00:00:00Z', to: '2026-12-02T00:00:00Z', reason: 'x' }] },
    { restarts: [{ from: '2026-12-02T00:00:00Z', to: '2026-12-02T01:00:00Z', reason: '  ' }] },
  ]
  for (const value of bad) assert.equal(soak.parseRestartFile(value).ok, false, JSON.stringify(value))
})
check('manager exit 白名单：托盘 restart 前 1s 的退出 ⇒ 宽限；无证据 ⇒ 告警', () => {
  const scan = soak.scanLogText(fixture('logs', 'whitelisted-restart.log'))
  const exit = scan.alerts.find((alert) => alert.token === 'manager-exit')
  assert.ok(exit, 'fixture must contain a manager exit')
  const allowed = soak.isWhitelistedManagerExit({
    exitAt: exit.at,
    lifecycle: scan.lifecycle,
    entries: [],
    nowMs: exit.at,
  })
  assert.deepEqual(allowed, { whitelisted: true, via: 'lifecycle' })
  const withoutMarker = soak.scanLogText(fixture('logs', 'manager-exit.log'))
  const denied = soak.isWhitelistedManagerExit({
    exitAt: withoutMarker.alerts[0].at,
    lifecycle: withoutMarker.lifecycle,
    entries: [],
    nowMs: withoutMarker.alerts[0].at,
  })
  assert.equal(denied.whitelisted, false)
  // Negative control: a restart marker 10 minutes earlier must NOT whitelist.
  const late = soak.isWhitelistedManagerExit({
    exitAt: exit.at,
    lifecycle: [{ at: exit.at - 10 * MINUTE, action: 'restart', source: 'tray' }],
    entries: [],
    nowMs: exit.at,
  })
  assert.equal(late.whitelisted, false)
})
check('restart window 覆盖退出时间 ⇒ 白名单；窗口外 ⇒ 不白名单', () => {
  const entries = [{ fromMs: START, toMs: START + HOUR }]
  assert.equal(soak.isWithinRestartWindow(START + MINUTE, entries), true)
  assert.equal(soak.isWithinRestartWindow(START + 2 * HOUR, entries), false)
  assert.equal(soak.isWhitelistedManagerExit({ exitAt: START + MINUTE, lifecycle: [], entries, nowMs: START + 2 * HOUR }).whitelisted, true)
  assert.equal(soak.isWhitelistedManagerExit({ exitAt: START + 2 * HOUR, lifecycle: [], entries, nowMs: START + 2 * HOUR }).whitelisted, false)
})


// ── 4. scope, paths and session directories ───────────────────────────────
const SCOPE_RAW = {
  version: 1,
  workspaces: ['C:/Users/x/proj'],
  fixtureRoots: ['C:/Temp/fx'],
  excludeSessionIds: ['agent-uuid'],
  excludeSessionPrefixes: ['agent-', 'lead-', 'test-'],
  excludeTitlePrefixes: ['[test]', 'soak-test:'],
  userConfirmed: true,
}
const scope = () => soak.validateScope(SCOPE_RAW).scope
check('scope 合法：workspaces/fixtureRoots/排除前缀/用户确认', () => {
  const result = soak.validateScope(SCOPE_RAW)
  assert.equal(result.ok, true)
  assert.equal(result.scope.workspaces[0].key, 'c:/users/x/proj')
  assert.equal(result.scope.userConfirmed, true)
  assert.deepEqual(result.scope.excludeSessionPrefixes, ['agent-', 'lead-', 'test-'])
})
check('scope 负向：相对路径/空列表/重复/重叠 fixture/非布尔确认/版本不符 全部拒绝', () => {
  const cases = [
    [null, 'not-an-object'],
    [{ ...SCOPE_RAW, version: 2 }, 'version-mismatch'],
    [{ ...SCOPE_RAW, workspaces: ['relative/path'] }, 'workspaces-entry-not-absolute'],
    [{ ...SCOPE_RAW, workspaces: [] }, 'workspaces-empty'],
    [{ ...SCOPE_RAW, workspaces: ['C:/a', 'c:/A'] }, 'workspaces-entry-duplicate'],
    [{ ...SCOPE_RAW, workspaces: ['C:/Temp/fx/ws'] }, 'workspace-also-fixture'],
    [{ ...SCOPE_RAW, userConfirmed: 'yes' }, 'userConfirmed-required-boolean'],
    [{ ...SCOPE_RAW, excludeSessionIds: 'agent' }, 'excludeSessionIds-not-an-array'],
    [{ ...SCOPE_RAW, workspaces: undefined }, 'workspaces-required'],
  ]
  for (const [raw, error] of cases) {
    const result = soak.validateScope(raw)
    assert.equal(result.ok, false, JSON.stringify(raw))
    assert.ok(result.errors.includes(error), `${JSON.stringify(raw)} -> ${result.errors.join(',')} should include ${error}`)
  }
})
check('projectKey 与 DSH 一致（分隔符折叠、空格转义、截断前缀）', () => {
  assert.equal(soak.projectKey(String.raw`D:\Dev\c-home`), '--D-Dev-c-home--')
  assert.equal(soak.projectKey(String.raw`C:\a\\b`), '--C-a-b--')
  assert.equal(soak.projectKey('C:/a b'), '--C-a~0020b--')
  assert.throws(() => soak.projectKey(''), /empty/)
})
check('workspace / session-project 分类：allow / fixture 子目录 / 未知（兄弟目录不误判）', () => {
  const s = scope()
  assert.equal(soak.classifyWorkspacePath('c:/users/x/proj', s), 'allow')
  assert.equal(soak.classifyWorkspacePath('C:/Temp/fx/ws1', s), 'fixture')
  assert.equal(soak.classifyWorkspacePath('C:/Temp/fx2/ws', s), 'unknown')
  assert.equal(soak.classifyWorkspacePath('D:/other', s), 'unknown')
  assert.equal(soak.classifySessionProjectKey(soak.projectKey('C:/Users/x/proj'), s), 'allow')
  assert.equal(soak.classifySessionProjectKey(soak.projectKey('C:/Temp/fx/ws1'), s), 'fixture')
  assert.equal(soak.classifySessionProjectKey(soak.projectKey('C:/Temp/fx2/ws'), s), 'unknown')
})
check('session 排除：exact id / prefix / 测试标题前缀', () => {
  const s = scope()
  assert.equal(soak.isExcludedSessionId('agent-uuid', s), true)
  assert.equal(soak.isExcludedSessionId('agent-123', s), true)
  assert.equal(soak.isExcludedSessionId('user-123', s), false)
  assert.equal(soak.isExcludedSessionId('', s), false)
  assert.equal(soak.isExcludedTitle('[test] board', s), true)
  assert.equal(soak.isExcludedTitle('soak-test: x', s), true)
  assert.equal(soak.isExcludedTitle('real work', s), false)
})

// ── 5. usage evidence ─────────────────────────────────────────────────────
const boardWith = (cards) => ({ version: 1, cards })
const usageCard = (id, hoursOffset, sourceSessionId, title = `card ${id}`) => ({
  id: 'card-' + id, title, status: 'todo', tags: [],
  createdAt: START - 10_000, updatedAt: START + hoursOffset, sourceSessionId,
})
const usageBoard = () => {
  const cards = []
  for (let i = 1; i <= 9; i += 1) cards.push(usageCard(i, i * 1000, `user-${(i % 3) + 1}`))
  cards.push({ id: 'card-blank', title: 'unattributed', status: 'todo', tags: [], createdAt: START - 10_000, updatedAt: START + 1000 })
  cards.push(usageCard('agent', 1000, 'agent-123'))
  cards.push(usageCard('test', 1000, 'user-1', '[test] fixture'))
  cards.push(usageCard('old', -10 * HOUR, 'user-1'))
  return boardWith(cards)
}
check('usage：窗口内卡片计入、agent/test/旧卡排除、无 session 卡计入但不增会话', () => {
  const result = soak.countUsageFromBoard(usageBoard(), {
    workspaceClass: 'allow', scope: scope(), windowStartMs: START, nowMs: START + 10 * HOUR,
  })
  assert.equal(result.ok, true)
  assert.equal(result.cards, 10)
  assert.equal(result.distinctSessions, undefined)
  assert.deepEqual(result.sessionIds, ['user-1', 'user-2', 'user-3'])
  assert.equal(result.excludedCards, 2)
  assert.equal(result.unattributedCards, 1)
})
check('usage 负向：fixture workspace 跳过、坏 board 报错、未来卡不算', () => {
  const skipped = soak.countUsageFromBoard(usageBoard(), { workspaceClass: 'fixture', scope: scope(), windowStartMs: START, nowMs: START + 10 * HOUR })
  assert.equal(skipped.ok, true)
  assert.equal(skipped.skipped, true)
  const broken = soak.countUsageFromBoard({ version: 1, cards: 'x' }, { workspaceClass: 'allow', scope: scope(), windowStartMs: START, nowMs: START })
  assert.equal(broken.ok, false)
  assert.equal(broken.error, 'board-shape')
  const future = soak.countUsageFromBoard(boardWith([usageCard('future', 100 * HOUR, 'user-1')]), {
    workspaceClass: 'allow', scope: scope(), windowStartMs: START, nowMs: START,
  })
  assert.equal(future.cards, 0)
})
check('evaluateUsage：恰好 10 卡 / 3 会话 ⇒ pass；少一张 ⇒ 不 pass', () => {
  const allow = soak.countUsageFromBoard(usageBoard(), { workspaceClass: 'allow', scope: scope(), windowStartMs: START, nowMs: START + 10 * HOUR })
  const observed = { allowProjects: 1, fixtureProjects: 0, unknownActive: 0, unknownUnverifiable: 0, unresolvedProjects: 0 }
  const pass = soak.evaluateUsage({ boards: [{ workspaceClass: 'allow', result: allow }], scope: scope(), observed, enabled: true })
  assert.equal(pass.valid, true)
  assert.equal(pass.cards, 10)
  assert.equal(pass.distinctSessions, 3)
  assert.equal(pass.pass, true)
  const nine = boardWith(usageBoard().cards.filter((card) => card.id !== 'card-1'))
  const count = soak.countUsageFromBoard(nine, { workspaceClass: 'allow', scope: scope(), windowStartMs: START, nowMs: START + 10 * HOUR })
  const below = soak.evaluateUsage({ boards: [{ workspaceClass: 'allow', result: count }], scope: scope(), observed, enabled: true })
  assert.equal(below.cards, 9)
  assert.equal(below.pass, false)
})
check('evaluateUsage 负向：未知 workspace 活动 / 无法核验 / 未确认 scope / board 坏 ⇒ 无效', () => {
  const allow = soak.countUsageFromBoard(usageBoard(), { workspaceClass: 'allow', scope: scope(), windowStartMs: START, nowMs: START + 10 * HOUR })
  const base = { allowProjects: 1, fixtureProjects: 0, unknownActive: 0, unknownUnverifiable: 0, unresolvedProjects: 0 }
  const active = soak.evaluateUsage({ boards: [{ workspaceClass: 'allow', result: allow }], scope: scope(), observed: { ...base, unknownActive: 1 }, enabled: true })
  assert.equal(active.valid, false)
  assert.ok(active.errors.includes('unknown-workspace-active'))
  const unverifiable = soak.evaluateUsage({ boards: [{ workspaceClass: 'allow', result: allow }], scope: scope(), observed: { ...base, unknownUnverifiable: 1 }, enabled: true })
  assert.equal(unverifiable.valid, false)
  const unconfirmedRaw = { ...SCOPE_RAW, userConfirmed: false }
  const unconfirmed = soak.evaluateUsage({ boards: [{ workspaceClass: 'allow', result: allow }], scope: soak.validateScope(unconfirmedRaw).scope, observed: base, enabled: true })
  assert.equal(unconfirmed.valid, true)
  assert.equal(unconfirmed.pass, false)
  const badBoard = soak.evaluateUsage({ boards: [{ workspaceClass: 'allow', result: { ok: false, error: 'board-shape' } }], scope: scope(), observed: base, enabled: true })
  assert.equal(badBoard.valid, false)
})
check('classifyObservedWorkspaces：allow/fixture 不误判，未知活动/不可核验分别计数', () => {
  const s = scope()
  const observed = soak.classifyObservedWorkspaces({
    scope: s,
    windowStartMs: START,
    sessionProjects: [
      { key: soak.projectKey('C:/Users/x/proj'), latestActivityAt: START + HOUR },
      { key: soak.projectKey('C:/Temp/fx/ws1'), latestActivityAt: START + HOUR },
      { key: '--C-Users-x-unknown--', latestActivityAt: START + HOUR },
      { key: '--C-Users-x-old--', latestActivityAt: START - HOUR },
      { key: '--C-Users-x-broken--', latestActivityAt: null },
    ],
  })
  assert.equal(observed.allowProjects, 1)
  assert.equal(observed.fixtureProjects, 1)
  assert.equal(observed.unknownActive, 1)
  assert.equal(observed.unknownUnverifiable, 1)
  assert.equal(observed.unresolvedProjects, 3)
})

// ── 6. memory thresholds ──────────────────────────────────────────────────
const memSeries = (hoursList, valueAt) => hoursList.map((h) => ({ at: START + h * HOUR, totalMiB: valueAt(h) }))
check('内存：稳定 800MiB ⇒ ok，baseline 取 T+1h', () => {
  const hoursList = [0, 1, 6, 24, 48, 54, 60, 66, 72]
  const result = soak.evaluateMemory({ samples: memSeries(hoursList, () => 800), windowStartMs: START, nowMs: START + 72 * HOUR })
  assert.equal(result.status, 'ok')
  assert.equal(result.baselineMiB, 800)
  assert.equal(result.maxMiB, 800)
  assert.equal(result.slopeMiBPerDay, 0)
  assert.equal(result.overBaselineMiB, 0)
})
check('内存负向：40MiB/day 斜率 ⇒ exceeded；10MiB/day ⇒ ok', () => {
  const hoursList = [0, 1, 6, 24, 48, 54, 60, 66, 72]
  const fast = soak.evaluateMemory({ samples: memSeries(hoursList, (h) => 700 + (40 * h) / 24), windowStartMs: START, nowMs: START + 72 * HOUR })
  assert.equal(fast.status, 'exceeded')
  assert.ok(fast.reasons.includes('slope-over-threshold'))
  const slow = soak.evaluateMemory({ samples: memSeries(hoursList, (h) => 700 + (10 * h) / 24), windowStartMs: START, nowMs: START + 72 * HOUR })
  assert.equal(slow.status, 'ok')
})
check('内存负向：max 超 baseline+200 ⇒ exceeded（即使斜率 0）', () => {
  const hoursList = [0, 1, 6, 24, 48, 54, 60, 66, 72]
  const result = soak.evaluateMemory({
    samples: memSeries(hoursList, (h) => (h >= 24 ? 950 : 700)),
    windowStartMs: START, nowMs: START + 72 * HOUR,
  })
  assert.equal(result.status, 'exceeded')
  assert.ok(result.reasons.includes('max-over-baseline'))
})
check('内存：T+30min 无基线 ⇒ pending；完成时缺样本 ⇒ insufficient（不是通过）', () => {
  const pending = soak.evaluateMemory({ samples: [{ at: START + 30 * MINUTE, totalMiB: 800 }], windowStartMs: START, nowMs: START + 30 * MINUTE })
  assert.equal(pending.status, 'pending-baseline')
  const insufficient = soak.evaluateMemory({
    samples: [{ at: START, totalMiB: 700 }, { at: START + 24 * HOUR, totalMiB: 800 }],
    windowStartMs: START, nowMs: START + 25 * HOUR,
  })
  assert.equal(insufficient.status, 'insufficient')
  const none = soak.evaluateMemory({ samples: [], windowStartMs: START, nowMs: START + 72 * HOUR })
  assert.equal(none.status, 'insufficient')
  assert.deepEqual(none.reasons, ['no-samples'])
})
check('sumWorkingSets：缺失 working set 计入 missing，不按 0 假装测到', () => {
  const sum = soak.sumWorkingSets([{ pid: 1, ws: 100 }, { pid: 2, ws: undefined }, { pid: 3, ws: 50 }])
  assert.equal(sum.totalBytes, 150)
  assert.equal(sum.missing, 1)
})


// ── 7. process set (shell + manager + node children + WebView2 descendants) ─
const DEV_RUNTIME = 'C:/Users/x/AppData/Roaming/dsh.smoothly.desktop.dev/runtime'
check('进程集：dev shell + manager + node 子进程 + msedgewebview2 后代；prod 实例被忽略', () => {
  const snapshot = JSON.parse(fixture('processes', 'dev-tree.json'))
  const selection = soak.selectSoakProcesses(snapshot, { runtimeDir: DEV_RUNTIME })
  assert.equal(selection.ok, true, selection.errors.join(','))
  assert.equal(selection.shell.pid, 100)
  assert.equal(selection.manager.pid, 200)
  assert.deepEqual(selection.nodeProcesses.map((proc) => proc.pid), [300])
  assert.deepEqual(selection.webviewProcesses.map((proc) => proc.pid).sort(), [400, 401])
  assert.equal(selection.rendererCount, 1)
  assert.equal(selection.gpuCount, 1)
  assert.equal(selection.bridgePort, 54321)
  assert.deepEqual(selection.warnings, [])
  const summed = soak.sumWorkingSets(selection.selected)
  assert.equal(summed.missing, 0)
  assert.ok(summed.totalBytes > 0)
})
check('进程集负向：manager 缺失 ⇒ 回退找 shell 且报 manager-not-found（不冒充健康）', () => {
  const snapshot = JSON.parse(fixture('processes', 'no-manager.json'))
  const selection = soak.selectSoakProcesses(snapshot, { runtimeDir: DEV_RUNTIME })
  assert.equal(selection.ok, false)
  assert.ok(selection.errors.includes('manager-not-found'))
  assert.equal(selection.shell.pid, 100)
  assert.equal(selection.bridgePort, null)
})
check('进程集负向：renderer 缺失 ⇒ warning（启动断言会据此告警）', () => {
  const snapshot = JSON.parse(fixture('processes', 'no-renderer.json'))
  const selection = soak.selectSoakProcesses(snapshot, { runtimeDir: DEV_RUNTIME })
  assert.equal(selection.ok, true)
  assert.equal(selection.rendererCount, 0)
  assert.ok(selection.warnings.includes('webview-renderer-not-found'))
})
check('进程集负向：两个 manager 匹配同一 runtime ⇒ ambiguous（不随便挑一个）', () => {
  const snapshot = JSON.parse(fixture('processes', 'dev-tree.json'))
  snapshot.processes.push({ pid: 201, ppid: 100, name: 'node.exe', cmd: snapshot.processes[1].cmd, ws: 1 })
  const selection = soak.selectSoakProcesses(snapshot, { runtimeDir: DEV_RUNTIME })
  assert.equal(selection.ok, false)
  assert.ok(selection.errors.includes('manager-ambiguous'))
})
check('进程集负向：空进程表 ⇒ process-list-empty（null/空是失败）', () => {
  const selection = soak.selectSoakProcesses({ processes: [] }, { runtimeDir: DEV_RUNTIME })
  assert.equal(selection.ok, false)
  assert.ok(selection.errors.includes('process-list-empty'))
})
check('manager 命令行解析：带空格的引号路径 + --bridge-port', () => {
  const parsed = soak.parseManagerCommandLine('"C:\\app\\node.exe" "C:\\app server\\server-manager.mjs" --runtime-dir "C:\\Users\\x y\\dsh\\runtime" --bridge-port 54321')
  assert.equal(parsed.runtimeDir, 'C:\\Users\\x y\\dsh\\runtime')
  assert.equal(parsed.bridgePort, 54321)
  assert.deepEqual(soak.parseManagerCommandLine('node x'), { runtimeDir: null, bridgePort: null })
})

// ── 8. liveness (GET /shell/status only) ──────────────────────────────────
check('status 健康 ⇒ managerAlive=true、无告警、无原文', () => {
  const status = soak.summarizeShellStatus({ httpStatus: 200, payload: JSON.parse(fixture('status', 'healthy.json')), error: null })
  assert.equal(status.reachable, true)
  assert.equal(status.managerAlive, true)
  assert.equal(status.managerPid, 4242)
  assert.deepEqual(status.alerts, [])
  assert.equal(status.lastErrorPresent, false)
})
check('status 负向：timeout / manager 死 / lastError / HTTP 非 200 / payload 坏', () => {
  const timeout = soak.summarizeShellStatus({ httpStatus: null, payload: null, error: 'timeout' })
  assert.equal(timeout.reachable, false)
  assert.deepEqual(timeout.alerts, ['liveness-timeout'])
  const dead = soak.summarizeShellStatus({ httpStatus: 200, payload: JSON.parse(fixture('status', 'manager-dead.json')), error: null })
  assert.ok(dead.alerts.includes('manager-not-alive'))
  assert.ok(dead.alerts.includes('manager-pid-missing'))
  const http = soak.summarizeShellStatus({ httpStatus: 500, payload: null, error: null })
  assert.deepEqual(http.alerts, ['liveness-http-status'])
  const bad = soak.summarizeShellStatus({ httpStatus: 200, payload: 'x', error: null })
  assert.deepEqual(bad.alerts, ['liveness-payload-invalid'])
  const refused = soak.summarizeShellStatus({ httpStatus: null, payload: null, error: 'unreachable' })
  assert.deepEqual(refused.alerts, ['liveness-unreachable'])
})
check('status lastError：只记 presence/长度，绝不带出 token 或证据路径', () => {
  const status = soak.summarizeShellStatus({ httpStatus: 200, payload: JSON.parse(fixture('status', 'last-error.json')), error: null })
  assert.equal(status.lastErrorPresent, true)
  assert.ok(status.lastErrorBytes > 0)
  assert.ok(status.alerts.includes('last-error-present'))
  assert.equal(status.lastManagerExit.at, 1796256000 * 1000)
  assert.equal(status.lastManagerExit.code, 1)
  assert.ok(!JSON.stringify(status).includes(SECRET), 'raw lastError text must be dropped')
  assert.ok(!JSON.stringify(status).includes('reports'), 'evidence paths must be dropped')
})

// ── 9. window / boot invalidation / lifetime ──────────────────────────────
const previousWindow = { windowStartMs: START, bootRef: 'bootid:1', loginSession: '1', lastRunMs: START + 5 * MINUTE }
check('窗口：同一 boot/session 不重开；boot 变化默认作废（unexpected）', () => {
  const same = soak.decideWindow({
    previous: previousWindow,
    current: { nowMs: START + 10 * MINUTE, bootRef: 'bootid:1', loginSession: '1', entries: [] },
  })
  assert.equal(same.reset, false)
  assert.equal(same.windowStartMs, START)
  const changed = soak.decideWindow({
    previous: previousWindow,
    current: { nowMs: START + 10 * MINUTE, bootRef: 'bootid:2', loginSession: '1', entries: [] },
  })
  assert.equal(changed.reset, true)
  assert.equal(changed.unexpected, true)
  assert.ok(changed.reasons.includes('boot-changed'))
})
check('窗口：用户声明的重启窗口覆盖上次采样 ⇒ 作废但白名单（正常重启不算崩溃）', () => {
  const declared = soak.decideWindow({
    previous: previousWindow,
    current: { nowMs: START + 10 * MINUTE, bootRef: 'bootid:2', loginSession: '2', entries: [{ fromMs: START, toMs: START + HOUR }] },
  })
  assert.equal(declared.reset, true)
  assert.equal(declared.unexpected, false)
  assert.equal(declared.whitelisted, true)
  // Negative control: the same boot change just outside the declared window is unexpected.
  const late = soak.decideWindow({
    previous: { ...previousWindow, lastRunMs: START + 2 * HOUR },
    current: { nowMs: START + 3 * HOUR, bootRef: 'bootid:2', loginSession: '1', entries: [{ fromMs: START, toMs: START + HOUR }] },
  })
  assert.equal(late.unexpected, true)
})
check('窗口：缺 bootRef ⇒ 记录 boot-ref-missing 并按未白名单处理（不能静默接受）', () => {
  const result = soak.decideWindow({
    previous: { ...previousWindow, bootRef: '' },
    current: { nowMs: START + 10 * MINUTE, bootRef: '', loginSession: '1', entries: [] },
  })
  assert.equal(result.reset, true)
  assert.ok(result.reasons.includes('boot-ref-missing'))
  assert.equal(result.unexpected, true)
})
check('lifetime：初始 120h；100h 时重开窗口 ⇒ 延长到窗口+73h；到期即 expired', () => {
  const initial = soak.decideLifetime({ firstRunMs: START, windowStartMs: START, nowMs: START + HOUR })
  assert.equal(initial.lifetimeEndMs, START + 120 * HOUR)
  assert.equal(initial.extended, false)
  assert.equal(initial.expired, false)
  const reopened = soak.decideLifetime({ firstRunMs: START, windowStartMs: START + 100 * HOUR, nowMs: START + 101 * HOUR })
  assert.equal(reopened.lifetimeEndMs, START + 100 * HOUR + soak.VALID_WINDOW_MS + soak.LIFETIME_EXTENSION_MS)
  assert.equal(reopened.extended, true)
  const expired = soak.decideLifetime({ firstRunMs: START, windowStartMs: START, nowMs: START + 120 * HOUR })
  assert.equal(expired.expired, true)
})
check('72h 完成边界：71:59:59 未完成，72:00:00 完成', () => {
  assert.equal(soak.decideWindowCompletion({ windowStartMs: START, nowMs: START + soak.VALID_WINDOW_MS - 1000 }).complete, false)
  assert.equal(soak.decideWindowCompletion({ windowStartMs: START, nowMs: START + soak.VALID_WINDOW_MS }).complete, true)
})

// ── 10. verdict (PASS needs positive evidence; anything unknown fails) ─────
const goodUsage = {
  valid: true, pass: true, cards: 12, distinctSessions: 3, scopeConfirmed: true,
  unknownActive: 0, unknownUnverifiable: 0, excludedCards: 0, unattributedCards: 0, boards: 1,
}
const goodVerdict = () => ({
  simulated: false, probeErrors: 0, alertsTotal: 0, windowComplete: true, lifetimeExpired: false,
  memoryStatus: 'ok', usage: goodUsage, usageEnabled: true, rendererSeen: true, restartsInvalid: false,
})
check('verdict：全部证据齐 ⇒ PASS', () => {
  assert.deepEqual(soak.evaluateVerdict(goodVerdict()), { verdict: 'PASS', passed: true, reasons: [] })
})
check('verdict 负向：告警/探针错误/内存超限/未观测 renderer/重启文件坏 ⇒ FAIL', () => {
  const cases = [
    { alertsTotal: 1, reason: 'alerts-detected' },
    { probeErrors: 1, reason: 'probe-errors' },
    { memoryStatus: 'exceeded', reason: 'memory-threshold' },
    { memoryStatus: 'insufficient', reason: 'memory-insufficient' },
    { rendererSeen: false, reason: 'renderer-never-seen' },
    { restartsInvalid: true, reason: 'restarts-invalid' },
    { usage: { ...goodUsage, valid: false }, reason: 'usage-invalid' },
    { usage: null, reason: 'usage-invalid' },
    { usage: { ...goodUsage, scopeConfirmed: false }, reason: 'scope-unconfirmed' },
  ]
  for (const item of cases) {
    const verdict = soak.evaluateVerdict({ ...goodVerdict(), ...item })
    assert.equal(verdict.verdict, 'FAIL', JSON.stringify(item))
    assert.equal(verdict.passed, false)
    assert.ok(verdict.reasons.includes(item.reason), `${JSON.stringify(item)} -> ${verdict.reasons.join(',')}`)
  }
})
check('verdict：窗口未完成 ⇒ INCOMPLETE；寿命到期 ⇒ FAIL', () => {
  const incomplete = soak.evaluateVerdict({ ...goodVerdict(), windowComplete: false })
  assert.equal(incomplete.verdict, 'INCOMPLETE')
  assert.equal(incomplete.passed, false)
  const expired = soak.evaluateVerdict({ ...goodVerdict(), windowComplete: false, lifetimeExpired: true })
  assert.equal(expired.verdict, 'FAIL')
  assert.ok(expired.reasons.includes('lifetime-expired'))
})
check('verdict：使用量不足只算 IDLE（不是 PASS）；liveness-only 也 IDLE', () => {
  const idle = soak.evaluateVerdict({ ...goodVerdict(), usage: { ...goodUsage, pass: false, cards: 9 } })
  assert.equal(idle.verdict, 'IDLE')
  assert.equal(idle.passed, false)
  const livenessOnly = soak.evaluateVerdict({ ...goodVerdict(), usageEnabled: false, usage: null })
  assert.equal(livenessOnly.verdict, 'IDLE')
})
check('verdict：模拟输入永不 PASS（canary）', () => {
  const simulated = soak.evaluateVerdict({ ...goodVerdict(), simulated: true })
  assert.equal(simulated.verdict, 'SIMULATED')
  assert.equal(simulated.passed, false)
})

// ── 11. summary shape, self-stop command, secure mode, state schema ────────
const summaryEvidence = () => ({
  nowMs: START + 72 * HOUR,
  simulated: false,
  verdict: { verdict: 'PASS', passed: true, reasons: [] },
  window: { startedAtMs: START, resetCount: 1, bootChanges: 1, validElapsedMs: 72 * HOUR },
  lifetime: { firstRunAtMs: START, endAtMs: START + 173 * HOUR, extended: true },
  alerts: { total: 0, byToken: {}, whitelisted: 2 },
  memory: { status: 'ok', baselineMiB: 800.04, maxMiB: 810.06, slopeMiBPerDay: 1.234, overBaselineMiB: 10.02, samples: 864 },
  usage: goodUsage,
  usageEnabled: true,
  probeErrors: 0,
  runs: 864,
  rendererSeen: true,
  reportEntries: 3,
  scopeCounts: { workspaces: 2, fixtureRoots: 1, excludeSessionIds: 1, excludeSessionPrefixes: 3, excludeTitlePrefixes: 2 },
})
check('summary：只含派生数值/枚举，不含路径、session id、token；数值已取整', () => {
  const summary = soak.buildSummary(summaryEvidence())
  const text = JSON.stringify(summary)
  assert.equal(summary.verdict, 'PASS')
  assert.equal(summary.window.started, true)
  assert.equal(summary.memory.baselineMiB, 800)
  assert.equal(summary.memory.slopeMiBPerDay, 1.23)
  assert.ok(!text.includes('C:/') && !text.includes('C:\\'), 'no filesystem paths')
  assert.ok(!text.includes('user-1') && !text.includes('agent-'), 'no session ids')
  assert.ok(!text.includes(SECRET), 'no token')
  const md = soak.renderSummaryMarkdown(summary)
  assert.match(md, /# dsh-desktop 72h soak summary/)
  assert.match(md, /verdict: \*\*PASS\*\*/)
})
check('summary：窗口未开始 ⇒ started=false（不伪造开始时间）', () => {
  const evidence = summaryEvidence()
  evidence.window = { startedAtMs: null, resetCount: 0, bootChanges: 0, validElapsedMs: 0 }
  evidence.verdict = { verdict: 'INCOMPLETE', passed: false, reasons: ['window-incomplete'] }
  const summary = soak.buildSummary(evidence)
  assert.equal(summary.window.started, false)
  assert.equal(summary.window.startedAt, null)
  assert.match(soak.renderSummaryMarkdown(summary), /awaiting the dev app/)
})
check('self-stop 命令：先 disable 再 end（只 End 会被 5min 重复再次拉起）；非法任务名拒绝', () => {
  const commands = soak.formatSelfStopCommands('DSH-Desktop-Soak')
  assert.deepEqual(commands.disable, ['schtasks', '/Change', '/TN', 'DSH-Desktop-Soak', '/DISABLE'])
  assert.deepEqual(commands.end, ['schtasks', '/End', '/TN', 'DSH-Desktop-Soak'])
  assert.throws(() => soak.formatSelfStopCommands('x; rm -rf /'), /invalid/)
  assert.throws(() => soak.formatSelfStopCommands(''), /invalid/)
})
check('0600 判定与 state schema：合法 state 通过；null 开始时间允许；坏 state 拒绝', () => {
  assert.equal(soak.modeIsSecure(0o600), true)
  assert.equal(soak.modeIsSecure(0o644), false)
  assert.equal(soak.modeIsSecure(0o400), false)
  const state = {
    version: 1,
    firstRunMs: START,
    window: { startMs: null, pendingSinceMs: START, bootRef: 'bootid:1', loginSession: '1', resetCount: 0, bootChanges: 0, resets: [] },
    process: {},
    logs: {},
    memory: { samples: [], alerted: false },
    alerts: { total: 0, byToken: {}, whitelisted: 0 },
    reports: { baseline: [], baselineAtMs: START },
  }
  assert.deepEqual(soak.validateState(state), { ok: true, error: null })
  assert.equal(soak.validateState({ ...state, version: 2 }).ok, false)
  assert.equal(soak.validateState({ ...state, firstRunMs: null }).ok, false)
  assert.equal(soak.validateState({ ...state, window: { startMs: START, bootRef: '' } }).ok, false)
  assert.equal(soak.validateState({ ...state, logs: [] }).ok, false)
  assert.equal(soak.validateState({ ...state, memory: 'x' }).ok, false)
  assert.equal(soak.validateState({ ...state, alerts: { total: 0 } }).ok, false)
  assert.equal(soak.validateState({ ...state, reports: { baseline: 'x' } }).ok, false)
})

// ── 12. probe source audit (read-only liveness, privacy, pure parser) ──────
const realProbeSource = readFileSync(PROBE, 'utf8')
const realParseSource = readFileSync(PARSE, 'utf8')
function auditProbeSources({ probeSource, parseSource }) {
  const failures = []
  const need = (condition, message) => { if (!condition) failures.push(message) }
  need(!/\bfrom\s+['"]/.test(parseSource), 'soak-parse.mjs must not import modules (pure)')
  need(!/\brequire\s*\(/.test(parseSource), 'soak-parse.mjs must not require modules')
  need(/\/shell\/status/.test(probeSource), 'probe must GET /shell/status')
  for (const banned of ['/alive', '/shell/quit', '/shell/restart', '/devtools', '/notify']) {
    need(!probeSource.includes(banned), `probe must not reference ${banned}`)
  }
  need(!/\bPOST\b/.test(probeSource), 'probe must not send POST')
  need(/method:\s*'GET'/.test(probeSource), 'liveness request must be an explicit GET')
  need(/NODE_OPTIONS/.test(parseSource) && /--report-on-fatalerror/.test(parseSource), 'NODE_OPTIONS exclusion must be in the pure parser')
  need(/0o600/.test(probeSource), 'probe must write 0600 files')
  need(/'\/reset'/.test(probeSource) && /'\/inheritance:r'/.test(probeSource), 'Windows ACL must reset and replace the DACL (owner-only)')
  need(/'reports'|runtime\/reports/.test(probeSource), 'probe must inspect runtime/reports')
  need(/msedgewebview2\.exe/.test(probeSource), 'process collection must include WebView2')
  need(/server-manager/.test(parseSource), 'manager matching must be in the pure parser')
  need(/--bridge-port/.test(parseSource), 'bridge port must come from the manager command line')
  need(/STATUS_TIMEOUT_MS|AbortSignal\.timeout/.test(probeSource + parseSource), 'liveness needs a timeout')
  const bridgePaths = [...probeSource.matchAll(new RegExp("'/(?:shell|window|alive|log|notify|state|pending-open|devtools)[^']*'", 'g'))].map((match) => match[0].slice(1, -1))
  for (const path of bridgePaths) need(path === '/shell/status', `unexpected bridge endpoint ${path}`)
  return failures
}
check('源码审计：真实源码通过（只读 liveness / 纯解析 / 0600 / 进程集合）', () => {
  assert.deepEqual(auditProbeSources({ probeSource: realProbeSource, parseSource: realParseSource }), [])
})
check('源码审计负向对照：POST、/alive、/shell/quit、fs 导入、0o644、去掉 NODE_OPTIONS 排除 ⇒ 审计必须红', () => {
  const mutations = [
    ['POST', realProbeSource.replace("method: 'GET'", "method: 'POST'")],
    ['/alive', realProbeSource + "\nconst banned = '/alive'\n"],
    ['/shell/quit', realProbeSource + "\nconst banned = '/shell/quit'\n"],
    ['fs import', realParseSource + "\nimport { readFileSync } from 'node:fs'\n"],
    ['0o644', realProbeSource.replaceAll('0o600', '0o644')],
    ['no NODE_OPTIONS', realParseSource.replaceAll('--report-on-fatalerror', '--report-something')],
    ['inheritance-only ACL', realProbeSource.replace("'/reset'", "'/setowner'")],
  ]
  for (const [label, mutated] of mutations) {
    const failuresForMutation = auditProbeSources({
      probeSource: ['fs import', 'no NODE_OPTIONS'].includes(label) ? realProbeSource : mutated,
      parseSource: ['fs import', 'no NODE_OPTIONS'].includes(label) ? mutated : realParseSource,
    })
    assert.ok(failuresForMutation.length > 0, `mutation ${label} must be caught`)
  }
})


// ── 13. CLI integration (real probe, temp fixtures; no network/Windows) ────
const setMtime = (path, ms) => utimesSync(path, new Date(ms), new Date(ms))
const SECONDS = (ms) => Math.floor(ms / 1000)

function setupFixture(options = {}) {
  const dir = makeTemp('soak-it-')
  const appData = join(dir, 'appdata')
  const runtime = join(appData, 'runtime')
  const ws = join(dir, 'ws')
  const fixturesRoot = join(dir, 'fixtures')
  const dataDir = join(dir, 'state')
  const startMs = options.startMs ?? START
  const bootId = options.bootId ?? 'boot-1'
  const shellPid = options.shellPid ?? 100
  const managerPid = options.managerPid ?? 4242
  mkdirSync(join(runtime, 'reports'), { recursive: true })
  mkdirSync(ws, { recursive: true })
  const sessions = join(runtime, 'dsh-home', 'sessions')
  const allowedProject = join(sessions, soak.projectKey(ws))
  mkdirSync(join(allowedProject, 'session-a'), { recursive: true })
  writeFileSync(join(allowedProject, 'session-a', 'log'), 'x')
  setMtime(allowedProject, startMs - 10 * 24 * HOUR)
  setMtime(join(allowedProject, 'session-a'), startMs - 10 * 24 * HOUR)
  const fixtureWs = join(fixturesRoot, 'ws1')
  const fixtureProject = join(sessions, soak.projectKey(fixtureWs))
  mkdirSync(join(fixtureProject, 's'), { recursive: true })
  setMtime(fixtureProject, startMs)
  setMtime(join(fixtureProject, 's'), startMs)
  if (options.unknownActive === true) {
    const unknown = join(sessions, '--C-Users-x-unknown--')
    mkdirSync(join(unknown, 's'), { recursive: true })
    writeFileSync(join(unknown, 's', 'log'), 'x')
    setMtime(unknown, startMs + HOUR)
    setMtime(join(unknown, 's'), startMs + HOUR)
  }
  writeFileSync(join(ws, 'KANBAN.json'), JSON.stringify({ version: 1, cards: options.cards ?? [] }))
  writeFileSync(join(dir, 'scope.json'), JSON.stringify({
    version: 1,
    workspaces: [ws],
    fixtureRoots: [fixturesRoot],
    excludeSessionIds: [],
    excludeSessionPrefixes: ['agent-'],
    excludeTitlePrefixes: ['[test]'],
    userConfirmed: true,
  }))
  const managerCmd = `"node.exe" "C:/app/server-manager.mjs" --runtime-dir "${runtime}" --bridge-port 54321`
  const processes = [
    { pid: shellPid, ppid: 1, name: 'dsh-desktop-dev.exe', cmd: '', start: 'x', ws: 125829120 },
    { pid: managerPid, ppid: shellPid, name: 'node.exe', cmd: managerCmd, start: 'x', ws: 94371840 },
    { pid: shellPid + 1000, ppid: managerPid, name: 'node.exe', cmd: 'child', start: 'x', ws: 251658240 },
  ]
  if (options.renderer !== false) {
    processes.push({ pid: shellPid + 2000, ppid: shellPid, name: 'msedgewebview2.exe', cmd: '--type=renderer', start: 'x', ws: 314572800 })
  }
  writeFileSync(join(dir, 'processes.json'), JSON.stringify({ bootId, loginSession: '1', processes }))
  writeFileSync(join(dir, 'status.json'), JSON.stringify(options.statusBody ?? {
    lastError: null, managerAlive: true, managerPid, managerPhase: 'running', lastManagerExit: null,
  }))
  writeFileSync(join(runtime, 'manager.log'), options.managerLog ?? '')
  writeFileSync(join(appData, 'dsh-desktop-session.log'), options.sessionLog ?? '')
  return {
    dir, appData, runtime, ws, fixturesRoot, dataDir,
    scopePath: join(dir, 'scope.json'),
    processesPath: join(dir, 'processes.json'),
    statusPath: join(dir, 'status.json'),
    restartsPath: join(dataDir, 'soak-restarts.json'),
    statePath: join(dataDir, 'soak-state.json'),
    jsonlPath: join(dataDir, 'soak.jsonl'),
    summaryJsonPath: join(dataDir, 'soak-summary.json'),
    summaryMdPath: join(dataDir, 'soak-summary.md'),
  }
}

function runProbe(fx, nowMs, extra = []) {
  const args = [
    PROBE,
    '--data-dir', fx.dataDir,
    '--app-data', fx.appData,
    '--scope', fx.scopePath,
    '--processes-file', fx.processesPath,
    '--status-file', fx.statusPath,
    '--now', new Date(nowMs).toISOString(),
    '--json',
    ...extra,
  ]
  const result = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 60_000 })
  const lines = String(result.stdout ?? '').trim().split('\n').filter(Boolean)
  let record = null
  if (lines.length > 0) {
    try { record = JSON.parse(lines[lines.length - 1]) } catch { record = null }
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, record }
}
const readState = (fx) => JSON.parse(readFileSync(fx.statePath, 'utf8'))
const readJsonl = (fx) => readFileSync(fx.jsonlPath, 'utf8').trim().split('\n').filter(Boolean)
const readAllEvidence = (fx) => [
  existsSync(fx.statePath) ? readFileSync(fx.statePath, 'utf8') : '',
  existsSync(fx.jsonlPath) ? readFileSync(fx.jsonlPath, 'utf8') : '',
  existsSync(fx.summaryJsonPath) ? readFileSync(fx.summaryJsonPath, 'utf8') : '',
  existsSync(fx.summaryMdPath) ? readFileSync(fx.summaryMdPath, 'utf8') : '',
].join('\n')

check('集成：健康 dev run ⇒ ok、窗口启动、文件 0600 / 目录 0700、无 summary', () => {
  const fx = setupFixture()
  const run = runProbe(fx, START)
  assert.equal(run.status, 0, String(run.stderr))
  assert.equal(run.record.result, 'ok')
  assert.equal(run.record.window.started, true)
  assert.equal(run.record.processes.manager, true)
  assert.equal(run.record.processes.renderer, 1)
  assert.equal(run.record.usage.valid, true)
  assert.equal(statSync(fx.statePath).mode & 0o777, 0o600)
  assert.equal(statSync(fx.jsonlPath).mode & 0o777, 0o600)
  assert.equal(statSync(fx.dataDir).mode & 0o777, 0o700)
  assert.equal(statSync(fx.scopePath).mode & 0o777, 0o600, 'scope is secured to 0600 on read')
  assert.equal(existsSync(fx.summaryJsonPath), false)
})

check('集成：fatal + 新报告 ⇒ exit 1；合成 token 不落 state/JSONL', () => {
  const fx = setupFixture()
  assert.equal(runProbe(fx, START).status, 0)
  writeFileSync(join(fx.runtime, 'manager.log'), `2026-12-02T00:01:00.000Z dsh web fatal: boom token=${SECRET}\n`, { flag: 'a' })
  writeFileSync(join(fx.runtime, 'reports', 'report.20261202.000100.1.0.001.json'), '{}')
  const run = runProbe(fx, START + 5 * MINUTE)
  assert.equal(run.status, 1)
  assert.equal(run.record.result, 'alert')
  assert.equal(run.record.alerts.run.fatal, 1)
  assert.equal(run.record.reports.newEntries, 1)
  assert.ok(!readAllEvidence(fx).includes(SECRET), 'token must never reach persisted evidence')
})
check('集成：NODE_OPTIONS 行不告警（否则每次启动都失败）', () => {
  const fx = setupFixture()
  assert.equal(runProbe(fx, START).status, 0)
  writeFileSync(join(fx.runtime, 'manager.log'), fixture('logs', 'node-options.log'), { flag: 'a' })
  const run = runProbe(fx, START + 5 * MINUTE)
  assert.equal(run.status, 0)
  assert.deepEqual(run.record.alerts.run, {})
  assert.equal(run.record.logs.excluded, 1)
})
check('集成：托盘 restart 后的 manager exit 白名单（exit 0）；无证据的 exit 告警（exit 1）', () => {
  const at = START + 2 * HOUR
  const allowed = setupFixture()
  assert.equal(runProbe(allowed, START).status, 0)
  writeFileSync(join(allowed.appData, 'dsh-desktop-session.log'), [
    `[${SECONDS(at)}] restart requested by tray path=tray:restart`,
    `[${SECONDS(at) + 1}] manager exit: gen=3 pid=4242 code=Some(0) detectedBy=stdout-eof evidence=None`,
    '',
  ].join('\n'), { flag: 'a' })
  const whitelisted = runProbe(allowed, START + 3 * HOUR)
  assert.equal(whitelisted.status, 0, String(whitelisted.stderr))
  assert.deepEqual(whitelisted.record.alerts.run, {})
  assert.equal(whitelisted.record.alerts.whitelisted, 1)
  const denied = setupFixture()
  assert.equal(runProbe(denied, START).status, 0)
  writeFileSync(join(denied.appData, 'dsh-desktop-session.log'), [
    `[${SECONDS(at)}] manager exit: gen=3 pid=4242 code=Some(1) detectedBy=stdout-eof evidence=None`,
    '',
  ].join('\n'), { flag: 'a' })
  const alert = runProbe(denied, START + 3 * HOUR)
  assert.equal(alert.status, 1)
  assert.equal(alert.record.alerts.run['manager-exit'], 1)
})
check('集成：liveness timeout ⇒ exit 1；恢复健康 ⇒ exit 0', () => {
  const fx = setupFixture()
  assert.equal(runProbe(fx, START).status, 0)
  writeFileSync(fx.statusPath, '{"__soakError":"timeout"}\n')
  const timeout = runProbe(fx, START + 5 * MINUTE)
  assert.equal(timeout.status, 1)
  assert.equal(timeout.record.alerts.run['liveness-timeout'], 1)
  writeFileSync(fx.statusPath, JSON.stringify({ lastError: null, managerAlive: true, managerPid: 4242, managerPhase: 'running', lastManagerExit: null }))
  assert.equal(runProbe(fx, START + 10 * MINUTE).status, 0)
})
check('集成：/shell/status lastError 只记 presence，token 不落盘', () => {
  const fx = setupFixture()
  assert.equal(runProbe(fx, START).status, 0)
  writeFileSync(fx.statusPath, fixture('status', 'last-error.json'))
  const run = runProbe(fx, START + 5 * MINUTE)
  assert.equal(run.status, 1)
  assert.equal(run.record.liveness.lastErrorPresent, true)
  assert.ok(run.record.alerts.run['last-error-present'] >= 1)
  assert.ok(!readAllEvidence(fx).includes(SECRET))
})
check('集成：boot 变化 + 用户声明重启 ⇒ 白名单重开；无声明 ⇒ window-reset-unexpected', () => {
  const fx = setupFixture({ bootId: 'boot-1' })
  assert.equal(runProbe(fx, START).status, 0)
  mkdirSync(fx.dataDir, { recursive: true })
  writeFileSync(fx.restartsPath, JSON.stringify({
    version: 1,
    restarts: [{ from: new Date(START).toISOString(), to: new Date(START + 2 * HOUR).toISOString(), reason: 'user reboot' }],
  }))
  const processes = JSON.parse(readFileSync(fx.processesPath, 'utf8'))
  processes.bootId = 'boot-2'
  processes.processes[0].pid = 101
  processes.processes[1].pid = 4250
  processes.processes[1].ppid = 101
  processes.processes[2].ppid = 4250
  processes.processes[3].ppid = 101
  writeFileSync(fx.processesPath, JSON.stringify(processes))
  const status = JSON.parse(readFileSync(fx.statusPath, 'utf8'))
  status.managerPid = 4250
  writeFileSync(fx.statusPath, JSON.stringify(status))
  const whitelisted = runProbe(fx, START + 5 * MINUTE)
  assert.equal(whitelisted.status, 0, String(whitelisted.stderr))
  assert.equal(whitelisted.record.window.reset.whitelisted, true)
  assert.deepEqual(whitelisted.record.alerts.run, {})
  assert.equal(whitelisted.record.window.startedAt, new Date(START + 5 * MINUTE).toISOString())
  const denied = setupFixture({ bootId: 'boot-1' })
  assert.equal(runProbe(denied, START).status, 0)
  const deniedProcesses = JSON.parse(readFileSync(denied.processesPath, 'utf8'))
  deniedProcesses.bootId = 'boot-2'
  writeFileSync(denied.processesPath, JSON.stringify(deniedProcesses))
  const alert = runProbe(denied, START + 5 * MINUTE)
  assert.equal(alert.status, 1)
  assert.equal(alert.record.alerts.run['window-reset-unexpected'], 1)
})
check('集成：使用量统计 10 卡 / 3 会话；未知 workspace 活动 ⇒ usage 无效', () => {
  const fx = setupFixture({ cards: usageBoard().cards })
  assert.equal(runProbe(fx, START).status, 0)
  const run = runProbe(fx, START + 10 * HOUR)
  assert.equal(run.status, 0, String(run.stderr))
  assert.equal(run.record.usage.cards, 10)
  assert.equal(run.record.usage.distinctSessions, 3)
  assert.equal(run.record.usage.valid, true)
  assert.equal(run.record.usage.pass, true)
  const unknown = setupFixture({ cards: usageBoard().cards, unknownActive: true })
  const bad = runProbe(unknown, START + 10 * HOUR)
  assert.equal(bad.record.usage.valid, false)
  assert.equal(bad.record.usage.unknownActive, 1)
})
check('集成：72h 完成 ⇒ 写 summary（verdict SIMULATED，永不 PASS）；已完成 run 幂等', () => {
  const fx = setupFixture({ cards: usageBoard().cards })
  const times = [0, 1, 6, 24, 48, 54, 60, 66, 72].map((hoursValue) => START + hoursValue * HOUR)
  for (const time of times.slice(0, -1)) {
    const run = runProbe(fx, time)
    assert.equal(run.status, 0, `${new Date(time).toISOString()}: ${run.stderr}`)
  }
  const finalRun = runProbe(fx, times[times.length - 1])
  assert.equal(finalRun.status, 1, 'SIMULATED is not a pass')
  assert.equal(finalRun.record.result, 'complete')
  assert.equal(finalRun.record.verdict, 'SIMULATED')
  assert.equal(existsSync(fx.summaryJsonPath), true)
  assert.equal(statSync(fx.summaryJsonPath).mode & 0o777, 0o600)
  const summary = JSON.parse(readFileSync(fx.summaryJsonPath, 'utf8'))
  assert.equal(summary.verdict, 'SIMULATED')
  assert.equal(summary.passed, false)
  assert.equal(summary.simulated, true)
  assert.equal(summary.window.validHours, 72)
  assert.equal(summary.memory.status, 'ok')
  assert.equal(summary.usage.cards, 10)
  assert.equal(summary.usage.distinctSessions, 3)
  assert.equal(summary.usage.valid, true)
  assert.equal(summary.selfStop.status, 'simulated-suppressed')
  const state = readState(fx)
  assert.ok(Number.isFinite(state.completedAtMs))
  const jsonlCount = readJsonl(fx).length
  const after = runProbe(fx, START + 73 * HOUR)
  assert.equal(after.status, 0)
  assert.equal(after.record.result, 'already-complete')
  assert.equal(readJsonl(fx).length, jsonlCount, 'post-completion runs must not append JSONL')
})
check('集成：日志 offset 不重复计数（run2 一条 fatal，run3 仍为 1）', () => {
  const fx = setupFixture()
  assert.equal(runProbe(fx, START).status, 0)
  writeFileSync(join(fx.runtime, 'manager.log'), '2026-12-02T00:01:00.000Z fatal: once\n', { flag: 'a' })
  assert.equal(runProbe(fx, START + 5 * MINUTE).record.alerts.total, 1)
  const third = runProbe(fx, START + 10 * MINUTE)
  assert.equal(third.record.alerts.total, 1)
  assert.deepEqual(third.record.alerts.run, {})
})
check('集成：历史日志不归因于本次 soak（offset 从窗口起点开始）', () => {
  const fx = setupFixture({
    managerLog: '2026-11-01T00:00:00.000Z dsh web fatal: historical crash\n',
    sessionLog: '[1795000000] manager exit: gen=1 pid=1 code=Some(1) detectedBy=stdout-eof evidence=None\n',
  })
  const first = runProbe(fx, START)
  assert.equal(first.status, 0, String(first.stderr))
  assert.deepEqual(first.record.alerts.run, {})
  assert.equal(first.record.logs.lines, 0, 'historical lines must be outside the offsets')
  writeFileSync(join(fx.runtime, 'manager.log'), '2026-12-02T00:01:00.000Z dsh web fatal: new crash\n', { flag: 'a' })
  const second = runProbe(fx, START + 5 * MINUTE)
  assert.equal(second.status, 1)
  assert.equal(second.record.alerts.run.fatal, 1)
})
check('集成：已有 reports 目录中的新文件也计入失败（递归）', () => {
  const fx = setupFixture()
  const reports = join(fx.runtime, 'reports')
  mkdirSync(join(reports, 'manager-crash-1'))
  assert.equal(runProbe(fx, START).status, 0)
  writeFileSync(join(reports, 'manager-crash-1', 'evidence.txt'), 'x')
  const run = runProbe(fx, START + 5 * MINUTE)
  assert.equal(run.status, 1)
  assert.equal(run.record.reports.newEntries, 1)
  assert.equal(run.record.reports.newFiles, 1)
  assert.equal('names' in run.record.reports, false, 'report names must not be persisted')
})
check('集成：归档卡也计入使用量；归档文件坏 ⇒ usage 无效', () => {
  const all = usageBoard().cards
  const fx = setupFixture({ cards: all.slice(0, 5) })
  mkdirSync(join(fx.ws, '.agents', 'notes'), { recursive: true })
  writeFileSync(join(fx.ws, '.agents', 'notes', 'archive.json'), JSON.stringify({ version: 1, archived: all.slice(5) }))
  assert.equal(runProbe(fx, START).status, 0)
  const run = runProbe(fx, START + 10 * HOUR)
  assert.equal(run.record.usage.cards, 10)
  assert.equal(run.record.usage.distinctSessions, 3)
  writeFileSync(join(fx.ws, '.agents', 'notes', 'archive.json'), JSON.stringify({ version: 1 }))
  const broken = runProbe(fx, START + 15 * HOUR)
  assert.equal(broken.record.usage.valid, false)
  assert.ok(broken.record.usage.errors.includes('board:archive-shape'))
})
check('集成：shell PID 不变但 start time 变化 ⇒ shell-restarted（PID 复用也要抓）', () => {
  const fx = setupFixture()
  assert.equal(runProbe(fx, START).status, 0)
  const processes = JSON.parse(readFileSync(fx.processesPath, 'utf8'))
  processes.processes[0].start = 'y'
  writeFileSync(fx.processesPath, JSON.stringify(processes))
  const run = runProbe(fx, START + 5 * MINUTE)
  assert.equal(run.status, 1)
  assert.equal(run.record.alerts.run['shell-restarted'], 1)
})
check('集成：窗口从未开始也不会无限 pending —— 120h 寿命到点写 summary（不能永远不结束）', () => {
  const fx = setupFixture()
  writeFileSync(fx.processesPath, JSON.stringify({ bootId: 'boot-1', loginSession: '1', processes: [] }))
  writeFileSync(fx.statusPath, fixture('status', 'manager-dead.json'))
  const first = runProbe(fx, START)
  assert.equal(first.status, 0)
  assert.equal(first.record.window.started, false)
  const expired = runProbe(fx, START + 120 * HOUR)
  assert.equal(expired.status, 1)
  assert.equal(expired.record.lifetime.expired, true)
  assert.equal(expired.record.result, 'complete')
  const summary = JSON.parse(readFileSync(fx.summaryJsonPath, 'utf8'))
  assert.equal(summary.window.started, false)
  assert.equal(summary.window.validHours, 0)
  assert.equal(summary.simulated, true)
  assert.equal(summary.selfStop.status, 'simulated-suppressed')
})
check('集成：停掉 dev（进程表空）⇒ manager/shell 缺失告警与 liveness 告警，exit 1', () => {
  const fx = setupFixture()
  assert.equal(runProbe(fx, START).status, 0)
  writeFileSync(fx.processesPath, JSON.stringify({ bootId: 'boot-1', loginSession: '1', processes: [] }))
  writeFileSync(fx.statusPath, fixture('status', 'manager-dead.json'))
  const stopped = runProbe(fx, START + 5 * MINUTE)
  assert.equal(stopped.status, 1)
  assert.ok(stopped.record.alerts.run['process-list-empty'] >= 1)
  assert.ok(stopped.record.alerts.run['manager-not-alive'] >= 1)
})
check('集成：soak 前的 lastError/lastManagerExit 不归因；新 lastError 只计一次', () => {
  const fx = setupFixture({
    statusBody: {
      lastError: 'stale', hasServer: true, managerAlive: true, managerPid: 4242, managerPhase: 'running',
      lastManagerExit: { generation: 1, pid: 999, code: 1, at: 1796256000, detectedBy: 'stdout-eof' },
    },
  })
  const first = runProbe(fx, START)
  assert.equal(first.status, 0, String(first.stderr))
  assert.deepEqual(first.record.alerts.run, {})
  assert.equal(first.record.liveness.lastManagerExitPresent, false, 'pre-soak exit must be baselined')
  writeFileSync(fx.statusPath, JSON.stringify({
    lastError: 'a much longer new error', hasServer: true, managerAlive: true, managerPid: 4242, managerPhase: 'running',
    lastManagerExit: { generation: 1, pid: 999, code: 1, at: 1796256000, detectedBy: 'stdout-eof' },
  }))
  const second = runProbe(fx, START + 5 * MINUTE)
  assert.equal(second.status, 1)
  assert.equal(second.record.alerts.run['last-error-present'], 1)
  const third = runProbe(fx, START + 10 * MINUTE)
  assert.equal(third.status, 0)
  assert.deepEqual(third.record.alerts.run, {}, 'the same persistent error must not be re-counted')
})
check('集成：dry-run 不写任何证据；--liveness-only 可用', () => {
  const fx = setupFixture()
  const run = runProbe(fx, START, ['--dry-run'])
  assert.equal(run.status, 0, String(run.stderr))
  assert.equal(run.record.window.started, true)
  assert.equal(existsSync(fx.statePath), false)
  assert.equal(existsSync(fx.jsonlPath), false)
  const liveness = runProbe(fx, START + 5 * MINUTE, ['--liveness-only'])
  assert.equal(liveness.status, 0)
  assert.equal(liveness.record.usage, null)
})
check('集成：缺 scope / 相对路径 scope / 坏 state ⇒ exit 2（不静默继续）', () => {
  const missing = setupFixture()
  const noScope = runProbe(missing, START, ['--scope', join(missing.dir, 'nope.json')])
  assert.equal(noScope.status, 2)
  assert.equal(noScope.record.error, 'scope-invalid')
  assert.equal(existsSync(missing.statePath), false)
  const relative = setupFixture()
  writeFileSync(relative.scopePath, JSON.stringify({ version: 1, workspaces: ['relative'], userConfirmed: true }))
  const relativeRun = runProbe(relative, START)
  assert.equal(relativeRun.status, 2)
  assert.equal(relativeRun.record.error, 'scope-invalid')
  const corrupt = setupFixture()
  mkdirSync(corrupt.dataDir, { recursive: true })
  writeFileSync(corrupt.statePath, '{"version":1}\n')
  const corruptRun = runProbe(corrupt, START)
  assert.equal(corruptRun.status, 2)
  assert.match(corruptRun.record.error, /^state-/)
})

cleanup()
if (failures > 0) {
  console.error(`FAIL: ${failures} soak self-test(s) failed`)
  process.exitCode = 1
} else {
  console.log('PASS: soak probe self-test')
}
