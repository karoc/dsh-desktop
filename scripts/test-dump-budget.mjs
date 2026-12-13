#!/usr/bin/env node
// 跨 URL dump 预算的**接线**门禁（card-6cffbf64，2026-12-14）。
//
// 为什么需要它：`src-tauri/src/dump_budget.rs` 的 Rust 单测（cargo test --lib /
// rustc --test）只证明「策略函数算得对」，证明不了「壳真的用它」—— 一个没接线的
// 预算在单测里恒绿，磁盘照涨。本文件从**源码文本**钉住接线事实：
//   ① lib.rs 声明模块，预算状态挂在进程级 ServerState（跨 URL 共享的唯一实例）；
//   ② 唯一落点 dump_dsh_web 在解析 pid / 调 MiniDumpWriteDump **之前**过预算；
//   ③ 两条触发路径（壳 watchdog、manager 的 dump-web）都走这个落点并带来源标签；
//   ④ 预算拒绝时仍回执 dump-done（恢复不能被取证预算拖住），且日志明确写出跳过原因。
//
// 可失败性（负向对照）：文件末尾用三份变异源码断言同一套判据**会变红**
// （删掉预算调用 / 把预算挪到 pid 解析之后 / 删掉跳过日志）；
// scripts/test-controls.mjs 另有一条对真实 lib.rs 的注入对照。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const libRs = readFileSync(join(ROOT, 'src-tauri', 'src', 'lib.rs'), 'utf8')
const budgetRs = readFileSync(join(ROOT, 'src-tauri', 'src', 'dump_budget.rs'), 'utf8')

// 取两个标记之间的片段；找不到时返回空串（调用方的断言会因此变红，而不是静默通过）。
function between(text, startMarker, endMarker) {
  const start = text.indexOf(startMarker)
  if (start < 0) return ''
  const end = text.indexOf(endMarker, start + startMarker.length)
  return end > start ? text.slice(start, end) : ''
}

// 接线判据 = 纯函数（真实源码与变异源码共用，避免「夹具和断言各写一套」）。
function wiringProblems(lib) {
  const problems = []
  const need = (ok, msg) => { if (!ok) problems.push(msg) }
  const dump = between(lib, 'fn dump_dsh_web(', 'fn ack_dump_done(')
  const watchdog = between(lib, 'fn start_hang_watchdog', 'fn hang_facts')
  const manager = between(lib, 'Some("dump-web")', 'Some("log")')
  const pidAt = dump.indexOf('web_dump::dsh_web_pid_for_url(')
  const writeAt = dump.indexOf('web_dump::dump_process(')
  const budgetAt = dump.indexOf('budget.try_acquire(')

  need(/^mod dump_budget;$/m.test(lib), 'lib.rs 必须声明 mod dump_budget')
  need(lib.includes('dump_budget: Mutex<dump_budget::DumpBudget>'), 'ServerState 必须持有进程级预算实例')
  need(lib.includes('dump_budget: Mutex::new(dump_budget::DumpBudget::default())'), 'ServerState 必须初始化预算')
  need(dump !== '', '找不到 fn dump_dsh_web 区域')
  need(budgetAt >= 0, 'dump_dsh_web 必须在写盘路径上过预算')
  need(pidAt > 0 && writeAt > pidAt, 'dump_dsh_web 必须先解析 pid 再写盘')
  need(budgetAt >= 0 && pidAt > 0 && budgetAt < pidAt, '预算判定必须在解析 pid / MiniDumpWriteDump 之前（拒绝时不解析 pid）')
  need((dump.match(/try_acquire\(/g) || []).length === 1, 'dump_dsh_web 内只能有一处预算判定（判定与记账同锁原子）')
  need(lib.includes('state.dump_budget.lock()'), '预算必须经 ServerState 的互斥锁读写')
  need(dump.includes('dump_budget::HANG_DUMP_BUDGET'), '调用必须用唯一的策略常量（不另造数字）')
  need(dump.includes('dump SKIPPED by budget'), '跳过 dump 必须记一行可判读的日志')

  const cooldownArm = between(dump, 'DumpDecision::SkipCooldown', 'DumpDecision::SkipExhausted')
  const capArm = between(dump, 'DumpDecision::SkipExhausted', 'let Some(pid)')
  need(cooldownArm.includes('log_line(') && /\.as_secs\(\)/.test(cooldownArm), '冷却跳过日志要带秒数（份数 / 剩余冷却）')
  need(/finish\(app\);/.test(cooldownArm), '冷却跳过仍必须回执 dump-done（恢复不被预算拖住）')
  need(capArm.includes('log_line(') && /finish\(app\);/.test(capArm), '上限跳过必须记日志并回执 dump-done')

  need(watchdog.includes('dump_dsh_web(&app2, &url, "watchdog")'), '壳内 watchdog 必须走 dump_dsh_web 并标记来源')
  need(manager.includes('dump_dsh_web(&app2, &url, "manager")'), 'manager 的 dump-web 请求必须走同一个落点并标记来源')
  need((lib.match(/dump_dsh_web\(/g) || []).length === 3, 'dump_dsh_web 只能是 1 处定义 + 2 条触发路径（不许第 3 条私有 dump 路径）')
  need((lib.match(/web_dump::dump_process\(/g) || []).length === 1, 'MiniDumpWriteDump 只能有一个调用点（否则预算挡不住）')
  return problems
}

let failures = 0
const check = (label, fn) => {
  try { fn(); console.log('ok   ' + label) } catch (err) { failures += 1; console.error('FAIL ' + label + '\n     ' + err.message) }
}

check('纯策略模块可独立编译（只用 std、不引用 crate::）', () => {
  for (const name of ['DUMP_COOLDOWN_SECS', 'DUMP_MAX_PER_PROCESS', 'HANG_DUMP_BUDGET', 'DumpBudgetPolicy', 'DumpDecision']) {
    assert.ok(budgetRs.includes(name), 'dump_budget.rs 必须定义 ' + name)
  }
  assert.ok(/^use std::time::Duration;$/m.test(budgetRs), '只用 std::time::Duration')
  assert.ok(!/\bcrate::/.test(budgetRs), '不得引用 crate::（否则 rustc --test 单文件跑不动）')
  assert.ok(!/^\s*use\s+[^\n]*tauri/m.test(budgetRs) && !/tauri::/.test(budgetRs), '不得依赖 tauri（无 gtk/webkit 的机器也要能跑）')
})

check('接线判据（真实 lib.rs）= 零问题', () => {
  const problems = wiringProblems(libRs)
  assert.deepEqual(problems, [], '接线缺项：' + problems.join('；'))
})

check('负向对照：去掉预算判定 ⇒ 接线判据必须变红', () => {
  const mutated = libRs.replace('budget.try_acquire(dump_budget_now(), &dump_budget::HANG_DUMP_BUDGET)', 'true')
  assert.notEqual(mutated, libRs, '变异未生效（夹具与被测文本已脱钩）')
  assert.ok(wiringProblems(mutated).length > 0, '删掉预算调用后判据仍然全绿 = 假门禁')
})

check('负向对照：预算挪到 pid 解析之后 ⇒ 接线判据必须变红', () => {
  const mutated = libRs.replace(
    '    // 跨 URL 的 dump 预算：判定与记账在**同一把锁**里完成',
    '    let _unused = web_dump::dsh_web_pid_for_url(url, &runtime);\n    // 跨 URL 的 dump 预算：判定与记账在**同一把锁**里完成',
  )
  assert.notEqual(mutated, libRs, '变异未生效（夹具与被测文本已脱钩）')
  const problems = wiringProblems(mutated)
  assert.ok(problems.some((p) => p.includes('之前')), '顺序判据必须抓住「先解析 pid 再判定预算」：' + problems.join('；'))
})

check('负向对照：删掉跳过日志 ⇒ 接线判据必须变红', () => {
  const mutated = libRs.replaceAll('dump SKIPPED by budget', 'dump skipped')
  assert.notEqual(mutated, libRs, '变异未生效（夹具与被测文本已脱钩）')
  assert.ok(wiringProblems(mutated).length > 0, '没有跳过日志时判据仍然全绿 = 假门禁')
})

if (failures) {
  console.error('\nFAILED: dump-budget 接线门禁 ' + failures + ' 项')
  process.exit(1)
}
console.log('\nPASS: dump-budget 接线门禁（预算在唯一落点、两条触发路径、跳过必回执，含 3 份变异自证）')
