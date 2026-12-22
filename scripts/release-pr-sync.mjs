#!/usr/bin/env node
// 发布 PR 的 Cargo.lock 同步 + 原始树门禁（W2 / 0.29.4）。
//
// 要解决的三件事（都来自实测，不是设想）：
//   1. release-please 只 bump package.json / tauri.conf.json / Cargo.toml，**不碰** src-tauri/Cargo.lock
//      （extra-files 的 toml+jsonpath 实测不生效，见 sync-cargo-lock-version.mjs 头注释）⇒ 版本 PR 的锁文件落后。
//   2. 旧 release-please.yml 只在 `steps.release.outputs.prs` 非空时同步：PR 由**别的 run** 创建时该输出为空
//      ⇒ 同步被静默 skip；且同步步骤失败也不阻断合并（PR #346 的 v0.29.3：Cargo.lock 仍 0.29.2，tag 不可复现）。
//   3. 旧 build.yml 在 `npm test` 前无条件 sync Cargo.lock，把漂移修绿 —— 门禁因此失去判据。
//
// 本脚本把「解析 PR → sync → 同一 run 复跑门禁 → 提交 → push → 校验远端」收进一次执行：
//   resolve
//     确定需要处理的 release PR。action 输出为空时**显式查询 open PR**（gh pr list）；
//     查询失败 / JSON 损坏 / 多个候选 ⇒ exit 1（fail closed）；确实没有 PR ⇒ 显式 SKIP（exit 0）。
//     结果写入 $GITHUB_OUTPUT（found / branch / number / url / source）供后续 step 使用。
//   sync --branch <headBranchName>
//     断言当前分支与目标一致、工作树干净；校验 diagnostics 资源版本与 package.json 一致；
//     执行 sync-cargo-lock-version.mjs；再执行 test-manifest-consistency.mjs（原始树门禁）。
//     只有门禁绿才 commit/push；最后用 git ls-remote
//     校验远端 head == 本地 HEAD。任一步失败 ⇒ exit 1，绝不“失败但继续”。
//
// 测试钩子（生产 workflow 不设置；与 DSH_LOCK_ROOT 同一模式）：
//   DSH_OPEN_PRS_JSON  注入 open PR 列表，绕过 gh（self-test 用，不联网）
//   DSH_SYNC_ROOT      在临时 git 仓库上运行 sync（self-test 用）
//   GH_BIN             显式指定 gh；缺省优先仓库内的 scripts/gh（凭据纪律：不默认裸 gh）
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SELF = fileURLToPath(import.meta.url)
const SCRIPT_DIR = dirname(SELF)
const ROOT = resolve(process.env.DSH_SYNC_ROOT || join(SCRIPT_DIR, '..'))
const RELEASE_BRANCH_RE = /^release-please--branches--[A-Za-z0-9._-]+(?:--components--[A-Za-z0-9._-]+)?$/
const BOT_NAME = 'github-actions[bot]'
const BOT_EMAIL = '41898282+github-actions[bot]@users.noreply.github.com'

export class ReleaseGateError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ReleaseGateError'
  }
}

const fail = (message) => { throw new ReleaseGateError(message) }

// ── release PR 选择 ───────────────────────────────────────────────────────

/** 解析 release-please-action 的 `prs` 输出；空串/[]/null 表示本轮没有 PR。 */
export function parseActionPrs(raw) {
  const text = String(raw ?? '').trim()
  if (text === '' || text === '[]' || text === 'null') return []
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    fail(`ACTION_PRS 不是合法 JSON：${error.message}`)
  }
  if (!Array.isArray(parsed)) fail('ACTION_PRS 必须是数组')
  return parsed.map((item, index) => {
    if (!item || typeof item !== 'object') fail(`ACTION_PRS[${index}] 不是对象`)
    if (!Number.isInteger(item.number) || item.number <= 0) fail(`ACTION_PRS[${index}] 缺有效的 number`)
    if (typeof item.headBranchName !== 'string' || item.headBranchName.trim() === '') {
      fail(`ACTION_PRS[${index}] 缺 headBranchName`)
    }
    return {
      number: item.number,
      headBranchName: item.headBranchName,
      url: typeof item.url === 'string' ? item.url : '',
    }
  })
}

/** release-please 的 open PR：标签 `autorelease: pending` 或固定的分支前缀。 */
export function isReleasePleasePr(pr) {
  if (!pr || typeof pr !== 'object') return false
  const labels = Array.isArray(pr.labels) ? pr.labels : []
  if (labels.some((label) => (typeof label === 'string' ? label : label?.name) === 'autorelease: pending')) return true
  return typeof pr.headRefName === 'string' && pr.headRefName.startsWith('release-please--branches--')
}

const dedupeBy = (items, key) => {
  const byBranch = new Map()
  for (const item of items) {
    const branch = item?.[key]
    if (typeof branch === 'string' && branch !== '' && !byBranch.has(branch)) byBranch.set(branch, item)
  }
  return [...byBranch.values()]
}

/**
 * 选出唯一需要同步的 release PR。
 * action 输出优先（本轮创建的 PR 一定在）；为空时才看显式查询结果。
 * 多候选 / 缺分支 ⇒ 抛错（fail closed，绝不猜）。
 */
export function selectReleasePr({ actionPrs, openPrs }) {
  if (!Array.isArray(actionPrs) || !Array.isArray(openPrs)) fail('selectReleasePr 需要数组输入')
  if (actionPrs.length > 0) {
    const fromAction = dedupeBy(actionPrs, 'headBranchName')
    if (fromAction.length > 1) {
      fail(`release-please action 输出了 ${fromAction.length} 个 PR（本仓库只支持单包）：${fromAction.map((pr) => pr.headBranchName).join(', ')}`)
    }
    const pr = fromAction[0]
    return { found: true, source: 'action-output', pr: { number: pr.number, branch: pr.headBranchName, url: pr.url } }
  }
  const candidates = dedupeBy(openPrs.filter(isReleasePleasePr), 'headRefName')
  if (candidates.length === 0) return { found: false, source: 'open-pr-query' }
  if (candidates.length > 1) {
    fail(`发现 ${candidates.length} 个 open 的 release-please PR，无法确定该同步哪一个：${candidates.map((pr) => `#${pr.number} ${pr.headRefName}`).join(', ')}`)
  }
  const pr = candidates[0]
  return { found: true, source: 'open-pr-query', pr: { number: pr.number, branch: pr.headRefName, url: typeof pr.url === 'string' ? pr.url : '' } }
}

function ghBin() {
  if (process.env.GH_BIN) return process.env.GH_BIN
  // 凭据纪律：本机默认用仓库 wrapper（项目 PAT），只有 wrapper 不存在时才退系统 gh。
  const wrapper = join(SCRIPT_DIR, 'gh')
  return existsSync(wrapper) ? wrapper : 'gh'
}

function runGhCommand(args) {
  const result = spawnSync(ghBin(), args, { cwd: ROOT, encoding: 'utf8' })
  return {
    status: result.status,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || ''),
    error: result.error,
  }
}

/** 显式查询 open PR（action 输出为空时的 skip-case 修复点）。 */
export function queryOpenPrs({ env = process.env, run = runGhCommand } = {}) {
  if (env.DSH_OPEN_PRS_JSON !== undefined) {
    let parsed
    try {
      parsed = JSON.parse(env.DSH_OPEN_PRS_JSON)
    } catch (error) {
      fail(`DSH_OPEN_PRS_JSON 不是合法 JSON：${error.message}`)
    }
    if (!Array.isArray(parsed)) fail('DSH_OPEN_PRS_JSON 必须是数组')
    return parsed
  }
  const repo = env.GITHUB_REPOSITORY
  if (typeof repo !== 'string' || !/^[^/\s]+\/[^/\s]+$/.test(repo)) {
    fail('缺少 GITHUB_REPOSITORY（owner/name），无法显式查询 open release PR')
  }
  const result = run(['pr', 'list', '--repo', repo, '--state', 'open', '--limit', '100', '--json', 'number,headRefName,title,url,labels'])
  if (result.error) fail(`无法执行 gh：${result.error.message}`)
  if (result.status !== 0) fail(`gh pr list 失败（exit ${result.status}）：${result.stderr.trim()}`)
  let parsed
  try {
    parsed = JSON.parse(result.stdout)
  } catch (error) {
    fail(`gh pr list 输出不是合法 JSON：${error.message}`)
  }
  if (!Array.isArray(parsed)) fail('gh pr list 输出必须是数组')
  // 单页有界扫描：达到上限说明窗口可能截断 ⇒ 无法证明“没有 open release PR”，fail closed。
  if (parsed.length >= 100) {
    fail(`gh pr list 返回 ${parsed.length} 条 open PR（--limit 100 上限）—— 无法确认 release PR 未被截断`)
  }
  return parsed
}

export function resolveReleasePr({ env = process.env, query = queryOpenPrs } = {}) {
  const actionPrs = parseActionPrs(env.ACTION_PRS)
  // action 输出非空时无需额外 API 调用（也避免 PR 刚创建、列表尚未可见的时序问题）。
  const openPrs = actionPrs.length > 0 ? [] : query({ env })
  return selectReleasePr({ actionPrs, openPrs })
}

// ── 输出/证据 ─────────────────────────────────────────────────────────────

function writeOutputs(pairs) {
  for (const [key, value] of Object.entries(pairs)) {
    // GitHub Actions outputs are line-oriented: 换行会注入额外的 output，直接拒绝。
    if (/[\r\n]/.test(String(value))) fail(`GITHUB_OUTPUT 的值不能含换行（${key}）`)
  }
  const lines = Object.entries(pairs).map(([key, value]) => `${key}=${value}`)
  const file = process.env.GITHUB_OUTPUT
  if (file) appendFileSync(file, `${lines.join('\n')}\n`)
  console.log(`outputs: ${lines.join(' ')}`)
}

function summarize(lines) {
  const file = process.env.GITHUB_STEP_SUMMARY
  if (!file) return
  appendFileSync(file, `${lines.join('\n')}\n`)
}

// ── git ──────────────────────────────────────────────────────────────────

function git(args) {
  return spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' })
}

function gitOrFail(args, label) {
  const result = git(args)
  if (result.error) fail(`${label}：无法执行 git（${result.error.message}）`)
  if (result.status !== 0) {
    fail(`${label} 失败（exit ${result.status}）：${String(result.stderr || '').trim()}`)
  }
  return String(result.stdout || '').trim()
}

function lockVersionOf(lockPath) {
  const lock = readFileSync(lockPath, 'utf8')
  const block = lock.split(/^\[\[package\]\]$/m).find((part) => /^\s*name\s*=\s*"dsh-desktop"\s*$/m.test(part)) ?? ''
  return block.match(/^\s*version\s*=\s*"([^"]+)"/m)?.[1] ?? null
}

function assertDiagnosticsVersion() {
  const pkgPath = join(ROOT, 'package.json')
  const diagPath = join(ROOT, 'src-tauri', 'resources', 'diagnostics', 'package.json')
  if (!existsSync(pkgPath)) fail(`找不到 ${pkgPath}`)
  if (!existsSync(diagPath)) fail(`缺少 diagnostics 资源清单：${diagPath}`)
  const readVersion = (path, label) => {
    let parsed
    try {
      parsed = JSON.parse(readFileSync(path, 'utf8'))
    } catch (error) {
      fail(`${label} 不是合法 JSON：${error.message}`)
    }
    if (!parsed || typeof parsed !== 'object' || typeof parsed.version !== 'string' || parsed.version === '') {
      fail(`${label} 缺少字符串 version`)
    }
    return parsed.version
  }
  const pkgVersion = readVersion(pkgPath, 'package.json')
  const diagVersion = readVersion(diagPath, 'src-tauri/resources/diagnostics/package.json')
  if (pkgVersion !== diagVersion) {
    fail(`diagnostics 资源版本不一致：package.json=${pkgVersion}，diagnostics/package.json=${diagVersion}`)
  }
  return diagVersion
}

function runNodeScript(script, label, extraEnv = {}) {
  const result = spawnSync(process.execPath, [join(SCRIPT_DIR, script)], {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
  })
  process.stdout.write(String(result.stdout || ''))
  process.stderr.write(String(result.stderr || ''))
  if (result.error) fail(`无法执行 ${script}：${result.error.message}`)
  if (result.status !== 0) fail(`${label}（${script} exit ${result.status}）—— fail closed`)
}

// ── 命令 ─────────────────────────────────────────────────────────────────

function cmdResolve() {
  const result = resolveReleasePr()
  writeOutputs({
    found: String(result.found),
    branch: result.found ? result.pr.branch : '',
    number: result.found ? String(result.pr.number) : '',
    url: result.found ? result.pr.url : '',
    source: result.source,
  })
  if (!result.found) {
    console.log('SKIP: action 输出为空，且显式查询没有 open 的 release-please PR —— 本次不需要同步 Cargo.lock')
    summarize([
      '### release-please: 跳过 Cargo.lock 同步',
      '- action `prs` 为空；显式查询 open PR 结果也为空。',
    ])
    return 0
  }
  const sourceNote = result.source === 'open-pr-query'
    ? '（action `prs` 为空 ⇒ 显式查询 open PR；旧实现会在这里 skip）'
    : ''
  console.log(`FOUND: release PR #${result.pr.number} 分支 ${result.pr.branch}（来源: ${result.source}）${sourceNote}`)
  summarize([
    `### release-please: 找到 release PR #${result.pr.number}`,
    `- 分支: \`${result.pr.branch}\``,
    `- 来源: ${result.source}${sourceNote}`,
  ])
  return 0
}

function cmdSync(argv) {
  const flagIndex = argv.indexOf('--branch')
  const branch = flagIndex >= 0 ? argv[flagIndex + 1] : ''
  if (!branch) fail('sync 需要 --branch <headBranchName>')
  if (!RELEASE_BRANCH_RE.test(branch)) {
    fail(`拒绝同步非 release-please 分支：${branch}（绝不写 main/master）`)
  }
  const current = gitOrFail(['rev-parse', '--abbrev-ref', 'HEAD'], '读取当前分支')
  if (current !== branch) fail(`当前检出分支是 ${current}，不是目标 ${branch} —— 拒绝在错误分支上提交`)
  const dirty = gitOrFail(['status', '--porcelain', '--untracked-files=no'], '检查工作树')
  if (dirty !== '') fail(`工作树有未提交的已跟踪改动，拒绝生成 release 同步提交：\n${dirty}`)
  // 版本发布 PR 的四个 bump 文件之外，diagnostics 资源包也是随壳发布的版本文件；
  // release-please extra-files 若未更新它，必须在任何 sync/commit/push 之前 fail closed。
  const diagnosticsVersion = assertDiagnosticsVersion()

  const lockPath = join(ROOT, 'src-tauri', 'Cargo.lock')
  if (!existsSync(lockPath)) fail(`找不到 ${lockPath}`)
  const before = lockVersionOf(lockPath)

  runNodeScript('sync-cargo-lock-version.mjs', 'Cargo.lock 同步失败', { DSH_LOCK_ROOT: ROOT })
  const after = lockVersionOf(lockPath)
  // 门禁必须在 sync 之后、提交之前跑：门禁红 ⇒ 不产生提交、不 push（fail closed）。
  runNodeScript('test-manifest-consistency.mjs', 'sync 之后原始树门禁仍然失败', { DSH_MANIFEST_ROOT: ROOT })

  const diff = git(['diff', '--quiet', '--', 'src-tauri/Cargo.lock'])
  if (diff.error) fail(`检查 Cargo.lock diff 失败：${diff.error.message}`)
  if (diff.status === 0) {
    console.log(`PASS: Cargo.lock 的 dsh-desktop 已是 ${after}；diagnostics ${diagnosticsVersion} 一致；原始树门禁通过（无需提交）`)
    summarize([
      '### release PR: Cargo.lock 已是目标版本',
      `- 分支: \`${branch}\``,
      `- Cargo.lock dsh-desktop: ${after}（与 Cargo.toml 一致）`,
      `- diagnostics 资源版本: ${diagnosticsVersion}（与 package.json 一致）`,
      '- 原始树门禁：PASS',
    ])
    return 0
  }
  if (diff.status !== 1) fail(`git diff 退出码异常（${diff.status}）`)

  gitOrFail(['config', 'user.name', BOT_NAME], '设置提交身份（name）')
  gitOrFail(['config', 'user.email', BOT_EMAIL], '设置提交身份（email）')
  gitOrFail(['add', '--', 'src-tauri/Cargo.lock'], '暂存 Cargo.lock')
  gitOrFail(['commit', '-m', `chore(release): 同步 Cargo.lock（${before} → ${after}，Cargo.toml 的派生物）`], '提交 Cargo.lock 同步')
  const localSha = gitOrFail(['rev-parse', 'HEAD'], '读取本地 HEAD')

  const push = git(['push', 'origin', `HEAD:refs/heads/${branch}`])
  if (push.error) fail(`git push 失败：${push.error.message}`)
  if (push.status !== 0) fail(`git push 到 ${branch} 失败（exit ${push.status}）：${String(push.stderr || '').trim()}`)

  // push 成功 ≠ 落盘成功（权限/受保护分支/竞态都能让它静默失败），再做一次远端校验。
  const remote = gitOrFail(['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], '校验远端 head')
  const remoteSha = remote.split(/\s+/)[0] ?? ''
  if (remoteSha !== localSha) {
    fail(`push 后远端 head（${remoteSha || '<empty>'}）!= 本地 HEAD（${localSha}）—— 同步没有真正落到 PR 分支（fail closed）`)
  }

  const prNumber = process.env.RELEASE_PR_NUMBER || ''
  console.log(`PASS: ${branch} 已同步并推送：Cargo.lock dsh-desktop ${before} -> ${after}，diagnostics ${diagnosticsVersion} 一致，commit ${localSha.slice(0, 12)}（远端已校验）`)
  summarize([
    `### release PR${prNumber ? ` #${prNumber}` : ''}: Cargo.lock 已同步并推送`,
    `- 分支: \`${branch}\``,
    `- Cargo.lock dsh-desktop: ${before} → ${after}`,
    `- diagnostics 资源版本: ${diagnosticsVersion}（与 package.json 一致）`,
    '- 原始树门禁：PASS',
    `- commit: \`${localSha}\`（push 后用 git ls-remote 校验远端一致）`,
  ])
  return 0
}

export function main(argv = process.argv.slice(2)) {
  const [command, ...rest] = argv
  if (command === 'resolve') return cmdResolve()
  if (command === 'sync') return cmdSync(rest)
  fail(`未知命令：${command ?? '<empty>'}（支持 resolve / sync）`)
}

if (process.argv[1] && resolve(process.argv[1]) === SELF) {
  try {
    process.exitCode = main()
  } catch (error) {
    if (error instanceof ReleaseGateError) {
      console.error(`FAIL: ${error.message}`)
      process.exitCode = 1
    } else {
      throw error
    }
  }
}
