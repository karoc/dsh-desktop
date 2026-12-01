#!/usr/bin/env node
// E2E 契约门禁（PR3）：`scripts/e2e-tag-dispatch.mjs` 的 workflow/脚本必须保持「dispatch-only、最小权限、
// 输入只经 env、只允许 e2e 命名空间、只用 GITHUB_TOKEN 建 release」这组安全契约；脚本必须保留
// dry-run / self-test / finally 清理语义。
//
// 为什么要这条门禁：e2e-create-release 是一个**常驻 main、带 contents: write** 的 workflow —— 它的权限面
// 比普通测试大得多。任何一次「顺手加个 push 触发」「顺手改成 write-all」「把 confirm 校验删掉」的改动
// 都会把「手动 E2E 工具」变成「可被事件自动拉起、能改仓库内容的写入器」，而 review 里很难靠眼睛抓住。
// 所以把契约钉成可失败断言，并用真实文件的变异对照证明它会红。
//
// 不做的事：**绝不**在测试里 dispatch 真实 workflow、删真实 release 或 cancel 真实 run；真实执行只由
// `node scripts/e2e-tag-dispatch.mjs`（人工/Lead）触发。self-test 用的是 PATH 里的 gh 桩。
//
// 负向对照（必须红）：往真实 workflow 注入 8 类缺陷（加 push 触发 / 加 actions:write / 删 confirm /
// 删 tag 正则 / 删 actor 校验 / 换成 PAT / 去掉 --target main / 把 inputs 插进 run 块）后，checkWorkflowContract
// 必须各自 throw；脚本侧的 finally 清理/dispatch 契约同样有注入对照。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const WORKFLOW = join(ROOT, '.github/workflows/e2e-create-release.yml')
const SCRIPT = join(ROOT, 'scripts/e2e-tag-dispatch.mjs')
const IS_WIN = process.platform === 'win32'

let failures = 0
const check = (label, fn) => {
  try { fn(); console.log(`ok   ${label}`) } catch (error) { failures += 1; console.error(`FAIL ${label}\n     ${error.message}`) }
}

const stripComments = (text) => text.split(/\r?\n/).filter((line) => !line.trimStart().startsWith('#')).join('\n')

/** 抽出所有 `run: |` 块（本 workflow 有 3 个步骤各一个；`run: >` 不支持，出现即判红）。 */
function extractRunBlocks(text) {
  const lines = text.split(/\r?\n/)
  assert.ok(!lines.some((line) => /^\s*run:\s*>/.test(line)), '不支持折叠标量 run: >（抽取必须逐行可读）')
  const blocks = []
  let current = null
  for (const line of lines) {
    const start = line.match(/^(\s*)run:\s*\|\s*$/)
    if (start) {
      assert.equal(current, null, 'run: | 块之间必须有下一行键（不支持缩进嵌套连写）')
      current = { indent: start[1].length, body: [] }
      continue
    }
    if (!current) continue
    if (line.trim() === '') { current.body.push(''); continue }
    const indent = line.match(/^\s*/)[0].length
    if (indent <= current.indent) {
      blocks.push(current.body.join('\n'))
      current = null
      continue
    }
    current.body.push(line.slice(current.indent + 2))
  }
  if (current) blocks.push(current.body.join('\n'))
  assert.ok(blocks.length >= 1, '至少要有 1 个 run: | 块')
  return blocks
}

/** 顶层 `on:` 映射的键（不含注释）。 */
function onKeys(text) {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((line) => /^on:\s*$/.test(line))
  assert.ok(start >= 0, '缺顶层 on:')
  const keys = []
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    if (/^\S/.test(line)) break
    if (/^  \s+\S/.test(line)) continue // 触发器键的嵌套块（如 workflow_dispatch.inputs）
    const m = line.match(/^  ([A-Za-z_][\w-]*):\s*$/)
    assert.ok(m, `on: 下出现了无法识别的行（既不是触发器键也不是空行）：${line}`)
    keys.push(m[1])
  }
  return keys
}

/** 顶层 permissions 映射。 */
function permissionEntries(text) {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((line) => /^permissions:\s*$/.test(line))
  assert.ok(start >= 0, '缺顶层 permissions:')
  const entries = []
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    if (/^\S/.test(line)) break
    const m = line.match(/^  ([\w-]+):\s*(\S+)\s*$/)
    assert.ok(m, `permissions 下出现了无法识别的行：${line}`)
    entries.push([m[1], m[2]])
  }
  return entries
}

/** 真实 workflow 的契约：dispatch-only + 最小权限 + 输入校验 + GITHUB_TOKEN + 结果态回读。 */
export function checkWorkflowContract(text) {
  const code = stripComments(text)
  const runBlocks = extractRunBlocks(text)
  const run = runBlocks.join('\n')
  // 去掉 run 块内的 shell 注释：`# --target main：…` 这类说明不能被当成载荷断言。
  const runCode = run.split('\n').filter((line) => !line.trimStart().startsWith('#')).join('\n')

  // ① 触发器只有 workflow_dispatch：没有 push / pull_request / schedule / repository_dispatch。
  const triggers = onKeys(text)
  assert.deepEqual(triggers, ['workflow_dispatch'], `on: 只允许 workflow_dispatch（现在 ${triggers.join(',')}）`)
  for (const forbidden of ['push:', 'pull_request:', 'pull_request_target:', 'schedule:', 'repository_dispatch:', 'workflow_run:']) {
    assert.ok(!new RegExp(`^\\s*${forbidden.replace(':', '\\s*:')}`, 'm').test(code), `禁止自动触发器 ${forbidden}（它是常驻 main 的写入工具）`)
  }

  // ② 最小权限：恰好一条 contents: write。actions: write 会让它越权 cancel/delete run。
  assert.deepEqual(permissionEntries(text), [['contents', 'write']], 'permissions 必须恰好只有 contents: write')
  assert.ok(!/write-all/.test(code), '禁止 permissions: write-all')

  // ③ 输入只经 env：run 块里不得出现任何 ${{ }} 插值。
  for (const [index, block] of runBlocks.entries()) {
    assert.ok(!block.includes('${{'), '第 ' + (index + 1) + ' 个 run: | 块内不得出现 ${{ … }}（输入只经 env，避免注入/引号错误）')
  }
  // 只看 step 级 env 映射（缩进 4+ 的 KEY: ${{ … }}）；顶层 run-name 的表达式单独断言。
  const envLines = code.split('\n').filter((line) => /^\s{4,}[A-Z][A-Z0-9_]*:/.test(line) && /\$\{\{/.test(line))
  for (const line of envLines) {
    assert.ok(/^\s+[A-Z][A-Z0-9_]*:\s*\$\{\{\s*(inputs\.[a-z_]+|github\.[a-z_.]+|secrets\.[A-Z_]+)\s*\}\}\s*$/.test(line),
      `GitHub 表达式只能出现在 env 映射行：${line.trim()}`)
  }
  const wired = new Set(envLines.map((line) => line.trim().split(':')[0]))
  for (const name of ['TAG', 'CONFIRM', 'ACTOR', 'REPO', 'GH_TOKEN']) assert.ok(wired.has(name), `env 必须接住 ${name}`)
  assert.ok(/^\s+GH_TOKEN:\s*\$\{\{\s*secrets\.GITHUB_TOKEN\s*\}\}\s*$/m.test(code), '必须用 secrets.GITHUB_TOKEN（禁止 PAT）')
  assert.ok(!/secrets\.(?!GITHUB_TOKEN\b)[A-Z_]+/.test(code), '除 GITHUB_TOKEN 外不得引用其它 secret（PAT 会触发 push）')

  // ④ 输入校验：tag 命名空间 / confirm / actor / 残留，缺一即红。
  assert.ok(/grep -Eq '\^e2e-\[0-9\]\{8\}T\[0-9\]\{6\}Z\$'/.test(runCode), 'tag 必须真的用 grep 校验 ^e2e-[0-9]{8}T[0-9]{6}Z$（输入描述里出现正则不算校验）')
  assert.ok(/if \[ "\$CONFIRM" != "yes" \]/.test(runCode), 'confirm 必须校验为 yes')
  assert.ok(/\[ "\$ACTOR" != "\$owner" \]/.test(runCode), '必须校验 github.actor == 仓库 owner')
  assert.ok(runCode.includes('releases/tags/$TAG'), '创建前必须检查 release 是否已存在（不覆盖）')
  assert.ok(runCode.includes('git/ref/tags/$TAG'), '创建前必须检查 tag ref 是否已存在（不移动 ref）')

  // ⑤ 创建路径：GITHUB_TOKEN + Releases API（不是 git push / PAT）——且 tag 非 latest。
  assert.ok(/gh release create "\$TAG"/.test(runCode), '必须用 gh release create "$TAG" 创建（Releases API 路径）')
  for (const flag of ['--repo "$REPO"', '--target main', '--title', '--notes', '--prerelease']) {
    assert.ok(runCode.includes(flag), `gh release create 缺少 ${flag}`)
  }
  assert.ok(!/git push|git tag/.test(code), '禁止 git push / git tag（会触发 push 事件）')
  assert.ok(!/continue-on-error/.test(code), '禁止 continue-on-error（失败必须让 job 红）')
  assert.ok(!/\|\|\s*true/.test(runCode), '禁止 || true 吞掉失败')

  // ⑥ 结果态回读 + run-name 可被编排脚本精确匹配。
  assert.ok(/gh release view "\$TAG"/.test(runCode), '创建后必须回读 release（结果态，不是只看命令退出码）')
  assert.ok(/^run-name:\s*e2e-create-release\s+\$\{\{\s*inputs\.tag\s*\}\}\s*$/m.test(code), 'run-name 必须带 inputs.tag（编排脚本据此精确匹配 run）')
  assert.ok(/^\s+timeout-minutes:\s*\d+\s*$/m.test(code), 'job 必须有 timeout-minutes（不挂死 runner）')
}

/** 编排脚本的契约：dry-run / self-test / finally 清理 / 不打印 token / 不裸 gh 缺省。 */
export function checkScriptContract(source) {
  for (const flag of ['--dry-run', '--self-test', '--keep-on-failure', '--evidence-out']) {
    assert.ok(source.includes(flag), `脚本必须支持 ${flag}`)
  }
  assert.ok(/function cleanup\(ctx\)/.test(source), '必须有 cleanup(ctx)')
  assert.ok(/\} finally \{[\s\S]{0,200}await cleanup\(ctx\)/.test(source), 'cleanup 必须在 finally 里执行（中途失败也清理）')
  assert.ok(source.includes('--cleanup-tag'), '清理必须用 gh release delete --cleanup-tag')
  assert.ok(source.includes("'run', 'cancel'") || /run', 'cancel'/.test(source), '清理必须 cancel 该 tag 的 run')
  // 注释里提到 token 字样不算违规；关键是**不读取、不打印 token 值**（鉴权交给 GH_BIN 包装）。
  assert.ok(!/process\.env\.(GH_TOKEN|GITHUB_TOKEN)/.test(source), '编排脚本不得从环境变量读 token')
  assert.ok(!/console\.(log|error)[^\n]*token/i.test(source), '编排脚本不得打印 token')
  assert.ok(!/GH_BIN\s*(\?\?|\|\|)\s*['"]gh['"]/.test(source), 'GH_BIN 不得缺省成裸 gh（会落到另一个 PAT）')
  assert.ok(source.includes('schema: \'dsh-e2e-tag-dispatch/v1\''), '证据必须声明 schema 版本')
  assert.ok(source.includes('event=push'), '必须把 event=push 作为可失败判据')
  assert.ok(source.includes('github-actions[bot]'), '必须断言 actor=github-actions[bot]')
}

const real = readFileSync(WORKFLOW, 'utf8')
const script = readFileSync(SCRIPT, 'utf8')

check('workflow 契约：dispatch-only + 最小权限 + 输入校验 + GITHUB_TOKEN', () => checkWorkflowContract(real))
check('脚本契约：dry-run/self-test/finally 清理/不碰 token', () => checkScriptContract(script))

// ── 真实文件变异：每一条都必须让契约变红 ───────────────────────────────────
const workflowMutations = [
  ['加 push 触发器', (text) => text.replace('on:\n  workflow_dispatch:', 'on:\n  push:\n    branches: [main]\n  workflow_dispatch:')],
  ['加 actions: write 权限', (text) => text.replace('permissions:\n  contents: write', 'permissions:\n  contents: write\n  actions: write')],
  ['删 confirm 校验', (text) => text.replace('          if [ "$CONFIRM" != "yes" ]; then\n', '          if false; then\n')],
  ['删 tag 命名空间校验', (text) => text.replace("if ! printf '%s' \"$TAG\" | grep -Eq '^e2e-[0-9]{8}T[0-9]{6}Z$'; then", 'if false; then')],
  ['删 actor 校验', (text) => text.replace('          if [ "$ACTOR" != "$owner" ]; then\n', '          if false; then\n')],
  ['换成 PAT secret', (text) => text.replace('GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}', 'GH_TOKEN: ${{ secrets.DSH_DESKTOP_PAT }}')],
  ['去掉 --target main', (text) => text.replace('--target main --prerelease \\', '--prerelease \\')],
  ['把 inputs 插值进 run 块', (text) => text.replace('          set -euo pipefail', '          set -euo pipefail\n          echo "${{ inputs.tag }}"')],
  ['去掉 --prerelease（fixture 会占用 Latest）', (text) => text.replace('--repo "$REPO" --target main --prerelease', '--repo "$REPO" --target main')],
  ['删 release 已存在检查', (text) => text.replace('          if gh api "repos/$REPO/releases/tags/$TAG" > /dev/null 2>&1; then', '          if false; then')],
]
check('workflow 变异对照：10 类缺陷各自必须判红', () => {
  for (const [label, mutate] of workflowMutations) {
    const mutated = mutate(real)
    assert.notEqual(mutated, real, `变异必须真的改动文件：${label}`)
    assert.throws(() => checkWorkflowContract(mutated), undefined, `契约没有抓到变异：${label}`)
  }
})

const scriptMutations = [
  ['cleanup 不再在 finally 里执行', (text) => text.replace(/\} finally \{[\s\S]{0,200}await cleanup\(ctx\)/, '} finally {\n    void 0')],
  // 注意：这里刻意把 "?? 'gh'" 拆成两段字符串拼接 —— 否则本行会被 `test-gh-bin-discipline` 的裸 gh 扫描
  // 当成真实缺省值（它按行扫源码，不区分夹具字符串）。
  ['GH_BIN 缺省成裸 gh', (text) => text.replace('const GH = process.env.GH_BIN ??', 'const GH = process.env.GH_BIN ?? ' + "'gh' ?? ")],
]
check('脚本变异对照：finally 清理与 GH_BIN 纪律必须判红', () => {
  for (const [label, mutate] of scriptMutations) {
    const mutated = mutate(script)
    assert.notEqual(mutated, script, `变异必须真的改动文件：${label}`)
    assert.throws(() => checkScriptContract(mutated), undefined, `契约没有抓到变异：${label}`)
  }
})

// ── 脚本自测（GH 桩，无网络）────────────────────────────────────────────────
check('scripts/e2e-tag-dispatch.mjs --self-test 全绿（桩：清理/失败/dry-run 语义）', () => {
  const res = spawnSync(process.execPath, [SCRIPT, '--self-test'], { encoding: 'utf8', timeout: 180000 })
  if (IS_WIN) {
    assert.equal(res.status, 0, `Windows 上 self-test 应显式 SKIP 且 exit 0（实际 ${res.status}）：${res.stderr}`)
    assert.ok((res.stdout || '').includes('SKIP'), 'Windows 上必须显式 SKIP，不允许静默不跑')
    return
  }
  assert.equal(res.status, 0, `self-test 失败：\n${(res.stderr || '').slice(-3000)}\n${(res.stdout || '').slice(-1500)}`)
  assert.ok((res.stdout || '').includes('PASS: e2e-tag-dispatch self-test'), '必须打印 PASS 汇总')
  for (const scenario of ['dry-run', 'happy path', '中途失败', 'push run', '清理失败不静默', '用法错误', '未合并']) {
    assert.ok((res.stdout || '').includes(scenario), `self-test 必须覆盖场景：${scenario}`)
  }
})

if (failures > 0) {
  console.error(`\nFAILED: ${failures} 项（e2e-tag-dispatch 契约）`)
  process.exit(1)
}
console.log('\nPASS: e2e-tag-dispatch 契约（dispatch-only/最小权限/输入校验/GITHUB_TOKEN + finally 清理 + 10 类 workflow 与 2 类脚本变异对照 + self-test）')
