#!/usr/bin/env node
// release-please 无 push 路径 E2E（PR3）—— 本地编排器。
//
// 验证对象（只写**可观测层**的因果，不写「token 身份是唯一原因」）：
//   release-please 用 `secrets.GITHUB_TOKEN` + Releases API 打 tag/release，而 GitHub 的递归保护让
//   GITHUB_TOKEN 写操作不触发其它 workflow ⇒ `v*` tag 不会自动跑 build；补派发由 tag-dispatch 承担。
//   历史观测：GITHUB_TOKEN + Releases API 无 push（v0.29.0 实测）；PAT + git/refs 有 push
//   （v0.0.0–v0.0.3 实测）。两次实验里 token 与创建路径同时变，所以**不能**把「无 push」归因给某一项。
//
// 流程（全部有界，任何一步不成立都判失败）：
//   ① preflight：gh 可用、token 用户 == 仓库 owner、workflow 已存在于默认分支（否则 dispatch 必 404）、
//      目标 tag 的 release/ref/runs 干净；dry-run 只做这些只读检查。
//   ② dispatch main 上常驻的 `e2e-create-release.yml`（workflow_dispatch-only）→ 等它成功；
//      该 workflow 用 GITHUB_TOKEN 建 tag+release（非 v*，`--target main`）。
//   ③ 断言「release 已存在、但该 tag 上没有任何 event=push 的 build run」（有则取消并判失败）。
//   ④ 可选补充证据：用 `tag-dispatch.yml --dry_run` 跑一次默认心跳，断言默认扫描**看不见**非 v tag，
//      而 `--only_tag=<tag>` 能看见（日志 `已补派发构建` 或结果态 bot dispatch run）。
//   ⑤ dispatch `tag-dispatch.yml --only_tag=<tag>` → 等成功 → 在 `build.yml?branch=<tag>` 里断言结果态：
//      存在 `event=workflow_dispatch`、`actor=github-actions[bot]`、`head_branch=<tag>` 的 run。
//      不以「某一日志行」作为唯一证据（日志只是补充）。
//   ⑥ finally 清理：枚举并 cancel 该 tag 的全部 run（轮询到 completed/cancelled）→
//      `gh release delete --cleanup-tag` → 断言 release/ref 都 404。cancelled run **不可删除**（API 403），
//      作为不可清理残留登记在证据里。
//
// 安全纪律：
//   · 本脚本**永不读取/打印任何 token**；鉴权一律交给 `GH_BIN`（默认仓库内 `scripts/gh` 包装，
//     它从 0600 文件注入项目 PAT）。找不到 gh 包装就报错退出，绝不静默落到裸 gh（会用到另一个 PAT）。
//   · 清理只删**本次创建的** release：e2e run 失败时先读它的日志找 `release_url=` 标记，找不到就不删
//     （避免删掉别人/别的 E2E 的同名 release）。
//   · dry-run 不发任何写操作（dispatch / release delete / run cancel），只做只读 API 调用。
//   · SIGINT/SIGTERM：先清理再退出（130/143）；第二次信号立即退出。
//
// 用法：
//   node scripts/e2e-tag-dispatch.mjs --dry-run            # 只读预检（合并前后都可跑）
//   node scripts/e2e-tag-dispatch.mjs                      # 真跑（由 Lead 在 workflow 合入 main 后执行）
//   node scripts/e2e-tag-dispatch.mjs --self-test          # 用 PATH/GH_BIN 桩验证 finally 清理与失败语义
//   node scripts/e2e-tag-dispatch.mjs --tag e2e-20261201T120000Z --evidence-out /tmp/e2e.json
//   其它：--keep-on-failure（失败时把证据写到 e2e-evidence-<tag>.json 并打印手工清理命令，仍删 release/tag）、
//         --no-default-scan-check、--poll-ms <n>、--timeout-s <n>、--build-wait-s <n>、--repo <owner/name>。
//
// 退出码：0 = 全部断言成立；1 = E2E/断言/清理失败；2 = 用法或 preflight 不满足（环境未就绪，不是 E2E 缺陷）；
//         130/143 = 被 SIGINT/SIGTERM 中断（已尽力清理）。
//
// 证据 JSON 的字段说明见脚本内 emitEvidence；测试见 scripts/test-e2e-tag-dispatch.mjs。
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const SELF = fileURLToPath(import.meta.url)
const ROOT = resolve(dirname(SELF), '..')
const IS_WIN = process.platform === 'win32'

// 默认走仓库里的 `scripts/gh`（项目 PAT 包装）；**不**缺省到裸 gh（会落到 ~/.config/gh/hosts.yml
// 里另一个权限不同的 token）。没有 GH_BIN 且找不到包装时直接报错，不静默降级。
const GH = process.env.GH_BIN ?? (existsSync(join(ROOT, 'scripts', 'gh')) ? join(ROOT, 'scripts', 'gh') : '')

const TAG_RE = /^e2e-[0-9]{8}T[0-9]{6}Z$/
const E2E_WF = 'e2e-create-release.yml'
const TAG_DISPATCH_WF = 'tag-dispatch.yml'
const BUILD_WF = 'build.yml'
const BOT = 'github-actions[bot]'

class E2eFailure extends Error {
  constructor(message, exitCode = 1) { super(message); this.exitCode = exitCode }
}

function usageError(message) { throw new E2eFailure(message, 2) }

const HELP = `用法: node scripts/e2e-tag-dispatch.mjs [选项]

  --dry-run                只读预检，不发任何写操作（dispatch / release delete / run cancel）
  --self-test              用 gh 桩验证 finally 清理 / 中途失败仍清理 / dry-run 零写 / 清理失败不静默
  --keep-on-failure        失败时把证据写到 e2e-evidence-<tag>.json 并打印手工清理命令
  --evidence-out <path>    把证据 JSON 写到指定路径（默认只打印到 stdout）
  --repo <owner/name>      显式指定仓库（默认从当前仓库解析）
  --tag <tag>              显式指定 E2E tag（必须匹配 ^e2e-[0-9]{8}T[0-9]{6}Z$；默认按 UTC 生成）
  --poll-ms <n>            轮询间隔毫秒（默认 5000；测试用更小值）
  --timeout-s <n>          单个 workflow run 的等待上限秒（默认 180）
  --build-wait-s <n>       等 bot dispatch build run 出现的上限秒（默认 60，方案要求 30–60s）
  --push-watch-s <n>       release 创建后「无 event=push build run」的有界观察窗口秒（默认 30）
  --no-default-scan-check  跳过「默认心跳看不见非 v tag」的补充证据（会少一条断言）
  -h, --help               显示本帮助`

// ── 参数解析 ────────────────────────────────────────────────────────────────
const VALUE_FLAGS = new Set(['--evidence-out', '--repo', '--tag', '--poll-ms', '--timeout-s', '--build-wait-s', '--push-watch-s'])
const BOOL_FLAGS = new Set(['--dry-run', '--self-test', '--keep-on-failure', '--no-default-scan-check', '--help', '-h'])

function parseArgs(argv) {
  const opts = {
    dryRun: false, selfTest: false, keepOnFailure: false, defaultScanCheck: true, help: false,
    evidenceOut: null, repo: null, tag: null, pollMs: 5000, timeoutS: 180, buildWaitS: 60, pushWatchS: 30,
  }
  const readValue = (name, inline, i) => {
    if (inline !== undefined) return [inline, i]
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) usageError(`${name} 需要一个参数值`)
    return [next, i + 1]
  }
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i]
    const eq = raw.indexOf('=')
    const name = eq > 0 ? raw.slice(0, eq) : raw
    const inline = eq > 0 ? raw.slice(eq + 1) : undefined
    if (BOOL_FLAGS.has(name)) {
      if (inline !== undefined) usageError(`${name} 不接受参数值`)
      if (name === '--dry-run') opts.dryRun = true
      else if (name === '--self-test') opts.selfTest = true
      else if (name === '--keep-on-failure') opts.keepOnFailure = true
      else if (name === '--no-default-scan-check') opts.defaultScanCheck = false
      else opts.help = true
      continue
    }
    if (!VALUE_FLAGS.has(name)) usageError(`未知参数：${raw}（--help 看用法）`)
    const [value, consumed] = readValue(name, inline, i)
    i = consumed
    if (name === '--evidence-out') opts.evidenceOut = value
    else if (name === '--repo') opts.repo = value
    else if (name === '--tag') opts.tag = value
    else if (name === '--poll-ms') opts.pollMs = Number(value)
    else if (name === '--timeout-s') opts.timeoutS = Number(value)
    else if (name === '--build-wait-s') opts.buildWaitS = Number(value)
    else if (name === '--push-watch-s') opts.pushWatchS = Number(value)
  }
  for (const [key, label, min] of [['pollMs', '--poll-ms', 10], ['timeoutS', '--timeout-s', 1], ['buildWaitS', '--build-wait-s', 1], ['pushWatchS', '--push-watch-s', 1]]) {
    if (!Number.isFinite(opts[key]) || opts[key] < min) usageError(`${label} 必须是 >= ${min} 的数字（收到 ${opts[key]}）`)
  }
  if (opts.tag !== null && !TAG_RE.test(opts.tag)) {
    usageError(`--tag 必须匹配 ^e2e-[0-9]{8}T[0-9]{6}Z$（收到 ${opts.tag}）—— 只允许 E2E 命名空间`)
  }
  if (opts.repo !== null && !/^[^/\s]+\/[^/\s]+$/.test(opts.repo)) usageError(`--repo 必须是 owner/name（收到 ${opts.repo}）`)
  return opts
}

// ── 日志 / gh 调用 ──────────────────────────────────────────────────────────
const T0 = Date.now()
const clock = () => { const d = new Date(); return d.toISOString().slice(11, 19) }
const log = (...parts) => process.stderr.write(`[e2e ${clock()}] ${parts.join(' ')}\n`)
const warn = (...parts) => { process.stderr.write(`[e2e ${clock()}] WARN ${parts.join(' ')}\n`); pushWarning(parts.join(' ')) }
let WARNINGS = []
function pushWarning(message) { WARNINGS.push(message) }

function runGh(args, { allowFail = false, timeoutMs = 120000 } = {}) {
  const started = Date.now()
  const res = spawnSync(GH, args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 })
  const result = {
    args,
    status: res.status === null ? 1 : res.status,
    stdout: (res.stdout ?? '').trim(),
    stderr: (res.stderr ?? '').trim(),
    spawnError: res.error ? String(res.error.message ?? res.error) : null,
    durationMs: Date.now() - started,
  }
  if (result.spawnError) {
    const message = `无法执行 gh（${GH}）：${result.spawnError}（设置 GH_BIN 指向可执行 gh）`
    if (allowFail) return { ...result, status: 127, stderr: message }
    throw new E2eFailure(message)
  }
  if (result.status !== 0 && !allowFail) {
    throw new E2eFailure(`gh ${args.join(' ')} 失败（exit ${result.status}）：${result.stderr || result.stdout}`)
  }
  return result
}

function parseJson(text, label) {
  try { return JSON.parse(text) } catch (error) { throw new E2eFailure(`${label}：gh 返回的不是合法 JSON（${error.message}）：${text.slice(0, 300)}`) }
}

function ghApi(path, { method = 'GET', allowFail = false } = {}) {
  const args = ['api']
  if (method !== 'GET') args.push('-X', method)
  args.push(path)
  const res = runGh(args, { allowFail })
  if (method !== 'GET') return res
  if (res.status !== 0) return res
  return parseJson(res.stdout, `GET ${path}`)
}

const isNotFound = (res) => /(HTTP 404|Not Found|Could not resolve to a Release)/i.test(`${res.stderr}\n${res.stdout}`)

// ── 有界轮询 ────────────────────────────────────────────────────────────────
async function poll(label, fn, { timeoutMs, intervalMs, onTick }) {
  const deadline = Date.now() + timeoutMs
  let attempts = 0
  let lastDetail = ''
  while (true) {
    if (SIGNAL) throw new E2eFailure(`收到 ${SIGNAL}，中止等待：${label}`, SIGNAL === 'SIGINT' ? 130 : 143)
    attempts += 1
    const outcome = await fn(attempts)
    if (outcome !== undefined && outcome !== null) return outcome
    lastDetail = typeof onTick === 'function' ? String(onTick(attempts) ?? '') : ''
    if (Date.now() >= deadline) {
      throw new E2eFailure(`等待超时（${Math.round(timeoutMs / 1000)}s，${attempts} 次轮询）：${label}${lastDetail ? `；${lastDetail}` : ''}`)
    }
    await sleep(intervalMs)
  }
}

let SIGNAL = null
function installSignalHandlers() {
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.on(sig, () => {
      if (SIGNAL) { process.stderr.write(`[e2e] 收到第二个 ${sig}，立即退出（未完成清理）\n`); process.exit(code) }
      SIGNAL = sig
      process.stderr.write(`[e2e] 收到 ${sig}：停止推进，开始清理（再按一次立即退出）\n`)
    })
  }
}
// ── 上下文 / 证据 ───────────────────────────────────────────────────────────
const LIMITATIONS = [
  '本 E2E 用**非 v*** tag（e2e-<UTC>）：build.yml 的 push 触发器是 tags:[v*]，所以「该 tag 上没有 event=push 的 build run」**不能**证明 GITHUB_TOKEN 建 tag 不触发 push 事件；它只证明本轮没有产生 push run。要验证 push 路径本身需要另一次 v* 实验（有污染正式版本页面的风险，未做）。',
  '因果声明只到可观测层：GITHUB_TOKEN + Releases API 无 push（v0.29.0 实测）；PAT + git/refs 有 push（v0.0.0–v0.0.3 实测）。两次实验 token 与创建路径同时变，不写「token 身份是唯一原因」。',
  '「默认心跳看不见非 v tag」的证据来自一次显式 dry_run dispatch（不是等 10 分钟 timer），断言的是 tag-dispatch 扫描过滤语义在真实仓库上成立；若并发 timer run 先完成，取到的可能是它——对「默认模式看不见该 tag」这个结论等价。',
  'cancelled workflow run **不能删除**（GitHub API 403），会作为不可清理残留留在仓库的 Actions 历史里（证据 JSON 的 residual_runs 登记）。',
  '未覆盖 tag-dispatch 的 cooldown 分支：E2E 用 only_tag 首次派发，policy 走 dispatch 路径；冷却/触顶分支由 scripts/test-automation-gates.mjs 的 flow 组与 test-tag-dispatch-policy.mjs 覆盖。',
  '细粒度 PAT 的实际权限不能经 GitHub API 读出（GH_TOKEN 不暴露 scope），preflight 只能证明「读」可用；Actions: write / Contents:write 是运行前置（见脚本头注释与 scripts/test-e2e-tag-dispatch.mjs），写权限不足会在 dispatch 或 cleanup 处以失败暴露。',
]

const nowIso = () => new Date().toISOString()

function utcTag(suffixMs = 0) {
  const d = new Date(Date.now() + suffixMs)
  const p = (n) => String(n).padStart(2, '0')
  return `e2e-${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`
}

function createContext(opts) {
  return {
    opts,
    dryRun: opts.dryRun,
    repo: opts.repo,
    tag: opts.tag ?? utcTag(),
    actor: null,
    owner: null,
    defaultBranch: null,
    startedAt: nowIso(),
    preflightFailed: false,
    preflight: { checks: [], warnings: [], workflow_on_default_branch: null, tag_absent: null },
    dispatches: [],
    e2eRun: null,
    release: null,
    defaultScanRun: null,
    tagDispatchRun: null,
    buildRuns: [],
    pushRuns: [],
    assertions: [],
    failures: [],
    cleanup: null,
    wouldRun: [],
  }
}

function assertThat(ctx, name, ok, detail = '', { fatal = true } = {}) {
  const record = { name, ok: Boolean(ok), detail: String(detail) }
  ctx.assertions.push(record)
  if (ok) {
    log(`OK   ${name}${record.detail ? `（${record.detail}）` : ''}`)
  } else {
    log(`FAIL ${name}${record.detail ? ` —— ${record.detail}` : ''}`)
    if (fatal) throw new E2eFailure(`${name}${record.detail ? `：${record.detail}` : ''}`)
  }
  return ok
}

function shapeRun(run) {
  if (!run) return null
  return {
    id: run.id,
    url: run.html_url ?? null,
    workflow: run.path ?? null,
    event: run.event ?? null,
    status: run.status ?? null,
    conclusion: run.conclusion ?? null,
    actor: run.actor?.login ?? null,
    triggering_actor: run.triggering_actor?.login ?? null,
    head_branch: run.head_branch ?? null,
    head_sha: run.head_sha ?? null,
    display_title: run.display_title ?? null,
    created_at: run.created_at ?? null,
    updated_at: run.updated_at ?? null,
  }
}

// ── API 读辅助（临时失败一律 fail-loud，不当作「没有」）──────────────────────
function apiGet(path) {
  const res = runGh(['api', path], { allowFail: true })
  if (res.status !== 0) return { ok: false, res }
  return { ok: true, data: parseJson(res.stdout, `GET ${path}`), res }
}

function requireApi(path, label) {
  const got = apiGet(path)
  if (!got.ok) throw new E2eFailure(`${label}：GET ${path} 失败（${got.res.stderr || got.res.stdout || '未知错误'}）`)
  return got.data
}

function workflowRuns(ctx, workflow) {
  const data = requireApi(`repos/${ctx.repo}/actions/workflows/${workflow}/runs?per_page=20`, `${workflow} 的 run 列表`)
  return Array.isArray(data.workflow_runs) ? data.workflow_runs : []
}

function buildRunsForTag(ctx) {
  const data = requireApi(`repos/${ctx.repo}/actions/workflows/${BUILD_WF}/runs?branch=${encodeURIComponent(ctx.tag)}&per_page=50`, '该 tag 的 build run 列表')
  return Array.isArray(data.workflow_runs) ? data.workflow_runs : []
}

function branchRuns(ctx) {
  const data = requireApi(`repos/${ctx.repo}/actions/runs?branch=${encodeURIComponent(ctx.tag)}&per_page=100`, '该 tag 的全部 run')
  return Array.isArray(data.workflow_runs) ? data.workflow_runs : []
}

function getRun(ctx, id) { return requireApi(`repos/${ctx.repo}/actions/runs/${id}`, `run ${id}`) }

function getRunLog(ctx, id) {
  const res = runGh(['run', 'view', String(id), '--log', '--repo', ctx.repo], { allowFail: true, timeoutMs: 180000 })
  if (res.status !== 0) return { ok: false, text: res.stderr || res.stdout || 'gh run view --log 失败' }
  return { ok: true, text: `${res.stdout}\n${res.stderr}` }
}

function extractScanStats(text) {
  const matches = [...String(text).matchAll(/\[scan\] ([^\n]+)/g)]
  return matches.length ? matches[matches.length - 1][1].trim() : null
}

// ── preflight ───────────────────────────────────────────────────────────────
async function preflight(ctx) {
  if (GH === '') {
    throw new E2eFailure('找不到 gh：未设置 GH_BIN，且仓库内缺少 scripts/gh 包装。请用 ./scripts/gh 运行或在仓库目录设置 GH_BIN', 2)
  }
  if (GH.includes('/') && !existsSync(GH)) throw new E2eFailure(`GH_BIN 指向的文件不存在：${GH}`, 2)
  ctx.preflight.gh_bin = GH

  if (!ctx.repo) {
    const rv = runGh(['repo', 'view', '--json', 'nameWithOwner,owner,defaultBranchRef'], { allowFail: true })
    if (rv.status !== 0) {
      throw new E2eFailure(`无法解析当前仓库（${rv.stderr || 'gh repo view 失败'}）：请在仓库目录运行，或显式给 --repo owner/name`, 2)
    }
    const info = parseJson(rv.stdout, 'gh repo view')
    ctx.repo = info.nameWithOwner
    ctx.preflight.repo_source = 'gh repo view'
  }
  const repo = requireApi(`repos/${ctx.repo}`, '读仓库信息')
  ctx.owner = repo.owner?.login ?? String(ctx.repo).split('/')[0]
  ctx.defaultBranch = repo.default_branch ?? 'main'
  ctx.preflight.repo = { full_name: repo.full_name ?? ctx.repo, owner: ctx.owner, default_branch: ctx.defaultBranch }

  const me = apiGet('user')
  if (!me.ok) throw new E2eFailure(`读不到当前 token 用户（${me.res.stderr || 'gh api user 失败'}）：./scripts/gh 的 token 缺失或过期？`, 2)
  ctx.actor = me.data.login
  ctx.preflight.token_user = ctx.actor

  assertThat(ctx, 'preflight：token 用户 == 仓库 owner（e2e-create-release 会校验 github.actor）', ctx.actor === ctx.owner, `actor=${ctx.actor} owner=${ctx.owner}`)
  assertThat(ctx, 'preflight：默认分支是 main（编排固定 --ref main）', ctx.defaultBranch === 'main', `default_branch=${ctx.defaultBranch}`)

  const workflow = apiGet(`repos/${ctx.repo}/actions/workflows/${E2E_WF}`)
  if (workflow.ok) {
    const path = String(workflow.data.path ?? '')
    const state = String(workflow.data.state ?? '')
    assertThat(ctx, `preflight：${E2E_WF} 已在默认分支且 active`, path.endsWith(E2E_WF) && state === 'active', `path=${path} state=${state}`)
    ctx.preflight.workflow_on_default_branch = true
    ctx.preflight.workflow = { path, state, id: workflow.data.id ?? null }
  } else if (isNotFound(workflow.res)) {
    ctx.preflight.workflow_on_default_branch = false
    if (!ctx.dryRun) {
      throw new E2eFailure(`workflow ${E2E_WF} 不在默认分支（dispatch 会 404）：先把 PR 合入 main 再跑 E2E`, 2)
    }
    warn(`${E2E_WF} 尚未出现在默认分支：合并前 dispatch 必 404；dry-run 仍完成其余只读检查`)
  } else {
    throw new E2eFailure(`读取 workflow ${E2E_WF} 失败：${workflow.res.stderr || workflow.res.stdout}`, 2)
  }

  for (const [label, path] of [
    ['release', `repos/${ctx.repo}/releases/tags/${ctx.tag}`],
    ['tag ref', `repos/${ctx.repo}/git/ref/tags/${ctx.tag}`],
  ]) {
    const got = apiGet(path)
    if (got.ok) throw new E2eFailure(`preflight：${ctx.tag} 的 ${label} 已存在（E2E 不覆盖已有 ref/release，换一个 tag）`, 2)
    if (!isNotFound(got.res)) throw new E2eFailure(`preflight：检查 ${label} 失败（${got.res.stderr || got.res.stdout}）`, 2)
  }
  ctx.preflight.tag_absent = true

  const runs = apiGet(`repos/${ctx.repo}/actions/runs?branch=${encodeURIComponent(ctx.tag)}&per_page=100`)
  if (!runs.ok) throw new E2eFailure(`preflight：读取该 tag 的 run 列表失败（${runs.res.stderr || runs.res.stdout}）`, 2)
  const runCount = Array.isArray(runs.data.workflow_runs) ? runs.data.workflow_runs.length : 0
  assertThat(ctx, 'preflight：目标 tag 上没有任何已有 run（干净残留）', runCount === 0, `${runCount} 个 run`)

  ctx.preflight.required_pat_permissions = ['Actions: write（dispatch/cancel run）', 'Contents: write（删除 release/tag）', 'Metadata: read（仓库信息）']
  log(`preflight ok：repo=${ctx.repo} actor=${ctx.actor} tag=${ctx.tag}`)
}

// ── dispatch / 等待 ─────────────────────────────────────────────────────────
function dispatchWorkflow(ctx, workflow, inputs) {
  const args = ['workflow', 'run', workflow, '--ref', 'main', '--repo', ctx.repo]
  for (const [key, value] of inputs) args.push('-f', `${key}=${value}`)
  log(`dispatch ${workflow} ${inputs.map(([k, v]) => `${k}=${v}`).join(' ')}`)
  const res = runGh(args)
  ctx.dispatches.push({ workflow, inputs: Object.fromEntries(inputs), at: nowIso(), gh_exit: res.status })
  return res
}

async function waitForNewRun(ctx, workflow, baselineIds, predicate, timeoutMs, label) {
  const baseline = new Set(baselineIds.map(String))
  return poll(label, async () => {
    const runs = workflowRuns(ctx, workflow)
    return runs.find((run) => !baseline.has(String(run.id)) && predicate(run)) ?? null
  }, { timeoutMs, intervalMs: ctx.opts.pollMs })
}

async function waitRunCompleted(ctx, id, label, timeoutMs) {
  return poll(label, async () => {
    const run = getRun(ctx, id)
    return run.status === 'completed' ? run : null
  }, { timeoutMs, intervalMs: ctx.opts.pollMs })
}

async function waitForTagDispatchRun(ctx, baselineIds, sinceMs, marker, label) {
  const baseline = new Set(baselineIds.map(String))
  const checked = new Set()
  return poll(label, async () => {
    const runs = workflowRuns(ctx, TAG_DISPATCH_WF)
    const candidates = runs.filter((run) => !baseline.has(String(run.id))
      && Date.parse(run.created_at ?? 0) >= sinceMs - 5000)
    for (const run of candidates) {
      if (checked.has(String(run.id))) continue
      if (run.status !== 'completed') continue
      checked.add(String(run.id))
      const lg = getRunLog(ctx, run.id)
      if (!lg.ok) { warn(`读取 tag-dispatch run ${run.id} 的日志失败：${lg.text.slice(0, 200)}`); continue }
      if (lg.text.includes(marker)) return { run: getRun(ctx, run.id), log: lg.text }
    }
    return null
  }, { timeoutMs: ctx.opts.timeoutS * 1000, intervalMs: ctx.opts.pollMs })
}

async function waitForRelease(ctx) {
  return poll('release 出现', async () => {
    const got = apiGet(`repos/${ctx.repo}/releases/tags/${ctx.tag}`)
    if (got.ok) return got.data
    if (isNotFound(got.res)) return null
    throw new E2eFailure(`读取 release 失败：${got.res.stderr || got.res.stdout}`)
  }, { timeoutMs: 30000, intervalMs: ctx.opts.pollMs })
}

// ── 主流程 ──────────────────────────────────────────────────────────────────
function tail(text, lines = 12, width = 1200) {
  return String(text).split(/\r?\n/).slice(-lines).join(' | ').slice(0, width)
}

async function watchNoPushRun(ctx, phase, watchMs) {
  const started = Date.now()
  while (true) {
    const push = buildRunsForTag(ctx).filter((run) => run.event === 'push')
    for (const run of push) {
      ctx.pushRuns.push(shapeRun(run))
      const cancel = runGh(['run', 'cancel', String(run.id), '--repo', ctx.repo], { allowFail: true })
      log(`发现 event=push 的 build run ${run.id}（${run.html_url ?? '?'}），已尝试取消（exit=${cancel.status}）`)
      assertThat(ctx, `${phase}：${Math.round(watchMs / 1000)}s 观察窗口内该 tag 上没有 event=push 的 build run`, false,
        `发现 ${push.length} 个 push run：${push.map((r) => r.id).join(',')}`)
    }
    if (Date.now() - started >= watchMs) break
    if (SIGNAL) throw new E2eFailure(`收到 ${SIGNAL}，中止观察窗口：${phase}`, SIGNAL === 'SIGINT' ? 130 : 143)
    await sleep(Math.min(ctx.opts.pollMs, Math.max(50, watchMs)))
  }
  assertThat(ctx, `${phase}：${Math.round(watchMs / 1000)}s 观察窗口内该 tag 上没有 event=push 的 build run`, true,
    `${ctx.pushRuns.length} 个 push run`)
}

async function assertNoPushRun(ctx, phase) {
  const runs = buildRunsForTag(ctx)
  const push = runs.filter((run) => run.event === 'push')
  for (const run of push) {
    const shaped = shapeRun(run)
    ctx.pushRuns.push(shaped)
    const cancel = runGh(['run', 'cancel', String(run.id), '--repo', ctx.repo], { allowFail: true })
    log(`发现 event=push 的 build run ${run.id}（${shaped.url}），已尝试取消（exit=${cancel.status}）`)
  }
  assertThat(ctx, `${phase}：该 tag 上没有任何 event=push 的 build run`, push.length === 0,
    push.length ? `发现 ${push.length} 个 push run：${push.map((r) => r.id).join(',')}` : '0 个 push run')
}

async function execute(ctx) {
  // ① dispatch 常驻 main 的 e2e-create-release（它用 GITHUB_TOKEN 建 tag+release）。
  const baselineE2e = workflowRuns(ctx, E2E_WF).map((run) => run.id)
  dispatchWorkflow(ctx, E2E_WF, [['tag', ctx.tag], ['confirm', 'yes']])
  const e2eCandidate = await waitForNewRun(
    ctx, E2E_WF, baselineE2e,
    (run) => String(run.display_title ?? '').includes(ctx.tag),
    ctx.opts.timeoutS * 1000, 'e2e-create-release run 出现',
  )
  ctx.e2eRunId = e2eCandidate.id
  const e2eRun = await waitRunCompleted(ctx, e2eCandidate.id, `e2e-create-release run ${e2eCandidate.id} 完成`, ctx.opts.timeoutS * 1000)
  ctx.e2eRun = shapeRun(e2eRun)
  assertThat(ctx, 'e2e-create-release run 是 workflow_dispatch 事件', e2eRun.event === 'workflow_dispatch', `event=${e2eRun.event}`)
  if (e2eRun.conclusion !== 'success') {
    const lg = getRunLog(ctx, e2eRun.id)
    assertThat(ctx, 'e2e-create-release run 成功（GITHUB_TOKEN 创建 release 的步骤没有失败）', false,
      `conclusion=${e2eRun.conclusion}；日志尾部：${lg.ok ? tail(lg.text) : lg.text}`)
  }
  assertThat(ctx, 'e2e-create-release run 成功（GITHUB_TOKEN 创建 release 的步骤没有失败）', e2eRun.conclusion === 'success', `conclusion=${e2eRun.conclusion}`)

  // ② release 必须真的出现（结果态，而不是只看 run 的绿）。
  const release = await waitForRelease(ctx)
  ctx.release = {
    id: release.id ?? null,
    tag_name: release.tag_name ?? null,
    url: release.html_url ?? release.url ?? null,
    created_at: release.created_at ?? null,
    draft: Boolean(release.draft),
    prerelease: Boolean(release.prerelease),
    asset_count: Array.isArray(release.assets) ? release.assets.length : null,
  }
  assertThat(ctx, 'release 的 tag 与本次 tag 一致', release.tag_name === ctx.tag, `tag_name=${release.tag_name}`)
  assertThat(ctx, 'release 不是 draft（真实可见的 fixture）', release.draft !== true, `draft=${release.draft}`)
  log(`release 已创建：${ctx.release.url}`)

  // ③ GITHUB_TOKEN 路径：release 存在 + 无 push run。
  await watchNoPushRun(ctx, 'release 创建后', ctx.opts.pushWatchS * 1000)

  // ④ 补充证据：默认心跳（dry_run）看不见非 v tag；only_tag 能看见。
  if (ctx.opts.defaultScanCheck) {
    const baseline = workflowRuns(ctx, TAG_DISPATCH_WF).map((run) => run.id)
    const since = Date.now()
    dispatchWorkflow(ctx, TAG_DISPATCH_WF, [['dry_run', 'true']])
    const probe = await waitForTagDispatchRun(ctx, baseline, since, '正常心跳', '默认心跳（dry_run）run')
    const visible = probe.log.includes(ctx.tag)
    ctx.defaultScanRun = {
      run: shapeRun(probe.run),
      log_marker: '正常心跳',
      tag_visible_in_log: visible,
      scan_stats: extractScanStats(probe.log),
    }
    assertThat(ctx, '默认心跳（dry_run，无 only_tag）扫描不到非 v tag', !visible,
      visible ? `日志里出现了 ${ctx.tag}` : '日志中没有该 tag（被 v*/MIN_TAG 过滤）')
  } else {
    warn('已按 --no-default-scan-check 跳过「默认心跳看不见非 v tag」的补充证据')
  }

  // ⑤ only_tag 补派发：日志标记 + 结果态 build run 双证据（结果态是主判据）。
  const baseline2 = workflowRuns(ctx, TAG_DISPATCH_WF).map((run) => run.id)
  const since2 = Date.now()
  dispatchWorkflow(ctx, TAG_DISPATCH_WF, [['only_tag', ctx.tag]])
  const dispatched = await waitForTagDispatchRun(ctx, baseline2, since2, `only_tag=${ctx.tag}`, 'only_tag dispatch run')
  ctx.tagDispatchRun = {
    run: shapeRun(dispatched.run),
    log_marker_dispatched: dispatched.log.includes('已补派发构建'),
    scan_stats: extractScanStats(dispatched.log),
  }
  if (dispatched.run.conclusion !== 'success') {
    assertThat(ctx, 'tag-dispatch --only_tag 的 run 成功', false,
      `conclusion=${dispatched.run.conclusion}；日志尾部：${tail(dispatched.log)}`)
  }
  assertThat(ctx, 'tag-dispatch --only_tag 的 run 成功', dispatched.run.conclusion === 'success', `conclusion=${dispatched.run.conclusion}`)

  // ⑥ 结果态主判据：build.yml?branch=<tag> 里必须出现 bot 发起的 workflow_dispatch run。
  const buildRun = await poll(
    `build run（event=workflow_dispatch, head_branch=${ctx.tag}）出现`, async () => {
      const runs = buildRunsForTag(ctx)
      const push = runs.filter((run) => run.event === 'push')
      if (push.length > 0) {
        for (const run of push) {
          ctx.pushRuns.push(shapeRun(run))
          const cancel = runGh(['run', 'cancel', String(run.id), '--repo', ctx.repo], { allowFail: true })
          log(`轮询中发现 event=push 的 build run ${run.id}，已尝试取消（exit=${cancel.status}）`)
        }
        throw new E2eFailure(`轮询中发现 ${push.length} 个 event=push 的 build run（${push.map((r) => r.id).join(',')}）：与「GITHUB_TOKEN 路径无 push」的预期不符`)
      }
      return runs.find((run) => run.event === 'workflow_dispatch' && run.head_branch === ctx.tag) ?? null
    },
    { timeoutMs: ctx.opts.buildWaitS * 1000, intervalMs: ctx.opts.pollMs,
      onTick: () => `（only_tag 日志标记「已补派发构建」=${ctx.tagDispatchRun?.log_marker_dispatched}）` },
  )
  ctx.buildRun = shapeRun(buildRun)
  ctx.buildRuns = buildRunsForTag(ctx).map(shapeRun)
  assertThat(ctx, 'build run 的 event = workflow_dispatch', buildRun.event === 'workflow_dispatch', `event=${buildRun.event}`)
  assertThat(ctx, 'build run 的 head_branch = tag', buildRun.head_branch === ctx.tag, `head_branch=${buildRun.head_branch}`)
  assertThat(ctx, 'build run 的 actor = github-actions[bot]（由 tag-dispatch 用 GITHUB_TOKEN 派发）',
    buildRun.actor?.login === BOT, `actor=${buildRun.actor?.login ?? '<null>'}`)
  assertThat(ctx, 'build run 的 triggering_actor = github-actions[bot]',
    buildRun.triggering_actor?.login === BOT, `triggering_actor=${buildRun.triggering_actor?.login ?? '<null>'}`)
  await assertNoPushRun(ctx, 'tag-dispatch 派发后')
}

// ── 清理（finally 始终执行）────────────────────────────────────────────────
function manualCleanupCommands(ctx) {
  const lines = [
    `./scripts/gh release delete ${ctx.tag} --yes --cleanup-tag --repo ${ctx.repo}`,
    `./scripts/gh api -X DELETE repos/${ctx.repo}/git/refs/tags/${ctx.tag}`,
  ]
  for (const run of ctx.cleanup?.cancelled_runs ?? []) {
    lines.push(`./scripts/gh run cancel ${run.id} --repo ${ctx.repo}`)
  }
  return lines
}

function printManualCleanup(ctx) {
  process.stderr.write(`\n[e2e] 若上方清理未完成，复制执行（只需处理仍存在的对象）：\n`)
  for (const line of manualCleanupCommands(ctx)) process.stderr.write(`  ${line}\n`)
}

async function releaseIsOurs(ctx) {
  if (ctx.e2eRun?.conclusion === 'success') return true
  if (!ctx.e2eRun?.id) return false
  const lg = getRunLog(ctx, ctx.e2eRun.id)
  return lg.ok && /release_url=https?:\/\//.test(lg.text)
}

async function cleanup(ctx) {
  const c = {
    attempted: true, errors: [], runs: [], cancelled_runs: [], final_runs: [], residual_runs: [],
    release_delete: null, tag_delete: null, release_gone: null, tag_gone: null,
  }
  ctx.cleanup = c
  if (ctx.opts.dryRun) { c.attempted = false; c.skipped = 'dry-run：未创建任何资源'; return }
  if (ctx.preflightFailed) { c.attempted = false; c.skipped = 'preflight 失败：未创建任何资源'; return }

  // 0) 若 e2e-create-release run 还在飞（SIGINT/失败早退），先 cancel 它再动 release：
  //    否则它可能在 cleanup 删掉 release 之后又把 fixture 建回来。
  if (ctx.e2eRunId) {
    try {
      const run = getRun(ctx, ctx.e2eRunId)
      if (run.status !== 'completed') {
        const res = runGh(['run', 'cancel', String(ctx.e2eRunId), '--repo', ctx.repo], { allowFail: true })
        c.cancelled_runs.push({ id: ctx.e2eRunId, url: run.html_url ?? null, workflow: run.path ?? null, event: run.event ?? null, cancel_exit: res.status, cancel_error: res.status === 0 ? null : (res.stderr || res.stdout).slice(0, 400) })
        await poll(`e2e-create-release run ${ctx.e2eRunId} 终止`, async () => (getRun(ctx, ctx.e2eRunId).status === 'completed' ? true : null), { timeoutMs: 60000, intervalMs: ctx.opts.pollMs })
      }
    } catch (error) {
      c.errors.push(`取消/等待 e2e-create-release run 失败：${error.message}`)
    }
  }

  // 1) 枚举并 cancel 该 tag 的全部 run；cancelled run 不能删除，登记为残留。
  try {
    const runs = branchRuns(ctx)
    for (const run of runs) {
      c.runs.push(shapeRun(run))
      if (run.status === 'completed') continue
      const res = runGh(['run', 'cancel', String(run.id), '--repo', ctx.repo], { allowFail: true })
      c.cancelled_runs.push({
        id: run.id, url: run.html_url ?? null, workflow: run.path ?? null, event: run.event ?? null,
        cancel_exit: res.status, cancel_error: res.status === 0 ? null : (res.stderr || res.stdout).slice(0, 400),
      })
      log(`cancel run ${run.id}（${run.path ?? '?'}）：exit=${res.status}`)
    }
    await poll('该 tag 的全部 run 终止（completed/cancelled）', async () => {
      const fresh = branchRuns(ctx)
      return fresh.every((run) => run.status === 'completed') ? fresh : null
    }, { timeoutMs: 90000, intervalMs: ctx.opts.pollMs })
  } catch (error) {
    c.errors.push(`取消该 tag 的 run 失败：${error.message}`)
  }
  try {
    c.final_runs = branchRuns(ctx).map(shapeRun)
    c.residual_runs = c.final_runs.filter((run) => run.conclusion === 'cancelled')
    // 清理前最后一次看：这期间若冒出 push run，不能只 cancel 就算通过。
    const latePush = c.final_runs.filter((run) => run.event === 'push')
    for (const run of latePush) {
      if (!ctx.pushRuns.some((item) => item.id === run.id)) ctx.pushRuns.push({ ...run, discovered_in: 'cleanup' })
    }
    if (latePush.length > 0) ctx.failures.push(`cleanup：清理时仍看到 ${latePush.length} 个 event=push 的 build run（${latePush.map((run) => run.id).join(',')}）`)
  } catch (error) {
    c.errors.push(`读取清理后的 run 列表失败：${error.message}`)
  }

  // 2) 只删「本次创建」的 release；否则不碰（避免删掉并发创建的同名对象）。
  const owned = await releaseIsOurs(ctx).catch((error) => { c.errors.push(`判定 release 归属失败：${error.message}`); return false })
  c.release_owned_by_this_run = owned
  if (!owned && ctx.e2eRun) {
    warn('e2e-create-release 未成功且日志里没有 release_url 标记：不删除同名 release/tag（若确实残留，按下方命令人工清理）')
  }
  const rel = apiGet(`repos/${ctx.repo}/releases/tags/${ctx.tag}`)
  if (rel.ok && owned) {
    const res = runGh(['release', 'delete', ctx.tag, '--yes', '--cleanup-tag', '--repo', ctx.repo], { allowFail: true })
    c.release_delete = { exit: res.status, error: res.status === 0 ? null : (res.stderr || res.stdout).slice(0, 400) }
    if (res.status !== 0) c.errors.push(`删除 release 失败：${res.stderr || res.stdout}`)
  } else if (rel.ok) {
    c.release_delete = { skipped: 'release 不是本次 E2E 创建的，未删除' }
  } else if (isNotFound(rel.res)) {
    c.release_delete = { skipped: 'release 不存在' }
  } else {
    c.errors.push(`读 release 失败：${rel.res.stderr || rel.res.stdout}`)
  }

  // 3) 兜底删 tag ref（release 已用 --cleanup-tag 删过一次；这里再验一次，防半删）。
  const ref = apiGet(`repos/${ctx.repo}/git/ref/tags/${ctx.tag}`)
  if (ref.ok && owned) {
    const res = runGh(['api', '-X', 'DELETE', `repos/${ctx.repo}/git/refs/tags/${ctx.tag}`], { allowFail: true })
    c.tag_delete = { exit: res.status, error: res.status === 0 ? null : (res.stderr || res.stdout).slice(0, 400) }
    if (res.status !== 0) c.errors.push(`删除 tag ref 失败：${res.stderr || res.stdout}`)
  } else if (ref.ok) {
    c.tag_delete = { skipped: 'tag 不是本次 E2E 创建的，未删除' }
  } else if (isNotFound(ref.res)) {
    c.tag_delete = { skipped: 'tag 不存在' }
  } else {
    c.errors.push(`读 tag ref 失败：${ref.res.stderr || ref.res.stdout}`)
  }

  // 4) 断言 release/tag 都 404（清理不能靠「命令退出 0」自证）。
  try {
    await poll('release/tag 都已 404', async () => {
      const r2 = apiGet(`repos/${ctx.repo}/releases/tags/${ctx.tag}`)
      const f2 = apiGet(`repos/${ctx.repo}/git/ref/tags/${ctx.tag}`)
      const releaseGone = isNotFound(r2.res)
      const tagGone = isNotFound(f2.res)
      c.release_gone = releaseGone
      c.tag_gone = tagGone
      return releaseGone && tagGone ? true : null
    }, { timeoutMs: Math.max(500, Math.min(15000, ctx.opts.pollMs * 20)), intervalMs: Math.min(ctx.opts.pollMs, 1000) })
  } catch (error) {
    c.errors.push(`清理后核验 404 失败：${error.message}`)
  }
  if (c.residual_runs.length > 0) {
    c.residual_note = 'cancelled workflow run 不能删除（GitHub API 403），作为不可清理残留登记；它们不影响 tag/release 的清理结论'
  }
  if (c.errors.length > 0) {
    for (const message of c.errors) ctx.failures.push(`cleanup: ${message}`)
  }
  log(`cleanup：release_deleted=${c.release_gone} tag_deleted=${c.tag_gone} cancelled_runs=${c.cancelled_runs.length} errors=${c.errors.length}`)
}

// ── 证据输出 ────────────────────────────────────────────────────────────────
function buildEvidence(ctx, ok) {
  return {
    schema: 'dsh-e2e-tag-dispatch/v1',
    generated_at: nowIso(),
    dry_run: ctx.opts.dryRun,
    ok,
    repo: ctx.repo,
    tag: ctx.tag,
    actor: ctx.actor,
    owner: ctx.owner,
    started_at: ctx.startedAt,
    finished_at: nowIso(),
    duration_ms: Date.now() - T0,
    preflight: ctx.preflight,
    would_run: ctx.wouldRun,
    dispatched: ctx.dispatches,
    e2e_workflow_run: ctx.e2eRun,
    release: ctx.release,
    default_scan_run: ctx.defaultScanRun,
    tag_dispatch_run: ctx.tagDispatchRun,
    build_runs: ctx.buildRuns,
    build_run: ctx.buildRun ?? null,
    push_runs: ctx.pushRuns,
    assertions: ctx.assertions,
    failures: ctx.failures,
    warnings: WARNINGS,
    cleanup: ctx.cleanup,
    limitations: LIMITATIONS,
  }
}

function emitEvidence(ctx, evidence, ok) {
  let path = ctx.opts.evidenceOut
  if (!path && !ok && ctx.opts.keepOnFailure) path = join(process.cwd(), `e2e-evidence-${ctx.tag}.json`)
  if (path) {
    try {
      mkdirSync(dirname(resolve(path)), { recursive: true })
      writeFileSync(path, `${JSON.stringify(evidence, null, 2)}\n`)
      log(`证据已写入：${resolve(path)}`)
    } catch (error) {
      // 证据是交付物：写不出来必须让退出码失败，不能只打一行日志就 exit 0。
      evidence.ok = false
      evidence.failures = [...(evidence.failures ?? []), `写证据文件失败：${error.message}`]
      log(`写证据文件失败：${error.message}`)
    }
  }
  process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`)
}

function planDryRun(ctx) {
  ctx.wouldRun = [
    `gh workflow run ${E2E_WF} --ref main --repo ${ctx.repo} -f tag=${ctx.tag} -f confirm=yes`,
    ctx.opts.defaultScanCheck ? `gh workflow run ${TAG_DISPATCH_WF} --ref main --repo ${ctx.repo} -f dry_run=true` : null,
    `gh workflow run ${TAG_DISPATCH_WF} --ref main --repo ${ctx.repo} -f only_tag=${ctx.tag}`,
    `gh release delete ${ctx.tag} --yes --cleanup-tag --repo ${ctx.repo}`,
    `gh run cancel <id> --repo ${ctx.repo}   # 枚举该 tag 的全部 run 后逐个 cancel`,
  ].filter(Boolean)
  log('dry-run：只读预检通过；未 dispatch、未删除、未 cancel（下列是真正运行时会执行的命令）')
  for (const line of ctx.wouldRun) log(`  would: ${line}`)
}

// ── main ───────────────────────────────────────────────────────────────────
async function main() {
  let opts
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (error) {
    // 用法错误必须是 exit 2（环境/使用问题），不能落进「未捕获异常 ⇒ exit 1」把工具缺陷和用法混在一起。
    const message = error instanceof E2eFailure ? error.message : String(error?.message ?? error)
    process.stderr.write(`[e2e] ${message}（--help 看用法）\n`)
    return error instanceof E2eFailure ? (error.exitCode ?? 2) : 2
  }
  if (opts.help) { process.stdout.write(`${HELP}\n`); return 0 }
  if (opts.selfTest) return runSelfTest()
  const ctx = createContext(opts)
  installSignalHandlers()
  log(`开始：repo=${ctx.repo ?? '(自动解析)'} tag=${ctx.tag} dry-run=${opts.dryRun} gh=${GH}`)
  let exitCode = 0
  try {
    try {
      await preflight(ctx)
    } catch (error) {
      ctx.preflightFailed = true
      const message = error instanceof E2eFailure ? error.message : String(error?.stack ?? error)
      throw new E2eFailure(message, 2)
    }
    if (opts.dryRun) planDryRun(ctx)
    else await execute(ctx)
  } catch (error) {
    const message = error instanceof E2eFailure ? error.message : String(error?.stack ?? error)
    ctx.failures.push(message)
    exitCode = error instanceof E2eFailure ? (error.exitCode ?? 1) : 1
    log(`失败（exit ${exitCode}）：${message}`)
  } finally {
    try {
      await cleanup(ctx)
    } catch (error) {
      ctx.failures.push(`清理阶段异常：${error?.message ?? error}`)
      exitCode = exitCode || 1
    }
  }
  if (SIGNAL) exitCode = SIGNAL === 'SIGINT' ? 130 : 143
  if (ctx.cleanup?.errors?.length) exitCode = exitCode || 1
  if (ctx.assertions.some((item) => !item.ok)) exitCode = exitCode || 1
  if (ctx.failures.length > 0) exitCode = exitCode || 1
  const ok = exitCode === 0
  const evidence = buildEvidence(ctx, ok)
  emitEvidence(ctx, evidence, ok)
  if (evidence.ok === false) exitCode = exitCode || 1
  if (!ok) {
    printManualCleanup(ctx)
    if (opts.keepOnFailure) {
      log(`--keep-on-failure：证据已保留（stdout${opts.evidenceOut ? ` + ${opts.evidenceOut}` : ''}${!opts.evidenceOut && ctx.opts.keepOnFailure ? ` + ${join(process.cwd(), `e2e-evidence-${ctx.tag}.json`)}` : ''}）；release/tag 按上面的清理结果处理`)
    }
  }
  return exitCode
}

// ── self-test（GH_BIN=桩）───────────────────────────────────────────────────
// 桩是一个 POSIX 可执行脚本，模拟本脚本用到的最小 gh 表面：api / workflow run /
// run view --log / run cancel / release view / release delete。状态存 $STUB_STATE。
// 它每次被调用都推进未完成的 run（queued → in_progress → completed）并产生对应副作用，
// 因此 self-test 不依赖网络、时间抖动或真实 GitHub。
const STUB_SOURCE = [
  '#!/usr/bin/env node',
  "const fs = require('node:fs')",
  "const stateFile = process.env.STUB_STATE",
  "if (!stateFile) { process.stderr.write('stub: STUB_STATE 未设置\\n'); process.exit(99) }",
  "const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))",
  "const argv = process.argv.slice(2)",
  "const save = () => fs.writeFileSync(stateFile, JSON.stringify(state, null, 2))",
  "const die = (message, code) => { process.stderr.write(String(message)); save(); process.exit(code || 1) }",
  "const now = () => new Date().toISOString()",
  "const SHA = 'fixture-sha-0123456789'",
  "state.calls.push(argv.join(' '))",
  'function makeRun(workflow, event, branch, status, actor, displayTitle) {',
  '  const id = state.nextId++',
  '  return { id: id, workflow: workflow, event: event, head_branch: branch, head_sha: SHA, status: status, conclusion: null, actor: { login: actor }, triggering_actor: { login: actor }, display_title: displayTitle || workflow, created_at: now(), updated_at: now(), html_url: "https://github.example/actions/runs/" + id, path: ".github/workflows/" + workflow, inputs: {}, mode: "", polls: 0, log_text: "" }',
  '}',
  'function tagDispatchLog(mode, tag) {',
  '  if (mode === "only") return "only_tag=" + tag + "：只处理该 tag（绕过 v*/MIN_TAG 过滤，人工恢复/E2E 用）\\n[scan] releases=2 draft=0 untagged=0 non-v=1 below-min=0 duplicates=0 complete=1 pending=1\\n已补派发构建：" + tag + "（缺失资产：exe,appimage,deb）\\n"',
  '  return "正常心跳：MIN_TAG=v0.9.0，单页最多扫描 per_page=100 个 Release（不 paginate）\\n[scan] releases=2 draft=0 untagged=0 non-v=1 below-min=0 duplicates=0 complete=0 pending=0\\n本轮待处理 release：0 个\\n"',
  '}',
  'function advance() {',
  '  for (const run of state.runs) {',
  '    if (run.status === "completed") continue',
  '    run.polls += 1',
  '    if (run.workflow === "e2e-create-release.yml") {',
  '      if (run.polls === 1) { run.status = "in_progress"; run.updated_at = now() }',
  '      else if (run.polls >= 2) {',
  '        run.status = "completed"; run.conclusion = "success"; run.updated_at = now()',
  '        const tag = run.inputs.tag',
  '        if (tag && !state.releases[tag]) {',
  '          state.releases[tag] = { id: 9000, tag_name: tag, html_url: "https://github.example/releases/" + tag, created_at: now(), draft: false, prerelease: true, assets: [] }',
  '          state.refs[tag] = { ref: "refs/tags/" + tag, object: { sha: SHA, type: "commit" } }',
  '          if (state.pushRun) state.runs.push(makeRun("build.yml", "push", tag, "queued", state.actor, "push fixture"))',
  '        }',
  '        run.log_text = "preflight ok：tag=" + tag + "\\nrelease_url=https://github.example/releases/" + tag + "\\n"',
  '      }',
  '    } else if (run.workflow === "tag-dispatch.yml") {',
  '      if (run.polls === 1) { run.status = "in_progress"; run.updated_at = now() }',
  '      else if (run.polls >= 2) {',
  '        run.status = "completed"; run.updated_at = now()',
  '        run.conclusion = state.failTagDispatch ? "failure" : "success"',
  '        if (run.mode === "only" && !state.failTagDispatch && !state.noBuild) {',
  '          state.runs.push(makeRun("build.yml", "workflow_dispatch", run.inputs.only_tag, "queued", "github-actions[bot]", "build " + run.inputs.only_tag))',
  '        }',
  '      }',
  '    }',
  '  }',
  '}',
  'function flagValue(rest, name) { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : null }',
  'function positional(rest) {',
  '  const skip = new Set(["-X", "--jq", "-f", "--ref", "--repo", "-R", "--json", "--limit", "--title", "--notes", "--target", "--template", "--workflow"])',
  '  const out = []',
  '  for (let i = 0; i < rest.length; i += 1) {',
  '    const a = rest[i]',
  '    if (skip.has(a)) { i += 1; continue }',
  '    if (a.startsWith("-")) continue',
  '    out.push(a)',
  '  }',
  '  return out',
  '}',
  'function runList(query) {',
  '  const params = new URLSearchParams(query)',
  '  const branch = params.get("branch")',
  '  let runs = state.runs.slice()',
  '  if (branch) runs = runs.filter((r) => r.head_branch === branch)',
  '  return runs.slice().reverse()',
  '}',
  'function handleApi() {',
  '  const rest = argv.slice(1)',
  '  const method = flagValue(rest, "-X") || "GET"',
  '  const path = positional(rest)[0] || ""',
  '  advance()',
  '  let m',
  '  if (method === "DELETE") {',
  '    m = path.match(/repos\\/[^/]+\\/[^/]+\\/git\\/refs\\/tags\\/(.+)$/)',
  '    if (m) { const tag = decodeURIComponent(m[1]); if (state.refs[tag]) { delete state.refs[tag]; save(); process.exit(0) } die("gh: Not Found (HTTP 404)\\n", 1) }',
  '    die("stub: unsupported DELETE " + path + "\\n", 96)',
  '  }',
  '  if (path === "user") { process.stdout.write(JSON.stringify({ login: state.actor }) + "\\n"); save(); process.exit(0) }',
  '  if (/^repos\\/[^/]+\\/[^/]+$/.test(path)) { process.stdout.write(JSON.stringify({ full_name: state.repo, owner: { login: state.owner }, default_branch: state.defaultBranch }) + "\\n"); save(); process.exit(0) }',
  '  m = path.match(/^repos\\/[^/]+\\/[^/]+\\/actions\\/workflows\\/([^/?#]+)$/)',
  '  if (m) {',
  '    const file = m[1]',
  '    if (state.missingWorkflow && file === "e2e-create-release.yml") die("gh: Not Found (HTTP 404)\\n", 1)',
  '    process.stdout.write(JSON.stringify({ id: 77, name: file.replace(/\\.yml$/, ""), path: ".github/workflows/" + file, state: "active" }) + "\\n"); save(); process.exit(0)',
  '  }',
  '  m = path.match(/^repos\\/[^/]+\\/[^/]+\\/releases\\/tags\\/(.+)$/)',
  '  if (m) {',
  '    const tag = decodeURIComponent(m[1])',
  '    if (state.releases[tag]) { process.stdout.write(JSON.stringify(state.releases[tag]) + "\\n"); save(); process.exit(0) }',
  '    die("gh: Not Found (HTTP 404)\\n", 1)',
  '  }',
  '  m = path.match(/^repos\\/[^/]+\\/[^/]+\\/git\\/ref\\/tags\\/(.+)$/)',
  '  if (m) {',
  '    const tag = decodeURIComponent(m[1])',
  '    if (state.refs[tag]) { process.stdout.write(JSON.stringify(state.refs[tag]) + "\\n"); save(); process.exit(0) }',
  '    die("gh: Not Found (HTTP 404)\\n", 1)',
  '  }',
  '  m = path.match(/^repos\\/[^/]+\\/[^/]+\\/actions\\/workflows\\/([^/?#]+)\\/runs\\?(.*)$/)',
  '  if (m) {',
  '    const file = m[1]',
  '    const runs = runList(m[2]).filter((r) => r.workflow === file)',
  '    process.stdout.write(JSON.stringify({ total_count: runs.length, workflow_runs: runs }) + "\\n"); save(); process.exit(0)',
  '  }',
  '  m = path.match(/^repos\\/[^/]+\\/[^/]+\\/actions\\/runs\\?(.*)$/)',
  '  if (m) { const runs = runList(m[1]); process.stdout.write(JSON.stringify({ total_count: runs.length, workflow_runs: runs }) + "\\n"); save(); process.exit(0) }',
  '  m = path.match(/^repos\\/[^/]+\\/[^/]+\\/actions\\/runs\\/(\\d+)$/)',
  '  if (m) {',
  '    const run = state.runs.find((r) => r.id === Number(m[1]))',
  '    if (!run) die("gh: Not Found (HTTP 404)\\n", 1)',
  '    process.stdout.write(JSON.stringify(run) + "\\n"); save(); process.exit(0)',
  '  }',
  '  die("stub: unsupported api " + path + "\\n", 95)',
  '}',
  'if (argv[0] === "--version") { process.stdout.write("gh version 2.45.0 (e2e stub)\\n"); process.exit(0) }',
  'if (argv[0] === "repo" && argv[1] === "view") { advance(); process.stdout.write(JSON.stringify({ nameWithOwner: state.repo, owner: { login: state.owner }, defaultBranchRef: { name: state.defaultBranch } }) + "\\n"); save(); process.exit(0) }',
  'if (argv[0] === "api") { handleApi() }',
  'if (argv[0] === "workflow" && argv[1] === "run") {',
  '  advance()',
  '  const file = argv[2]',
  '  const inputs = {}',
  '  for (let i = 3; i < argv.length; i += 1) {',
  '    if (argv[i] === "-f") { const pair = argv[i + 1]; const eq = pair.indexOf("="); inputs[pair.slice(0, eq)] = pair.slice(eq + 1); i += 1 }',
  '  }',
  '  if (state.fail === "dispatch") die("gh: HTTP 403: Resource not accessible by integration\\n", 1)',
  '  let run',
  '  if (file === "e2e-create-release.yml") {',
  '    run = makeRun(file, "workflow_dispatch", "main", "queued", state.actor, "e2e-create-release " + (inputs.tag || ""))',
  '    run.inputs = inputs',
  '  } else if (file === "tag-dispatch.yml") {',
  '    const mode = inputs.only_tag ? "only" : "default"',
  '    run = makeRun(file, "workflow_dispatch", "main", "queued", state.actor, "tag-dispatch")',
  '    run.inputs = inputs',
  '    run.mode = mode',
  '    run.log_text = tagDispatchLog(mode, inputs.only_tag || "")',
  '  } else { die("stub: unknown workflow " + file + "\\n", 97) }',
  '  state.runs.push(run)',
  '  save()',
  '  process.exit(0)',
  '}',
  'if (argv[0] === "run" && argv[1] === "view") {',
  '  advance()',
  '  const id = Number(positional(argv.slice(2))[0])',
  '  const run = state.runs.find((r) => r.id === id)',
  '  if (!run) die("gh: Not Found (HTTP 404)\\n", 1)',
  '  process.stdout.write((run.log_text || "no log") + "\\n")',
  '  save()',
  '  process.exit(0)',
  '}',
  'if (argv[0] === "run" && argv[1] === "cancel") {',
  '  advance()',
  '  const id = Number(positional(argv.slice(2))[0])',
  '  const run = state.runs.find((r) => r.id === id)',
  '  if (!run) die("gh: Not Found (HTTP 404)\\n", 1)',
  '  if (run.status === "completed") die("gh: run is already completed\\n", 1)',
  '  run.status = "completed"',
  '  run.conclusion = "cancelled"',
  '  run.updated_at = now()',
  '  save()',
  '  process.exit(0)',
  '}',
  'if (argv[0] === "release" && argv[1] === "view") {',
  '  advance()',
  '  const tag = positional(argv.slice(2))[0]',
  '  if (!state.releases[tag]) die("gh: Not Found (HTTP 404)\\n", 1)',
  '  process.stdout.write(JSON.stringify(state.releases[tag]) + "\\n")',
  '  save()',
  '  process.exit(0)',
  '}',
  'if (argv[0] === "release" && argv[1] === "delete") {',
  '  advance()',
  '  const tag = positional(argv.slice(2))[0]',
  '  if (state.fail === "release-delete") die("gh: HTTP 403: Resource not accessible by integration\\n", 1)',
  '  if (!state.releases[tag]) die("release not found\\n", 1)',
  '  delete state.releases[tag]',
  '  delete state.refs[tag]',
  '  save()',
  '  process.exit(0)',
  '}',
  'die("stub: unsupported command: " + argv.join(" ") + "\\n", 94)',
].join('\n')

function parseMaybeJson(text) {
  try { return JSON.parse(String(text).trim()) } catch { return null }
}

const MUTATING_CALLS = [/^workflow run /, /^release delete /, /^run cancel /, /-X DELETE /]
function mutatingCalls(state) {
  return state.calls.filter((line) => MUTATING_CALLS.some((re) => re.test(line)))
}

function selfTestState(overrides = {}) {
  return {
    repo: 'karoc/dsh-desktop',
    owner: 'karoc',
    actor: 'karoc',
    defaultBranch: 'main',
    nextId: 1000,
    runs: [],
    releases: {},
    refs: {},
    calls: [],
    fail: null,
    pushRun: false,
    noBuild: false,
    missingWorkflow: false,
    failTagDispatch: false,
    ...overrides,
  }
}

function runSelfScenario(root, stub, scenario) {
  const statePath = join(root, `state-${scenario.id}.json`)
  writeFileSync(statePath, `${JSON.stringify(selfTestState(scenario.state), null, 2)}\n`)
  const res = spawnSync(process.execPath, [SELF, ...scenario.args], {
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, GH_BIN: stub, STUB_STATE: statePath },
  })
  return {
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    state: JSON.parse(readFileSync(statePath, 'utf8')),
  }
}

async function runSelfTest() {
  if (IS_WIN) {
    process.stdout.write('SKIP: e2e-tag-dispatch --self-test 需要 POSIX 可执行位来放置 gh 桩（Windows 未覆盖；CI 的 npm test 只在 ubuntu 跑本套件）\n')
    return 0
  }
  const root = mkdtempSync(join(tmpdir(), 'dsh-e2e-selftest-'))
  const stub = join(root, 'gh')
  writeFileSync(stub, `${STUB_SOURCE}\n`)
  chmodSync(stub, 0o755)
  const evidencePath = join(root, 'evidence-happy.json')
  const scenarios = [
    {
      id: 'dry-run',
      name: 'dry-run：只读预检 + 证据 JSON，零写调用',
      args: ['--dry-run', '--repo', 'karoc/dsh-desktop', '--poll-ms', '20'],
      assert: (r) => {
        assert.equal(r.status, 0, `exit ${r.status}；stderr 尾部：${r.stderr.slice(-1500)}`)
        const evidence = parseMaybeJson(r.stdout)
        assert.ok(evidence, 'stdout 必须是证据 JSON')
        assert.equal(evidence.dry_run, true)
        assert.equal(evidence.preflight.workflow_on_default_branch, true)
        assert.ok(evidence.would_run.length >= 3, 'dry-run 必须列出将执行的命令')
        assert.deepEqual(mutatingCalls(r.state), [], 'dry-run 不允许任何写操作')
      },
    },
    {
      id: 'dry-run-premerge',
      name: 'dry-run（workflow 尚未合入 main）：显式 warning + exit 0，不写',
      args: ['--dry-run', '--repo', 'karoc/dsh-desktop', '--poll-ms', '20'],
      state: { missingWorkflow: true },
      assert: (r) => {
        assert.equal(r.status, 0, `exit ${r.status}；stderr 尾部：${r.stderr.slice(-1500)}`)
        const evidence = parseMaybeJson(r.stdout)
        assert.equal(evidence.preflight.workflow_on_default_branch, false)
        assert.ok(evidence.warnings.some((w) => w.includes('尚未出现在默认分支')), '必须显式警告而不是静默')
        assert.deepEqual(mutatingCalls(r.state), [], 'dry-run 不允许任何写操作')
      },
    },
    {
      id: 'happy',
      name: 'happy path：bot dispatch run + finally 清理 + 证据字段完整',
      args: ['--repo', 'karoc/dsh-desktop', '--poll-ms', '20', '--timeout-s', '10', '--build-wait-s', '5', '--push-watch-s', '1', '--evidence-out', evidencePath],
      assert: (r) => {
        assert.equal(r.status, 0, `exit ${r.status}；stderr 尾部：${r.stderr.slice(-2500)}`)
        const evidence = parseMaybeJson(r.stdout)
        assert.ok(evidence, 'stdout 必须是证据 JSON')
        assert.equal(evidence.ok, true, `evidence.ok；failures=${JSON.stringify(evidence.failures)}`)
        assert.ok(evidence.assertions.every((item) => item.ok), '所有断言必须成立')
        assert.ok(evidence.e2e_workflow_run?.id, '证据里必须有 e2e_workflow_run')
        assert.ok(evidence.tag_dispatch_run?.run?.id, '证据里必须有 tag_dispatch_run')
        assert.equal(evidence.build_run.event, 'workflow_dispatch')
        assert.equal(evidence.build_run.actor, 'github-actions[bot]')
        assert.equal(evidence.build_run.triggering_actor, 'github-actions[bot]')
        assert.equal(evidence.build_run.head_branch, evidence.tag)
        assert.equal(evidence.cleanup.release_gone, true, 'release 必须被删并核验 404')
        assert.equal(evidence.cleanup.tag_gone, true, 'tag 必须被删并核验 404')
        assert.ok(existsSync(evidencePath), '--evidence-out 必须真的落盘')
        const saved = JSON.parse(readFileSync(evidencePath, 'utf8'))
        assert.equal(saved.tag, evidence.tag, '落盘证据与 stdout 必须是同一份')
        assert.deepEqual(r.state.releases, {}, 'release 必须从仓库消失')
        assert.deepEqual(r.state.refs, {}, 'tag ref 必须从仓库消失')
        assert.ok(r.state.calls.some((line) => /^release delete /.test(line)), '必须真的调用 release delete')
        assert.ok(evidence.cleanup.cancelled_runs.length >= 1, 'bot 派发的 build run 应被 cancel')
        assert.ok(evidence.cleanup.residual_runs.length >= 1, 'cancelled run 必须登记为不可清理残留')
      },
    },
    {
      id: 'no-build-run',
      name: '中途失败（bot build run 不出现）：仍然清理 release/tag',
      args: ['--repo', 'karoc/dsh-desktop', '--poll-ms', '10', '--timeout-s', '10', '--build-wait-s', '1', '--push-watch-s', '1'],
      state: { noBuild: true },
      assert: (r) => {
        assert.equal(r.status, 1, `exit ${r.status}；stderr 尾部：${r.stderr.slice(-2500)}`)
        const evidence = parseMaybeJson(r.stdout)
        assert.equal(evidence.ok, false)
        assert.ok(evidence.failures.some((f) => f.includes('build run')), '失败原因必须点名 build run')
        assert.equal(evidence.cleanup.release_gone, true, 'finally 必须清掉 release')
        assert.deepEqual(r.state.releases, {}, '中途失败也不许把 fixture 留在仓库里')
        assert.deepEqual(r.state.refs, {}, '中途失败也不许把 tag 留在仓库里')
      },
    },
    {
      id: 'push-run',
      name: 'push run 被抓到：cancel + 判失败 + 仍然清理',
      args: ['--repo', 'karoc/dsh-desktop', '--poll-ms', '10', '--timeout-s', '10', '--build-wait-s', '5', '--push-watch-s', '1'],
      state: { pushRun: true },
      assert: (r) => {
        assert.equal(r.status, 1, `exit ${r.status}；stderr 尾部：${r.stderr.slice(-2500)}`)
        const evidence = parseMaybeJson(r.stdout)
        assert.equal(evidence.push_runs.length, 1, '必须把 push run 记进证据')
        assert.equal(evidence.push_runs[0].event, 'push')
        assert.ok(evidence.failures.some((f) => f.includes('event=push')), '失败原因必须点名 event=push')
        assert.equal(evidence.cleanup.release_gone, true)
        assert.deepEqual(r.state.releases, {})
        const pushRun = r.state.runs.find((run) => run.event === 'push')
        assert.ok(pushRun && pushRun.conclusion === 'cancelled', 'push run 必须被取消')
      },
    },
    {
      id: 'cleanup-failure',
      name: '清理失败不静默：exit 1 + 打印可复制命令 + 证据记录错误',
      args: ['--repo', 'karoc/dsh-desktop', '--poll-ms', '10', '--timeout-s', '10', '--build-wait-s', '5', '--push-watch-s', '1'],
      state: { fail: 'release-delete' },
      assert: (r) => {
        assert.equal(r.status, 1, `exit ${r.status}；stderr 尾部：${r.stderr.slice(-2500)}`)
        const evidence = parseMaybeJson(r.stdout)
        assert.ok(evidence.cleanup.errors.length >= 1, '清理失败必须进 evidence.cleanup.errors')
        assert.equal(evidence.cleanup.release_gone, false, 'release 没删掉就不能报 404 成功')
        assert.ok(r.stderr.includes('gh release delete'), '必须打印可复制的删除命令')
        assert.ok(r.stderr.includes('--cleanup-tag'), '命令必须带 --cleanup-tag')
      },
    },
    {
      id: 'usage-error',
      name: '用法错误：exit 2 + 不接触 gh（tag 命名空间/参数都在本地校验）',
      args: ['--tag', 'v1.2.3'],
      assert: (r) => {
        assert.equal(r.status, 2, `exit ${r.status}；stderr：${r.stderr.slice(-800)}`)
        assert.deepEqual(r.state.calls, [], '用法错误必须在调用 gh 之前退出')
        assert.ok(r.stderr.includes('必须匹配'), '必须说清哪条校验失败')
      },
    },
    {
      id: 'not-merged-real-run',
      name: 'workflow 未合入 main 时真跑：preflight exit 2，绝不 dispatch',
      args: ['--repo', 'karoc/dsh-desktop', '--poll-ms', '10'],
      state: { missingWorkflow: true },
      assert: (r) => {
        assert.equal(r.status, 2, `exit ${r.status}；stderr 尾部：${r.stderr.slice(-2500)}`)
        assert.deepEqual(mutatingCalls(r.state), [], 'preflight 失败不允许任何写操作')
        const evidence = parseMaybeJson(r.stdout)
        assert.ok(evidence.failures.some((f) => f.includes('dispatch 会 404')), '必须说清 404 的原因')
      },
    },
  ]

  let failures = 0
  try {
    for (const scenario of scenarios) {
      try {
        const result = runSelfScenario(root, stub, scenario)
        scenario.assert(result)
        process.stdout.write(`ok   self-test：${scenario.name}\n`)
      } catch (error) {
        failures += 1
        process.stderr.write(`FAIL self-test：${scenario.name}\n     ${error.message}\n`)
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  if (failures > 0) {
    process.stderr.write(`FAILED: ${failures}/${scenarios.length} 个 self-test 场景失败\n`)
    return 1
  }
  process.stdout.write(`PASS: e2e-tag-dispatch self-test（${scenarios.length} 个 gh 桩场景：dry-run 零写 / 合并前 dry-run / happy path / 中途失败仍清理 / push run 抓到 / 清理失败不静默 / 用法错误 exit 2 / 未合并真跑拒绝）\n`)
  return 0
}

main().then((code) => { process.exitCode = code }).catch((error) => {
  process.stderr.write(`[e2e] 未捕获异常：${error?.stack ?? error}\n`)
  process.exitCode = 1
})
