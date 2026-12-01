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

const NOW = 1765000000
const COOLDOWN = 1800
const decide = (runs, programOverride = program) => execFileSync(process.execPath, ['-e', programOverride], {
  input: JSON.stringify({ workflow_runs: runs }),
  env: { ...process.env, TAG: 'v0.0.0-policy-test', NOW_SECONDS: String(NOW), RETRY_COOLDOWN_SECONDS: String(COOLDOWN) },
}).toString().trim()

const iso = (seconds) => new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
const at = (seconds, conclusion, status = 'completed') => ({
  status,
  conclusion,
  created_at: iso(seconds),
  updated_at: iso(seconds),
})

const cases = [
  ['空 runs → 派发', [], 'dispatch'],
  ['queued 在飞 → 跳过', [{ status: 'queued', conclusion: null }], 'skip: in-flight'],
  ['in_progress 在飞 → 跳过', [{ status: 'in_progress', conclusion: null }], 'skip: in-flight'],
  ['success → 跳过（资产不全另有原因）', [at(NOW - 3600, 'success')], 'skip: success'],
  ['刚失败（2 分钟前）→ 冷却', [at(NOW - 120, 'failure')], 'skip: cooldown'],
  ['失败已过 2 小时 → 重派', [at(NOW - 7200, 'failure')], 'dispatch'],
  ['取消已过 2 小时 → 重派', [at(NOW - 7200, 'cancelled')], 'dispatch'],
  ['超时已过 2 小时 → 重派', [at(NOW - 7200, 'timed_out')], 'dispatch'],
  ['3 条失败 → 触顶', [at(NOW - 7200, 'failure'), at(NOW - 7300, 'failure'), at(NOW - 7400, 'cancelled')], 'skip: attempt-cap'],
  ['success + 失败 → success 优先', [at(NOW - 7200, 'failure'), at(NOW - 3600, 'success')], 'skip: success'],
  ['旧策略会 skip 的失败态 → 现在是 dispatch', [at(NOW - 90000, 'failure')], 'dispatch'],
]

for (const [label, runs, expected] of cases) {
  assert.equal(decide(runs), expected, label)
}

// 负向对照：删掉 in-flight/success 判据后，对应 fixture 必须变红（证明测试可失败）。
const weakened = program
  .replace('runs.some((r) => r.status === "queued" || r.status === "in_progress")', 'false')
  .replace('runs.some((r) => r.conclusion === "success")', 'false')
assert.notEqual(weakened, program)
assert.notEqual(decide([at(NOW - 60, 'success')], weakened), 'skip: success', '去掉 success 判据后必须不再 skip success')
assert.notEqual(decide([{ status: 'queued', conclusion: null }], weakened), 'skip: in-flight', '去掉在飞判据后必须不再 skip in-flight')

console.log('PASS: tag-dispatch 重试策略（in-flight/success/冷却/触顶 + 削弱对照）')