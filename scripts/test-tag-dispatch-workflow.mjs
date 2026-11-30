// Contract guard: tag-dispatch's dispatch command must carry --ref "$tag" and
// --repo "$REPO", and the workflow must declare the env/permissions it needs.
//
// 2026-12-01 audit: the job has no actions/checkout, so `gh` cannot resolve the
// repository from cwd; without --repo it dies with
//   failed to run git: fatal: not a git repository (or any of the parent
//   directories): .git
// (run 46454930752, 2026-11-30T15:50:35Z). Dropping --ref would dispatch the
// DEFAULT BRANCH instead of the tag: the build runs on main, the tag's release
// assets stay < 3, and the job would still print 已补派发构建. Both flags are
// load-bearing, so this guard checks both and proves it can fail on real
// mutations of the workflow file (not just on literals).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const SRC = new URL('../.github/workflows/tag-dispatch.yml', import.meta.url)

const joinContinuations = (text) => {
  const lines = text.split(/\r?\n/)
  const joined = []
  let buffer = ''
  for (const line of lines) {
    const trimmed = line.trimStart()
    if (trimmed.startsWith('#')) continue
    buffer = buffer === '' ? line : `${buffer} ${line.trim()}`
    if (buffer.trimEnd().endsWith('\\')) {
      buffer = buffer.trimEnd().slice(0, -1)
      continue
    }
    joined.push(buffer)
    buffer = ''
  }
  if (buffer !== '') joined.push(buffer)
  return joined
}

const hasFlag = (command, long, short, value) => {
  const names = short === undefined ? `--${long}` : `(?:--${long}|-${short[0]})`
  const quoted = `["']?${value}["']?`
  return new RegExp(`${names}(?:\\s+|=)${quoted}(?=[\\s;,)]|$)`).test(command)
}

/** Parse + assert the real dispatch command and its required context. */
export const checkWorkflow = (text) => {
  const commands = joinContinuations(text).filter((line) => /\bgh workflow run\b/.test(line))
  assert.ok(commands.length >= 1, 'workflow 必须包含一条真实的 gh workflow run（注释里的不算）')
  for (const command of commands) {
    assert.ok(hasFlag(command, 'ref', undefined, '\\$\\{?tag\\}?'), `gh workflow run 缺少 --ref "$tag"：${command.trim()}`)
    assert.ok(
      hasFlag(command, 'repo', 'R', '\\$\\{?REPO\\}?'),
      `gh workflow run 缺少 --repo "$REPO"（cwd 不是仓库，gh 会失败）：${command.trim()}`,
    )
  }
  assert.match(text, /^\s*REPO:\s*\$\{\{\s*github\.repository\s*\}\}\s*$/m, 'env.REPO 必须是 ${{ github.repository }}')
  assert.match(text, /^\s*actions:\s*write\s*$/m, 'permissions 必须包含 actions: write（dispatch 需要）')
}

const real = readFileSync(SRC, 'utf8')
checkWorkflow(real)

// 负向对照：对真实文件做三种回归变异，必须各自判红。
const mutations = [
  ['去掉 --repo "$REPO"', (text) => text.replace(' --repo "$REPO"', '')],
  ['去掉 --ref "$tag"', (text) => text.replace(' --ref "$tag"', '')],
  ['把真实 dispatch 行注释掉（只留注释）', (text) => text.replace(
    'if gh workflow run build.yml --ref "$tag" --repo "$REPO"; then',
    '# gh workflow run build.yml --ref "$tag"',
  )],
]
for (const [label, mutate] of mutations) {
  const mutated = mutate(real)
  assert.notEqual(mutated, real, `变异必须真的改动文件：${label}`)
  assert.throws(() => checkWorkflow(mutated), undefined, `门禁没有抓到变异：${label}`)
}

// 等价写法必须被接受（避免误红逼人绕过门禁）。
checkWorkflow(real.replace(' --repo "$REPO"', ' --repo="$REPO"'))
checkWorkflow(real.replace(' --repo "$REPO"', ' -R "$REPO"'))
checkWorkflow(real.replace(' --ref "$tag"', ' --ref "${tag}"'))

console.log('PASS: tag-dispatch workflow（--ref/--repo 语义断言 + 真实文件变异对照）')