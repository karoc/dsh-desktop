// Contract guard: tag-dispatch's dispatch command must carry --ref "$tag" and
// --repo "$REPO", the workflow must declare the env/permissions it needs, and
// (2026-12-02, PR1) the three workflow_dispatch inputs must enter the script
// ONLY through `env:` — never via `${{ inputs.… }}` interpolation in the `run:`
// block (that is how shell-injection/quoting mistakes get in, and it makes the
// bash validation dead code). The scan must be bounded: `per_page=100`, single
// page, no `--paginate`, and per-family asset matchers must be present.
//
// 2026-12-01 audit: the job has no actions/checkout, so `gh` cannot resolve the
// repository from cwd; without --repo it dies with
//   failed to run git: fatal: not a git repository (or any of the parent
//   directories): .git
// (run 46454930752, 2026-11-30T15:50:35Z). Dropping --ref would dispatch the
// DEFAULT BRANCH instead of the tag: the build runs on main, the tag's release
// assets stay incomplete, and the job would still print 已补派发构建. Both flags
// are load-bearing, so this guard checks both and proves it can fail on real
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

/** 抽出唯一的 `run: |` 块内容；结构变了就判失败（不静默跳过）。 */
const extractRunBlock = (text) => {
  const lines = text.split(/\r?\n/)
  assert.ok(!lines.some((l) => /^\s*run:\s*>/.test(l)), 'reduce/folded 标量（run: >）不支持：抽取必须逐行可读')
  const starts = []
  lines.forEach((line, i) => { if (/^\s*run:\s*\|\s*$/.test(line)) starts.push(i) })
  assert.equal(starts.length, 1, `必须恰好一个 run: |（现在 ${starts.length} 个）`)
  const indent = lines[starts[0]].match(/^\s*/)[0].length
  const body = []
  for (let i = starts[0] + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.trim() === '') { body.push(''); continue }
    if (line.match(/^\s*/)[0].length <= indent) break
    body.push(line.slice(indent + 2))
  }
  assert.ok(body.length > 0, 'run: | 块不能为空')
  return body.join('\n')
}

/** 输入只经 env、on 触发齐全、有界扫描/逐族资产/head_branch 契约都在。 */
export const checkContract = (text) => {
  checkWorkflow(text)
  const runBlock = extractRunBlock(text)

  // ① 输入只经 env：run 块里不得出现任何 GitHub 表达式；`inputs.*` 只能出现在 env 映射行。
  assert.ok(!runBlock.includes('${{'), 'run 块内不得出现任何 ${{ … }} 插值（三个 input 必须只经 env）')
  const inputLines = text.split(/\r?\n/).filter((l) => !l.trimStart().startsWith('#') && l.includes('inputs.'))
  assert.ok(inputLines.length >= 3, 'workflow_dispatch 的三个 input 都必须接进 env')
  for (const line of inputLines) {
    assert.match(line, /^\s+[A-Z][A-Z0-9_]*:\s*\$\{\{\s*inputs\.[a-z_]+\s*\}\}\s*$/, `inputs 只能出现在 env 映射行：${line.trim()}`)
  }
  const wired = [...new Set(inputLines.map((l) => l.trim().split(':')[0]))].sort()
  assert.deepEqual(wired, ['DRY_RUN', 'ONLY_TAG', 'RETRY_COOLDOWN_SECONDS'], 'env 必须逐一接住三个 input（名字不能漂）')

  // ② 两个触发器都还在；三个 input 与默认值都在。
  assert.match(text, /^\s*on:\s*$/m, 'workflow 必须有 on:')
  assert.match(text, /^\s*schedule:\s*$/m, 'on.schedule 必须保留（机器关机时的兜底）')
  assert.match(text, /^\s*-\s*cron:\s*'\*\/10 \* \* \* \*'\s*$/m, 'schedule 必须仍是 */10')
  assert.match(text, /^\s*workflow_dispatch:\s*$/m, 'on.workflow_dispatch 必须保留（人工恢复/E2E）')
  assert.match(text, /^\s*retry_cooldown_seconds:\s*$/m, '缺少 input retry_cooldown_seconds')
  assert.match(text, /^\s*only_tag:\s*$/m, '缺少 input only_tag')
  assert.match(text, /^\s*dry_run:\s*$/m, '缺少 input dry_run')
  assert.match(text, /^\s+default:\s*'1800'\s*$/m, 'retry_cooldown_seconds 默认值必须是 1800')
  assert.match(text, /^\s+default:\s*''\s*$/m, 'only_tag 默认值必须是空串')
  assert.match(text, /^\s+default:\s*false\s*$/m, 'dry_run 默认值必须是 false')

  // ③ 有界扫描：单页 per_page=100、不 paginate、MIN_TAG 版本比较。
  //    只查代码行（YAML 注释里说「不 --paginate」不算违规）。
  const codeText = text.split(/\r?\n/).filter((l) => !l.trimStart().startsWith('#')).join('\n')
  assert.match(runBlock, /"repos\/\$REPO\/releases\?per_page=100"/, '扫描必须是 releases?per_page=100 单页')
  assert.ok(!codeText.includes('--paginate'), '禁止 --paginate（会扫出 v0.1.0/v0.2.0 并破坏历史 Release）')
  assert.ok(!codeText.includes('per_page=20'), '扫描窗口不许退回 20 条')
  assert.ok(runBlock.includes('MIN_TAG="${MIN_TAG:-v0.9.0}"'), '必须有 MIN_TAG 默认 v0.9.0（旧 release 默认跳过）')

  // ④ 逐族资产判据（不是数 3 个）；近名文件由锚定 $ 排除。
  for (const family of ['/_x64-setup\\.exe$/', '/_amd64\\.AppImage$/', '/_amd64\\.deb$/']) {
    assert.ok(runBlock.includes(family), `缺少逐族资产 matcher：${family}`)
  }

  // ⑤ head_branch 纵深防御 + fail-closed；only_tag 二次过滤 + 0 命中判红；dry_run 不派发。
  assert.ok(runBlock.includes('r.head_branch === tag'), 'policy 必须先按当前 tag 过滤 head_branch（纵深防御）')
  assert.ok(runBlock.includes('unknownHead > 0'), 'head_branch 为 null/缺失必须 fail-closed（unknownHead）')
  assert.ok(runBlock.includes('matched_only'), 'only_tag 必须计数（0 命中要判红）')
  assert.ok(runBlock.includes('would dispatch build.yml for $tag'), 'dry_run 必须只打印计划')
  assert.ok(!/echo[^\n]*\bgh workflow run\b/.test(runBlock), 'dry_run 的 echo 里不得出现 gh workflow run 字面量（会撞静态 guard）')

  // ⑥ 失败隔离：读取 runs 失败必须 failed++ 并继续，不能让 set -e 把整轮打死。
  assert.ok(runBlock.includes('读取 $tag 的构建运行失败'), '读 runs 失败必须单条隔离并继续')
  assert.ok(runBlock.includes('补派发失败'), 'dispatch 失败必须单条隔离并继续')
}

const real = readFileSync(SRC, 'utf8')
checkContract(real)

// 负向对照：对真实文件做回归变异，必须各自判红。
const mutations = [
  ['去掉 --repo "$REPO"', (text) => text.replace(' --repo "$REPO"', '')],
  ['去掉 --ref "$tag"', (text) => text.replace(' --ref "$tag"', '')],
  ['把真实 dispatch 行注释掉（只留注释）', (text) => text.replace(
    'if gh workflow run build.yml --ref "$tag" --repo "$REPO"; then',
    '# gh workflow run build.yml --ref "$tag"',
  )],
  ['给扫描命令加 --paginate', (text) => text.replace('releases?per_page=100" --jq', 'releases?per_page=100" --paginate --jq')],
  ['把单页窗口从 100 缩回 20', (text) => text.replace('"repos/$REPO/releases?per_page=100"', '"repos/$REPO/releases?per_page=20"')],
  ['让 input 插值直接进 run 块', (text) => text.replace('MIN_TAG="${MIN_TAG:-v0.9.0}"', 'MIN_TAG="${{ inputs.only_tag }}"')],
  ['删掉 only_tag 的 input 声明', (text) => text.replace('      only_tag:\n', '')],
]
for (const [label, mutate] of mutations) {
  const mutated = mutate(real)
  assert.notEqual(mutated, real, `变异必须真的改动文件：${label}`)
  assert.throws(() => checkContract(mutated), undefined, `门禁没有抓到变异：${label}`)
}

// 等价写法必须被接受（避免误红逼人绕过门禁）。
checkContract(real.replace(' --repo "$REPO"', ' --repo="$REPO"'))
checkContract(real.replace(' --repo "$REPO"', ' -R "$REPO"'))
checkContract(real.replace(' --ref "$tag"', ' --ref "${tag}"'))

console.log('PASS: tag-dispatch workflow（--ref/--repo + env-only 输入 + 有界扫描/逐族资产/head_branch 契约 + 真实文件变异对照）')
