#!/usr/bin/env node
// 纯逻辑门禁：scripts/lib/watchdog-policy.mjs 的阈值与判定。
//
// 背景（2026-11-17 插件页首开卡顿）：dsh 0.2.2 首次打开 Plugins 页会让 dsh web 的
// 事件循环同步扫盘 2-12s（上游 metaOf→dictionariesOf 无缓存，三条 RPC 各跑一遍），
// 旧判据「连续 3 次 × 1.5s 探针超时 ⇒ dump + 重启」把一次自恢复的停顿升级成重启，
// 用户会话被中断、留下 357MB dump。本套件钉死两条防线：
//   ① 启动宽限（120s）内要 5 次 miss / ≈15s，宽限外维持 3 次 / ≈9s；
//   ② 判定全部来自纯函数，阈值只此一份（manager 不再硬编码）。
//
// 可失败性：这些断言都对着真实导出值；把 STARTUP_MISS_LIMIT 改回 3、把
// STARTUP_GRACE_MS 改成 0，或把 decide 的 AND 改成 OR，本文件立刻变红。
import assert from 'node:assert/strict'
import {
  decideWatchdogRestart, watchdogThresholds,
  WATCHDOG_TICK_MS, STARTUP_GRACE_MS, STARTUP_MISS_LIMIT, STARTUP_MIN_WINDOW_MS,
  STEADY_MISS_LIMIT, STEADY_MIN_WINDOW_MS, PRE_DUMP_PATIENCE_MS, STARTUP_MUTE_MS,
  decidePatienceExtension, STALL_BUSY_CEILING_MS, STALL_SAMPLE_MS, STALL_PROBE_TIMEOUT_MS, STALL_MIN_BUSY_RATIO,
  STARTUP_STALL_BUSY_CEILING_MS, stallBusyCeilingMs,
  watchdogGivesUp, MAX_WATCHDOG_RESTARTS,
} from './lib/watchdog-policy.mjs'

let failures = 0
const check = (label, fn) => {
  try { fn(); console.log('ok   ' + label) } catch (err) { failures += 1; console.error('FAIL ' + label + '\n     ' + err.message) }
}

check('阈值常数自洽（宽限内比宽限外更宽，窗口与 tick 对齐）', () => {
  assert.equal(WATCHDOG_TICK_MS, 3000)
  assert.equal(STARTUP_GRACE_MS, 120000)
  assert.equal(STARTUP_MUTE_MS, 30000)
  assert.equal(PRE_DUMP_PATIENCE_MS, 15000)
  assert.ok(STARTUP_MISS_LIMIT > STEADY_MISS_LIMIT, '启动宽限内必须比宽限外更宽松')
  assert.equal(STARTUP_MIN_WINDOW_MS, STARTUP_MISS_LIMIT * WATCHDOG_TICK_MS)
  assert.equal(STEADY_MIN_WINDOW_MS, STEADY_MISS_LIMIT * WATCHDOG_TICK_MS)
})

check('相位：刚好 120s 算宽限外，119999ms 算宽限内', () => {
  assert.equal(watchdogThresholds(0).phase, 'startup')
  assert.equal(watchdogThresholds(STARTUP_GRACE_MS - 1).phase, 'startup')
  assert.equal(watchdogThresholds(STARTUP_GRACE_MS).phase, 'steady')
  assert.equal(watchdogThresholds(300000).phase, 'steady')
  assert.equal(watchdogThresholds(-1).phase, 'steady', '非法输入按宽限外处理，不能放宽')
  assert.equal(watchdogThresholds(Number.NaN).phase, 'steady')
})

check('宽限外：3 次 miss ⇒ 重启（历史行为不变）', () => {
  const d = decideWatchdogRestart({ elapsedSinceStartMs: 300000, consecutiveMisses: 3 })
  assert.equal(d.restart, true)
  assert.equal(d.missLimit, 3)
  assert.equal(d.windowMs, 9000)
  assert.match(d.reason, /steady/)
})

check('宽限外：2 次 miss ⇒ 不重启', () => {
  const d = decideWatchdogRestart({ elapsedSinceStartMs: 300000, consecutiveMisses: 2 })
  assert.equal(d.restart, false)
})

check('宽限外：3 次 miss 但窗口不足 9s ⇒ 不重启（快连失败不算挂起）', () => {
  const d = decideWatchdogRestart({ elapsedSinceStartMs: 300000, consecutiveMisses: 3, missWindowMs: 8999 })
  assert.equal(d.restart, false)
  const ok = decideWatchdogRestart({ elapsedSinceStartMs: 300000, consecutiveMisses: 3, missWindowMs: 9000 })
  assert.equal(ok.restart, true)
})

check('启动宽限内：4 次 miss 不重启（旧判据会误报）', () => {
  const d = decideWatchdogRestart({ elapsedSinceStartMs: 60000, consecutiveMisses: 4 })
  assert.equal(d.restart, false)
  assert.equal(d.missLimit, 5)
})

check('启动宽限内：5 次 miss ⇒ 重启（安全边界没被堵死）', () => {
  const d = decideWatchdogRestart({ elapsedSinceStartMs: 60000, consecutiveMisses: 5 })
  assert.equal(d.restart, true)
  assert.equal(d.windowMs, 15000)
})

check('窗口由 miss 间隔推导：2.5s 间隔 × 5 次 = 12.5s < 15s ⇒ 不重启', () => {
  const d = decideWatchdogRestart({ elapsedSinceStartMs: 60000, consecutiveMisses: 5, missIntervalMs: 2500 })
  assert.equal(d.windowMs, 12500)
  assert.equal(d.restart, false)
})

check('0 / 负数 / 非有限 miss 数 ⇒ 永不重启', () => {
  for (const misses of [0, -1, Number.NaN, undefined]) {
    const d = decideWatchdogRestart({ elapsedSinceStartMs: 300000, consecutiveMisses: misses })
    assert.equal(d.restart, false, 'misses=' + String(misses))
  }
})

check('reason 带相位与计数，可直接进日志判读', () => {
  const d = decideWatchdogRestart({ elapsedSinceStartMs: 300000, consecutiveMisses: 3 })
  assert.match(d.reason, /^steady: 3 miss\(es\) over 9000ms/)
  const s = decideWatchdogRestart({ elapsedSinceStartMs: 60000, consecutiveMisses: 4 })
  assert.match(s.reason, /^startup: 4\/5 miss\(es\)/)
})


check('扩展耐心：busy ≥10% 单核 ⇒ extend；<10% ⇒ idle', () => {
  const busy = decidePatienceExtension({ waitedMs: 26000, cpuDeltaMs: 3500, sampleWindowMs: 5000 })
  assert.equal(busy.action, 'extend')
  assert.equal(Math.round(busy.cpuRatio * 100), 70)
  const boundary = decidePatienceExtension({ waitedMs: 26000, cpuDeltaMs: 500, sampleWindowMs: 5000 })
  assert.equal(boundary.action, 'extend', '恰好 10% 必须算 busy（>= 边界）')
  const idle = decidePatienceExtension({ waitedMs: 26000, cpuDeltaMs: 499, sampleWindowMs: 5000 })
  assert.equal(idle.action, 'idle')
})

check('扩展耐心：CPU 不可用（null/NaN/零窗口）⇒ unknown（退回原边界）', () => {
  for (const cpuDeltaMs of [null, undefined, Number.NaN, 'x']) {
    const v = decidePatienceExtension({ waitedMs: 26000, cpuDeltaMs, sampleWindowMs: 5000 })
    assert.equal(v.action, 'unknown', String(cpuDeltaMs))
    assert.equal(v.cpuRatio, null)
  }
  const zero = decidePatienceExtension({ waitedMs: 26000, cpuDeltaMs: 3500, sampleWindowMs: 0 })
  assert.equal(zero.action, 'unknown')
})

check('扩展耐心：ceiling 边界（60s 起算、含非法的 waited）', () => {
  const atCeiling = decidePatienceExtension({ waitedMs: STALL_BUSY_CEILING_MS, cpuDeltaMs: 3500 })
  assert.equal(atCeiling.action, 'ceiling')
  const over = decidePatienceExtension({ waitedMs: STALL_BUSY_CEILING_MS + 1, cpuDeltaMs: 3500 })
  assert.equal(over.action, 'ceiling')
  const justBefore = decidePatienceExtension({ waitedMs: STALL_BUSY_CEILING_MS - 1, cpuDeltaMs: 3500 })
  assert.equal(justBefore.action, 'extend')
  const negative = decidePatienceExtension({ waitedMs: -5, cpuDeltaMs: 3500 })
  assert.equal(negative.action, 'extend')
})

check('扩展耐心：负 CPU 夹到 0 ⇒ idle；多核 >100% ⇒ extend', () => {
  assert.equal(decidePatienceExtension({ waitedMs: 26000, cpuDeltaMs: -100 }).action, 'idle')
  const multi = decidePatienceExtension({ waitedMs: 26000, cpuDeltaMs: 9000, sampleWindowMs: 5000 })
  assert.equal(multi.action, 'extend')
  assert.equal(Math.round(multi.cpuRatio * 100), 180)
})

check('扩展耐心：阈值常数自洽（60s ceiling / 5s 采样 / 5s 探针 / 10% busy）', () => {
  assert.equal(STALL_BUSY_CEILING_MS, 60000)
  assert.equal(STARTUP_STALL_BUSY_CEILING_MS, 180000)
  assert.equal(STALL_SAMPLE_MS, 5000)
  assert.equal(STALL_PROBE_TIMEOUT_MS, 5000)
  assert.equal(STALL_MIN_BUSY_RATIO, 0.1)
  assert.ok(STALL_BUSY_CEILING_MS > PRE_DUMP_PATIENCE_MS, 'ceiling 必须大于首次耐心窗口，否则扩展没有空间')
  assert.ok(STARTUP_STALL_BUSY_CEILING_MS > STALL_BUSY_CEILING_MS, '启动 ceiling 必须比 steady 更宽（冷启动 CPU 可烧 70s+）')
})

check('启动相位：stallBusyCeilingMs 按 URL arm 以来时间选 ceiling（120s 边界同源）', () => {
  assert.equal(stallBusyCeilingMs(0), STARTUP_STALL_BUSY_CEILING_MS)
  assert.equal(stallBusyCeilingMs(STARTUP_GRACE_MS - 1), STARTUP_STALL_BUSY_CEILING_MS)
  assert.equal(stallBusyCeilingMs(STARTUP_GRACE_MS), STALL_BUSY_CEILING_MS)
  assert.equal(stallBusyCeilingMs(300000), STALL_BUSY_CEILING_MS)
  // 非法输入一律按 steady 处理：坏调用不得放宽边界。
  assert.equal(stallBusyCeilingMs(-1), STALL_BUSY_CEILING_MS)
  assert.equal(stallBusyCeilingMs(Number.NaN), STALL_BUSY_CEILING_MS)
  // 与 miss 阈值同相位：ceiling 的选择边界就是 watchdogThresholds 的 startup 边界。
  assert.equal(stallBusyCeilingMs(60000), STARTUP_STALL_BUSY_CEILING_MS)
  assert.equal(watchdogThresholds(60000).phase, 'startup')
})

check('启动忙 90s 不重启（按启动 ceiling 180s 继续等）', () => {
  const ceiling = stallBusyCeilingMs(30000) // URL 刚 arm 30s：仍在启动宽限内
  assert.equal(ceiling, STARTUP_STALL_BUSY_CEILING_MS)
  const v = decidePatienceExtension({ waitedMs: 90000, cpuDeltaMs: 3500, sampleWindowMs: 5000, ceilingMs: ceiling })
  assert.equal(v.action, 'extend', '启动阶段忙 90s 被当成到顶 = 会在 warmup 中途 dump+重启（2026-12-14 事故复现）')
  // 只要还忙，启动宽限内可以一直等到 180s；到点才走原边界。
  assert.equal(decidePatienceExtension({ waitedMs: 179999, cpuDeltaMs: 3500, ceilingMs: ceiling }).action, 'extend')
  assert.equal(decidePatienceExtension({ waitedMs: 180000, cpuDeltaMs: 3500, ceilingMs: ceiling }).action, 'ceiling')
})

check('宽限外忙 60s 照旧重启（steady ceiling 不回退）', () => {
  const ceiling = stallBusyCeilingMs(300000)
  assert.equal(ceiling, STALL_BUSY_CEILING_MS)
  assert.equal(decidePatienceExtension({ waitedMs: 60000, cpuDeltaMs: 3500, sampleWindowMs: 5000, ceilingMs: ceiling }).action, 'ceiling')
  assert.equal(decidePatienceExtension({ waitedMs: 59999, cpuDeltaMs: 3500, sampleWindowMs: 5000, ceilingMs: ceiling }).action, 'extend')
})

check('负向对照：恒定 60s 的实现在"启动忙 90s"上必须判错（证明上面的断言可失败）', () => {
  // 旧实现形态：不论相位都返回 steady ceiling。它不是本模块的导出，而是这里
  // 特意写下的"坏实现"，用来证明上一条断言不是恒真。
  const constantCeiling = () => STALL_BUSY_CEILING_MS
  const elapsed = 30000 // 启动宽限内
  const bad = decidePatienceExtension({ waitedMs: 90000, cpuDeltaMs: 3500, sampleWindowMs: 5000, ceilingMs: constantCeiling() })
  assert.equal(bad.action, 'ceiling', '恒定 60s 在启动忙 90s 时必须判"到顶"，否则负向对照无效')
  const good = decidePatienceExtension({ waitedMs: 90000, cpuDeltaMs: 3500, sampleWindowMs: 5000, ceilingMs: stallBusyCeilingMs(elapsed) })
  assert.equal(good.action, 'extend')
  assert.notEqual(bad.action, good.action, '相位感知与恒定 60s 结果相同 = 启动 ceiling 是摆设')
})

check('连续重启熔断：0/1 次不熔断，2 次起熔断（NaN 不熔断）', () => {
  assert.equal(MAX_WATCHDOG_RESTARTS, 2)
  assert.equal(watchdogGivesUp(0), false)
  assert.equal(watchdogGivesUp(1), false)
  assert.equal(watchdogGivesUp(2), true)
  assert.equal(watchdogGivesUp(3), true)
  assert.equal(watchdogGivesUp(NaN), false)
})

if (failures) {
  console.error('\nFAILED: watchdog-policy 纯逻辑门禁 ' + failures + ' 项')
  process.exit(1)
}
console.log('\nPASS: watchdog-policy（启动宽限 5 miss/15s、宽限外 3 miss/9s、边界与非法输入）')
