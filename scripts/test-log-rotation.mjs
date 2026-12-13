#!/usr/bin/env node
// 日志/取证留存的体积上界门禁（2026-12-14，P2-2 / card-4db27c67）。
//
// 背景：三份只增不减的现场会长期吃盘 ——
//   · <runtime>/manager.log：manager 的 log() 直接 append，无轮转；
//   · <app_data>/dsh-desktop-session.log：lib.rs 的 log_line 直接 append，无轮转；
//   · <runtime>/reports/report.*.json：Node 崩溃报告，retention 只覆盖 dshweb-hang-*.dmp。
// 磁盘写满后 manager/dsh/壳的写入会连锁失败（reports 1381MB 事故同一形态）。
//
// 本套件证明三件事真的接线、而且可失败：
//   1. manager.log：真源 --self-test-log-rotation 逐场景绿（2MiB 轮转 / 当前 + .1 /
//      边界 / fail-open / 负向对照）；
//   2. session.log + report.*.json：Rust 侧的策略与接线是**单一来源**（源码契约），
//      策略数字被改大/改没 ⇒ 本套件变红；Rust 单测在本机有 rustc 时直接跑（CI 由
//      check job 的 cargo test --lib 执行同一批断言），没有 rustc 时响亮地标注覆盖缺口；
//   3. 变异自证：在临时副本上禁用轮转 / 忽略上限 / 丢掉 fail-open / 让备份数不受约束，
//      自检必须各自变红（变异只发生在临时副本，仓库文件不动）。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = join(ROOT, 'scripts', 'server-manager.mjs')
const MODULE = join(ROOT, 'scripts', 'lib', 'log-rotation.mjs')
const COPY = join(ROOT, 'src-tauri', 'resources', 'manager', 'lib', 'log-rotation.mjs')
const MANAGER_COPY = join(ROOT, 'src-tauri', 'resources', 'manager', 'server-manager.mjs')
const RETENTION = join(ROOT, 'src-tauri', 'src', 'retention.rs')
const LIB_RS = join(ROOT, 'src-tauri', 'src', 'lib.rs')
const WEB_DUMP = join(ROOT, 'src-tauri', 'src', 'web_dump.rs')
const LOG_ROTATION_RS = join(ROOT, 'src-tauri', 'src', 'log_rotation.rs')
const work = mkdtempSync(join(tmpdir(), 'dsh-log-rotation-suite-'))
const PATCH = join(work, 'patch.yml')
writeFileSync(PATCH, '- insert: []\n')

let runSeq = 0
/** 跑一份 manager 的 --self-test-log-rotation，返回 { status, stdout, stderr }。 */
function runSelfTest(scriptPath, extraEnv = {}) {
  const runtime = join(work, 'runtime-' + (++runSeq))
  const args = [
    scriptPath,
    '--self-test-log-rotation',
    '--runtime-dir', runtime,
    '--resource-dir', join(ROOT, 'src-tauri', 'resources'),
    '--patch', PATCH,
  ]
  try {
    const stdout = execFileSync(process.execPath, args, {
      cwd: work,
      encoding: 'utf8',
      env: { ...process.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { status: 0, stdout, stderr: '' }
  } catch (err) {
    return { status: err.status ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' }
  }
}

let failures = 0
const check = (label, fn) => {
  try {
    fn()
    console.log('ok   ' + label)
  } catch (err) {
    failures += 1
    console.error('FAIL ' + label + '\n     ' + err.message)
  }
}

try {
  // ── 1. 真源自检：每个场景必须独立绿 ─────────────────────────────────────
  const real = runSelfTest(SCRIPT)
  check('真源 --self-test-log-rotation 退出 0', () => assert.equal(real.status, 0, real.stderr || real.stdout))
  check('自检覆盖 6 个场景并全部 PASS', () => {
    for (const name of [
      '预存文件超过 2MiB',
      '跨过阈值自动轮转',
      '只保留当前 + .1',
      '恰好填满不轮转',
      '轮转失败不阻断写入',
      '负向对照',
    ]) assert.ok(real.stdout.includes(name), '自检输出缺少场景：' + name)
    assert.match(real.stdout, /log-rotation self-test: 6\/6 passed/)
  })

  // ── 2. 接线契约（纯文本也算判据：这些数字/调用点没有第二个定义处）────────
  const managerSource = readFileSync(SCRIPT, 'utf8')
  check('log() 走 appendWithRotation（不是直接 appendFileSync）', () => {
    assert.match(managerSource, /import \{ appendWithRotation \} from '\.\/lib\/log-rotation\.mjs'/)
    const start = managerSource.indexOf('function log(line) {')
    const end = managerSource.indexOf('\n}\n', start)
    assert.ok(start > 0 && end > start, '找不到 log() 的实现')
    const body = managerSource.slice(start, end)
    assert.ok(body.includes('appendWithRotation('), 'log() 没有接轮转')
    assert.ok(!body.includes('appendFileSync('), 'log() 仍在直接 append（轮转被绕过）')
    assert.match(managerSource, /const MANAGER_LOG_MAX_BYTES = 2 \* 1024 \* 1024/)
    assert.match(managerSource, /const MANAGER_LOG_KEEP_BACKUPS = 1/)
  })
  check('模块与随包副本都存在（字节一致性由 test-copy-consistency 统一守）', () => {
    assert.ok(existsSync(MODULE), 'scripts/lib/log-rotation.mjs 不存在')
    assert.ok(existsSync(COPY), 'resources/manager/lib/log-rotation.mjs 不存在（跑 npm run sync:resources）')
    assert.ok(existsSync(MANAGER_COPY), 'resources/manager/server-manager.mjs 不存在')
  })
  check('轮转语义写死在模块里：严格大于上限、备份后移、fail-open', () => {
    const moduleSource = readFileSync(MODULE, 'utf8')
    assert.match(moduleSource, /current \+ incoming > maxBytes/, '触发条件不是“当前 + 本次写入 > 上限”')
    assert.match(moduleSource, /for \(let index = backups - 1; index >= 1; index -= 1\)/, '备份没有按索引后移')
    assert.match(moduleSource, /catch \{\s*\n\s*\/\/ fail-open-ok:/, '轮转失败没有 fail-open 分支')
  })

  // ── 3. Rust 侧：session.log 轮转 + report.*.json 留存（单一来源）──────────
  const retentionSource = readFileSync(RETENTION, 'utf8')
  const libSource = readFileSync(LIB_RS, 'utf8')
  check('session.log 轮转：2MiB + 当前 + .1，且 log_line 先轮转后追加', () => {
    const rotationSource = readFileSync(LOG_ROTATION_RS, 'utf8')
    assert.match(rotationSource, /SESSION_LOG_MAX_BYTES: u64 = 2 \* 1024 \* 1024/)
    assert.match(rotationSource, /SESSION_LOG_KEEP_BACKUPS: usize = 1/)
    assert.match(rotationSource, /pub\(crate\) fn rotate_if_needed/)
    const start = libSource.indexOf('fn log_line(data_dir: &std::path::Path, msg: &str) {')
    assert.ok(start > 0, '找不到 log_line')
    const end = libSource.indexOf('\n}\n', start)
    const body = libSource.slice(start, end)
    const rotateAt = body.indexOf('log_rotation::rotate_if_needed(')
    const openAt = body.indexOf('OpenOptions::new()')
    assert.ok(rotateAt > 0, 'log_line 没有接 session.log 轮转')
    assert.ok(openAt > rotateAt, '轮转必须在打开追加句柄之前（先轮转，再写当前文件）')
  })
  check('report.*.json 留存：10 份 + 14 天 + 总量上限，且按 mtime 排序（不是文件名里的 seq）', () => {
    assert.match(retentionSource, /NODE_REPORT_KEEP: usize = 10/)
    assert.match(retentionSource, /NODE_REPORT_MAX_AGE_DAYS: u64 = 14/)
    assert.match(retentionSource, /NODE_REPORT_TOTAL_CAP_BYTES: u64 = [0-9 *]+/)
    assert.match(retentionSource, /NODE_REPORT_POLICY: RetentionPolicy = RetentionPolicy \{/)
    assert.match(retentionSource, /keep_newest: NODE_REPORT_KEEP/)
    assert.match(retentionSource, /NODE_REPORT_PREFIX: &str = "report\."/)
    assert.match(retentionSource, /enum Recency/, '缺少排序维度（report 名的尾部 seq 不是时间）')
    assert.match(retentionSource, /PruneOrder::Mtime|Recency::Mtime/, 'report 留存没有按 mtime 排序')
  })
  check('lib.rs 真的执行 report 留存（启动 + 手动清理两处）', () => {
    const hits = [...libSource.matchAll(/prune_node_reports\(/g)].length
    assert.ok(hits >= 2, `prune_node_reports 在 lib.rs 只出现 ${hits} 次（应有启动清理与手动清理两处）`)
    const webDumpSource = readFileSync(WEB_DUMP, 'utf8')
    assert.match(webDumpSource, /retention::prune_node_reports\(dir, SystemTime::now\(\)\)/, 'web_dump 没有转发到 retention')
  })
  const rustc = (() => {
    const candidates = [process.env.RUSTC, 'rustc', join(homedir(), '.cargo', 'bin', 'rustc')].filter(Boolean)
    for (const candidate of candidates) {
      try {
        execFileSync(candidate, ['--version'], { stdio: 'ignore' })
        return candidate
      } catch { /* 没装就不是这里报错，换个候选路径 */ }
    }
    return null
  })()
  if (rustc) {
    for (const [label, file] of [['log_rotation.rs', LOG_ROTATION_RS], ['retention.rs', RETENTION]]) {
      check(`Rust 单测通过：${label}（rustc --test）`, () => {
        const exe = join(work, 'rust-' + label.replace(/[^a-z0-9]/gi, '_'))
        execFileSync(rustc, ['--edition', '2021', '--test', file, '-o', exe], { stdio: 'pipe' })
        const out = execFileSync(exe, [], { encoding: 'utf8' })
        assert.match(out, /test result: ok\./, out + '\n' + label)
      })
    }
  } else {
    console.error('SKIP: 本机找不到 rustc ⇒ Rust 单测未在本地执行（覆盖缺口；CI check job 的 cargo test --lib 会跑同一批断言）')
  }

  // ── 4. 变异自证：改坏一处 ⇒ 自检必须变红 ─────────────────────────────────
  function runMutation(label, transform) {
    const dir = join(work, 'mut-' + label)
    cpSync(join(ROOT, 'scripts'), join(dir, 'scripts'), { recursive: true })
    const entry = join(dir, 'scripts', 'server-manager.mjs')
    const moduleEntry = join(dir, 'scripts', 'lib', 'log-rotation.mjs')
    const before = { entry: readFileSync(entry, 'utf8'), module: readFileSync(moduleEntry, 'utf8') }
    const { entry: entryNext, module: moduleNext } = transform(before)
    const entryChanged = entryNext !== before.entry
    const moduleChanged = moduleNext !== undefined && moduleNext !== before.module
    assert.ok(entryChanged || moduleChanged, '变异 ' + label + ' 没有改动任何字节（锚点漂移 ⇒ 变异自证无效）')
    if (moduleNext !== undefined) writeFileSync(moduleEntry, moduleNext)
    writeFileSync(entry, entryNext)
    return runSelfTest(entry)
  }

  check('变异 ① 禁用轮转（log() 退回裸 append）⇒ 自检必红', () => {
    const r = runMutation('rotation-disabled', (s) => ({
      entry: s.entry.replace(
        'appendWithRotation(join(args.runtimeDir, \'manager.log\')',
        '((p, t) => { appendFileSync(p, t); return { rotated: false } })(join(args.runtimeDir, \'manager.log\')',
      ),
      module: s.module,
    }))
    assert.notEqual(r.status, 0, '轮转被禁用后自检仍然通过 = 假门禁（manager.log 会继续无限增长）')
    assert.match(r.stdout + r.stderr, /没有轮转出 \.1/)
  })
  check('变异 ② 忽略体积上限 ⇒ 自检必红', () => {
    const r = runMutation('bound-ignored', (s) => ({
      entry: s.entry,
      module: s.module.replace(
        '  return current > 0 && current + incoming > maxBytes',
        '  return false // mutation-control: 忽略体积上限',
      ),
    }))
    assert.notEqual(r.status, 0, '忽略上限后自检仍然通过 = 体积无上界无人守')
    assert.match(r.stdout + r.stderr, /没有轮转出 \.1/)
  })
  check('变异 ③ 轮转失败不再 fail-open（改成抛出）⇒ 自检必红', () => {
    const r = runMutation('no-fail-open', (s) => ({
      entry: s.entry,
      module: s.module.replace(
        '      error = errorText(err)',
        '      throw err // mutation-control: 轮转失败不再 fail-open',
      ),
    }))
    assert.notEqual(r.status, 0, '轮转失败改成抛出后自检仍然通过 = fail-open 无人守')
    assert.match(r.stdout + r.stderr, /轮转失败/)
  })
  check('变异 ④ 备份份数不受 keep 约束（留下 .2）⇒ 自检必红', () => {
    const r = runMutation('backups-unbounded', (s) => ({
      entry: s.entry,
      module: s.module.replace(
        '  const backups = Math.max(1, Math.trunc(Number(keep) || 0))',
        '  const backups = 2 // mutation-control: 备份数不受 keep 约束',
      ),
    }))
    assert.notEqual(r.status, 0, '留下 .2 后自检仍然通过 = “当前 + .1”无人守')
    assert.match(r.stdout + r.stderr, /留下了 \.2/)
  })

  // ── 5. 报告留存禁用（改大 keep_newest）⇒ 源码契约必须变红 ────────────────
  check('变异 ⑤ 把 NODE_REPORT_KEEP 改大 ⇒ 留存契约必红', () => {
    const mutated = retentionSource.replace('NODE_REPORT_KEEP: usize = 10', 'NODE_REPORT_KEEP: usize = 10_000')
    assert.notEqual(mutated, retentionSource, '锚点漂移：找不到 NODE_REPORT_KEEP 的定义')
    const contract = /NODE_REPORT_KEEP: usize = 10\b/
    assert.ok(!contract.test(mutated), '把留存份数改大（等于禁用）后契约断言仍然通过 = 假门禁')
  })
} finally {
  rmSync(work, { recursive: true, force: true })
}

if (failures) {
  console.error('\nFAILED: 日志/取证留存门禁 ' + failures + ' 项')
  process.exit(1)
}
console.log('\nPASS: 日志/取证留存（manager.log 2MiB 轮转 + session.log 2MiB 轮转 + report.*.json 10 份/14 天/总量上限；真源自检 6/6 + 源码契约 + 4 个接线变异 + 留存禁用对照）')
