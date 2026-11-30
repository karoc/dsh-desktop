// Contract guard: tag-dispatch must pass --repo to `gh workflow run`.
//
// The dispatch job has no actions/checkout, so `gh` cannot resolve the
// repository from the working directory: without --repo it dies with
//   failed to run git: fatal: not a git repository (or any of the parent
//   directories): .git
// (observed in run 46454930752, 2026-11-30T15:50:35Z). That made the cron
// useless and forced a manual `workflow run build.yml --ref v0.29.0`.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const SRC = new URL('../.github/workflows/tag-dispatch.yml', import.meta.url)
const text = readFileSync(SRC, 'utf8')

/** True when a `gh workflow run` line lacks an explicit `--repo "$REPO"`. */
export const missingExplicitRepo = (line) => !/--repo\s+["']?\$REPO/.test(line)

const runLines = text.split(/\r?\n/).filter((line) => /gh workflow run/.test(line))
assert.ok(runLines.length >= 1, 'tag-dispatch 必须包含 gh workflow run 调用')
for (const line of runLines) {
  assert.ok(!missingExplicitRepo(line), `gh workflow run 缺少显式 --repo "$REPO"：${line.trim()}`)
}

// 负向对照：把 --repo 去掉的旧写法必须被判红——证明这条门禁会失败，而不是恒真。
assert.equal(missingExplicitRepo('            gh workflow run build.yml --ref "$tag"'), true)
assert.equal(missingExplicitRepo('            gh workflow run build.yml --ref "$tag" --repo "$REPO"'), false)

console.log('PASS: tag-dispatch workflow（gh workflow run 必须显式 --repo）')