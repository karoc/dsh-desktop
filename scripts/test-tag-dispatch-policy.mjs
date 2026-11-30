// Semantic test for the tag-dispatch retry policy (the jq program embedded in
// the workflow between # POLICY_JQ_BEGIN / # POLICY_JQ_END).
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
const begin = text.indexOf('# POLICY_JQ_BEGIN')
const end = text.indexOf('# POLICY_JQ_END')
assert.ok(begin > 0, 'workflow 必须包含 # POLICY_JQ_BEGIN 标记')
assert.ok(end > begin, 'workflow 必须包含 # POLICY_JQ_END 标记')
const program = text.slice(text.indexOf('\n', begin) + 1, end).replace(/\s+$/, '')
assert.ok(program.trim().length > 0, 'jq policy 不能为空')

const JQ = process.env.JQ || 'jq'
const NOW = 1765000000
const decide = (runs) => execFileSync(JQ, ['-r', '--argjson', 'now', String(NOW), program], {
  input: JSON.stringify({ workflow_runs: runs }),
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
  .replace('any($runs[]; .status == "queued" or .status == "in_progress")', 'false')
  .replace('any($runs[]; .conclusion == "success")', 'false')
assert.notEqual(weakened, program)
const weakenedDecide = (runs) => execFileSync(JQ, ['-r', '--argjson', 'now', String(NOW), weakened], {
  input: JSON.stringify({ workflow_runs: runs }),
}).toString().trim()
assert.notEqual(weakenedDecide([at(NOW - 60, 'success')]), 'skip: success', '去掉 success 判据后必须不再 skip success')
assert.notEqual(weakenedDecide([{ status: 'queued', conclusion: null }]), 'skip: in-flight', '去掉在飞判据后必须不再 skip in-flight')

console.log('PASS: tag-dispatch 重试策略（in-flight/success/冷却/触顶 + 削弱对照）')