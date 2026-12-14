#!/usr/bin/env node
// 导航恢复（2026-12-13 Chrome 错误页 / 2026-12-14 停在启动页）的源码接线门禁。
//
// 为什么是源码断言：导航行为只能在 WebView2 真机上复现（Linux CI 没有 WebView2），
// 判定逻辑本身在 src-tauri/src/nav_recovery.rs 里由 rustc --test / cargo test --lib
// 覆盖；这里钉住"决策真的被接线了"——纯函数再对，调用点漏接也等于没修。
//
// 可失败性（mutation 自检，见文件末尾）：本脚本先对真实源码做审计，再逐个注入
// 已知缺陷（删逃逸臂 / 删探测 / 调换停车顺序 / 去掉启动页抑制 / 给纯模块塞 tauri），
// 断言审计**必须变红**。恒真的门禁等于没有门禁。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8')

const FILES = {
  lib: read('src-tauri/src/lib.rs'),
  mod: read('src-tauri/src/nav_recovery.rs'),
  app: read('src/app.js'),
}

const ESCAPE_LOG = 'nav-fallback: escape -> launcher after {attempts} automatic reloads without client-ready'
const PARKED_LOG = 'parked on launcher; awaiting manual retry'

/// 审计：返回失败项（空数组 = 绿）。所有断言都对着真实源码文本。
function audit(src) {
  const fails = []
  const need = (ok, msg) => { if (!ok) fails.push(msg) }

  // ── 纯模块存在且零 tauri 依赖（只有 rustc 的机器也能跑同一批断言）──
  need(/^mod nav_recovery;$/m.test(src.lib), 'lib.rs 必须声明 mod nav_recovery')
  need(!/tauri::/.test(src.mod), 'nav_recovery.rs 必须零 tauri 依赖（否则 rustc --test 跑不动）')
  need(/pub\(crate\) fn plan_recovery\(/.test(src.mod), 'nav_recovery.rs 必须导出纯决策函数 plan_recovery')
  need(/pub\(crate\) const NAV_ESCAPE_AFTER_ATTEMPTS: u32 = 3;/.test(src.mod), '逃逸阈值必须是 3（与 3s 快速回路对齐）')
  for (const t of [
    'fn no_escape_before_the_threshold',
    'fn no_escape_without_a_known_launcher_page',
    'fn escape_budget_is_capped',
    'fn target_down_never_starts_a_pending_navigation',
    'fn automatic_reloads_stop_at_the_cap_and_enter_terminal_state',
  ]) need(src.mod.includes(t), `nav_recovery.rs 缺少负向对照/上限测试：${t}`)

  // ── 兜底线程：探测门 + 逃逸 + 终态停车都接了线 ──
  need(
    /state\.tick_with_target\(\s*ready,\s*last_nav\.elapsed\(\)\.as_secs\(\),\s*launcher\.is_some\(\),\s*target,?\s*\)/s.test(src.lib),
    'tick_with_target 必须收到 launcher 可用性与三态 target（否则逃逸/探测门形同虚设）'
  )
  need(/web_dump::probe_liveness\(\s*&live,/.test(src.lib), '导航前必须探测 live URL 是否应答 HTTP')
  need(/Duration::from_millis\(3000\)/.test(src.lib), '导航探测预算必须是 3000ms（线上 401 首字节实测 1.19s，800ms 会误判 down）')
  need(/TargetState::Slow/.test(src.lib), 'Slow 探测结果必须被映射接线（忙目标不得当 down）')
  need(/fn tick_with_target\(/.test(src.mod), 'nav_recovery 必须提供三态 tick_with_target')
  need(/if target == TargetState::Slow \{/.test(src.mod), 'Slow 必须单独处理（不得走 Unreachable 的逃逸路径）')
  need(/fn slow_target_fails_open_once_then_holds_without_escaping/.test(src.mod), 'Slow 回归测试必在')
  need(/NavFallbackStep::TargetDown => \{/.test(src.lib), 'TargetDown 必须有调用点（不导航、只前移退避）')
  const targetDownArm = src.lib.split('NavFallbackStep::TargetDown => {')[1] || ''
  need(/last_nav = std::time::Instant::now\(\)/.test(targetDownArm.split('}')[0] || ''), 'TargetDown 调用点必须前移退避基准，否则每 1.5s 探测一次')
  need(src.lib.includes(ESCAPE_LOG), '逃逸必须留痕且只带 attempts（token/URL 不进日志）')
  need(/NavFallbackStep::EscapeToLauncher => \{/.test(src.lib), '逃逸臂必须接在兜底线程的 match 里')
  const giveUpArm = src.lib.split('NavFallbackStep::GiveUp { park_on_launcher } => {')[1] || ''
  need(giveUpArm.length > 0, 'GiveUp 臂必须存在')
  const setErrAt = giveUpArm.indexOf('set_nav_fallback_error(&nav_app, attempts)')
  const parkNavAt = giveUpArm.indexOf('w.navigate(target)')
  need(setErrAt >= 0, 'GiveUp 臂必须写终态横幅')
  need(parkNavAt > setErrAt, '必须先写横幅再停车：启动页 chrome 注入时就能读到「重试加载」')
  need(
    /if park_on_launcher \{\s*launcher\.clone\(\)\s*\} else \{\s*None\s*\}/.test(giveUpArm),
    '停车必须受 park_on_launcher 约束（没有启动页时不得盲导航）'
  )
  need(giveUpArm.includes(PARKED_LOG), '终态日志必须如实区分已停车 / 无启动页可停')
  // token 不得进新增日志：逃逸行只有 {attempts}；停车行的插值参数是两个静态串。
  for (const line of [ESCAPE_LOG, PARKED_LOG]) {
    need(!/https?:\/\//.test(line) && !/\{live\}|\{url\}|\{target\}/.test(line), `新增日志行不得插值 URL：${line}`)
  }
  need(/launcher_recovery_url\(\)/.test(src.lib), '启动页目标必须经 launcher_recovery_url()（带 #nav-recovery 抑制）')
  need(/NAV_RECOVERY_FRAGMENT: &str = "nav-recovery"/.test(src.lib), '恢复片段必须与 app.js 的同名约定一致')
  // ── 守卫上限（不再 30s 无限重试）──
  need(/nav_guard_exhausted\(attempts\)/.test(src.lib), 'nav-guard 必须使用同目标重试上界')

  // ── 启动页：恢复态必须抑制自己的自动跳转（否则 1s 内又跳回死 URL）──
  need(/const navRecovering = location\.hash === NAV_RECOVERY_HASH/.test(src.app), 'app.js 必须识别 #nav-recovery')
  const serverUrlArm = src.app.split("listen('server-url'")[1] || ''
  need(/if \(navRecovering\) \{[^}]*return;/.test(serverUrlArm.split('window.location.href = url')[0] || ''), 'server-url 监听必须在跳转前抑制恢复态')
  const pollArm = src.app.split("setInterval(async () => {")[1] || ''
  need(/if \(navRecovering\) \{[^}]*clearInterval\(navTimer\);\s*return;/.test(pollArm.split("invoke('get_shell_state')")[0] || ''), '启动页轮询必须在恢复态停止抢导航')
  return fails
}

let failures = 0
const report = (label, fails) => {
  if (fails.length === 0) { console.log('ok   ' + label) ; return }
  failures += 1
  console.error('FAIL ' + label)
  for (const f of fails) console.error('     ' + f)
}

report('真实源码：导航恢复接线完整', audit(FILES))

// ── mutation 负向对照：每个注入的缺陷都必须让 audit 变红 ──
const mutations = [
  ['删掉逃逸臂', 'lib', (s) => s.replace(/NavFallbackStep::EscapeToLauncher => \{[\s\S]*?\n\s*\}/, 'NavFallbackStep::EscapeToLauncher => {}')],
  ['删掉目标探测', 'lib', (s) => s.replace(/web_dump::probe_liveness\(\s*&live,\s*std::time::Duration::from_millis\(3000\),?\s*\)/, 'web_dump::ProbeOutcome::Answered')],
  ['Slow 当 down 处理', 'mod', (s) => s.replace('if target == TargetState::Slow {', 'if false { // mutation-control')],
  ['调换停车顺序（先导航后写横幅）', 'lib', (s) => {
    // 把横幅写行挪到停车导航之后：启动页 chrome 注入时读不到横幅，会漏一帧。
    const setErr = /set_nav_fallback_error\(&nav_app, attempts\);\n/
    const nav = /(let _ = w\.navigate\(target\.clone\(\)\);\n)/
    return s
      .replace(setErr, '')
      .replace(nav, '$1                                set_nav_fallback_error(&nav_app, attempts);\n')
  }],
  ['去掉启动页抑制', 'app', (s) => s.replace(/if \(navRecovering\) \{\s*\/\/[^\n]*\n\s*setState[^\n]*\n\s*return;\s*\}/, '')],
  ['给纯模块塞 tauri 依赖', 'mod', (s) => s + '\nfn _x() -> tauri::Url { unreachable!() }\n'],
]
for (const [label, file, mutate] of mutations) {
  const mutated = { ...FILES, [file]: mutate(FILES[file]) }
  assert.notEqual(mutated[file], FILES[file], `mutation 必须真的改动源码：${label}`)
  const fails = audit(mutated)
  report(`负向对照：${label} ⇒ 必须红`, fails.length === 0 ? ['注入缺陷后审计仍然全绿（恒真门禁）'] : [])
}

if (failures > 0) {
  console.error(`\n导航恢复门禁失败：${failures} 项`)
  process.exit(1)
}
console.log('\n导航恢复门禁通过（含 6 个 mutation 负向对照）')
