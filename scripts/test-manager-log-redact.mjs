#!/usr/bin/env node
// manager.log 历史凭据迁移的可失败门禁（2026-12-06，task-67；P0 隐私跟进）
//
// 背景：manager 的 log() 自 0.30.3 起才脱敏，升级用户的历史 <runtime>/manager.log
// 里仍留着 "dsh web: ...?token=<bearer>"（0.30.2 -> 0.31.0 升级现场实测 181 行）。
// 0.31.x 起启动前奏先把既有文件就地脱敏（scripts/server-manager.mjs 的
// startupLogPrelude / migrateManagerLogSecrets）。本套件证明它真的接线、真的覆盖
// 到历史行、并且可失败：
//   1. 真源 --self-test-log-redact 必须绿，且"迁移/跳过/失败"三类都在 manager.log
//      里可取证；
//   2. 启动顺序契约：main 里 startupLogPrelude 必须早于 supervise（子进程）；
//   3. 六个变异（禁用迁移 / 只删值留下 token= / 去掉 Bearer / 去掉 8MiB 上限 /
//      把 CRLF 归一化 / 把迁移挪到第一条日志之后）必须各自变红 —— 其中"禁用迁移"
//      正是本缺陷的原状：历史 token 留在文件里。
// 变异只发生在临时副本上，仓库文件不动。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = join(ROOT, 'scripts', 'server-manager.mjs')
const COPY = join(ROOT, 'src-tauri', 'resources', 'manager', 'server-manager.mjs')
const work = mkdtempSync(join(tmpdir(), 'dsh-log-migrate-'))
const PATCH = join(work, 'patch.yml')
writeFileSync(PATCH, '- insert: []\n')

let runSeq = 0
/** 跑一份 manager 的 --self-test-log-redact，返回 { status, stdout, stderr }。 */
function runSelfTest(scriptPath) {
  const runtime = join(work, 'runtime-' + (++runSeq))
  mkdirSync(runtime, { recursive: true })
  const args = [
    scriptPath,
    '--self-test-log-redact',
    '--runtime-dir', runtime,
    '--resource-dir', join(ROOT, 'src-tauri', 'resources'),
    '--patch', PATCH,
  ]
  try {
    const stdout = execFileSync(process.execPath, args, { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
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
  // ── 1. 真源：自检必须绿，三类结果都要在 manager.log 里可取证 ──────────────
  const real = runSelfTest(SCRIPT)
  check('真源 --self-test-log-redact 退出 0', () => assert.equal(real.status, 0, real.stderr || real.stdout))
  check('自检覆盖 7 个场景并全部 PASS', () => {
    for (const name of [
      '历史 token/Bearer 行被脱敏',
      '迁移在第一条新日志之前执行',
      '幂等',
      '超过 8MiB',
      '恰好 8MiB',
      '原子写失败',
      '缺失/空文件/非普通文件',
    ]) assert.ok(real.stdout.includes(name), '自检输出缺少场景：' + name)
    assert.match(real.stdout, /log-redact self-test: 7\/7 passed/)
  })
  check('迁移/超限跳过/写失败三类都写进 manager.log 事件（成功也失效也必须可取证）', () => {
    const events = real.stdout.split('\n').filter((line) => line.startsWith('{"t":"log"')).join('\n')
    assert.match(events, /manager\.log 历史脱敏：4 处凭据已替换为 \?<redacted>/)
    assert.match(events, /manager\.log 历史脱敏跳过（oversized，\d+ 字节）/)
    assert.match(events, /manager\.log 历史脱敏失败（继续启动，历史凭据仍在原文件）/)
    assert.ok(!events.includes('SYNTHETIC-MANAGER-LOG-SECRET'), '自检的日志事件泄露了合成凭据')
    assert.ok(!events.includes('token='), '自检的日志事件出现了 token= 片段')
  })

  const source = readFileSync(SCRIPT, 'utf8')
  check('启动顺序契约：main 在 supervise（子进程）之前调用 startupLogPrelude', () => {
    const start = source.indexOf('async function main()')
    assert.ok(start > 0, '找不到 main()')
    const end = source.indexOf('\n}\n', start)
    assert.ok(end > start, '找不到 main() 的结束位置')
    const body = source.slice(start, end)
    const prelude = body.indexOf('startupLogPrelude(')
    const supervise = body.indexOf('await supervise(')
    assert.ok(prelude > 0, 'main 没有调用 startupLogPrelude（历史脱敏没有接线）')
    assert.ok(supervise > 0, 'main 里找不到 await supervise(')
    assert.ok(supervise > prelude, 'startupLogPrelude 必须在 supervise 之前（prelude=' + prelude + ', supervise=' + supervise + '）')
    assert.ok(body.indexOf('ensureRuntimeDir(args.runtimeDir)') < prelude, 'ensureRuntimeDir 必须在迁移之前（runtime 目录先存在）')
  })
  check('真源与 resources/manager 副本字节一致', () => {
    assert.ok(readFileSync(SCRIPT).equals(readFileSync(COPY)),
      'scripts/server-manager.mjs 与 resources/manager 副本不一致（跑 npm run sync:resources）')
  })

  // ── 2. 变异自证：改坏一处 ⇒ 自检必须变红 ─────────────────────────────────
  function runMutation(label, transform) {
    const dir = join(work, 'mut-' + label)
    cpSync(join(ROOT, 'scripts'), join(dir, 'scripts'), { recursive: true })
    const entry = join(dir, 'scripts', 'server-manager.mjs')
    const original = readFileSync(entry, 'utf8')
    const mutated = transform(original)
    assert.notEqual(mutated, original, '变异 ' + label + ' 没有改动任何字节（锚点漂移 ⇒ 变异自证无效）')
    writeFileSync(entry, mutated)
    return runSelfTest(entry)
  }

  check('变异 ① 禁用迁移 ⇒ 历史凭据仍在原文件，自检必红', () => {
    const r = runMutation('migration-disabled', (s) => s.replace(
      'function migrateManagerLogSecrets(runtimeDir) {',
      'function migrateManagerLogSecrets(runtimeDir) { return { present: true, changed: false, redactions: 0 } // mutation-control: 禁用迁移',
    ))
    assert.notEqual(r.status, 0, '迁移被禁用后自检仍然通过 = 假门禁（历史 token 会继续留在文件里）')
    assert.match(r.stdout + r.stderr, /迁移未执行/)
  })
  check('变异 ② 只删值、留下 token= 片段 ⇒ 自检必红', () => {
    const r = runMutation('keep-token-fragment', (s) => s.replace(
      "original.replace(TOKEN_QUERY_RE, '$1<redacted>')",
      "original.replace(TOKEN_QUERY_RE, '$1token=')",
    ))
    assert.notEqual(r.status, 0, '留下 token= 片段后自检仍然通过 = 日志扫描仍会把它当凭据')
    assert.match(r.stdout + r.stderr, /token= 片段/)
  })
  check('变异 ③ 去掉 Bearer 规则 ⇒ 自检必红', () => {
    const r = runMutation('no-bearer', (s) => s.replace(
      "  const redacted = original.replace(TOKEN_QUERY_RE, '$1<redacted>').replace(BEARER_RE, '$1<redacted>')",
      "  const redacted = original.replace(TOKEN_QUERY_RE, '$1<redacted>') // mutation-control: 去掉 Bearer",
    ))
    assert.notEqual(r.status, 0, 'Bearer 凭据未被替换后自检仍然通过 = 假门禁')
    assert.match(r.stdout + r.stderr, /Bearer 凭据未被替换/)
  })
  check('变异 ④ 去掉 8MiB 上限 ⇒ 超限文件被读取/重写，自检必红', () => {
    const r = runMutation('no-size-limit', (s) => s.replace(
      '  if (info.size > MANAGER_LOG_REDACT_LIMIT_BYTES) {',
      '  if (false) { // mutation-control: 去掉有界上限',
    ))
    assert.notEqual(r.status, 0, '去掉大小上限后自检仍然通过 = "有界/超限显式处理"无人守')
    assert.match(r.stdout + r.stderr, /8MiB 的文件不得被读取\/重写/)
  })
  check('变异 ⑤ 把 CRLF 归一化 ⇒ 非凭据字节不再逐字节保留，自检必红', () => {
    const r = runMutation('crlf-normalized', (s) => s.replace(
      '    writeFileSync(tmp, Buffer.from(redacted, \'latin1\'))',
      "    writeFileSync(tmp, Buffer.from(redacted.replace(/\\r\\n/g, '\\n'), 'latin1')) // mutation-control: 归一化换行",
    ))
    assert.notEqual(r.status, 0, '换行被归一化后自检仍然通过 = 逐字节保留无人守')
    assert.match(r.stdout + r.stderr, /CRLF 数量变了/)
  })
  check('变异 ⑥ 把迁移挪到第一条日志之后 ⇒ 顺序契约被破坏，自检必红', () => {
    const r = runMutation('migrate-after-log', (s) => s.replace(
      "  let migration\n  try {\n    migration = migrateManagerLogSecrets(args.runtimeDir)",
      "  log('dsh-desktop manager started') // mutation-control: 先写日志再迁移\n  let migration\n  try {\n    migration = migrateManagerLogSecrets(args.runtimeDir)",
    ))
    assert.notEqual(r.status, 0, '迁移晚于第一条日志后自检仍然通过 = "在任何新日志写入之前"无人守')
    assert.match(r.stdout + r.stderr, /迁移之前就写入了/)
  })
} finally {
  rmSync(work, { recursive: true, force: true })
}

if (failures) {
  console.error('\nFAILED: manager.log 历史凭据迁移门禁 ' + failures + ' 项')
  process.exit(1)
}
console.log('\nPASS: manager.log 历史凭据迁移（真源自检 7/7 + 启动顺序/副本一致契约 + 6 个变异自证：禁用迁移 / 留 token= 片段 / 去 Bearer / 去 8MiB 上限 / 归一化换行 / 迁移晚于第一条日志）')
