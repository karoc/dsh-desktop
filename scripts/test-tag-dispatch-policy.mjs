// Semantic test for the tag-dispatch retry policy (the Node program embedded in
// the workflow between // POLICY_NODE_BEGIN / // POLICY_NODE_END).
//
// 2026-12-01: the policy used to call the external `jq` binary. That made
// `npm test` fail with ENOENT on every machine without jq (this one included,
// and the 6h adapt pipeline runs the chain in the same environment). The policy
// is now plain Node so the test only needs the Node binary it is already using.
//
// The pre-2026-12-01 policy skipped whenever ANY build run existed for the tag,
// so a release whose build failed/cancelled kept assets < 3 forever. The tests
// below pin the new decision: in-flight/success skip, failed runs retry after a
// 30-minute cooldown, and at most 3 failed attempts are made.
//
// 2026-12-02 (PR1): `runs?branch=<tag>` is the server-side filter, but the policy
// now ALSO checks head_branch === TAG (defence in depth). A run whose head_branch
// is null/missing cannot be attributed to this tag, so it is fail-closed: skip
// the whole tag (skip: unknown-head-branch) instead of dispatching blind. Runs
// on OTHER branches do not count toward in-flight/success/cooldown at all.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const SRC = new URL('../.github/workflows/tag-dispatch.yml', import.meta.url)
const text = readFileSync(SRC, 'utf8')
const begin = text.indexOf('// POLICY_NODE_BEGIN')
const end = text.indexOf('// POLICY_NODE_END')
assert.ok(begin > 0, 'workflow 必须包含 // POLICY_NODE_BEGIN 标记')
assert.ok(end > begin, 'workflow 必须包含 // POLICY_NODE_END 标记')
const program = text.slice(text.indexOf('\n', begin) + 1, end).replace(/\s+$/, '')
assert.ok(program.trim().length > 0, 'Node policy 不能为空')

const TAG = 'v0.0.0-policy-test'
const NOW = 1765000000
const COOLDOWN = 1800
const decide = (runs, programOverride = program) => execFileSync(process.execPath, ['-e', programOverride], {
  input: JSON.stringify({ workflow_runs: runs }),
  env: { ...process.env, TAG, NOW_SECONDS: String(NOW), RETRY_COOLDOWN_SECONDS: String(COOLDOWN) },
  stdio: ['pipe', 'pipe', 'pipe'],
}).toString().trim()

const iso = (seconds) => new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
const at = (seconds, conclusion, { status = 'completed', head = TAG } = {}) => ({
  status,
  conclusion,
  head_branch: head,
  created_at: iso(seconds),
  updated_at: iso(seconds),
})
const run = ({ status = 'completed', conclusion = null, head = TAG } = {}) => ({ status, conclusion, head_branch: head })
const noHead = ({ status = 'completed', conclusion = null } = {}) => {
  const r = { status, conclusion }
  return r
}

const cases = [
  ['空 runs → 派发', [], 'dispatch'],
  ['queued 在飞 → 跳过', [run({ status: 'queued' })], 'skip: in-flight'],
  ['in_progress 在飞 → 跳过', [run({ status: 'in_progress' })], 'skip: in-flight'],
  ['success → 跳过（资产不全另有原因）', [at(NOW - 3600, 'success')], 'skip: success'],
  ['刚失败（2 分钟前）→ 冷却', [at(NOW - 120, 'failure')], 'skip: cooldown'],
  ['失败已过 2 小时 → 重派', [at(NOW - 7200, 'failure')], 'dispatch'],
  ['取消已过 2 小时 → 重派', [at(NOW - 7200, 'cancelled')], 'dispatch'],
  ['超时已过 2 小时 → 重派', [at(NOW - 7200, 'timed_out')], 'dispatch'],
  ['3 条失败 → 触顶', [at(NOW - 7200, 'failure'), at(NOW - 7300, 'failure'), at(NOW - 7400, 'cancelled')], 'skip: attempt-cap'],
  ['success + 失败 → success 优先', [at(NOW - 7200, 'failure'), at(NOW - 3600, 'success')], 'skip: success'],
  ['旧策略会 skip 的失败态 → 现在是 dispatch', [at(NOW - 90000, 'failure')], 'dispatch'],
  // ── head_branch 纵深防御（PR1）───────────────────────────────────────────
  ['head_branch=null 的 success ⇒ fail-closed 跳过（无法归属，不盲派）', [at(NOW - 3600, 'success', { head: null })], 'skip: unknown-head-branch'],
  ['head_branch 缺失的失败 ⇒ fail-closed 跳过', [noHead({ conclusion: 'failure' })], 'skip: unknown-head-branch'],
  ['别的 branch 的 success 不计入 ⇒ dispatch（不是本 tag 的运行）', [at(NOW - 3600, 'success', { head: 'v9.9.9' })], 'dispatch'],
  ['别的 branch 的失败也不计入 ⇒ dispatch', [at(NOW - 3600, 'failure', { head: 'v9.9.9' })], 'dispatch'],
  ['null + 本 tag 在飞 ⇒ fail-closed 优先（unknown-head-branch）', [at(NOW - 60, 'failure', { head: null }), run({ status: 'in_progress' })], 'skip: unknown-head-branch'],
  ['null + 本 tag success ⇒ fail-closed 优先', [noHead({ conclusion: 'success' }), at(NOW - 3600, 'success')], 'skip: unknown-head-branch'],
]

// 原 11 条 fixture 是审计基线；只允许增加，不允许悄悄删减。
assert.ok(cases.length >= 11, `基线 fixture 至少 11 条（现在 ${cases.length} 条）`)

for (const [label, runs, expected] of cases) {
  assert.equal(decide(runs), expected, label)
}

// 负向对照：删掉 in-flight/success 判据后，对应 fixture 必须变红（证明测试可失败）。
const weakened = program
  .replace('runs.some((r) => r.status === "queued" || r.status === "in_progress")', 'false')
  .replace('runs.some((r) => r.conclusion === "success")', 'false')
assert.notEqual(weakened, program)
assert.notEqual(decide([at(NOW - 60, 'success')], weakened), 'skip: success', '去掉 success 判据后必须不再 skip success')
assert.notEqual(decide([run({ status: 'queued' })], weakened), 'skip: in-flight', '去掉在飞判据后必须不再 skip in-flight')

// 负向对照：关掉 head_branch 的 fail-closed 分支 ⇒ null 运行会被当成可判定。
const noFailClosed = program.replace('if (unknownHead > 0) decision = "skip: unknown-head-branch"', 'if (false) decision = "skip: unknown-head-branch"')
assert.notEqual(noFailClosed, program)
assert.equal(decide([at(NOW - 3600, 'success', { head: null })], noFailClosed), 'dispatch', '关掉 fail-closed 后，无法归属的 null 运行会变成盲派发（证明该断言咬在判据上）')

// 负向对照：去掉 head_branch 过滤 ⇒ 别的 branch 的 success 会被计入。
const noFilter = program.replace('const runs = known.filter((r) => r.head_branch === tag)', 'const runs = known')
assert.notEqual(noFilter, program)
assert.equal(decide([at(NOW - 3600, 'success', { head: 'v9.9.9' })], noFilter), 'skip: success', '去掉 head_branch 过滤后，别的 branch 的 success 会被误当成自己的运行')

console.log('PASS: tag-dispatch 重试策略（in-flight/success/冷却/触顶 + head_branch fail-closed + 削弱对照）')
