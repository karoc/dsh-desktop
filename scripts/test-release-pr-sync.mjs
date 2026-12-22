#!/usr/bin/env node
// W2 release gate 自测（0.29.4）：release-please 的 skip-case、同步路径、原始树门禁负向对照。
//
// 为什么需要（每条都对应一个真实缺陷）：
//   A. 旧 release-please.yml 只在 `steps.release.outputs.prs` 非空时同步；PR 由别的 run 创建时该输出
//      为空 ⇒ 同步被静默 skip（PR #346 / v0.29.3：tag 里 Cargo.lock 仍是 0.29.2）。
//      这里钉住：action 输出为空 **但显式查询到 open PR** 时必须选中它；确无 PR 才允许 SKIP。
//   B. 同步之后必须真的提交/push 到 PR 分支，且门禁必须绿；任何一步失败都要 exit 1（旧实现同步
//      失败但 PR 仍可合并）。这里在临时 git 仓库 + bare remote 上端到端跑 sync 命令。
//   C. 未同步的树跑四版本门禁必须红；sync 之后必须绿（防止门禁被 sync 或恒真断言修绿）。
//   D. build.yml / release-please.yml 的接线：build.yml 的 test 作业只跑原始树门禁（不得在 npm test
//      前 sync）、release 的 needs 必须含 linux-smoke；release-please 必须显式查询 open PR 并在同一
//      run 里 sync + 门禁。每条断言都配一个“把真实文件改坏 ⇒ 必须判红”的变异对照。
//
// 运行：node scripts/test-release-pr-sync.mjs（CI 的 test 作业会跑；纯 Node + 本机 git，不联网）。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  isReleasePleasePr,
  parseActionPrs,
  queryOpenPrs,
  selectReleasePr,
} from './release-pr-sync.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const RELEASE_BRANCH = 'release-please--branches--main'
const FIXTURE_DOC = '全量 1 套（0 条 node，0 条 npm run，1 条条件式）：release gate self-test 夹具。'
const cleanup = []

let failures = 0
const check = (label, fn) => {
  try {
    fn()
    console.log(`ok   ${label}`)
  } catch (error) {
    failures += 1
    console.error(`FAIL ${label}\n     ${error.message}`)
  }
}

const runNode = (script, args = [], { cwd = ROOT, env = {} } = {}) => {
  const result = spawnSync(process.execPath, [join(ROOT, script), ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  })
  return { status: result.status, out: String(result.stdout || ''), err: String(result.stderr || ''), error: result.error }
}

const git = (args, cwd, env = {}) => {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...env } })
  if (result.error) throw new Error(`git ${args.join(' ')}：${result.error.message}`)
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} exit ${result.status}：${String(result.stderr || '').trim()}`)
  return String(result.stdout || '').trim()
}

// ── 夹具：最小仓库清单（四版本 + 文档计数门禁都能跑） ──────────────────────
function writeManifestFixture(dir, { pkg = '1.2.3', tauri = '1.2.3', toml = '1.2.3', lock = '1.2.3', diagnostics = pkg } = {}) {
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  mkdirSync(join(dir, 'src-tauri'), { recursive: true })
  mkdirSync(join(dir, 'src-tauri', 'resources', 'diagnostics'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({
    name: 'release-gate-fixture',
    version: pkg,
    scripts: { test: 'if [ -f scripts/none.mjs ]; then node scripts/none.mjs; fi' },
  }, null, 2)}\n`)
  writeFileSync(join(dir, 'src-tauri', 'tauri.conf.json'), `${JSON.stringify({ version: tauri }, null, 2)}\n`)
  writeFileSync(join(dir, 'src-tauri', 'Cargo.toml'), `[package]\nname = "dsh-desktop"\nversion = "${toml}"\n`)
  writeFileSync(join(dir, 'src-tauri', 'Cargo.lock'), `version = 4\n\n[[package]]\nname = "dsh-desktop"\nversion = "${lock}"\n`)
  writeFileSync(join(dir, 'src-tauri', 'resources', 'diagnostics', 'package.json'), `${JSON.stringify({
    name: 'dsh-desktop-diagnostics-resource',
    private: true,
    version: diagnostics,
  }, null, 2)}\n`)
  writeFileSync(join(dir, 'README.md'), `# fixture\n\n${FIXTURE_DOC}\n`)
  writeFileSync(join(dir, 'CONTRIBUTING.md'), `# fixture\n\n${FIXTURE_DOC}\n`)
  writeFileSync(join(dir, 'scripts', 'none.mjs'), '// fixture：只为 package.json 的 script 目标存在性检查。\n')
}

function manifestGate(dir) {
  return runNode('scripts/test-manifest-consistency.mjs', [], { env: { DSH_MANIFEST_ROOT: dir } })
}

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanup.push(dir)
  return dir
}

// ── A. release PR 选择（skip-case 是本次修复的核心） ───────────────────────
const pendingPr = (number, overrides = {}) => ({
  number,
  headRefName: RELEASE_BRANCH,
  title: `chore(main): release 0.29.${number}`,
  url: `https://example.invalid/pull/${number}`,
  labels: [{ name: 'autorelease: pending' }],
  ...overrides,
})

check('A1 action 输出为空 + 显式查询到 open release PR ⇒ 必须选中（旧实现会 skip）', () => {
  const result = selectReleasePr({ actionPrs: [], openPrs: [pendingPr(400)] })
  assert.equal(result.found, true)
  assert.equal(result.source, 'open-pr-query')
  assert.equal(result.pr.branch, RELEASE_BRANCH)
  assert.equal(result.pr.number, 400)
})

check('A2 action 输出为空 + 确无 open PR ⇒ 显式 skip（found=false）', () => {
  assert.deepEqual(selectReleasePr({ actionPrs: [], openPrs: [] }), { found: false, source: 'open-pr-query' })
})

check('A3 action 输出非空 ⇒ 直接采用（不依赖 open PR 查询）', () => {
  const result = selectReleasePr({
    actionPrs: [{ number: 401, headBranchName: RELEASE_BRANCH, url: 'https://example.invalid/pull/401' }],
    openPrs: [],
  })
  assert.equal(result.found, true)
  assert.equal(result.source, 'action-output')
  assert.equal(result.pr.number, 401)
})

check('A4 普通 PR 不会被误当成 release PR', () => {
  assert.equal(isReleasePleasePr({ headRefName: 'feat/something', labels: [] }), false)
  assert.equal(selectReleasePr({ actionPrs: [], openPrs: [{ number: 9, headRefName: 'feat/x', labels: [] }] }).found, false)
  assert.equal(isReleasePleasePr({ headRefName: RELEASE_BRANCH, labels: [] }), true)
})

check('A5 多个 open release PR ⇒ fail closed（拒绝猜）', () => {
  assert.throws(() => selectReleasePr({ actionPrs: [], openPrs: [pendingPr(400), pendingPr(402, { headRefName: `${RELEASE_BRANCH}--x` })] }), /无法确定该同步哪一个/)
})

check('A6 ACTION_PRS 损坏 / 缺分支 ⇒ fail closed', () => {
  assert.throws(() => parseActionPrs('[{bad'), /不是合法 JSON/)
  assert.throws(() => parseActionPrs('[{"number":1}]'), /缺 headBranchName/)
  assert.throws(() => parseActionPrs('{"number":1}'), /必须是数组/)
})

check('A7 gh 查询失败 / 输出损坏 / 缺仓库 ⇒ fail closed（不再静默 skip）', () => {
  assert.throws(() => queryOpenPrs({ env: { GITHUB_REPOSITORY: 'o/r' }, run: () => ({ status: 1, stdout: '', stderr: 'api down' }) }), /gh pr list 失败/)
  assert.throws(() => queryOpenPrs({ env: { GITHUB_REPOSITORY: 'o/r' }, run: () => ({ status: 0, stdout: 'not-json', stderr: '' }) }), /不是合法 JSON/)
  assert.throws(() => queryOpenPrs({ env: {}, run: () => ({ status: 0, stdout: '[]', stderr: '' }) }), /缺少 GITHUB_REPOSITORY/)
  assert.deepEqual(queryOpenPrs({ env: { GITHUB_REPOSITORY: 'o/r' }, run: () => ({ status: 0, stdout: '[]', stderr: '' }) }), [])
  const truncated = JSON.stringify(Array.from({ length: 100 }, (_, index) => ({ number: index + 1, headRefName: `b-${index}`, labels: [] })))
  assert.throws(() => queryOpenPrs({ env: { GITHUB_REPOSITORY: 'o/r' }, run: () => ({ status: 0, stdout: truncated, stderr: '' }) }), /无法确认 release PR 未被截断/)
})

check('A8 CLI resolve：action 为空 + 查到 open PR ⇒ found=true 写入 GITHUB_OUTPUT', () => {
  const dir = tempDir('dsh-release-resolve-')
  const output = join(dir, 'github-output.txt')
  writeFileSync(output, '')
  const result = runNode('scripts/release-pr-sync.mjs', ['resolve'], {
    env: { ACTION_PRS: '', DSH_OPEN_PRS_JSON: JSON.stringify([pendingPr(400)]), GITHUB_OUTPUT: output },
  })
  assert.equal(result.status, 0, result.err)
  const written = readFileSync(output, 'utf8')
  assert.match(written, /^found=true$/m)
  assert.match(written, new RegExp(`^branch=${RELEASE_BRANCH}$`, 'm'))
  assert.match(written, /^source=open-pr-query$/m)
})

check('A9 CLI resolve：确无 open PR ⇒ 显式 SKIP 且 exit 0', () => {
  const dir = tempDir('dsh-release-resolve-')
  const output = join(dir, 'github-output.txt')
  writeFileSync(output, '')
  const result = runNode('scripts/release-pr-sync.mjs', ['resolve'], {
    env: { ACTION_PRS: '[]', DSH_OPEN_PRS_JSON: '[]', GITHUB_OUTPUT: output },
  })
  assert.equal(result.status, 0, result.err)
  assert.match(result.out, /SKIP:/)
  assert.match(readFileSync(output, 'utf8'), /^found=false$/m)
})

check('A10 CLI resolve：多个候选 ⇒ exit 1（fail closed）', () => {
  const result = runNode('scripts/release-pr-sync.mjs', ['resolve'], {
    env: { ACTION_PRS: '', DSH_OPEN_PRS_JSON: JSON.stringify([pendingPr(400), pendingPr(403, { headRefName: `${RELEASE_BRANCH}--y` })]) },
  })
  assert.equal(result.status, 1)
  assert.match(result.err, /FAIL: .*无法确定该同步哪一个/)
})

// ── B. sync 路径端到端（临时仓库 + bare remote） ───────────────────────────
function makeSyncFixture({ lock = '1.2.2', tauri = '1.2.3', toml = '1.2.3', diagnostics = '1.2.3', branch = RELEASE_BRANCH } = {}) {
  const dir = tempDir('dsh-release-sync-')
  writeManifestFixture(dir, { lock, tauri, toml, diagnostics })
  git(['init', '-q'], dir)
  git(['symbolic-ref', 'HEAD', `refs/heads/${branch}`], dir)
  git(['add', '-A'], dir)
  git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '-m', 'fixture: initial'], dir)
  const remote = `${dir}-remote.git`
  cleanup.push(remote)
  git(['init', '-q', '--bare', remote], ROOT)
  git(['remote', 'add', 'origin', remote], dir)
  git(['push', '-q', '-u', 'origin', branch], dir)
  return { dir, remote, branch }
}

const runSync = (fixture, branch = fixture.branch) => runNode('scripts/release-pr-sync.mjs', ['sync', '--branch', branch], {
  env: { DSH_SYNC_ROOT: fixture.dir },
})

check('B1 未同步的 release 分支 ⇒ sync + 门禁 + commit + push，远端已校验', () => {
  const fixture = makeSyncFixture()
  const result = runSync(fixture)
  assert.equal(result.status, 0, `${result.out}\n${result.err}`)
  assert.match(result.out, /FIXED/)
  assert.match(result.out, /远端已校验/)
  const remoteLock = git(['show', `${fixture.branch}:src-tauri/Cargo.lock`], fixture.remote)
  assert.match(remoteLock, /name = "dsh-desktop"\nversion = "1\.2\.3"/)
  assert.equal(git(['rev-parse', `refs/heads/${fixture.branch}`], fixture.remote), git(['rev-parse', 'HEAD'], fixture.dir))
})

check('B2 已同步的分支重跑 ⇒ 幂等（无需提交，远端不变）', () => {
  const fixture = makeSyncFixture()
  assert.equal(runSync(fixture).status, 0)
  const remoteBefore = git(['rev-parse', `refs/heads/${fixture.branch}`], fixture.remote)
  const result = runSync(fixture)
  assert.equal(result.status, 0, `${result.out}\n${result.err}`)
  assert.match(result.out, /无需提交/)
  assert.equal(git(['rev-parse', `refs/heads/${fixture.branch}`], fixture.remote), remoteBefore)
})

check('B3 拒绝对非 release-please 分支执行（绝不写 main/master）', () => {
  const result = runNode('scripts/release-pr-sync.mjs', ['sync', '--branch', 'main'], {
    env: { DSH_SYNC_ROOT: tempDir('dsh-release-sync-') },
  })
  assert.equal(result.status, 1)
  assert.match(result.err, /拒绝同步非 release-please 分支/)
})

check('B4 检出分支与目标不一致 ⇒ fail closed（不提交）', () => {
  const fixture = makeSyncFixture()
  git(['checkout', '-q', '-B', 'not-the-release-branch'], fixture.dir)
  const headBefore = git(['rev-parse', 'HEAD'], fixture.dir)
  const result = runSync(fixture)
  assert.equal(result.status, 1)
  assert.match(result.err, /不是目标/)
  assert.equal(git(['rev-parse', 'HEAD'], fixture.dir), headBefore)
})

check('B5 sync 之后门禁仍红 ⇒ 不提交、不 push（fail closed）', () => {
  const fixture = makeSyncFixture({ lock: '1.2.3', tauri: '9.9.9' })
  const localBefore = git(['rev-parse', 'HEAD'], fixture.dir)
  const remoteBefore = git(['rev-parse', `refs/heads/${fixture.branch}`], fixture.remote)
  const result = runSync(fixture)
  assert.equal(result.status, 1)
  assert.match(`${result.out}\n${result.err}`, /FAIL/)
  assert.equal(git(['rev-parse', 'HEAD'], fixture.dir), localBefore)
  assert.equal(git(['rev-parse', `refs/heads/${fixture.branch}`], fixture.remote), remoteBefore)
})

check('B6 diagnostics 资源版本与 package.json 不一致 ⇒ 不提交、不 push（fail closed）', () => {
  const fixture = makeSyncFixture({ diagnostics: '0.0.0-stale' })
  const localBefore = git(['rev-parse', 'HEAD'], fixture.dir)
  const remoteBefore = git(['rev-parse', `refs/heads/${fixture.branch}`], fixture.remote)
  const result = runSync(fixture)
  assert.equal(result.status, 1)
  assert.match(`${result.out}\n${result.err}`, /diagnostics 资源版本不一致/)
  assert.equal(git(['rev-parse', 'HEAD'], fixture.dir), localBefore)
  assert.equal(git(['rev-parse', `refs/heads/${fixture.branch}`], fixture.remote), remoteBefore)
  assert.equal(git(['status', '--porcelain'], fixture.dir), '', 'diagnostics 门禁失败前不得改动 Cargo.lock')
})

check('B7 diagnostics 清单为 null / 缺失 ⇒ 不提交、不 push（fail closed，错误可读）', () => {
  const fixture = makeSyncFixture()
  writeFileSync(join(fixture.dir, 'src-tauri', 'resources', 'diagnostics', 'package.json'), 'null\n')
  git(['add', '-A'], fixture.dir)
  git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '-m', 'fixture: broken diagnostics'], fixture.dir)
  const localBefore = git(['rev-parse', 'HEAD'], fixture.dir)
  const result = runSync(fixture)
  assert.equal(result.status, 1)
  assert.match(`${result.out}\n${result.err}`, /diagnostics\/package\.json 缺少字符串 version/)
  assert.equal(git(['rev-parse', 'HEAD'], fixture.dir), localBefore)
  assert.equal(git(['status', '--porcelain'], fixture.dir), '')

  const missing = makeSyncFixture()
  rmSync(join(missing.dir, 'src-tauri', 'resources', 'diagnostics', 'package.json'))
  git(['add', '-A'], missing.dir)
  git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '-m', 'fixture: missing diagnostics'], missing.dir)
  const missingBefore = git(['rev-parse', 'HEAD'], missing.dir)
  const missingResult = runSync(missing)
  assert.equal(missingResult.status, 1)
  assert.match(`${missingResult.out}\n${missingResult.err}`, /缺少 diagnostics 资源清单/)
  assert.equal(git(['rev-parse', 'HEAD'], missing.dir), missingBefore)
  assert.equal(git(['status', '--porcelain'], missing.dir), '')
})

// ── C. 原始树四版本门禁的负向对照 ──────────────────────────────────────────
check('C1 未同步的树（Cargo.lock 落后）⇒ 门禁 exit 1', () => {
  const dir = tempDir('dsh-manifest-gate-')
  writeManifestFixture(dir, { lock: '1.2.2' })
  const result = manifestGate(dir)
  assert.equal(result.status, 1, '未同步的树必须红')
  assert.match(result.err, /版本不一致/)
  assert.match(result.err, /1\.2\.2/)
})

check('C2 sync 之后同一棵树 ⇒ 门禁 exit 0（负向对照转绿）', () => {
  const dir = tempDir('dsh-manifest-gate-')
  writeManifestFixture(dir, { lock: '1.2.2' })
  assert.equal(manifestGate(dir).status, 1)
  const sync = runNode('scripts/sync-cargo-lock-version.mjs', [], { env: { DSH_LOCK_ROOT: dir } })
  assert.equal(sync.status, 0, sync.err)
  assert.match(sync.out, /FIXED/)
  const result = manifestGate(dir)
  assert.equal(result.status, 0, result.err)
})

check('C3 真不一致（不只 lock 派生）⇒ sync 修不了，门禁仍红', () => {
  const dir = tempDir('dsh-manifest-gate-')
  writeManifestFixture(dir, { lock: '1.2.3', tauri: '9.9.9' })
  assert.equal(runNode('scripts/sync-cargo-lock-version.mjs', [], { env: { DSH_LOCK_ROOT: dir } }).status, 0)
  const result = manifestGate(dir)
  assert.equal(result.status, 1)
  assert.match(result.err, /版本不一致/)
})

// ── D. workflow 接线契约 + 变异对照 ────────────────────────────────────────
const readWorkflow = (name) => readFileSync(join(ROOT, '.github', 'workflows', name), 'utf8')
const stripComments = (text) => text.split(/\r?\n/).filter((line) => !line.trimStart().startsWith('#')).join('\n')

function jobSection(text, job) {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((line) => line === `  ${job}:`)
  assert.notEqual(start, -1, `workflow 里找不到 job: ${job}`)
  const body = []
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^  [A-Za-z0-9_-]+:\s*$/.test(lines[i])) break
    body.push(lines[i])
  }
  return body.join('\n')
}

export function checkWorkflowWiring({ build, releasePlease }) {
  const testJob = stripComments(jobSection(build, 'test'))
  assert.match(testJob, /run:\s*node scripts\/test-manifest-consistency\.mjs/, 'build.yml 的 test 作业必须显式跑原始树四版本门禁')
  assert.ok(!/sync-cargo-lock-version\.mjs/.test(testJob), 'build.yml 的 test 作业不得在 npm test 前 sync Cargo.lock（会把漂移修绿）')

  const releaseJob = jobSection(build, 'release')
  const needs = releaseJob.match(/needs:\s*\[([^\]]+)\]/)
  assert.ok(needs, 'build.yml 的 release 作业必须有显式 needs 列表')
  const needsList = needs[1].split(',').map((item) => item.trim())
  for (const job of ['windows', 'linux', 'linux-smoke']) {
    assert.ok(needsList.includes(job), `release.needs 缺少 ${job}（smoke 红仍会出包）`)
  }
  const smokeJob = stripComments(jobSection(build, 'linux-smoke'))
  assert.ok(!/continue-on-error/.test(smokeJob), 'linux-smoke 不得 continue-on-error（假绿）')

  const rp = stripComments(releasePlease)
  assert.match(rp, /run:\s*node scripts\/release-pr-sync\.mjs resolve/, 'release-please 必须显式 resolve（action 输出为空时查询 open PR）')
  assert.match(rp, /run:\s*node scripts\/release-pr-sync\.mjs sync --branch/, 'release-please 必须在同一 run 里执行 sync + 门禁')
  assert.ok(!/steps\.release\.outputs\.prs\s*!=\s*''/.test(rp), '禁止再用 action prs 非空作为唯一同步条件（skip-case 缺陷）')
  const foundConditions = rp.match(/if:\s*steps\.release_pr\.outputs\.found == 'true'/g) ?? []
  assert.ok(foundConditions.length >= 2, '检出 PR 分支与 sync 两个 step 都必须以 resolve 结果 found=true 为条件')
  assert.match(rp, /ACTION_PRS:\s*\$\{\{\s*steps\.release\.outputs\.prs\s*\}\}/, 'resolve 必须消费 action 的 prs 输出')
}

check('D1 真实的 build.yml / release-please.yml 满足接线契约', () => {
  checkWorkflowWiring({ build: readWorkflow('build.yml'), releasePlease: readWorkflow('release-please.yml') })
})

check('D2 变异对照：改坏真实 workflow ⇒ 契约检查必须红', () => {
  const build = readWorkflow('build.yml')
  const releasePlease = readWorkflow('release-please.yml')
  const mutations = [
    {
      label: '删掉 test 作业的原始树门禁',
      build: build.replace('run: node scripts/test-manifest-consistency.mjs', 'run: echo "raw-tree gate removed"'),
      releasePlease,
    },
    {
      label: '在 test 作业的 npm ci 前重新加回 sync',
      build: build.replace('      - run: npm ci', '      - run: node scripts/sync-cargo-lock-version.mjs\n      - run: npm ci'),
      releasePlease,
    },
    {
      label: '从 release.needs 删掉 linux-smoke',
      build: build.replace('needs: [windows, linux, linux-smoke]', 'needs: [windows, linux]'),
      releasePlease,
    },
    {
      label: '给 linux-smoke 加 continue-on-error',
      build: build.replace('  linux-smoke:\n', '  linux-smoke:\n    continue-on-error: true\n'),
      releasePlease,
    },
    {
      label: 'release-please 不再显式 resolve open PR',
      build,
      releasePlease: releasePlease.replace('run: node scripts/release-pr-sync.mjs resolve', 'run: echo "resolve removed"'),
    },
    {
      label: 'release-please 退回“只看 action prs 非空”的旧条件',
      build,
      releasePlease: releasePlease.replace("if: steps.release_pr.outputs.found == 'true'", "if: steps.release.outputs.prs != ''"),
    },
  ]
  for (const mutation of mutations) {
    assert.notEqual(mutation.build + mutation.releasePlease, build + releasePlease, `变异没有真正改动文件：${mutation.label}`)
    assert.throws(
      () => checkWorkflowWiring({ build: mutation.build, releasePlease: mutation.releasePlease }),
      undefined,
      `契约检查没有抓到变异：${mutation.label}`,
    )
  }
})

for (const dir of cleanup) rmSync(dir, { recursive: true, force: true })
if (failures > 0) {
  console.error(`\nFAILED: release gate 自测 ${failures} 项`)
  process.exit(1)
}
console.log('\nPASS: release gate 自测（skip-case + sync/push + 门禁负向 + workflow 变异对照）')
