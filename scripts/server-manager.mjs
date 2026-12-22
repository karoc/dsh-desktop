#!/usr/bin/env node
// DSH Smoothly Desktop — server manager.
//
// Runs under the bundled Node 24 (process.execPath). Owns everything
// dsh-version-specific:
//   1. ensure the per-user runtime dir (package.json);
//   1b. redact bearer tokens that OLDER versions left in the existing
//       <runtime>/manager.log (0.30.2 and earlier wrote `?token=<bearer>` verbatim),
//       atomically and only when the file actually changes, before the first new
//       log line is appended and before any child process is spawned;
//   2. check npm for the latest @deepseek-ai/dsh — NOTIFY ONLY, never install
//      on its own (the user decides; see the `update-dsh` stdin command);
//   3. install the notification client plugin (copied from resources, no npm
//      needed — it has no runtime deps, only a peer typing);
//   4. spawn `dsh web --port 0 --patch <plugin roster>` (and re-spawn it on
//      request, without re-checking the registry or re-installing plugins);
//      before every spawn the roster's inserted plugins go through the same dsh
//      floor guard as the preinstalled bundles (a plugin that outruns the
//      installed dsh makes dsh's web boot fail-closed → white window);
//   5. emit machine-readable protocol lines on stdout:
//        {"t":"url","url":"http://127.0.0.1:<port>"}
//        {"t":"log","line":"..."}
//        {"t":"update-status","current":...,"latest":...,"updateAvailable":bool}
//          （检查失败/进行中也发：current = 本地已安装版本，latest = null）
//   6. read JSON-line commands on stdin from the Rust shell:
//        {"cmd":"check-update"} / {"cmd":"update-dsh"} / {"cmd":"restart-dsh"}
//   7. on signal, kill the whole dsh tree (taskkill /T /F on Windows).

import { execFile, spawn } from 'node:child_process'
import { appendFileSync, chmodSync, closeSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, dirname, delimiter as pathDelimiter, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createForwardProxy, providerHostsFromProfileDocument, providerHostsFromSettings } from './proxy.mjs'
import { allowsVersionSwitch, nextUpgradeMarker, upgradeMarkerPath } from './upgrade-marker.mjs'
import { parsePatchOverlay, planPatchPluginGuard, planPluginGuard, stripPatchPlugins } from './plugin-floor.mjs'
import { BAK_STALE_MARK, SHELL_PLUGIN_SCOPE, planShellPluginCleanup } from './shell-plugins.mjs'
import { bakeBridgePortSource, checkScriptSyntax, normalizeBakedBridgePort } from './bake-port.mjs'
import {
  decidePatienceExtension, decideWatchdogRestart, PRE_DUMP_PATIENCE_MS, STARTUP_MUTE_MS,
  stallBusyCeilingMs, STALL_PROBE_TIMEOUT_MS, STALL_SAMPLE_MS, WATCHDOG_TICK_MS,
  watchdogGivesUp,
} from './lib/watchdog-policy.mjs'
import { classifyInstallError, errorText } from './lib/install-error.mjs'
import { appendWithRotation } from './lib/log-rotation.mjs'

const PACKAGE = '@deepseek-ai/dsh'

// npm fetch 快失败策略：@npmcli/agent 把 fetch-timeout 映射为 socket 的
// IDLE 超时（一段时间没收到任何字节就中止），所以慢速但持续流式的下载不受
// 影响，而"连接挂着不出数据"（冷安装/升级时最常见的卡死形态）会在 ~30s 内
// 报错并走 registry 降级，而不是让用户对着 10 分钟硬超时发呆。
const NPM_FETCH_FLAGS = [
  '--fetch-timeout=30000',
  '--fetch-retries=2',
  '--fetch-retry-mintimeout=2000',
  '--fetch-retry-maxtimeout=10000',
]

// dsh 的原生依赖：postinstall 需要跑构建/下载二进制。npm 11 用 .npmrc
// allow-scripts 放行；pnpm 11.22 用 pnpm-workspace.yaml 的 allowBuilds 放行。
const NATIVE_BUILD_PKGS = [
  '@deepseek-ai/dsh-subprocess-local',
  'koffi',
  'node-pty',
  '@google/genai',
  'protobufjs',
]

/**
 * 壳要求的最低 dsh 版本。0.1.6-alpha.2 起 dsh 自带插件管理（Web 侧边栏
 * Plugins 页 + @deepseek-ai/dsh-plugin-manager），壳内自建插件管理已整体移除，
 * 因此低于该版本的 dsh 会让用户彻底失去插件管理入口。npm 的 latest tag 目前仍是
 * 0.1.5-rc.3（不含插件管理），所以安装/升级目标取 max(latest, 地板)。
 *
 * 2026-10-15 抬到 0.2.1-alpha.3（**先 dev 验证，未发布**）：alpha.2 → alpha.3 共 852 个提交。静态契约核对完成 ——
 * overlay 唯一的兜底目标 `ui-sidebar-browser` **仍在**；新版 web-app tarball 新增了一批 id（compaction / delegation /
 * harness-dev-context / persona / planning / present / time-context / tool-ask-user / tool-cordis / tool-schedule /
 * ui-secret-mask 等），**无我们依赖的 id 消失**；上游本次还有 `feat(plugin-manager)` 的预览改动、
 * `feat(ui-conversation): add the New Session options slot`（新槽位，与我们无关）、
 * `Harden profile replacement against case aliases and Windows rename errors`（与我们 manager 的"插件备份只挪不删"
 * 直接相关 —— 我们用 rename + cp 兜底，方向一致）。seam 抽检：`configForms` / `settings.section` /
 * `settings.plugins.tab` / `conversation.chat.reasoning.body` 全在。**dev 实机验证与夹具重采待做**。
 * 2026-10-09 抬到 0.2.1-alpha.2（**先 dev 验证，未发布**）：用户要求跟进上游新版。静态核对已完成 ——
 * overlay 唯一的兜底目标 `ui-sidebar-browser` 在新版仍存在且门控表达式未变（`profileContext?.name !== 'desktop'`）；
 * web-app 的 patch id 集合 121 → 122（+schedule / time-context / tool-schedule / ui-schedule；
 * −tool-ralph / tool-subagent-claude-code / tool-subagent-codex），**无我们依赖的 id 消失**。
 * 本版是 **alpha**（此前跟随 next/rc）⇒ 正式地板待 dev 实例逐项验收后再定（验收项见看板 p1 卡：
 * patch 注入 / 四插件渲染 / #5922 插件设置重组后的入口 / model-reasoning 推理槽 / ARRP 的 pi-ai 页）。
 * 2026-10-05 抬到 0.2.0-rc.2：npm 的 latest 已从 rc.1 毕业到 rc.2（`next` 与 `latest` 都指向 rc.2），
 * 且 rc.2 已实证通过（静态差异 / 运行时契约 / 真机 桥 10-10 + 三插件渲染，见方案 §15.12）；fixture 的
 * dshVersion 标签随之刷新（id 集合与 rc.1 完全一致，183 个）。
 * 2026-09-29 曾抬到 0.2.0-rc.1：在 0.2.0-rc.1 上完成回归（overlay 目标行/CLI/客户端 seam 与槽位
 * 全部成立，四个预装插件实机渲染正常，见 docs/2026-09-25-shell-improvement-plan.md §15）后抬升。
 * 2026-09-25 曾抬到 0.1.7-rc.2：随壳分发的预装插件把 dsh 下限声明为
 * `@deepseek-ai/dsh*` 的可选 peer（kanban / model-reasoning / turn-nav 均为
 * `>=0.1.7-rc.1`），而 dsh ≥ 0.1.7 的兼容门禁会据此**拒绝加载**不兼容的插件——
 * 地板若停在 0.1.6-alpha.2，用户启用预装插件时会被直接拦下并提示
 * `dsh plugin allow-version`。地板与预装 bundle 必须**同一批**落地：旧 bundle
 * （如 kanban 0.2.8）用的是 0.1.7 已删除的图标名，单独抬地板会让它们在新运行时上崩。
 */
/*
 * 2026-10-18 抬到 0.2.1-rc.2：夹具重采 188 → 190 id（--update-fixture，dev runtime 实装 rc.2），
 * overlay 唯一兜底目标 `ui-sidebar-browser` 仍为 `disabled: false`（test-patch-targets 绿）；四个预装
 * bundle 的 peer 范围均被新地板满足（test-plugin-dsh-compat 绿）；manager 安装链路实测 32s 完成升级。
 * 2026-10-30 抬到 0.2.1-rc.5：夹具重采（--update-fixture，临时 runtime 实装 rc.5，190 → 191 id）；
 * 探针 GREEN（red 0 / yellow 0：客户端 seam / CLI 开关 / native 白名单 / 四个预装 peer），全量门禁 29 套
 * 通过；README 地板数值同步。dev 实机验收（--canary）要求窗口内新启动的 dev 壳，截至发版尚未执行。
 * 2026-11-16 抬到 0.2.2-rc.1：夹具重采（--update-fixture，runtime 实测 0.2.2-rc.1），
 * README 地板数值同步，预装 bundle 的 peer 由 test-plugin-dsh-compat 校验（地板与 bundle 同批）。
 * 2026-11-28 抬到 0.2.2-rc.5：夹具重采（--update-fixture，runtime 实测 0.2.2-rc.5），
 * README 地板数值同步，预装 bundle 的 peer 由 test-plugin-dsh-compat 校验（地板与 bundle 同批）。
 * 2026-12-01 抬到 0.2.3-alpha.3：夹具重采（--update-fixture，runtime 实测 0.2.3-alpha.3），
 * README 地板数值同步，预装 bundle 的 peer 由 test-plugin-dsh-compat 校验（地板与 bundle 同批）。
 * 2026-12-05 抬到 0.2.3-alpha.4：夹具重采（--update-fixture，runtime 实测 0.2.3-alpha.4），
 * README 地板数值同步，预装 bundle 的 peer 由 test-plugin-dsh-compat 校验（地板与 bundle 同批）。
 * 2026-12-11 抬到 0.3.0-alpha.1：夹具重采（--update-fixture，runtime 实测 0.3.0-alpha.1），
 * README 地板数值同步，预装 bundle 的 peer 由 test-plugin-dsh-compat 校验（地板与 bundle 同批）。
 * 2026-12-12 抬到 0.3.0-rc.1：夹具重采（--update-fixture，runtime 实测 0.3.0-rc.1），
 * README 地板数值同步，预装 bundle 的 peer 由 test-plugin-dsh-compat 校验（地板与 bundle 同批）。
 * 2026-12-14 抬到 0.3.0-rc.2：夹具重采（--update-fixture，runtime 实测 0.3.0-rc.2），
 * README 地板数值同步，预装 bundle 的 peer 由 test-plugin-dsh-compat 校验（地板与 bundle 同批）。
 * 2026-12-20 抬到 0.3.0-rc.4：夹具重采（--update-fixture，runtime 实测 0.3.0-rc.4），
 * README 地板数值同步，预装 bundle 的 peer 由 test-plugin-dsh-compat 校验（地板与 bundle 同批）。
 */
const MIN_DSH_VERSION = '0.3.0-rc.4'

// ── args ───────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const out = { runtimeDir: null, resourceDir: null, patch: null, cwd: null, home: null, registry: undefined, bridgePort: null, shellVersion: null, shellIdentifier: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const val = () => argv[++i]
    if (a === '--runtime-dir') out.runtimeDir = val()
    else if (a === '--resource-dir') out.resourceDir = val()
    else if (a === '--patch') out.patch = val()
    else if (a === '--cwd') out.cwd = val()
    else if (a === '--home') out.home = val()
    else if (a === '--registry') out.registry = val()
    else if (a === '--bridge-port') out.bridgePort = val()
    else if (a === '--shell-version') out.shellVersion = val()
    else if (a === '--shell-identifier') out.shellIdentifier = val()
  }
  if (!out.runtimeDir || !out.resourceDir || !out.patch) {
    throw new Error('usage: server-manager.mjs --runtime-dir <dir> --resource-dir <dir> --patch <file> [--cwd <dir>] [--home <dir>] [--registry <url>] [--bridge-port <port>] [--shell-version <v>] [--shell-identifier <id>]')
  }
  return out
}

const args = parseArgs(process.argv.slice(2))

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}
// ── log redaction (bearer start token) ─────────────────────────────────────
// dsh announces its live URL as `dsh web: http://127.0.0.1:<port>/?token=<bearer>`
// (0.1.2-rc.1+). Child stdout/stderr lines flow through log(), which appends to
// <runtime>/manager.log and streams to the shell log UI — without redaction the
// start token (a bearer credential that opens the authenticated dsh page) is
// persisted on disk and ends up in issue reports. ONLY the text handed to log()
// is redacted: the {t:'url'} event, currentUrl and watchdogUrl keep the real URL,
// because navigation and the liveness probe need the credential. The whole
// `?token=…` parameter is replaced (not just its value) so manager.log contains
// neither the credential nor a misleading `token=` fragment that a log scanner
// would flag. Both manager copies (scripts/ and src-tauri/resources/manager/)
// must stay byte-identical.
const TOKEN_QUERY_RE = /([?&])token=[^&#\s"'<>]*/gi
const BEARER_RE = /(\bBearer\s+)[A-Za-z0-9._~+/=-]+/gi
// manager.log 的体积上界：2MiB 轮转一次，保留当前 + .1。此前没有轮转（只增不减），
// 长期运行 + 子进程 stderr 全量落盘会把磁盘吃满，随后所有写入连锁失败（与 reports
// 1381MB 事故同一形态）。轮转实现与语义见 scripts/lib/log-rotation.mjs。
const MANAGER_LOG_MAX_BYTES = 2 * 1024 * 1024
const MANAGER_LOG_KEEP_BACKUPS = 1
function redactSecrets(line) {
  return String(line ?? '')
    .replace(TOKEN_QUERY_RE, '$1<redacted>')
    .replace(BEARER_RE, '$1<redacted>')
}
function log(line) {
  const s = redactSecrets(line).replace(/\s+$/g, '')
  if (!s) return
  emit({ t: 'log', line: s.length > 2000 ? s.slice(0, 2000) + '…' : s })
  // Persistent side-channel: <runtime>/manager.log survives even if events
  // never reach the UI, so remote debugging works after the fact.
  try {
    if (args.runtimeDir) {
      // 体积有界（2MiB + 1 份备份）；轮转/追加错误只进返回值，
      // fail-open-ok: 日志落盘失败必须让 manager 继续跑（日志是现场，不是依赖）。
      appendWithRotation(join(args.runtimeDir, 'manager.log'), `${new Date().toISOString()} ${s}\n`, {
        maxBytes: MANAGER_LOG_MAX_BYTES,
        keep: MANAGER_LOG_KEEP_BACKUPS,
      })
    }
  } catch { /* logging must never break the manager */ }
}

// ── manager.log historical-credential migration (startup, idempotent) ──────
// log() only redacts from 0.30.3 on, so the lines OLDER versions already wrote
// keep `dsh web: …?token=<bearer>` verbatim (the 0.30.2 → 0.31.0 upgrade site
// measured 181 such lines). That file is the long-lived support artifact that
// gets pasted into issues and shipped in diagnostic bundles — a plaintext
// credential. Redacting new lines cannot clean the old ones, so before the first
// log write (and before any child process) the existing file is redacted in
// place. scripts/test-manager-log-redact.mjs is the failing gate for this.
//
// Semantics (each point has an assertion in the self-test below):
//   · bounded: stat first, only handle files <= 8 MiB; oversized files are NOT
//     rewritten (never truncate evidence) and are reported explicitly;
//   · credentials only: `?token=`/`&token=` and `Bearer …` become the same
//     `?<redacted>`/`&<redacted>` marker log() uses; every other byte (CRLF,
//     invalid UTF-8, a missing trailing newline) is preserved verbatim;
//   · atomic: temp file in the same dir + rename; a file appended to/truncated
//     while we read it is left alone (a rewrite would drop those bytes);
//   · idempotent: a redacted file no longer matches, so later startups do not
//     rewrite it at all (asserted through the mtime);
//   · failures are explicit: migration errors/skips are logged and startup
//     continues (availability wins), but never reported as success.
const MANAGER_LOG_REDACT_LIMIT_BYTES = 8 * 1024 * 1024

function migrateManagerLogSecrets(runtimeDir) {
  const logPath = join(runtimeDir, 'manager.log')
  let info
  try {
    info = statSync(logPath)
  } catch (err) {
    // Missing = fresh install, nothing to migrate. Any other error must be
    // reported: treating it as "nothing to do" would silently keep the tokens.
    if (err?.code === 'ENOENT') return { present: false, changed: false, redactions: 0 }
    return { present: true, changed: false, redactions: 0, error: `stat ${err?.code ?? err?.message ?? err}` }
  }
  if (!info.isFile()) return { present: true, changed: false, redactions: 0, skipped: 'not-a-regular-file' }
  if (info.size > MANAGER_LOG_REDACT_LIMIT_BYTES) {
    return { present: true, changed: false, redactions: 0, skipped: 'oversized', size: info.size }
  }
  const size = info.size
  if (size === 0) return { present: true, changed: false, redactions: 0, size: 0 }
  // Read exactly at most `size` bytes: even if the file grows after the stat we
  // never pull unbounded content into memory.
  const buf = Buffer.alloc(size)
  let got = 0
  const fd = openSync(logPath, 'r')
  try {
    while (got < size) {
      const n = readSync(fd, buf, got, size - got, got)
      if (n <= 0) break
      got += n
    }
  } finally {
    closeSync(fd)
  }
  let after
  try {
    after = statSync(logPath)
  } catch (err) {
    return { present: true, changed: false, redactions: 0, skipped: 'vanished-during-read', error: String(err?.code ?? err?.message ?? err) }
  }
  if (after.size !== got) return { present: true, changed: false, redactions: 0, skipped: 'changed-during-read', size: after.size }
  // latin1 is a 1:1 byte↔code-point map, so only ASCII matches are touched and
  // invalid UTF-8 / CRLF / a missing trailing newline survive byte-for-byte.
  // Decoding as utf8 would replace invalid sequences with U+FFFD and destroy
  // forensic content.
  const original = buf.subarray(0, got).toString('latin1')
  const redacted = original.replace(TOKEN_QUERY_RE, '$1<redacted>').replace(BEARER_RE, '$1<redacted>')
  if (redacted === original) return { present: true, changed: false, redactions: 0, size: got }
  const redactions = (original.match(TOKEN_QUERY_RE)?.length ?? 0) + (original.match(BEARER_RE)?.length ?? 0)
  const tmp = `${logPath}.redact.tmp`
  try {
    writeFileSync(tmp, Buffer.from(redacted, 'latin1'))
    if (process.platform !== 'win32') chmodSync(tmp, info.mode & 0o777)
    renameSync(tmp, logPath)
    return { present: true, changed: true, redactions, size: got }
  } catch (err) {
    try {
      rmSync(tmp, { force: true })
    } catch { /* fail-open-ok: 临时文件清理失败不影响原日志（原文件未被改动），启动继续 */ }
    return { present: true, changed: false, redactions, size: got, error: `${err?.code ?? ''} ${err?.message ?? err}`.trim() }
  }
}

/**
 * Startup prelude: migrate the existing manager.log FIRST, then write the first
 * log line. That order is a contract — --self-test-log-redact proves it through
 * "the migrated byte count equals the pre-migration file length" (if a log line
 * were appended first, the count would include it). The whole prelude runs
 * before supervise()/spawn. Returns the migration result so the self-test (and
 * callers) can assert on it.
 *
 * It deliberately reads args.runtimeDir rather than taking a parameter: log()
 * appends to args.runtimeDir, so the migration must target the very same file.
 */
function startupLogPrelude() {
  let migration
  try {
    migration = migrateManagerLogSecrets(args.runtimeDir)
  } catch (err) {
    migration = { present: false, changed: false, redactions: 0, error: String(err?.message ?? err) }
  }
  log('dsh-desktop manager started')
  if (migration.changed) {
    log(`manager.log 历史脱敏：${migration.redactions} 处凭据已替换为 ?<redacted>（原文件 ${migration.size} 字节，原子重写）`)
  } else if (migration.error) {
    log(`manager.log 历史脱敏失败（继续启动，历史凭据仍在原文件）：${migration.error}`)
  } else if (migration.skipped) {
    log(`manager.log 历史脱敏跳过（${migration.skipped}，${migration.size ?? 0} 字节）：历史凭据仍在，需人工/轮转处理`)
  }
  return migration
}

// ── fatal-exception forensics ──────────────────────────────────────────────
// 退出码 1 有两种在壳侧无法区分的成因：被外部 TerminateProcess（taskkill /F）
// 杀掉，或 manager 自己因未捕获异常退出（`manager_guard::describe_exit` 亦如此
// 如实并列）。没有处理器时，后者只把栈写 stderr——Windows 上 stderr 是管道
// （异步写），`process.exit` 一到这行栈常常整段丢失，现场就只剩一个 code=1。
// 2026-09-15 02:11 的正式版事故正是这种"零证据"形态：manager.log 停在死亡前
// 49 秒、无 fatal 行、无 WER、无 node report。
// 因此显式接管：同步落一份证据再按原语义退出 1。区分规则——
//   有 manager-exception-*.txt = 自身异常崩溃（栈可读）；
//   没有任何标记文件而退出码为 1 = 被外部强制结束。
function recordFatalException(kind, err) {
  const text = [
    `kind: ${kind}`,
    `at: ${new Date().toISOString()}`,
    `pid: ${process.pid}`,
    `node: ${process.version}`,
    `uptimeSec: ${Math.round(process.uptime())}`,
    '',
    err?.stack ?? String(err),
  ].join('\n')
  let file = null
  let reports = '.'
  try {
    reports = join(args.runtimeDir ?? '.', 'reports')
    mkdirSync(reports, { recursive: true })
    file = join(reports, `manager-exception-${Math.floor(Date.now() / 1000)}.txt`)
    writeFileSync(file, text)
  } catch { /* 取证失败不得改变退出语义 */ }
  try {
    log(`fatal(${kind}) 未捕获异常 → 证据 ${file ?? '(落盘失败)'}`)
    for (const line of text.split('\n').slice(5, 9)) log(`fatal(${kind}) ${line}`)
  } catch { /* stdout 可能已断（壳退出），继续落盘 */ }
  // 完整 node 诊断报告（栈 + 句柄/资源 + libuv 状态），best-effort。
  // writeReport 收的是**文件名**（传目录会 EISDIR 并在 stderr 留噪音）。
  try {
    process.report?.writeReport?.(join(reports, `manager-report-${process.pid}-${Math.floor(Date.now() / 1000)}.json`))
  } catch { /* optional */ }
}

process.on('uncaughtException', (err) => {
  recordFatalException('uncaughtException', err)
  process.exit(1)
})
process.on('unhandledRejection', (reason) => {
  recordFatalException('unhandledRejection', reason)
  process.exit(1)
})

// ── node + npm resolution ──────────────────────────────────────────────────
// npm CLI 的落点随 Node 分发方式而不同，两种布局都要认：
//   - Windows zip / 本仓库 fetch-node：<nodeDir>/node_modules/npm/bin/npm-cli.js
//   - POSIX（nvm / actions/setup-node / 发行版包）：<nodeDir>/../lib/node_modules/npm/bin/npm-cli.js
// 只认第一种时，`node scripts/test-*.mjs` 这类"用系统 node 跑 manager"的场景
// 会把 npm 调用退化成 `node view …`（报 "Node.js v<ver>" 后退出码 1）。
const nodeDir = dirname(process.execPath)
const npmCliCandidates = [
  join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
]
const npmCli = npmCliCandidates.find(candidate => existsSync(candidate)) ?? null
// 两条都找不到时退回 PATH 上的 npm（Windows 是 npm.cmd），保底不退化。
// 显式解析成绝对路径：spawn 按名查找依赖父进程 PATH，而在 Windows 上
// 走 PATH 还需要 shell/扩展名处理，绕开它更稳。
const npmOnPathName = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const npmOnPath = (() => {
  for (const dir of (process.env.PATH ?? '').split(pathDelimiter)) {
    if (!dir) continue
    const candidate = join(dir, npmOnPathName)
    if (existsSync(candidate)) return candidate
  }
  return npmOnPathName
})()

// Registry: explicit --registry > env DSH_DESKTOP_REGISTRY > official. Users
// behind slow international links should set DSH_DESKTOP_REGISTRY (e.g. the
// npmmirror) so the cold 500-package install doesn't look like a hang.
const REGISTRY = args.registry ?? process.env.DSH_DESKTOP_REGISTRY ?? 'https://registry.npmjs.org/'

// 把 npm 的 "npm http fetch GET 200 <url>" 行精简成可读的包名，供滚动字幕显示。
// 不同 registry 的 URL 结构不同：npmmirror 用 /packages/<name>/<ver>/…，
// npmjs 用 /registry…/<name>/-/…。提取失败就返回 null（调用方原样处理）。
function npmLineToDisplay(raw) {
  const m = raw.match(/npm http fetch GET \d+ (\S+)/)
  if (!m) return null
  const url = m[1]
  let name = null
  const pkgs = url.match(/\/packages\/((?:@[^/]+\/)?[^/]+)\//) // npmmirror tarball
  if (pkgs) name = pkgs[1]
  if (!name) {
    // 包元数据文档：<registry>/<name>（npmmirror 的 scoped 元数据是
    // /@scope%2fname，npmjs 是 /@scope/name）。对 tarball URL 也能给出
    // 带 scope 的名字（.../@scope/name/-/name-x.y.z.tgz）。
    const meta = url.match(/\/\/[^/]+\/((?:@[^/]+%2f|@[^/]+\/)?[^/]+)/)
    if (meta) name = meta[1]
  }
  if (!name) {
    const reg = url.match(/\/registry\.[^/]+\/((?:@[^/]+\/)?[^/]+)\/-\//) // npmjs tarball
    if (reg) name = reg[1]
  }
  if (!name) {
    const tgz = url.match(/\/([^/]+)-v?\d[^/]*\.tgz$/) // 最后手段：tgz 文件名去版本
    if (tgz) name = tgz[1]
  }
  if (!name) return null
  try { name = decodeURIComponent(name) } catch { /* keep as-is */ }
  return `⬇ 下载 ${name}`
}

/**
 * Run a Node CLI child (npm / pnpm) under the bundled Node, with output
 * streaming (throttled for the launcher marquee), a hard timeout and a
 * no-output stall detector. All settle paths funnel through a single
 * `finish` so the promise resolves/rejects exactly once.
 * @param {string[]} cmdArgs args for `process.execPath` (e.g. [npmCli, ...])
 * @param {{cwd?: string, timeoutMs?: number, stream?: boolean,
 *          throttleAll?: boolean, tool?: string}} opts
 */
/** Last non-empty line of captured output, trimmed and capped for one log line. */
function lastNonEmptyLine(text, max = 300) {
  const lines = String(text ?? '').split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0)
  return lines.length === 0 ? '' : lines[lines.length - 1].slice(0, max)
}

function runChild(cmdArgs, { cwd, timeoutMs = 600_000, stream = false, throttleAll = false, tool = 'npm', exe = process.execPath } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    // Native deps (koffi, node-pty) run `node` from PATH during postinstall,
    // but the bundled Node is NOT on PATH — prepend its directory so
    // `sh -c node` resolves (Linux broke silently: "node: not found").
    const env = {
      ...process.env,
      PATH: `${dirname(process.execPath)}${process.env.PATH ? pathDelimiter + process.env.PATH : ''}`,
    }
    const child = spawn(exe, cmdArgs, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env })
    let stdout = ''
    let stderr = ''
    let settled = false
    // 节流：下载行太多会刷屏导致滚动字幕看不清（像清空）。快速下载时
    // 每 PACK_LOG_MS 至多滚一条；窗口内缓冲最新一条，结束时 flush。
    const PACK_LOG_MS = 300
    let lastPackAt = 0
    let pendingPack = null
    const flushPending = () => {
      if (pendingPack) { log(pendingPack); pendingPack = null }
    }
    // 无输出卡死检测：只要子进程活着且在干活就会持续吐输出；连续 STALL_MS
    // 没有任何输出 = 卡死（悬挂连接、cacache 锁、postinstall 挂起等）。
    // 中止并报清晰错误，让 installDshUpdate 的 registry 降级链接上。阈值取
    // 180s：远高于磁盘慢时的静默解包期，又远低于 600s 硬超时。
    const STALL_MS = 180_000
    let lastOutputAt = Date.now()
    // 单一落定路径：定时器/卡死检测/子进程错误/退出 四者只允许第一个触发。
    const finish = (fn) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearInterval(stallTimer)
      fn()
    }
    const timer = setTimeout(() => {
      finish(() => {
        killTree(child.pid)
        const e = new Error(`${tool} 操作超时（可设 DSH_DESKTOP_REGISTRY 切换镜像加速）`)
        e.stderr = stderr
        e.stdout = stdout
        rejectPromise(e)
      })
    }, timeoutMs)
    const stallTimer = setInterval(() => {
      if (settled) return
      if (Date.now() - lastOutputAt >= STALL_MS) {
        finish(() => {
          killTree(child.pid)
          const e = new Error(`${tool} 已 ${Math.round(STALL_MS / 1000)} 秒无任何输出（疑似网络或安装卡住），已中止`)
          e.stderr = stderr
          e.stdout = stdout
          rejectPromise(e)
        })
      }
    }, 5000)
    const pump = (buf, isErr) => {
      lastOutputAt = Date.now()
      const text = String(buf)
      if (isErr) stderr += text
      else stdout += text
      if (stream) {
        for (const line of text.split(/\r?\n/)) {
          const t = line.replace(/^\s+|\s+$/g, '')
          if (!t || /^npm (warn )/i.test(t)) continue
          const now = Date.now()
          if (throttleAll) {
            // pnpm：没有可提炼的包名，所有行统一走节流（最新一条优先）。
            if (now - lastPackAt >= PACK_LOG_MS) { flushPending(); log(t.slice(0, 500)); lastPackAt = now }
            else pendingPack = t
          } else {
            const display = npmLineToDisplay(t)
            if (display) {
              if (now - lastPackAt >= PACK_LOG_MS) { flushPending(); log(display); lastPackAt = now }
              else pendingPack = display
            } else {
              // 非下载行（summary、错误等）即时输出，不节流。
              flushPending()
              log(t.slice(0, 500))
            }
          }
        }
      }
    }
    child.stdout.on('data', (b) => pump(b, false))
    child.stderr.on('data', (b) => pump(b, true))
    child.on('error', (e) => {
      finish(() => {
        flushPending()
        rejectPromise(e)
      })
    })
    child.on('exit', (code) => {
      finish(() => {
        flushPending()
        if (code === 0) resolvePromise(stdout)
        else {
          // pnpm 的 append-only reporter 把真正的错误写在 stdout；只看 stderr 会得到
          // 「pnpm 退出码 1: 」这种没有信息的报错（2026-11-28 alpha.3 连败时现场症状）。
          const detail = lastNonEmptyLine(stderr) || lastNonEmptyLine(stdout) || '(无输出)'
          const e = new Error(`${tool} 退出码 ${code}: ${detail}`)
          e.stderr = stderr
          e.stdout = stdout
          rejectPromise(e)
        }
      })
    })
  })
}

function npm(argsList, { timeoutMs = 600_000, stream = false, quiet = true } = {}) {
  const flags = [...argsList, ...NPM_FETCH_FLAGS]
  // 首选：捆绑/系统 Node 自带的 npm-cli.js（受 process.execPath 解释，跨布局一致）。
  if (npmCli !== null) return runChild([npmCli, ...flags], { timeoutMs, stream, tool: 'npm' })
  // 退化路径：PATH 上的 npm（不是 `node view …` —— 那是 bug 不是回退）。
  return runChild(flags, { timeoutMs, stream, tool: 'npm', exe: npmOnPath })
}

/**
 * Run the bundled pnpm (installed into the runtime by ensurePnpm) with the
 * given cwd. Used for the dsh install: npm's dependency resolver hangs on the
 * @deepseek-ai monorepo-shaped tree (hundreds of interdependent packages),
 * while pnpm — which dsh itself is developed with — installs it fine.
 */
function pnpm(argsList, { cwd, timeoutMs = 600_000, stream = false } = {}) {
  const entry = pnpmEntry(args.runtimeDir)
  const cmdArgs = [entry, ...argsList, '--reporter=append-only']
  return runChild(cmdArgs, { cwd, timeoutMs, stream, throttleAll: true, tool: 'pnpm' })
}

/**
 * 查询远端版本：latest（稳定 tag）+ 全部预发布 tag（next/alpha/beta 等）。
 * dsh 团队常把新 rc/alpha 标在 next/alpha 而非 latest；只读 latest 会漏更新，
 * 只读 next 会漏 alpha 等其它预发布 tag。规则：latest 取 dist-tags.latest；
 * nextVersion 取"所有 tag 版本中高于当前版本的最高者"（允许任意预发布 tag）。
 */
async function resolveRemoteVersions() {
  const out = await npm(['view', PACKAGE, 'dist-tags', '--json', '--registry', REGISTRY], { timeoutMs: 60_000 })
  let parsed = null
  try { parsed = JSON.parse(out) } catch { parsed = null }
  if (typeof parsed === 'string') {
    latestVersion = parsed
    nextVersion = null
    return
  }
  // npm view 返回 {"dist-tags": {latest, next, alpha, ...}}；解析失败时兜底为 null。
  const tags = (parsed && typeof parsed === 'object') ? (parsed['dist-tags'] ?? parsed) : null
  const current = installedVersion(args.runtimeDir)
  latestVersion = tags && typeof tags.latest === 'string' ? tags.latest : null
  let best = null
  nextTag = null
  if (tags && typeof tags === 'object') {
    for (const [tagName, v] of Object.entries(tags)) {
      if (typeof v !== 'string' || !v || v === latestVersion || v === current) continue
      // 预发布通道只提示"高于稳定线的新预发布"（如 0.1.3-alpha.1 > latest
      // rc.1）；比 latest 旧的 alpha/beta 不应引导用户"升级"。
      if (latestVersion !== null && !versionGt(v, latestVersion)) continue
      if (versionGt(v, current) && (best === null || versionGt(v, best))) { best = v; nextTag = tagName }
    }
  }
  nextVersion = best
}

/** 预发布标识切分：**无预发布返回空数组**（正式版高于同号任何预发布）。
 *  旧实现 `String(v).split('-')[1]` 对 `0.2.1` 得 undefined，再经 `preOrder` 的 `!pre` 分支给 999，
 *  而 `rc.2` 给 2*1000+2=2002 ⇒ `versionGt('0.2.1','0.2.1-rc.2')` 为 false（审计 P0-2 产品面：
 *  壳"永不提示/永不安装"rc→stable 的转正版；反向还成立 —— rc 会被判成比同号正式版新）。 */
function preParts(v) {
  const s = String(v ?? '').split('-').slice(1).join('-')
  return s === '' ? [] : s.split('.')
}
/** 预发布比较：a > b ⇒ >0；空数组（正式版）高于任何非空预发布。 */
function preCmp(a, b) {
  const [x, y] = [preParts(a), preParts(b)]
  if (x.length === 0 && y.length === 0) return 0
  if (x.length === 0) return 1
  if (y.length === 0) return -1
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const u = x[i] ?? '', v = y[i] ?? ''
    const un = /^\d+$/.test(u), vn = /^\d+$/.test(v)
    if (un && vn) { if (+u !== +v) return +u - +v }
    else if (u !== v) return u < v ? -1 : 1
  }
  return 0
}
/** 极简预发布感知比较：0.1.2-rc.1 > 0.1.2-alpha.5；正式版 > 同号任何预发布。 */
function versionGt(a, b) {
  const pa = String(a).split('-')[0].split('.').map(Number)
  const pb = String(b).split('-')[0].split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0)
  }
  return preCmp(a, b) > 0
}

function installedVersion(runtimeDir) {
  const pkgPath = join(runtimeDir, 'node_modules', PACKAGE, 'package.json')
  if (!existsSync(pkgPath)) return null
  try {
    return JSON.parse(readFileSync(pkgPath, 'utf8')).version ?? null
  } catch {
    return null
  }
}

/** The dsh launch entry the manager spawns (package.json `bin.dsh`). */
function dshEntry(runtimeDir) {
  return join(runtimeDir, 'node_modules', PACKAGE, 'lib', 'bin.js')
}

/**
 * True only when dsh is FULLY installed: manifest present AND the launch entry
 * exists. A half-extracted install (npm killed mid-reify writes package.json
 * but not lib/bin.js) must NOT count as installed — otherwise the auto-install
 * gate skips and the launcher fails with "not installed" forever.
 */
function dshInstalled(runtimeDir) {
  return installedVersion(runtimeDir) !== null && existsSync(dshEntry(runtimeDir))
}

/**
 * 残留嵌套包检测：列出版本与其父包不一致的 `@deepseek-ai/*` 嵌套副本。
 *
 * 所有 `@deepseek-ai/dsh-*` 包同版本发布，因此嵌套副本只要与父包版本不同就是上一版
 * 的残留（pnpm 的 hoisted 安装不会清理嵌套目录）。而 Node 解析时**嵌套副本优先于**
 * 提升到根的新版 —— 2026-09-21 实测：0.1.5-rc.2 → 0.1.6-alpha.2 升级后
 * `dsh-session-persistence-jsonl/node_modules/@deepseek-ai/` 下留着 3 个 0.1.5-rc.2
 * 的包（不导出 alpha.2 需要的 `./message-projections`）→ dsh web 启动即
 * ERR_PACKAGE_PATH_NOT_EXPORTED（黑屏）。
 * @param runtimeDir - the runtime whose node_modules to scan.
 * @returns every stale copy as `{ dir, label }` (label is for logging).
 */
function findStaleNestedDshPackages(runtimeDir) {
  const scopeRoot = join(runtimeDir, 'node_modules', '@deepseek-ai')
  if (!existsSync(scopeRoot)) return []
  const stale = []
  for (const parent of readdirSync(scopeRoot)) {
    // Cheap gate FIRST (2026-12-13 perf port). Only a package that actually has a
    // nested @deepseek-ai copy can contribute a stale entry, but the old order read
    // *every* parent manifest before asking. On the production runtime (380 packages,
    // 0 nested copies) that was 2.45 s cold / 9.58 s after idle per boot — synchronously,
    // before dsh is even spawned — versus 0.06 s with this order (same result set).
    const nestedRoot = join(scopeRoot, parent, 'node_modules', '@deepseek-ai')
    if (!existsSync(nestedRoot)) continue
    const parentPkg = join(scopeRoot, parent, 'package.json')
    if (!existsSync(parentPkg)) continue
    let parentVersion = null
    try { parentVersion = JSON.parse(readFileSync(parentPkg, 'utf8')).version ?? null } catch { continue }
    if (!parentVersion) continue
    for (const nested of readdirSync(nestedRoot)) {
      const dir = join(nestedRoot, nested)
      const nestedPkg = join(dir, 'package.json')
      if (!existsSync(nestedPkg)) continue
      try {
        const nestedVersion = JSON.parse(readFileSync(nestedPkg, 'utf8')).version ?? null
        if (nestedVersion && nestedVersion !== parentVersion) {
          stale.push({ dir, label: `${parent} -> ${nested}@${nestedVersion} (parent ${parentVersion})` })
        }
      } catch { /* unreadable manifest: not ours to judge */ }
    }
  }
  return stale
}

/**
 * 清理残留嵌套包：**只删**那些版本不一致的嵌套副本目录，不重建整棵树。
 *
 * 这是修复"升级后 dsh 起不来"的最小动作：嵌套副本本来就违反了它声明的依赖范围
 * （父包要求 `^0.1.6-alpha.2`，嵌套的却是 0.1.5-rc.2），删掉后 Node 会解析提升到根
 * 的正确版本。相比删掉整个 node_modules 重装：不需要联网、不需要 pnpm、也不会在
 * 安装失败时把一棵"只是有点脏"的树变成"没有 dsh"。
 * @param runtimeDir - the runtime to repair.
 * @returns the removed entries' labels.
 */
function removeStaleNestedDshPackages(runtimeDir) {
  const stale = findStaleNestedDshPackages(runtimeDir)
  for (const entry of stale) rmSync(entry.dir, { recursive: true, force: true })
  return stale.map((entry) => entry.label)
}

/**
 * 0.3.3 的 pnpm isolated 布局特征：node_modules 下有 .pnpm 虚拟仓库，且 dsh 的
 * 内部包（dsh-base 等）没有提升到 node_modules 根。这种布局下复制到根目录的
 * 预装插件（dsh-kanban 等）和 host bundle（dsh-base/dsh-web-app）import dsh
 * 内部包时会 ERR_MODULE_NOT_FOUND → dsh web 启动崩溃 → 黑屏。hoisted 布局
 * 把所有包提升到根，恢复解析。存在该布局时强制重装为 hoisted。
 */
function isIsolatedPnpmLayout(runtimeDir) {
  const root = join(runtimeDir, 'node_modules')
  return existsSync(join(root, '.pnpm')) && !existsSync(join(root, '@deepseek-ai', 'dsh-base'))
}

// ── update status ──────────────────────────────────────────────────────────
let latestVersion = null
let nextVersion = null
let nextTag = null // 预发布候选所在 dist-tag（alpha/beta/next…）
// Shell manifest (<runtime>/dsh.json) snapshot: preinstalled list, devMode, …
let shellManifest = {}

/** Emit the current update status to the shell (Rust mirrors it to the tray). */
function emitUpdateStatus(updateAvailable) {
  const current = installedVersion(args.runtimeDir)
  emit({
    t: 'update-status',
    current,
    latest: latestVersion,
    // 只在 latest 严格新于当前时才算"有更新"——用户在 next 预发布（如 rc.8）
    // 上时 latest（rc.7）反而更旧，绝不能提示降级。
    updateAvailable: updateAvailable ?? (latestVersion !== null && versionGt(latestVersion, current)),
    next: nextVersion,
    nextTag: nextVersion ? nextTag : null,
    nextAvailable: nextVersion !== null && nextVersion !== latestVersion && current !== nextVersion && versionGt(nextVersion, current),
  })
}

/**
 * 壳自更新检查（A-1 一期）：**只报告，不下载、不安装**。
 *
 * 设计要点（方案 v2 + 审计修订）：
 *   - 数据源直接用 GitHub `/releases/latest` 响应（含 tag_name + assets），
 *     **不产出也不依赖 latest.json**（避免"移 tag 后遗留旧文件"整类回归）；
 *   - 只有 prerelease 时 `/releases/latest` 返回 404 → 回退 `/releases` 取第一个
 *     非 draft；
 *   - 未认证 GitHub API 限流 60 次/小时/IP → 结果**缓存 6 小时**；
 *   - 版本比较复用 versionGt（semver 语义 + 预发布感知）；**低于或等于当前一律
 *     不提示**（防降级）；
 *   - dev 构建不检查（dev 与正式版同一份代码，靠 identifier 区分）；
 *   - 走 Node 内置 fetch（继承用户代理环境变量），与 dsh 更新检查互不影响。
 */
const SHELL_REPO = 'karoc/dsh-desktop'
const SHELL_UPDATE_TTL_MS = 6 * 60 * 60 * 1000
let shellUpdateCache = null // { at, payload }

async function checkShellUpdate({ force = false } = {}) {
  // 壳版本/身份由壳启动 manager 时经 --shell-version / --shell-identifier 传入
  // （dsh.json 只有 devMode/preinstalled/webview，不含这两项）。
  const identifier = args.shellIdentifier ?? null
  // dev 版不检查壳更新：dev 与正式版同版本号（同一份代码 --config 构建），
  // 检查出来会把正式版的版本号当作"可升级"，误导开发验证。
  if (identifier !== null && String(identifier).endsWith('.dev')) {
    emit({ t: 'shell-update', dev: true, current: args.shellVersion ?? null, latest: null, hasUpdate: false, url: null })
    log('shell update check skipped (dev build)')
    return
  }
  const now = Date.now()
  if (!force && shellUpdateCache !== null && now - shellUpdateCache.at < SHELL_UPDATE_TTL_MS) {
    emit({ t: 'shell-update', cached: true, ...shellUpdateCache.payload })
    return
  }
  const current = args.shellVersion ?? null
  const headers = { 'User-Agent': 'dsh-desktop-shell-update-check', Accept: 'application/vnd.github+json' }
  let release = null
  try {
    const res = await fetch(`https://api.github.com/repos/${SHELL_REPO}/releases/latest`, {
      headers, signal: AbortSignal.timeout(10_000),
    })
    if (res.ok) release = await res.json()
    else if (res.status === 404) {
      // 只有预发布时 latest 为 404：退回列表取第一个非 draft 的 release。
      const list = await fetch(`https://api.github.com/repos/${SHELL_REPO}/releases?per_page=10`, {
        headers, signal: AbortSignal.timeout(10_000),
      })
      if (list.ok) {
        const arr = await list.json()
        release = Array.isArray(arr) ? arr.find((r) => r && r.draft !== true) ?? null : null
      }
    }
  } catch (err) {
    log(`shell update check failed: ${err.message}`)
    emit({ t: 'shell-update', current, latest: null, hasUpdate: false, url: null, error: String(err.message ?? err) })
    return
  }
  if (release === null) {
    emit({ t: 'shell-update', current, latest: null, hasUpdate: false, url: null, error: 'no release found' })
    return
  }
  const tag = String(release.tag_name ?? '').replace(/^v/, '')
  // 版本比较：semver 语义；低于或等于当前一律不提示（防降级/误标）。
  const hasUpdate = tag !== '' && current !== null && versionGt(tag, current)
  const payload = {
    current,
    latest: tag || null,
    hasUpdate,
    url: typeof release.html_url === 'string' ? release.html_url : null,
    publishedAt: typeof release.published_at === 'string' ? release.published_at : null,
  }
  shellUpdateCache = { at: now, payload }
  emit({ t: 'shell-update', ...payload })
  log(`shell update: current=${current ?? '?'} latest=${tag || '?'} hasUpdate=${hasUpdate}`)
}

/**
 * Startup / on-demand check: query the registry and REPORT, never install.
 * The user decides via the `update-dsh` command. Dev mode (dsh.json devMode)
 * freezes the check entirely — no registry round-trip at all.
 */
async function checkDshUpdate({ frozen = false } = {}) {
  const current = installedVersion(args.runtimeDir)
  log(`installed ${PACKAGE}: ${current ?? 'none'}`)
  if (frozen || process.env.DSH_DESKTOP_NO_UPDATE === '1') {
    emitUpdateStatus(false)
    if (frozen) log('dev mode: dsh 更新已冻结')
    return
  }
  // 先上报本地已安装版本：npm 查询最长 60s，不能让它挡住关于弹窗/托盘看到当前版本。
  latestVersion = null
  nextVersion = null
  emitUpdateStatus(false)
  try {
    await resolveRemoteVersions()
    log(`npm latest ${PACKAGE}: ${latestVersion ?? 'unknown'}${nextVersion ? ` (${nextTag ?? '?'} ${nextVersion})` : ''}`)
  } catch (err) {
    latestVersion = null
    nextVersion = null
    log(`update check failed (offline?): ${err.message}`)
    // 查询失败也要上报：current 是本地已安装版本（emitUpdateStatus 自己读），
    // 否则壳的 update-status 停在默认空 current → 关于弹窗显示 v—。
    emitUpdateStatus(false)
    return
  }
  const available = latestVersion !== null && versionGt(latestVersion, current)
  emitUpdateStatus(available)
  if (available) log(`update available: ${current ?? '(none)'} -> ${latestVersion} (user decides)`)
  else if (nextVersion && nextVersion !== latestVersion && current !== nextVersion && versionGt(nextVersion, current)) {
    log(`pre-release update available: ${current ?? '(none)'} -> ${nextVersion} (next tag, user decides)`)
  }
}

/**
 * Install the newest dsh into the runtime dir. Must run while dsh is STOPPED:
 * on Windows a live dsh locks the native modules (node-pty/koffi) npm has to
 * replace. The caller kills dsh first (see `updateDshAndRestart`).
 * @returns true when a new version was installed.
 */
/**
 * 迁移修复（幂等）：pnpm 在 node_modules/.modules.yaml 里记录 storeDir /
 * virtualStoreDir 的绝对路径；0.3.x→0.4.x 标识迁移整体 rename 了 runtime 目录，
 * 旧路径失配会让 pnpm 报 ERR_PNPM_UNEXPECTED_STORE——升级安装必然失败，而 UI
 * 只看 update-status（远端版本），用户会误以为"升级成功"，重启后仍是旧版。
 * 任何 pnpm 安装前调用：把两个字段重写为当前 runtime 的绝对路径。
 */
function ensureStorePathsMatch(runtimeDir) {
  const modulesYaml = join(runtimeDir, 'node_modules', '.modules.yaml')
  if (!existsSync(modulesYaml)) return
  let doc = null
  try {
    doc = JSON.parse(readFileSync(modulesYaml, 'utf8'))
  } catch {
    return
  }
  const norm = (p) => resolve(p).replaceAll('\\', '/')
  const actualStore = norm(join(runtimeDir, '.pnpm-store'))
  const actualVirtual = norm(join(runtimeDir, 'node_modules', '.pnpm'))
  let changed = false
  if (typeof doc.storeDir === 'string' && norm(doc.storeDir) !== actualStore) {
    // 保留末端版本段（v11 等），只替换根前缀
    const m = /(v\d+)\s*$/.exec(norm(doc.storeDir))
    doc.storeDir = join(runtimeDir, '.pnpm-store', m ? m[1] : 'v11')
    changed = true
  }
  if (typeof doc.virtualStoreDir === 'string' && norm(doc.virtualStoreDir) !== actualVirtual) {
    doc.virtualStoreDir = join(runtimeDir, 'node_modules', '.pnpm')
    changed = true
  }
  if (changed) {
    try {
      writeFileSync(modulesYaml, JSON.stringify(doc, null, 2))
      log('ensureStorePathsMatch: rewrote store dirs in .modules.yaml (legacy path after migration)')
    } catch (err) {
      log(`ensureStorePathsMatch: rewrite failed: ${err.message}`)
    }
  }
}

async function installDshUpdate({ force = false, version } = {}) {
  const current = installedVersion(args.runtimeDir)
  const fullyInstalled = dshInstalled(args.runtimeDir)
  // 升级前快照 web profile 的 bundle 启用状态（2026-09-07 实测故障：升级
  // 期间 profiles/web/package.json 缺失 → dsh web 启动时 initProfile 用模板
  // 重建 → 用户启用的预装插件（dsh-kanban 等）从 bundles 全部丢失。升级后
  // 必须校验并补回，不能升级了就丢升级前的状态）。
  const profileBundlesBefore = snapshotWebProfileBundles(args.runtimeDir)
  if (profileBundlesBefore !== null) {
    log(`profile bundles snapshot: ${profileBundlesBefore.join(', ')}`)
  }
  try {
    await resolveRemoteVersions()
  } catch (err) {
    // 显式指定版本时不需要 registry 元数据：pnpm 可以直接从本地 store 重装同一版本。
    // 这条路径用于"残留嵌套包修复"——离线也要能修好已经装在机器上的损坏树。
    if (version === undefined) throw new Error(`无法查询最新版本：${err.message}`)
    log(`版本查询失败（${err.message}）— 用显式版本 ${version} 继续（本地 store）`)
  }
  // 目标版本：显式指定（壳菜单/托盘的「立即更新」可传具体版本）> max(npm latest, 地板)。
  // 地板保证装完一定有 dsh 自带插件管理（npm latest 目前仍是 0.1.5-rc.2）。
  const target = version ?? (latestVersion === null ? MIN_DSH_VERSION
    : (versionGt(MIN_DSH_VERSION, latestVersion) ? MIN_DSH_VERSION : latestVersion))
  // A half-extracted install (package.json written, lib/bin.js missing) must
  // be REPAIRED even when the recorded version already matches latest — npm
  // may consider the package current and skip re-extraction, leaving the
  // launcher stuck on "not installed". Remove it so npm re-extracts fresh.
  if (current !== null && !fullyInstalled) {
    rmSync(join(args.runtimeDir, 'node_modules', PACKAGE), { recursive: true, force: true })
    log(`dsh 安装不完整（缺启动入口），将重新安装`)
  }
  if (!force && current === target && dshInstalled(args.runtimeDir)) {
    log(`dsh 已是最新 ${target}`)
    return false
  }
  if (force) log(`强制重装 dsh ${current ?? '(none)'} -> ${target}（布局迁移/修复）`)
  log(`updating ${PACKAGE} ${current ?? '(none)'} -> ${target}`)
  // Progress feedback for the launcher: explicit phase events + a heartbeat
  // so the user can tell "still working" from "stuck" during a long install.
  emit({ t: 'install-status', phase: 'start', version: target })
  const startedAt = Date.now()
  const heartbeat = setInterval(() => {
    emit({ t: 'install-status', phase: 'running', seconds: Math.round((Date.now() - startedAt) / 1000) })
  }, 5000)

  // `npm install --prefix <runtime>` prunes packages not listed in
  // runtime/package.json — the copied-only @dsh-desktop/* plugins and the
  // preinstalled bundles (incl. user-updated versions). COPY them aside first
  // and restore afterwards so they survive the install. Copy (not rename): if
  // the process is killed mid-install (user retries), the originals stay in
  // place and main()'s startup recovery restores from the backup dir.
  const nodeModules = join(args.runtimeDir, 'node_modules')
  mkdirSync(nodeModules, { recursive: true }) // may not exist on fresh runtime
  const backupDir = join(args.runtimeDir, '.plugin-backup')
  const prevBackupDir = join(args.runtimeDir, '.plugin-backup.prev')
  // 2026-10-07 质量审计（manager 销毁路径）：原来这里**无条件 rmSync(backupDir)**。若上一次安装在
  // "恢复插件"之前被打断，这份备份可能就是用户插件**唯一的一份拷贝** ⇒ 直接删会把"可恢复"变成
  // "不可恢复"。改法：**只挪不删** —— 旧备份挪到 .prev 保留一个安装周期，安装成功后才清理。
  if (existsSync(backupDir)) {
    rmSync(prevBackupDir, { recursive: true, force: true })
    try {
      renameSync(backupDir, prevBackupDir)
    } catch (err) {
      cpSync(backupDir, prevBackupDir, { recursive: true, force: true })
      rmSync(backupDir, { recursive: true, force: true })
    }
  }
  mkdirSync(backupDir, { recursive: true })
  // Top-level node_modules entries preserved across the install: the
  // copied-only @dsh-desktop/* client plugins, plus one entry per preinstalled
  // bundle — DERIVED from the bundles, never a second hardcoded list. Deriving
  // matters for scoped packages: a bundle installs under its own package name
  // (@karoc/dsh-smoothly-opencode-session), so the entry to back up is the
  // scope dir `@karoc`, not anything spelled in a list here.
  const PROTECTED = ['@dsh-desktop', ...preinstalledTopLevelEntries(args.resourceDir)]
  // node_modules may not exist yet on a first install (fresh runtime) — treat
  // as empty instead of crashing on readdirSync(ENOENT).
  const protectedEntries = existsSync(nodeModules)
    ? (readdirSync(nodeModules)).filter((e) => PROTECTED.includes(e))
    : []
  for (const entry of protectedEntries) {
    cpSync(join(nodeModules, entry), join(backupDir, entry), { recursive: true, force: true })
  }
  let installError = null
  try {
    // npm's dependency resolver HANGS on the @deepseek-ai monorepo-shaped tree
    // (hundreds of interdependent packages) — reproducible across npm 10/11,
    // Node 22/24, both registries, proxy or direct. dsh itself is developed
    // with pnpm, which installs the same package fine. So the dsh install runs
    // through the bundled pnpm (node-linker isolated, verified end-to-end:
    // launch + injected plugins + URL all work with the pnpm layout).
    ensurePnpmWorkspace(args.runtimeDir)
    await ensurePnpm(args.runtimeDir)
    // 迁移后 store 路径失配修复：必须在任何 pnpm install 前执行。
    ensureStorePathsMatch(args.runtimeDir)
    // Registry fallback chain: mirrors can lag on freshly-published deps, so
    // retry with the other default if the primary install fails.
    const fallback = REGISTRY === 'https://registry.npmjs.org/'
      ? 'https://registry.npmmirror.com'
      : 'https://registry.npmjs.org/'
    const pnpmStore = join(args.runtimeDir, '.pnpm-store')
    /**
     * One install attempt against one registry. node-linker=hoisted keeps the
     * runtime/node_modules flat: the preinstalled plugins (copied into the runtime
     * root) import '@deepseek-ai/dsh-tools', which the pnpm isolated layout hides
     * inside .pnpm (ERR_MODULE_NOT_FOUND → dsh web boot fails → black window).
     * pnpm 11.22 honours this only as a CLI flag; a config-file entry does nothing.
     */
    const installAt = async (reg) => {
      await pnpm(['install', `${PACKAGE}@${target}`, '--registry', reg, '--store-dir', pnpmStore, '--node-linker=hoisted'],
        { cwd: args.runtimeDir, stream: true, timeoutMs: 600_000 })
      log(`updated to ${target} from ${reg}`)
      // 升级后一致性闸门：pnpm 的 hoisted 安装不会清理上一版留下的嵌套目录，而
      // Node 解析时嵌套副本优先 → 残留的旧版内部包会让 dsh 启动即崩（见
      // findStaleNestedDshPackages 的实测记录）。只删那些副本目录本身，不重建整棵树。
      const removedStale = removeStaleNestedDshPackages(args.runtimeDir)
      if (removedStale.length > 0) {
        log(`清理了 ${removedStale.length} 个残留嵌套包（如 ${removedStale[0]}）`)
      }
    }
    // Retry policy (lib/install-error.mjs): a local/resource failure retries the SAME
    // registry (a mirror cannot fix ENOMEM); a network failure switches mirrors; when
    // the mirror lacks a freshly-published version, go back to the primary once.
    // Bounded to three attempts — never a loop.
    let lastErr = null
    let primaryKind = null
    try {
      await installAt(REGISTRY)
    } catch (err) {
      lastErr = err
      primaryKind = classifyInstallError(errorText(err))
      log(`[install] registry ${REGISTRY} 失败（分类=${primaryKind}）：${err.message}`)
    }
    if (lastErr !== null && primaryKind === 'local') {
      log('[install] 本地资源类失败 ⇒ 2s 后重试同一 registry（不切镜像）')
      await new Promise((resolveSleep) => setTimeout(resolveSleep, 2000))
      try {
        await installAt(REGISTRY)
        lastErr = null
      } catch (err) {
        lastErr = err
        log(`[install] 主源重试仍失败（分类=${classifyInstallError(errorText(err))}）：${err.message}`)
      }
    } else if (lastErr !== null) {
      log(`[install] 切换备用镜像 ${fallback} 重试`)
      try {
        await installAt(fallback)
        lastErr = null
      } catch (err) {
        lastErr = err
        const kind = classifyInstallError(errorText(err))
        log(`[install] 镜像 ${fallback} 失败（分类=${kind}）：${err.message}`)
        if (kind === 'version-missing' && primaryKind !== 'version-missing') {
          log('[install] 镜像缺该版本 ⇒ 回主源再试一次')
          try {
            await installAt(REGISTRY)
            lastErr = null
          } catch (err2) {
            lastErr = err2
            log(`[install] 回主源仍失败：${err2.message}`)
          }
        }
      }
    }
    // Restore the protected plugins (whatever npm pruned comes back as-is,
    // preserving user-updated versions).
    for (const entry of readdirSync(backupDir)) {
      const to = join(nodeModules, entry)
      rmSync(to, { recursive: true, force: true })
      cpSync(join(backupDir, entry), to, { recursive: true, force: true })
    }
    rmSync(backupDir, { recursive: true, force: true })
    // 2026-10-31 修（端到端套件抓到的数据丢失面）：`.prev` 只在**安装成功**时清。
    // 安装跑完但失败时，恢复循环只把 backupDir 的内容放回 node_modules；`.prev` 里可能还留着
    // 上一次被打断的安装中"唯一的一份"插件拷贝（与只挪不删的威胁模型同源）。删掉 = 把可恢复变成不可恢复。
    // 失败时保留 `.prev`：下次启动的恢复路径在「主备份不存在而 .prev 存在」时会用它兜底（见 main() 的 recoverFrom）。
    if (lastErr === null) {
      rmSync(prevBackupDir, { recursive: true, force: true })
    } else {
      log('安装失败 ⇒ 保留 .plugin-backup.prev 供下次启动恢复（不删除唯一可能的插件拷贝）')
    }
    installError = lastErr
  } finally {
    // Safety net: if anything above threw before the restore loop, put the
    // protected plugins back so they are never lost.
    if (existsSync(backupDir)) {
      for (const entry of readdirSync(backupDir)) {
        const to = join(nodeModules, entry)
        rmSync(to, { recursive: true, force: true })
        cpSync(join(backupDir, entry), to, { recursive: true, force: true })
      }
      rmSync(backupDir, { recursive: true, force: true })
    }
    clearInterval(heartbeat)
    emit({
      t: 'install-status',
      phase: installError ? 'error' : 'done',
      version: target,
      error: installError ? installError.message : undefined,
    })
  }
  if (installError) throw new Error(`所有 registry 安装失败：${installError.message}`)
  // 升级完成校验：pnpm install / dsh web 重建 manifest 可能让用户升级前
  // 启用的 bundle（预装插件、自定义插件）从 profiles/web/package.json 丢失
  // （2026-09-07 dev 实测：manifest 缺失 → initProfile 模板重建 → 插件全丢）。
  // 用升级前快照补回，保证"升级不丢升级前状态"。自动安装/布局迁移也走这里。
  try {
    restoreProfileBundlesAfterUpdate(args.runtimeDir, profileBundlesBefore)
  } catch (err) {
    log(`profile bundles restore threw: ${err.message}`)
  }
  // 升级归因（S9）：确有旧版本时才写标记，供壳在"下次启动失败"时归因与回退。
  // 原子写（临时文件 + rename）：半截标记会让壳读到坏 JSON。
  try {
    // 回退（target < current）同样要写标记（kind='rollback'）：回退本身失败时
    // 用户同样需要知道是回退导致的，且 attempts 累加能阻止两版本间来回跳。
    if (typeof current === 'string' && current !== '') {
      const markerPath = upgradeMarkerPath(args.runtimeDir)
      let previous = null
      try { previous = JSON.parse(readFileSync(markerPath, 'utf8')) } catch { previous = null }
      const kind = versionGt(current, target) ? 'rollback' : 'update'
      const marker = nextUpgradeMarker(previous, current, target, kind)
      if (marker !== null) {
        const tmp = `${markerPath}.tmp-${process.pid}`
        writeFileSync(tmp, JSON.stringify(marker, null, 2) + '\n')
        renameSync(tmp, markerPath)
        log(`upgrade marker: ${marker.from} -> ${marker.to}（kind=${marker.kind}, attempts=${marker.attempts}, 版本切换${allowsVersionSwitch(marker) ? '可用' : '已停用'}）`)
      }
    }
  } catch (err) {
    log(`upgrade marker write failed: ${err.message}`)
  }
  emitUpdateStatus(false)
  return true
}

// ── built-in forward proxy (shell egress point; see proxy.mjs) ─────────────
// The manager runs a loopback forward proxy and points EVERY child (dsh undici
// fetch, npm, pnpm, git, subagent CLIs) at it via *PROXY env vars +
// NODE_USE_ENV_PROXY=1. Routing (which hosts go through the optional upstream
// proxy) is decided LIVE inside the proxy from <runtime>/proxy.json, so
// toggling a host in the settings panel takes effect immediately (no dsh
// restart). The proxy is shell code — @deepseek-ai/dsh is never modified.
let forwardProxy = null
let proxyHosts = []
let proxyProviders = []
let persistHostsTimer = null
let providersTimer = null

function proxyConfigFile() {
  return join(args.runtimeDir, 'proxy.json')
}

function schedulePersistKnownHosts() {
  clearTimeout(persistHostsTimer)
  persistHostsTimer = setTimeout(() => {
    try { forwardProxy?.persistKnownHosts() } catch { /* best-effort */ }
  }, 2000)
}

async function refreshProxyProviders() {
  const dshHome = args.home ?? join(args.runtimeDir, 'dsh-home')
  // dsh >= 0.2 keeps the live configuration in the active profile's document and
  // renames settings.yaml away; prefer the document that exists, so the provider
  // list follows the running configuration instead of an empty legacy file.
  const profilePatch = join(dshHome, 'profiles', 'web', 'cordis.patch.yml')
  const providers = existsSync(profilePatch)
    ? providerHostsFromProfileDocument(profilePatch)
    : providerHostsFromSettings(join(dshHome, 'settings.yaml'))
  if (JSON.stringify(providers) !== JSON.stringify(proxyProviders)) {
    proxyProviders = providers
    return true // changed — caller emits
  }
  return false
}

/**
 * Start the loopback forward proxy and re-point every child at it. MUST run
 * before any npm/dsh child is spawned so the fresh install/update already
 * rides the choke point.
 */
async function startForwardProxy() {
  forwardProxy = createForwardProxy({
    configFile: proxyConfigFile(),
    onHosts: (hosts) => {
      proxyHosts = hosts
      emit({ t: 'proxy-hosts', hosts })
      schedulePersistKnownHosts()
    },
    log,
  })
  const port = await forwardProxy.port
  log(`forward proxy on 127.0.0.1:${port}`)
  // The shell's single egress point: NODE_USE_ENV_PROXY makes undici's global
  // fetch honor the *PROXY vars (all of dsh's model/web-search requests ride
  // undici); npm/git/pnpm/child CLIs inherit them natively. NO_PROXY keeps the
  // local web server and notification bridge on loopback.
  process.env.NODE_USE_ENV_PROXY = '1'
  process.env.HTTP_PROXY = `http://127.0.0.1:${port}`
  process.env.HTTPS_PROXY = `http://127.0.0.1:${port}`
  process.env.ALL_PROXY = `http://127.0.0.1:${port}`
  process.env.NO_PROXY = ['127.0.0.1', 'localhost', '::1', process.env.NO_PROXY].filter(Boolean).join(',')
  const cfg = forwardProxy.config()
  emit({ t: 'proxy-status', port, upstreamEnabled: cfg.upstream?.enabled === true, proxiedHosts: cfg.proxiedHosts ?? [] })
  // Provider host list for the settings panel; re-polled so edits to
  // settings.yaml (adding a provider) land without a dsh restart.
  await refreshProxyProviders().catch(() => {})
  emit({ t: 'proxy-providers', providers: proxyProviders })
  emit({ t: 'proxy-hosts', hosts: forwardProxy.hosts() })
  providersTimer = setInterval(() => {
    void (async () => {
      try {
        if (await refreshProxyProviders()) emit({ t: 'proxy-providers', providers: proxyProviders })
      } catch { /* keep polling */ }
    })()
  }, 15000)
  providersTimer.unref?.()
}

// ── steps ──────────────────────────────────────────────────────────────────
function ensureRuntimeDir(runtimeDir) {
  mkdirSync(runtimeDir, { recursive: true })
  const pkgJson = join(runtimeDir, 'package.json')
  if (!existsSync(pkgJson)) {
    writeFileSync(pkgJson, JSON.stringify({ name: 'dsh-runtime', private: true, version: '0.0.0' }, null, 2))
  }
  // npm 11 gates native install scripts behind allowScripts; without these the
  // dsh runtime would be missing node-pty / koffi / the spawn helper on Windows.
  const npmrcPath = join(runtimeDir, '.npmrc')
  if (!existsSync(npmrcPath)) {
    const allow = NATIVE_BUILD_PKGS.map((p) => `allow-scripts[]=${p}`).join('\n')
    writeFileSync(npmrcPath, allow + '\n')
  }
}

/**
 * pnpm 11.22 gates postinstall scripts behind pnpm-workspace.yaml `allowBuilds`
 * (npm's allow-scripts equivalent). Without this file the native deps
 * (koffi/node-pty/dsh-subprocess-local) would be skipped and dsh would fail to
 * load them at runtime. The runtime dir acts as a small pnpm workspace root,
 * so pnpm installs into <runtime>/node_modules with an isolated .pnpm store.
 */
function ensurePnpmWorkspace(runtimeDir) {
  const wsPath = join(runtimeDir, 'pnpm-workspace.yaml')
  if (existsSync(wsPath)) return
  const lines = ['allowBuilds:']
  for (const p of NATIVE_BUILD_PKGS) lines.push(`  ${JSON.stringify(p)}: true`)
  writeFileSync(wsPath, lines.join('\n') + '\n')
}

function ensurePlugin(runtimeDir, resourceDir) {
  const shippedShellPlugins = []
  // Copy every desktop client plugin under resources/plugin/@dsh-desktop/*.
  // The true package name comes from each package.json (source dir names are
  // not the package name), so the runtime copy lands at the resolvable path.
  const scopeRoot = resolve(resourceDir, 'plugin', '@dsh-desktop')
  if (!existsSync(scopeRoot)) throw new Error(`plugin resources missing: ${scopeRoot}`)
  for (const rel of readdirSync(scopeRoot)) {
    const src = join(scopeRoot, rel)
    if (!statSync(src).isDirectory()) continue
    const pkgJson = join(src, 'package.json')
    if (!existsSync(pkgJson)) continue
    const pkgName = JSON.parse(readFileSync(pkgJson, 'utf8')).name ?? `@dsh-desktop/${rel}`
    const dest = join(runtimeDir, 'node_modules', pkgName)
    // Copy (and upgrade) whenever source differs: an old runtime copy must
    // not pin the app to outdated client code forever.
    // The only expected difference is the baked bridge port in client.js; normalize
    // that one file back to the placeholder so a port change does not force a full
    // recopy every boot. Any other byte difference still means "copy".
    const updating = existsSync(dest) && !sameTree(
      src,
      dest,
      (rel, buf) => (rel === 'client.js'
        ? Buffer.from(normalizeBakedBridgePort(buf.toString('utf8')))
        : buf),
    )
    if (!existsSync(dest) || updating) {
      mkdirSync(dirname(dest), { recursive: true })
      cpSync(src, dest, { recursive: true })
      log(updating ? `updated client plugin ${pkgName}` : `installed client plugin ${pkgName}`)
    }
    // Bake the live bridge port into the served client.js (idempotent: skips
    // the write when the port is unchanged; re-bakes an older port when the
    // bridge port changes across restarts). sameTree cannot compare the baked
    // copy byte-for-byte against the placeholder source; ensurePlugin passes a
    // normalizer for exactly this file.
    bakeBridgePort(dest)
    shippedShellPlugins.push(pkgName)
  }
  pruneStaleShellPlugins(runtimeDir, shippedShellPlugins)
  const dshHome = resolve(args.home ?? join(runtimeDir, 'dsh-home'))
  const externalHome = !isPathInsideRuntime(runtimeDir, dshHome)
  if (externalHome) mirrorClientPluginsForExternalHome(runtimeDir, dshHome, shippedShellPlugins)
  quarantineProfileClientPluginShadows(runtimeDir, dshHome, shippedShellPlugins, { externalHome })
}

/**
 * 默认 DSH_HOME=<runtime>/dsh-home 时，`<runtime>/node_modules` 在 profile 的
 * 祖先目录链上，dsh 的 ESM resolver 能直接解析到 @dsh-desktop/*；一旦 --home
 * 指向 runtime 之外的目录，那条链就断了，只有 patch overlay 注入的两个客户端
 * 插件会报 Cannot find package。这里仅在该外部 home 的共享解析层
 * <home>/profiles/node_modules/@dsh-desktop 镜像壳自有插件；只动 @dsh-desktop/*，
 * 旧副本按 .bak-stale-* 挪开，不碰用户包或 profile bundles。写镜像前把非真实
 * 目录/含链接的目标先隔离，避免 cpSync/readdir 跟随符号链接写穿到安装目录。
 */
function mirrorClientPluginsForExternalHome(runtimeDir, dshHome, shipped) {
  // 统一成真实路径，避免 --home 经符号链接/Junction 别名绕过 runtime 归属判断。
  const homeRoot = resolvedPath(dshHome)
  if (isPathInsideRuntime(runtimeDir, homeRoot)) return
  const destScope = join(homeRoot, 'profiles', 'node_modules', '@dsh-desktop')
  const parentDir = dirname(destScope)
  // profiles / profiles/node_modules 任一中间层是链接/文件时不穿越（否则 mkdir 会写进目标）。
  const blockedAncestor = firstNonRealComponent(homeRoot, parentDir)
  if (blockedAncestor) {
    log(`external-home client plugin mirror skipped: ${blockedAncestor} is not a real directory`)
    return
  }
  mkdirSync(parentDir, { recursive: true })
  // `profiles/node_modules` 本身若是 symlink/junction，不跟随写进目标；留日志跳过。
  const parentStat = lstatOrNull(parentDir)
  if (!parentStat || !isRealDirectory(parentStat)) {
    log(`external-home client plugin mirror skipped: ${dirname(destScope)} is not a real directory`)
    return
  }
  const stamp = Date.now()
  const scopeStat = lstatOrNull(destScope)
  if (scopeStat && !isRealDirectory(scopeStat)) {
    try {
      const dst = movePathAside(destScope, stamp)
      log(`stale external-home client plugin scope moved aside: ${destScope} -> ${dst}`)
    } catch (err) {
      log(`stale external-home client plugin scope move failed (${destScope}): ${err.message}`)
      return
    }
  } else if (!scopeStat) {
    mkdirSync(destScope, { recursive: true })
  }
  if (lstatOrNull(destScope) === null) mkdirSync(destScope, { recursive: true })
  const shippedDirs = new Set()
  for (const pkgName of shipped) {
    const dirName = pkgName.slice(SHELL_PLUGIN_SCOPE.length)
    shippedDirs.add(dirName)
    const src = join(runtimeDir, 'node_modules', pkgName)
    if (!existsSync(src)) continue
    const dest = join(destScope, dirName)
    const destStat = lstatOrNull(dest)
    if (destStat && (!isRealDirectory(destStat) || treeHasNonRegularEntry(dest))) {
      try {
        const dst = movePathAside(dest, stamp)
        log(`stale external-home client plugin moved aside: @dsh-desktop/${dirName} -> ${dst}`)
      } catch (err) {
        log(`stale external-home client plugin move failed (@dsh-desktop/${dirName}): ${err.message}`)
        continue
      }
    }
    const destExists = lstatOrNull(dest) !== null
    const updating = destExists && !sameTree(src, dest)
    if (!destExists || updating) {
      cpSync(src, dest, { recursive: true })
      log(updating ? `updated external-home client plugin ${pkgName}` : `installed external-home client plugin ${pkgName}`)
    }
  }
  const shippedKeys = new Set([...shippedDirs].map(shellEntryKey))
  for (const entry of readdirSync(destScope)) {
    if (entry.includes(BAK_STALE_MARK) || shippedKeys.has(shellEntryKey(entry))) continue
    const dir = join(destScope, entry)
    try {
      if (!statSync(dir).isDirectory()) continue
      renameSync(dir, `${dir}.bak-stale-${stamp}`)
      log(`stale external-home client plugin moved aside: @dsh-desktop/${entry}`)
    } catch (err) {
      log(`stale external-home client plugin move failed (@dsh-desktop/${entry}): ${err.message}`)
    }
  }
  log(`external DSH_HOME client plugins mirrored: ${shipped.join(', ')} -> ${destScope}`)
}

function realPathOrNull(path) {
  try { return realpathSync.native(path) } catch { return null }
}

// 尽量解析真实路径；路径尚不存在时解析最近的已存在祖先，再拼回余下部分。
// 用于归属判断，避免 --home 是 runtime 的 symlink/junction 别名时漏判。
function resolvedPath(path) {
  const abs = resolve(path)
  const direct = realPathOrNull(abs)
  if (direct) return direct
  let parent = dirname(abs)
  while (parent !== dirname(parent)) {
    const parentReal = realPathOrNull(parent)
    if (parentReal) return join(parentReal, relative(parent, abs))
    parent = dirname(parent)
  }
  return abs
}

function pathIsInside(root, target) {
  const rel = relative(resolve(root), resolve(target))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function isPathInsideRuntime(runtimeDir, target) {
  return pathIsInside(resolvedPath(runtimeDir), resolvedPath(target))
}

// 逐级检查 rootDir → targetDir 的已存在组件是否都是真实目录（不跟随最终/中间链接）。
// 返回第一个非真实目录的路径；全为真实目录，或尚不存在可由调用方创建时返回 null。
function firstNonRealComponent(rootDir, targetDir) {
  const root = resolve(rootDir)
  const target = resolve(targetDir)
  const rootStat = lstatOrNull(root)
  if (!rootStat) return null
  if (!isRealDirectory(rootStat)) return root
  const rel = relative(root, target)
  if (!rel) return null
  if (rel.startsWith('..') || isAbsolute(rel)) return target
  let cur = root
  for (const part of rel.split(/[\\/]+/)) {
    if (!part) continue
    cur = join(cur, part)
    const stat = lstatOrNull(cur)
    if (!stat) return null
    if (!isRealDirectory(stat)) return cur
  }
  return null
}

// 与平台的文件名语义一致：Windows/macOS 默认大小写不敏感（Node 解析同样不敏感）。
function shellEntryKey(name) {
  return process.platform === 'win32' || process.platform === 'darwin' ? name.toLowerCase() : name
}

function lstatOrNull(path) {
  try { return lstatSync(path) } catch { return null }
}

function isRealDirectory(stat) {
  return Boolean(stat) && stat.isDirectory() && !stat.isSymbolicLink()
}

// 任一符号链接/junction/非普通文件都视为不可安全覆盖的目录树；
// 避免 readdirRecursive / cpSync 跟随链接写穿到目标（例如旧的 app resources）。
function treeHasNonRegularEntry(path) {
  let stat
  try { stat = lstatSync(path) } catch { return true }
  if (stat.isSymbolicLink()) return true
  if (stat.isDirectory()) {
    let entries
    try { entries = readdirSync(path) } catch { return true }
    return entries.some((entry) => treeHasNonRegularEntry(join(path, entry)))
  }
  return !stat.isFile()
}

function nextStalePath(path, stamp) {
  const base = `${path}${BAK_STALE_MARK}${stamp}`
  let candidate = base
  let n = 1
  while (lstatOrNull(candidate) !== null) candidate = `${base}-${n++}`
  return candidate
}

function movePathAside(path, stamp) {
  const dest = nextStalePath(path, stamp)
  renameSync(path, dest)
  return dest
}

function shippedClientPluginDirNames(shipped) {
  const dirs = new Set()
  for (const pkgName of shipped) {
    if (!pkgName.startsWith(SHELL_PLUGIN_SCOPE)) continue
    const dirName = pkgName.slice(SHELL_PLUGIN_SCOPE.length)
    if (dirName && !dirName.includes('/') && !dirName.includes('\\')) dirs.add(dirName)
  }
  return dirs
}

function profileShadowScopes(runtimeDir, homeRoot, externalHome) {
  const scopes = [join(homeRoot, 'profiles', 'web', 'node_modules')]
  if (!externalHome) {
    // Node 的包解析从 web profile 逐级向上；默认 home 下这些层都位于
    // <runtime>/node_modules（烘焙副本）之前，任何同名壳插件副本都会遮蔽它。
    scopes.push(join(homeRoot, 'profiles', 'node_modules'), join(homeRoot, 'node_modules'))
  }
  const runtimeScope = resolve(runtimeDir, 'node_modules', '@dsh-desktop')
  const seen = new Set()
  const out = []
  for (const scope of scopes) {
    const atDsh = join(resolve(scope), '@dsh-desktop')
    // --home 指向 runtime 本身时，<home>/node_modules/@dsh-desktop 就是烘焙源，
    // 绝不能把自己的运行时副本当阴影移走。
    if (samePath(atDsh, runtimeScope)) continue
    const key = process.platform === 'win32' ? atDsh.toLowerCase() : atDsh
    if (seen.has(key)) continue
    seen.add(key)
    out.push(resolve(scope))
  }
  return out
}

function samePath(a, b) {
  const left = resolve(a)
  const right = resolve(b)
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

/**
 * 默认 home 的 profile 层（profiles/web/node_modules、profiles/node_modules、
 * node_modules）里若有壳自有同名插件，会优先于 <runtime>/node_modules 的烘焙副本
 * 被 Node 解析到。历史手工 workaround（如指向 app resources 未烘焙占位符的
 * junction/symlink）会让壳 WebView 因注入 __DSH_BRIDGE_PORT__ 仍可用、外部浏览器
 * 却拿不到有效端口。这里只把 shipped 名称的壳自有条目改名为 .bak-stale-*（保留
 * 备份、不跟随链接、不删除、不碰第三方包）；解析于是自然回落到 runtime 烘焙副本。
 * 外部 home 只清理 web profile 层：其 profiles/node_modules 是 mirrorClientPlugins...
 * 自己维护的镜像层。
 */
function quarantineProfileClientPluginShadows(runtimeDir, dshHome, shipped, { externalHome }) {
  const shippedDirs = shippedClientPluginDirNames(shipped)
  if (shippedDirs.size === 0) return
  const shippedKeys = new Set([...shippedDirs].map(shellEntryKey))
  const stamp = Date.now()
  const homeRoot = resolvedPath(dshHome)
  const runtimeNodeModulesReal = resolvedPath(join(runtimeDir, 'node_modules'))
  for (const nodeModulesDir of profileShadowScopes(runtimeDir, homeRoot, externalHome)) {
    try {
      // profiles / profiles/web / node_modules 等中间层若被手工换成链接，绝不穿越
      // 过去扫描或改名（避免把指向 runtime 自己的插件当阴影移走）。
      const blockedAncestor = firstNonRealComponent(homeRoot, nodeModulesDir)
      if (blockedAncestor) {
        log(`profile client plugin shadow scan skipped: ${blockedAncestor} is not a real directory`)
        continue
      }
      const nmStat = lstatOrNull(nodeModulesDir)
      if (!nmStat) continue
      if (!isRealDirectory(nmStat)) {
        log(`profile client plugin shadow scan skipped: ${nodeModulesDir} is not a real directory`)
        continue
      }
      if (pathIsInside(runtimeNodeModulesReal, resolvedPath(nodeModulesDir))) {
        log(`profile client plugin shadow scan skipped: ${nodeModulesDir} resolves inside runtime node_modules`)
        continue
      }
      const scopeDir = join(nodeModulesDir, '@dsh-desktop')
      const scopeStat = lstatOrNull(scopeDir)
      if (!scopeStat) continue
      if (!isRealDirectory(scopeStat)) {
        try {
          const dst = movePathAside(scopeDir, stamp)
          log(`stale profile client plugin scope moved aside: ${scopeDir} -> ${dst}`)
        } catch (err) {
          log(`stale profile client plugin scope move failed (${scopeDir}): ${err.message}`)
        }
        continue
      }
      let entries
      try { entries = readdirSync(scopeDir) } catch (err) {
        log(`profile client plugin shadow scan failed (${scopeDir}): ${err.message}`)
        continue
      }
      for (const entry of entries) {
        if (!shippedKeys.has(shellEntryKey(entry))) continue
        const entryPath = join(scopeDir, entry)
        try {
          const dst = movePathAside(entryPath, stamp)
          log(`stale profile client plugin moved aside: @dsh-desktop/${entry} (${scopeDir} -> ${dst})`)
        } catch (err) {
          log(`stale profile client plugin move failed (@dsh-desktop/${entry} in ${scopeDir}): ${err.message}`)
        }
      }
    } catch (err) {
      log(`profile client plugin shadow scan failed (${nodeModulesDir}): ${err.message}`)
    }
  }
}

/**
 * 清理"壳自有但已不再随包分发"的客户端插件（背景见 scripts/shell-plugins.mjs）：
 * runtime 旧副本改名为 `.bak-stale-<ts>`（保留可回退，不直接删），profile bundles 里的悬空引用
 * 先备份 manifest 再原子写回。**只动 `@dsh-desktop/*`**，绝不碰用户第三方插件。
 */
function pruneStaleShellPlugins(runtimeDir, shipped) {
  const scopeDir = join(runtimeDir, 'node_modules', '@dsh-desktop')
  const present = existsSync(scopeDir)
    ? readdirSync(scopeDir).filter((e) => statSync(join(scopeDir, e)).isDirectory()).map((e) => `@dsh-desktop/${e}`)
    : []
  const bundles = snapshotWebProfileBundles(runtimeDir) ?? []
  const plan = planShellPluginCleanup({ shipped, present, bundles })
  const stamp = Date.now()
  for (const name of plan.removeCopies) {
    const dir = join(runtimeDir, 'node_modules', name)
    try {
      renameSync(dir, `${dir}.bak-stale-${stamp}`)
      log(`stale client plugin moved aside: ${name}`)
    } catch (err) {
      log(`stale client plugin move failed (${name}): ${err.message}`)
    }
  }
  if (plan.dropBundles.length > 0) {
    const path = webProfileManifestPath(runtimeDir)
    try {
      if (existsSync(path)) copyFileSync(path, `${path}.bak-stale-plugin-${stamp}`)
      writeWebProfileBundles(runtimeDir, bundles.filter((b) => !plan.dropBundles.includes(b)))
      log(`dropped stale plugin references from profile bundles: ${plan.dropBundles.join(', ')}`)
    } catch (err) {
      log(`dropping stale plugin references failed: ${err.message}`)
    }
  }
}

// ── preinstalled plugins (D3: shell-shipped, default OFF, version-locked) ──
// Each directory under resources/preinstalled/<pkg> is a self-contained dsh
// bundle. Copies land in <runtime>/node_modules/<pkg> — NEVER in the profile's
// dependencies, so `dsh plugin` reconcile (which only manages dependency
// names) can neither auto-enable nor remove them. "Enable" = the Rust shell
// appends the package name to dsh.profile.bundles; module resolution finds it
// via the installation-anchor parent walk. The preinstalled list is recorded
// in <runtime>/dsh.json for the shell's plugin console.
const SHELL_MANIFEST = 'dsh.json'

function readShellManifest(runtimeDir) {
  const path = join(runtimeDir, SHELL_MANIFEST)
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return {}
  }
}

function writeShellManifest(runtimeDir, manifest) {
  writeFileSync(join(runtimeDir, SHELL_MANIFEST), JSON.stringify(manifest, null, 2) + '\n')
}

/**
 * 写回 web profile 的 bundles（保留 manifest 其它字段；原子写：tmp + rename，
 * 半截 manifest 会让 dsh 用模板重建 → 用户插件全丢，见 2026-09-07 事故）。
 * 与 Rust 侧 write_web_profile_bundles 同语义（两边都可能被触发）。
 */
function writeWebProfileBundles(runtimeDir, bundles) {
  const path = webProfileManifestPath(runtimeDir)
  let doc = {}
  try {
    doc = JSON.parse(readFileSync(path, 'utf8'))
  } catch (err) {
    // 解析失败时**先备份再重建**（与 Rust 侧 write_web_profile_bundles 同语义）：静默退回 {}
    // 会丢掉 dependencies 等字段且用户无从恢复（2026-09-27 评审）。
    const backup = `${path}.bak-corrupt-${Date.now()}`
    try { copyFileSync(path, backup) } catch { /* 文件可能不存在 */ }
    log(`profile manifest 解析失败（${err.message}）：已备份到 ${backup}，本次按空对象重建 bundles`)
    doc = {}
  }
  if (typeof doc !== 'object' || doc === null) doc = {}
  if (typeof doc.dsh !== 'object' || doc.dsh === null) doc.dsh = {}
  if (typeof doc.dsh.profile !== 'object' || doc.dsh.profile === null) doc.dsh.profile = {}
  doc.dsh.profile.bundles = bundles
  const tmp = `${path}.tmp-${process.pid}`
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n')
  renameSync(tmp, path)
}

/** Web profile manifest 路径（dsh-home/profiles/web/package.json）。 */
function webProfileManifestPath(runtimeDir) {
  return join(runtimeDir, 'dsh-home', 'profiles', 'web', 'package.json')
}

/**
 * 读 web profile 的 bundles（dsh.profile.bundles）。manifest 缺失/损坏返回
 * null（与"空列表"区分：null = 快照不可用，调用方跳过校验恢复）。
 */
function snapshotWebProfileBundles(runtimeDir) {
  const p = webProfileManifestPath(runtimeDir)
  if (!existsSync(p)) return null
  try {
    const doc = JSON.parse(readFileSync(p, 'utf8'))
    const bundles = doc?.dsh?.profile?.bundles
    return Array.isArray(bundles) ? bundles : null
  } catch {
    return null
  }
}

/**
 * 升级后校验恢复：pnpm install / dsh web 重建 manifest 时，如果用户升级前
 * 启用的 bundle（预装插件 dsh-kanban 等，以及自定义插件）从 bundles 丢失，
 * 补回并写回（保留 manifest 其它字段）。2026-09-07 dev 实测：升级期间
 * profiles/web/package.json 缺失 → initProfile 用模板重建 → 预装插件全丢；
 * 本函数让"升级前已启用"的插件在升级后依然启用。
 *
 * 只恢复"升级前快照里有、升级后没有"的条目——不触碰模板自带 bundle
 * （@deepseek-ai/*）与升级后新增的条目，避免覆盖升级意图。
 */
function restoreProfileBundlesAfterUpdate(runtimeDir, before) {
  if (before === null) return false
  const p = webProfileManifestPath(runtimeDir)
  let afterDoc = null
  let after = []
  if (existsSync(p)) {
    try {
      afterDoc = JSON.parse(readFileSync(p, 'utf8'))
      const b = afterDoc?.dsh?.profile?.bundles
      after = Array.isArray(b) ? b : []
    } catch {
      afterDoc = null // 损坏：整体重建
    }
  }
  const missing = before.filter((name) => !after.includes(name))
  if (missing.length === 0) return false
  // 写回：保留现有 doc 的其它字段（dependencies / patchReload / name 等），
  // 只补 bundles。manifest 缺失/损坏时从快照重建完整 doc。
  const doc = afterDoc ?? { name: 'dsh-profile-web', private: true, dependencies: {} }
  doc.dsh = doc.dsh ?? {}
  doc.dsh.profile = doc.dsh.profile ?? {}
  doc.dsh.profile.bundles = [...after, ...missing]
  try {
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, JSON.stringify(doc, null, 2) + '\n')
    log(`profile bundles restored after update: ${missing.join(', ')}`)
    return true
  } catch (err) {
    log(`profile bundles restore FAILED: ${err.message}`)
    return false
  }
}

/**
 * Bundle source directories that are real packages; skip hidden/temp entries and
 * backup copies like `dsh-kanban.bak-<stamp>` so a stale copy can never overwrite
 * the shipped bundle or produce a duplicate `preinstalled` entry. Sorted for a
 * deterministic first-wins result when two real dirs declare the same package name.
 */
function preinstalledSourceDirNames(srcRoot) {
  return readdirSync(srcRoot)
    .filter((name) => !name.startsWith('.') && !name.includes('.bak-'))
    .sort()
}

/**
 * Top-level node_modules entries under which the preinstalled bundles install.
 * A bundle lands at `<runtime>/node_modules/<package.json name>`, so a scoped
 * package contributes its scope dir (`@karoc`) and an unscoped one its own
 * name. Used to build the install-survival PROTECTED list — deriving it keeps
 * that list from drifting when a bundle is added or renamed.
 */
function preinstalledTopLevelEntries(resourceDir) {
  const srcRoot = resolve(resourceDir, 'preinstalled')
  if (!existsSync(srcRoot)) return []
  const entries = new Set()
  for (const dir of preinstalledSourceDirNames(srcRoot)) {
    const pkgJson = join(srcRoot, dir, 'package.json')
    if (!existsSync(pkgJson)) continue
    try {
      const name = JSON.parse(readFileSync(pkgJson, 'utf8')).name
      if (typeof name === 'string' && name) entries.add(name.startsWith('@') ? name.split('/')[0] : name)
    } catch {
      // Malformed bundle manifest: ensurePreinstalled skips it too.
    }
  }
  return [...entries]
}

/**
 * 运行时地板守卫（见 plugin-floor.mjs）：插件声明的 dsh 地板若高于**已装** dsh，
 * ① 不要把它的副本装进 runtime；② 若它已在 profile bundles 里启用，必须摘掉 ——
 * 否则 dsh 的 web boot fail-closed，整个界面停在「Failed to load plugins」打不开
 * （2026-09-25 真机事故）。只在插件**自己声明了地板**且不被满足时动手。
 */
function applyPluginFloorGuard(runtimeDir, srcRoot) {
  const bundled = []
  const seen = new Set()
  for (const name of preinstalledSourceDirNames(srcRoot)) {
    const pkgJsonPath = join(srcRoot, name, 'package.json')
    if (!statSync(join(srcRoot, name)).isDirectory() || !existsSync(pkgJsonPath)) continue
    try {
      const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
      const pkgName = pkgJson.name ?? name
      if (seen.has(pkgName)) continue
      seen.add(pkgName)
      bundled.push({ name: pkgName, version: pkgJson.version ?? null, pkgJson })
    } catch { /* 坏包交给后面的一致性门禁报错 */ }
  }
  const enabled = snapshotWebProfileBundles(runtimeDir) ?? []
  const plan = planPluginGuard({ installedDsh: installedVersion(runtimeDir), bundled, enabled })
  for (const w of plan.warnings) log(`plugin-floor: ${w}`)
  if (plan.skipInstall.length > 0) {
    for (const p of plan.skipInstall) {
      log(`plugin-floor: 跳过 ${p.name}@${p.version ?? '?'}（要求 ${p.requires} "${p.floor}"，已装 dsh 不满足）`)
    }
  }
  if (plan.quarantine.length > 0) {
    const names = new Set(plan.quarantine.map((p) => p.name))
    const path = webProfileManifestPath(runtimeDir)
    const stamp = Date.now()
    try {
      if (existsSync(path)) copyFileSync(path, `${path}.bak-plugin-floor-${stamp}`)
      writeWebProfileBundles(runtimeDir, enabled.filter((b) => !names.has(b)))
      const manifest = readShellManifest(runtimeDir)
      manifest.quarantinedPlugins = plan.quarantine.map((p) => ({
        name: p.name, version: p.version, requires: p.requires, floor: p.floor, at: stamp,
      }))
      writeShellManifest(runtimeDir, manifest)
      for (const p of plan.quarantine) {
        log(`plugin-floor: 隔离 ${p.name}@${p.version ?? '?'}（要求 ${p.requires} "${p.floor}" > 已装 dsh）—— 已从 profile bundles 摘掉（文件保留、manifest 已备份）`)
      }
    } catch (err) {
      log(`plugin-floor: 隔离失败（${err.message}）—— dsh 可能仍起不来，建议用「停用第三方插件」自救`)
    }
  }
  return plan
}

/**
 * `--patch` 注入插件的运行时地板守卫（patch 段见 plugin-floor.mjs）。
 *
 * 为什么在**每次拉起 dsh 前**重算而不是只在启动时算一次：dsh 的版本会在 manager
 * 生命周期里变（壳菜单「检查更新」/兼容闸门会升级，用户也可能回退），而注入的
 * client-notifications 声明了真实 peer 地板。地板不满足时它的 fiber 会 pending，
 * dsh 的 web boot 对未激活条目 fail-closed ⇒ 整个界面停在「Failed to load plugins」
 * 打不开（2026-09-25 真机事故的同族）。重算让"升级后自动恢复注入"成为默认行为，
 * 不需要用户重启壳。
 *
 * 处置 = 把命中的 insert 条目从 overlay 里**摘掉**，另存一份受控副本到
 * <runtime>/plugin-floor/dsh-desktop.patch.yml 再交给 dsh。原 overlay 不改、插件
 * 包不删、其它 overlay 条目（如 ui-sidebar-browser 覆盖）逐字节保留。摘不干净
 * （overlay 形状超出支持子集）时 fail-open：照用原 overlay 并响亮告警 —— 绝不
 * 整份丢弃（那会连浏览器页覆盖一起弄丢）。
 */
function materializePatchOverlay(runtimeDir, patchPath) {
  const guardedDir = join(runtimeDir, 'plugin-floor')
  const guarded = join(guardedDir, 'dsh-desktop.patch.yml')
  const dropGuardedCopy = () => {
    // fail-open-ok: 旧副本清理失败不影响启动（下一次成功即覆盖写）
    try { rmSync(guarded, { force: true }) } catch { /* fail-open-ok: 同上 */ }
  }
  // 记账要保持诚实：本轮没隔离 ⇒ 清掉上一轮留下的名单（否则诊断会说谎）。
  const clearRecord = () => {
    try {
      const manifest = readShellManifest(runtimeDir)
      if (!Array.isArray(manifest.quarantinedPatchPlugins) || manifest.quarantinedPatchPlugins.length === 0) return
      manifest.quarantinedPatchPlugins = []
      writeShellManifest(runtimeDir, manifest)
    } catch (err) {
      log(`plugin-floor: 清理 quarantinedPatchPlugins 记账失败（${err.message}）`) // 记账失败不影响启动
    }
  }
  const settle = () => { dropGuardedCopy(); clearRecord(); return patchPath }

  if (!patchPath || !existsSync(patchPath)) {
    if (patchPath) log(`plugin-floor: patch overlay 不存在（${patchPath}）— 跳过注入插件的地板校验`)
    return settle()
  }
  let text
  try {
    text = readFileSync(patchPath, 'utf8')
  } catch (err) {
    log(`plugin-floor: 读不到 patch overlay（${err.message}）— 跳过注入插件的地板校验`)
    return settle()
  }
  const { insertPlugins } = parsePatchOverlay(text)
  if (insertPlugins.length === 0) return settle()
  // 包清单以 runtime 里的副本为准（ensurePlugin 已把它按包名落位；dsh 加载的就是这份），
  // 找不到再回退到 resources 源（例如 ensurePlugin 中途失败）。
  const plugins = insertPlugins.map(({ name }) => {
    for (const pkgJsonPath of [join(runtimeDir, 'node_modules', name, 'package.json'), join(args.resourceDir, 'plugin', name, 'package.json')]) {
      if (!existsSync(pkgJsonPath)) continue
      try {
        const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
        return { name, version: pkgJson.version ?? null, pkgJson }
      } catch (err) {
        log(`plugin-floor: 读不了 ${name} 的 package.json（${err.message}）— 该插件无法校验地板`)
        break
      }
    }
    return { name, version: null, pkgJson: null }
  })
  const plan = planPatchPluginGuard({ installedDsh: installedVersion(runtimeDir), plugins })
  for (const w of plan.warnings) log(`plugin-floor: ${w}`)
  if (plan.drop.length === 0) return settle()
  const dropped = plan.drop.map((p) => p.name)
  const stripped = stripPatchPlugins(text, dropped)
  const unresolved = [...new Set([...stripped.missing, ...stripped.residual])]
  if (unresolved.length > 0) {
    log(`plugin-floor: 摘不掉 ${unresolved.join(', ')}（overlay 形状超出守卫支持子集）— 仍按原 overlay 注入，白屏风险存在；请更新 scripts/plugin-floor.mjs 的解析`)
    return settle()
  }
  try {
    mkdirSync(guardedDir, { recursive: true })
    writeFileSync(guarded, stripped.text)
  } catch (err) {
    log(`plugin-floor: 写受控 overlay 失败（${err.message}）— 仍用原 overlay，注入插件可能让 dsh 起不来`)
    return settle()
  }
  const installedDsh = installedVersion(runtimeDir) ?? '?'
  try {
    const manifest = readShellManifest(runtimeDir)
    manifest.quarantinedPatchPlugins = plan.drop.map((p) => ({
      name: p.name, version: p.version, requires: p.requires, floor: p.floor, source: 'patch', overlay: patchPath, at: Date.now(),
    }))
    writeShellManifest(runtimeDir, manifest)
    shellManifest = manifest
  } catch (err) {
    log(`plugin-floor: 记账失败（${err.message}）— 隔离照做，仅 dsh.json 缺记录`)
  }
  for (const plugin of plan.drop) {
    log(`plugin-floor: 隔离 ${plugin.name}@${plugin.version ?? '?'}（要求 ${plugin.requires} "${plugin.floor}"，已装 dsh ${installedDsh} 不满足）—— 已从 --patch 注入清单摘掉：本次不加载该插件（文件保留、原 overlay 未改），dsh 升级到满足地板后自动恢复`)
  }
  return guarded
}

function ensurePreinstalled(runtimeDir, resourceDir) {
  const srcRoot = resolve(resourceDir, 'preinstalled')
  if (!existsSync(srcRoot)) {
    log('no preinstalled bundles in resources')
    return
  }
  const guard = applyPluginFloorGuard(runtimeDir, srcRoot)
  const skip = new Set(guard.skipInstall.map((p) => p.name))
  const skipped = []
  const manifest = readShellManifest(runtimeDir)
  const names = []
  const versions = {}
  const seen = new Set()
  for (const name of preinstalledSourceDirNames(srcRoot)) {
    const src = join(srcRoot, name)
    if (!statSync(src).isDirectory()) continue
    // The package's true name comes from its manifest, not the dir name.
    const pkgJson = join(src, 'package.json')
    if (!existsSync(pkgJson)) continue
    const pkgMeta = JSON.parse(readFileSync(pkgJson, 'utf8'))
    const pkgName = pkgMeta.name ?? name
    const pkgVersion = typeof pkgMeta.version === 'string' ? pkgMeta.version : null
    if (seen.has(pkgName)) {
      log(`skip duplicate preinstalled ${pkgName} (${name})`)
      continue
    }
    seen.add(pkgName)
    if (skip.has(pkgName)) {
      // 地板守卫拒装：**不**记进 preinstalled/preinstalledVersions —— 否则关于弹窗会显示
      // runtime 里并不存在的版本，且「停用第三方插件」会把它误归为壳自带（2026-09-27 评审）。
      skipped.push(`${pkgName}@${pkgVersion ?? '?'}`)
      continue
    }
    names.push(pkgName)
    // 版本顺手记下（关于弹窗/排查用；新增字段，不动 preinstalled: string[]）。
    versions[pkgName] = pkgVersion
    const dest = join(runtimeDir, 'node_modules', pkgName)
    const updating = existsSync(dest) && !sameTree(src, dest)
    if (!existsSync(dest) || updating) {
      mkdirSync(dirname(dest), { recursive: true })
      cpSync(src, dest, { recursive: true })
      log(updating ? `updated preinstalled ${pkgName}` : `installed preinstalled ${pkgName}`)
    }
  }
  if (names.length === 0) return
  // Preserve other shell fields (devMode) while recording the list + versions.
  manifest.preinstalled = names
    manifest.preinstalledVersions = versions
    // 地板守卫拒装（未进 runtime）的：单独记账，供排查与界面区分「随壳发布但未启用」。
    manifest.preinstalledSkipped = skipped
  writeShellManifest(runtimeDir, manifest)
  log(`preinstalled bundles: ${names.join(', ')}`)
}

function bakeBridgePort(dest) {
  if (!args.bridgePort) return
  const p = join(dest, 'client.js')
  const raw = readFileSync(p, 'utf8')
  // bakeBridgePortSource normalizes any previously baked fallback port back to
  // the quoted placeholder and then writes the live port into that literal —
  // so a changed bridge port rewrites this one file instead of leaving the old
  // port behind. The unquoted `globalThis.__DSH_BRIDGE_PORT__` read path must
  // survive (replacing it produced `globalThis.12345`, a SyntaxError that killed
  // plugin loading).
  const { source: next, changed } = bakeBridgePortSource(raw, args.bridgePort)
  if (!changed) return
  // 2026-10-17（审计遗留①）：**先证明结果是合法脚本，再落盘**。就地改写插件源码一旦写出
  // 语法坏文件，`<script src>` 整文件失效（与 0.18.0 顶栏事故同族：整段静默死亡），而上面
  // 注释记录的那次 `globalThis.12345` 事故就是这么发生的。校验用 `node --check`
  // （与浏览器加载同语义，且不会把顶层 return 误判为合法）。校验不过 ⇒ **保留原文件** +
  // 明确日志（fail-closed：宁可端口没烘进去，也不写出坏文件）。判据由 test-bake-bridge-port.mjs 守护。
  const verdict = checkScriptSyntax(next)
  if (!verdict.ok) {
    log(`bridge port bake ABORTED (candidate is not valid JS, keeping original): ${verdict.why}`)
    return
  }
  writeFileSync(p, next)
  log(`bridge port baked: ${args.bridgePort}`)
}

// Cheap tree comparison: same file set, byte-identical contents. (Plugin is a
// few small files, so content compare is fine; mtimes are NOT usable because
// cpSync stamps dest with the copy time.)
// `normalize(rel, buffer)` is for trees the shell mutates after copying: the
// client plugin's `client.js` gets the live bridge port baked in, so a raw byte
// compare against the placeholder source is always false (and recopied every
// boot). Only the caller that knows about that mutation passes a normalizer.
function sameTree(a, b, normalize = null) {
  const fa = readdirRecursive(a)
  const fb = readdirRecursive(b)
  if (fa.length !== fb.length) return false
  for (const rel of fa.keys()) {
    if (!fb.has(rel)) return false
    const left = readFileSync(join(a, rel))
    const right = readFileSync(join(b, rel))
    if (left.equals(right)) continue
    if (!normalize) return false
    if (!normalize(rel, left).equals(normalize(rel, right))) return false
  }
  return true
}

function readdirRecursive(dir) {
  const out = new Map()
  if (!existsSync(dir)) return out
  const walk = (base) => {
    for (const name of readdirSync(base)) {
      const p = join(base, name)
      const rel = relative(dir, p)
      if (statSync(p).isDirectory()) walk(p)
      else out.set(rel, true)
    }
  }
  walk(dir)
  return out
}

// ── dsh process ────────────────────────────────────────────────────────────
// 0.1.2-rc.1 起 dsh web URL 带 token（?token=...）：URL 快照必须保留尾部，
// 否则 watchdog / 壳导航拿到的是无 token 地址（401），被误判为服务不响应。
const URL_RE = /(https?:\/\/127\.0\.0\.1:\d+[^\s]*)/

let currentChild = null
let currentChildPid = null
let currentUrl = null // 最近一次 dsh web URL（含 token），report-url 重发用
let restartRequested = false
let pendingTask = null

// ── liveness watchdog ──────────────────────────────────────────────────────
// dsh web can EVENT-LOOP HANG (black page, refresh dead) without exiting, so
// the supervisor's normal child-exit path never fires. Poll the reported URL:
// after the streak threshold decided by scripts/lib/watchdog-policy.mjs the child
// gets a best-effort memory dump, but first one PATIENT probe (PRE_DUMP_PATIENCE_MS)
// must still fail — a bounded synchronous stall (Plugins page first open in dsh
// 0.2.2) answers again within that window and is left alone, without a dump.
// After the dump the URL is probed ONCE MORE — only a service that is still dead
// is killed + re-spawned (same recovery as the tray's 重启服务). A dsh that already
// recovered while the dump was being written (2026-10-23 05:54 incident) is left
// alone. Evidence lands in <runtime>/reports (same dir as node --report reports).
let watchdogUrl = null
let watchdogArmed = false
let watchdogArmedAt = 0
let watchdogMisses = 0
let watchdogFirstMissAt = 0
let watchdogTimer = null
let watchdogRecovering = false
let watchdogRestarts = 0
// 判定阈值（启动宽限内 5 miss/15s、宽限外 3 miss/9s、dump 前耐心再探 15s）
// 全部集中在 scripts/lib/watchdog-policy.mjs：本文件只把事实喂进去、按结论执行，
// 避免阈值散落在 supervisor 循环里再次漂移。
const WATCHDOG_MS = WATCHDOG_TICK_MS
// 长期有界耐心（CPU-aware）的采样器；单测/自测通过 hooks.sampleCpu 注入。
const execFileAsync = promisify(execFile)
// 触发后先请壳抓现场，最多等这么久再重启（壳不在时按上限继续）。
const WATCHDOG_DUMP_WAIT_MS = 30000

let dumpDoneResolve = null
let dumpDoneAt = 0
function waitDumpDone(ms) {
  // 壳可能已经抓完并回过 dump-done（壳内 watchdog 与 manager 的相位不同），
  // 最近一次回执直接算数，不必再等满上限。
  if (Date.now() - dumpDoneAt < 60000) return Promise.resolve(true)
  return new Promise((resolve) => {
    dumpDoneResolve = resolve
    setTimeout(() => {
      if (dumpDoneResolve === resolve) { dumpDoneResolve = null; resolve(false) }
    }, ms)
  })
}

function watchdogStart() {
  if (watchdogTimer) return
  watchdogTimer = setInterval(() => { void watchdogTick() }, WATCHDOG_MS)
  watchdogTimer.unref?.()
}
/**
 * 单次探活。判据（与壳侧 / 历史 watchdog 一致）：任何 2xx–4xx 都算"在听并应答"
 * —— 401/404 是鉴权/路由响应，不是挂起；只有连接失败/超时才算 miss。
 * 返回 { ok, status? , error? } 而不是布尔值，便于日志写清"看到了什么"。
 */
async function probeLiveness(url, timeoutMs = 1500) {
  try {
    // 探活绝不能带 ?token=：dsh 0.3.0 的 browser auth 对每个带 launch token
    // 且无 cookie 的请求签发新的 device-credential 并整文件重写
    // .credentials.yaml（2026-12-15 实测每 3s 一条 → 2.77MB/1.37 万条 → 100%
    // CPU 自旋）。探活只关心可达性：剥掉 query/hash，任何 2xx–4xx 仍算活着。
    const probe = new URL(url)
    probe.search = ''
    probe.hash = ''
    const res = await fetch(probe, { signal: AbortSignal.timeout(timeoutMs) })
    return { ok: res.status >= 200 && res.status < 500, status: res.status }
  } catch (err) {
    return { ok: false, error: err?.name ?? 'fetch-failed' }
  }
}

/**
 * 子进程累计 CPU 时间（毫秒），供扩展耐心循环做两次采样求增量；平台不支持/读取失败
 * 返回 null ⇒ 策略退回「不扩展、按原边界 dump+重启」。
 * win32: PowerShell 读 (Get-Process -Id N).CPU（累计处理器秒）；linux: /proc/<pid>/stat
 * 的 utime+stime（用户态按 100Hz 换算）；其余平台 null。
 */
async function childCpuMs(pid) {
  if (!pid) return null
  try {
    if (process.platform === 'win32') {
      const { stdout } = await execFileAsync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid} -ErrorAction Stop).CPU`,
      ], { timeout: 4000, windowsHide: true })
      const seconds = Number.parseFloat(String(stdout).trim())
      return Number.isFinite(seconds) ? Math.round(seconds * 1000) : null
    }
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      // comm 可能含空格/括号：从最后一个 ')' 之后切字段；utime/stime 是第 14/15 个字段。
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      const ticks = Number(fields[11]) + Number(fields[12])
      return Number.isFinite(ticks) ? Math.round(ticks * 10) : null
    }
  } catch { /* 进程已退出/无权限/无该平台采样器 ⇒ 交给策略走 unknown */ }
  return null
}

/** 日志只保留 scheme://host:port：dsh web URL 带 ?token=…（启动凭据），不得落日志。 */
function logSafeUrl(url) {
  try { const u = new URL(url); return `${u.protocol}//${u.host}` } catch { return '(unparseable-url)' }
}

/**
 * dump 之后、杀之前的**再探一次**（2026-10-23 05:54 事故）。
 * dump 只证明"抓现场的那一刻"曾经无响应，不证明现在仍然无响应；旧实现在 dump
 * 完成/等待超时后直接 kill+restart，把一次已自行恢复的短暂卡顿打断成 400MB dump
 * + 重启级联。恢复判据与探活完全相同；真·无响应仍然 kill+restart（安全边界不堵）。
 * hooks 用于自测注入（probe / waitDumpDone / dispatchDump / kill / log），生产路径不传。
 */
async function watchdogTick(hooks = {}) {
  if (!watchdogUrl || !watchdogArmed || watchdogRecovering) return
  const probe = hooks.probe ?? probeLiveness
  const writeLog = hooks.log ?? log
  const waitDump = hooks.waitDumpDone ?? (() => waitDumpDone(WATCHDOG_DUMP_WAIT_MS))
  const dispatchDump = hooks.dispatchDump ?? emit
  const killChild = hooks.kill ?? ((pid) => { restartRequested = true; killTree(pid) })
  // 供自测注入的时钟/睡眠/CPU 采样器；生产路径全部用真实实现。
  const now = hooks.now ?? Date.now
  const sleep = hooks.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const sampleCpu = hooks.sampleCpu ?? childCpuMs
  const first = await probe(watchdogUrl)
  if (first.ok) { watchdogMisses = 0; watchdogFirstMissAt = 0; watchdogRestarts = 0; return }
  if (now() - watchdogArmedAt < STARTUP_MUTE_MS) return
  if (watchdogMisses === 0) watchdogFirstMissAt = now()
  watchdogMisses += 1
  // 判据走纯逻辑模块：启动宽限内要 5 miss（≈15s），宽限外维持 3 miss（≈9s）。
  // 窗口按「miss 次数 × 探针间隔」计（名义下限）；真实经过时间只进日志给人看。
  const decision = decideWatchdogRestart({
    elapsedSinceStartMs: now() - watchdogArmedAt,
    consecutiveMisses: watchdogMisses,
    missIntervalMs: WATCHDOG_MS,
  })
  const windowSec = ((now() - watchdogFirstMissAt) / 1000).toFixed(1)
  writeLog(`watchdog: dsh web miss ${watchdogMisses}/${decision.missLimit} (${decision.phase}, ${windowSec}s without an answer) (${logSafeUrl(watchdogUrl)})`)
  if (decision.restart) {
    const stuckUrl = watchdogUrl
    const missCount = watchdogMisses
    const firstMissAt = watchdogFirstMissAt || now()
    watchdogRecovering = true
    watchdogArmed = false
    watchdogUrl = null
    watchdogMisses = 0
    // 3 次 miss 只证明「连续约 9s 没应答」，不证明进程已死：dsh 0.2.2 的插件页首开
    // 会让事件循环同步扫盘 2-12s（上游 pluginManager/listBundles、listPlugins、
    // pluginInventory/list 三条 RPC 各跑一遍 metaOf→dictionariesOf 的
    // readdirSync/resolveSync/readFileSync，且无缓存），随后自行恢复。
    // 在付出「数百 MB 现场 dump + 挂起目标进程」之前，先用长窗口再探一次；真挂起
    // 只是多等这个窗口，随后仍然 dump + 重启（安全边界不变）。
    const patient = await probe(stuckUrl, PRE_DUMP_PATIENCE_MS)
    if (patient.ok) {
      watchdogMisses = 0
      watchdogFirstMissAt = 0
      watchdogRestarts = 0
      watchdogUrl = stuckUrl
      watchdogArmed = true
      // 恢复后重新给启动静默期，避免下一拍又按宽限内/外的新阈值判挂起。
      watchdogArmedAt = now()
      watchdogRecovering = false
      writeLog(`watchdog: dsh web slow but alive after ${missCount} miss(es) (probe ${patient.status}, ${now() - firstMissAt}ms) — no dump, no restart`)
      return
    }
    // 扩展耐心（CPU-aware）：首次 15s 耐心盖不住的是**忙**卡顿（上游插件元数据同步扫盘，
    // 2026-11-17 正式版实测 22.5s+，进程仍在烧 CPU）；死锁/真挂起则 CPU 空闲。
    // 每 5s 采样子进程 CPU + 再探一次：忙且未到 ceiling ⇒ 继续等；空闲/采样不可用/
    // 到顶 ⇒ 立即走原 dump+restart（真挂起检测不退化）。
    // ceiling 按相位取值（stallBusyCeilingMs）：启动宽限内 180s —— 冷启动建索引/插件状态
    // 时 dsh 可 112-123% CPU 持续 70s+（2026-12-14 02:30 实测 74s），旧的恒定 60s 会在
    // warmup 中途请求 dump + 重启，把一次正常启动打断成 boot/restart 循环；宽限外仍是 60s。
    while (true) {
      const waited = now() - firstMissAt
      // 相位按"URL 被 arm 以来"算（恢复时会重新 arm，与 miss 阈值的相位同源）；
      // 长卡顿跨过宽限边界时下一拍自动切到 steady ceiling。
      const ceilingMs = stallBusyCeilingMs(now() - watchdogArmedAt)
      if (waited >= ceilingMs) {
        writeLog(`watchdog: dsh web stalled ${Math.round(waited / 1000)}s — reached the ${Math.round(ceilingMs / 1000)}s ceiling — asking the shell for a dump`)
        break
      }
      const windowMs = Math.min(STALL_SAMPLE_MS, ceilingMs - waited)
      const beforeCpu = await sampleCpu(currentChildPid)
      const [probeResult] = await Promise.all([
        probe(stuckUrl, Math.min(STALL_PROBE_TIMEOUT_MS, windowMs)),
        sleep(windowMs),
      ])
      const afterCpu = await sampleCpu(currentChildPid)
      if (probeResult.ok) {
        watchdogMisses = 0
        watchdogFirstMissAt = 0
        watchdogRestarts = 0
        watchdogUrl = stuckUrl
        watchdogArmed = true
        watchdogArmedAt = now()
        watchdogRecovering = false
        writeLog(`watchdog: dsh web slow but alive after ${missCount} miss(es) + ${Math.round((now() - firstMissAt) / 1000)}s busy stall (probe ${probeResult.status}) — no dump, no restart`)
        return
      }
      // 采样期间可能跨过启动宽限边界：判定与日志用**当下**的 ceiling（最多一个 5s
      // 窗口的越界，下一拍起点就会按 steady 收口），避免"66s/180s"紧接着"60s ceiling"。
      const verdictCeilingMs = stallBusyCeilingMs(now() - watchdogArmedAt)
      const verdict = decidePatienceExtension({
        waitedMs: now() - firstMissAt,
        cpuDeltaMs: beforeCpu === null || afterCpu === null ? null : Math.max(0, afterCpu - beforeCpu),
        sampleWindowMs: windowMs,
        ceilingMs: verdictCeilingMs,
      })
      if (verdict.action === 'extend') {
        writeLog(`watchdog: stalled but busy — extending patience (cpu ${Math.round((verdict.cpuRatio ?? 0) * 100)}%, ${Math.round(verdict.waitedMs / 1000)}s/${Math.round(verdictCeilingMs / 1000)}s since first miss) (${logSafeUrl(stuckUrl)})`)
        continue
      }
      if (verdict.action === 'idle') {
        writeLog(`watchdog: dsh web stalled but IDLE (cpu ${Math.round((verdict.cpuRatio ?? 0) * 100)}% of one core) — treating it as dead`)
      } else if (verdict.action === 'ceiling') {
        writeLog(`watchdog: dsh web stalled ${Math.round(verdict.waitedMs / 1000)}s — reached the ${Math.round(verdictCeilingMs / 1000)}s ceiling — asking the shell for a dump`)
      } else if (verdict.action === 'unknown') {
        writeLog('watchdog: dsh web child CPU unavailable on this platform — falling back to the dump+restart boundary')
      }
      break
    }
    // 现场由壳负责：壳用 MiniDumpWriteDump 直接抓（旧的 rundll32 comsvcs 路径
    // 在本机 20s 超时且零产出，既没证据又把一次挂起拖成重启风暴，已移除）。
    // 这里发一条 dump-web 协议行，等壳回 dump-done（或等待上限）后再做最终判定。
    const dumpThisStall = watchdogRestarts === 0
    if (dumpThisStall) {
      writeLog('watchdog: dsh web UNRESPONSIVE — asking the shell for a dump before restarting')
      dispatchDump({ t: 'dump-web', pid: currentChildPid ?? 0, url: stuckUrl })
    } else {
      writeLog(`watchdog: dsh web UNRESPONSIVE — dump already captured for this manager run (${watchdogRestarts} restart(s) so far), skipping`)
    }
    const dumped = dumpThisStall ? await waitDump() : false
    // 最终判定：再探一次。2xx–4xx ⇒ 已恢复，清零并重新 arm，不杀不重启。
    const recheck = await probe(stuckUrl)
    const elapsedMs = now() - firstMissAt
    if (recheck.ok) {
      watchdogMisses = 0
      watchdogFirstMissAt = 0
      watchdogRestarts = 0
      watchdogUrl = stuckUrl
      watchdogArmed = true
      // 重新给启动宽限：刚恢复的服务可能还在建索引，不能下一拍又判挂起。
      watchdogArmedAt = now()
      writeLog(`watchdog: dsh web recovered after ${missCount} miss(es) (probe ${recheck.status}, ${elapsedMs}ms, dump ${dumped ? 'ready' : 'unconfirmed'}) — no restart`)
    } else if (watchdogGivesUp(watchdogRestarts)) {
      writeLog(`watchdog: ${watchdogRestarts} consecutive unresponsive restart(s) — giving up; manual recovery required`)
      if (currentChildPid) killChild(currentChildPid)
      // Let the async taskkill reap the child before the manager exits; the shell
      // then shows the launcher/error banner (bounded auto-restart, then manual).
      const giveUp = hooks.giveUp ?? ((exitCode) => setTimeout(() => process.exit(exitCode), 1000))
      giveUp(70)
      return
    } else {
      watchdogRestarts += 1
      writeLog(`watchdog: dsh web still UNRESPONSIVE after dump (probe ${recheck.status ?? recheck.error}, ${elapsedMs}ms, dump ${dumped ? 'ready' : 'unconfirmed'}) — restarting dsh (${watchdogRestarts} consecutive)`)
      if (currentChildPid) killChild(currentChildPid)
    }
    watchdogFirstMissAt = 0
    watchdogRecovering = false
  }
}

function killTree(pid) {
  try {
    if (process.platform === 'win32') {
      // windowsHide: taskkill is a console app — without it every restart /
      // shutdown flashes a cmd window on the user's desktop.
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } else {
      process.kill(pid, 'SIGTERM')
    }
  } catch { /* child already gone */ }
}

// ── watchdog self-test (--self-test-watchdog) ──────────────────────────────
// 用桩把探活结果**按顺序**喂给同一个 watchdogTick（不是另写一份判定），覆盖八条
// 负向对照：① 3 次 miss → dump 窗口内恢复 ⇒ 记 recovered、不得 kill/restart；
// ② dump 后仍无响应 ⇒ 必须 kill + restart（安全边界没被堵死）；
// ③ 长窗口耐心探针恢复 ⇒ 不得 dump、不得 kill（插件页首开型同步卡顿）；
// ④ 启动宽限内 4 次 miss 不达阈值 ⇒ 不得 dump/kill；
// ⑤ 启动宽限内 5 次 miss 达阈值 ⇒ 仍然 dump + restart；
// ⑥ 忙 25s 后应答（CPU-aware 扩展）⇒ 不得 dump/重启；
// ⑦ 空闲 25s ⇒ 立即按原边界 dump+restart（真挂起检测不退化）；
// ⑧ 忙过 60s ceiling ⇒ 仍然 dump + restart。
// ⑨ 启动宽限内忙过 60s（62s+）后应答 ⇒ 按 startup ceiling 180s 继续等，不得 dump/重启
//    （把 ceiling 写成恒定 60s，本条必红 —— 负向对照见 test-watchdog-recovery.mjs）。
// 由 scripts/test-watchdog-recovery.mjs 调用，并对本文件做变异自证（见该脚本）。
async function runWatchdogSelfTest() {
  const saved = {
    watchdogUrl, watchdogArmed, watchdogArmedAt, watchdogMisses, watchdogFirstMissAt,
    watchdogRecovering, currentChildPid, restartRequested, watchdogRestarts,
  }
  // ticks：驱动 tick 数；armedAtAgoMs：判据相位（60s ⇒ 启动宽限内，0 ⇒ 宽限外）；
  // wantDumps 逐场景断言，宽容路径（慢探针盘活 / 宽限内未达阈）必须为 0。
  const miss = { ok: false, error: 'TimeoutError' }
  const scenarios = [
    {
      name: '3 次 miss → dump 窗口内恢复',
      // 3 miss + patient miss + 扩展循环首个探针 miss（CPU 不可用 ⇒ 不扩展）→ dump → recheck ok
      probes: [miss, miss, miss, miss, miss, { ok: true, status: 200 }],
      ticks: 3,
      armedAtAgoMs: 300000,
      wantKills: 0,
      wantDumps: 1,
      wantLog: /watchdog: dsh web recovered after 3 miss\(es\)/,
      wantRearmed: true,
    },
    {
      name: 'dump 后仍无响应',
      probes: [miss, miss, miss, miss, miss],
      ticks: 3,
      armedAtAgoMs: 300000,
      wantKills: 1,
      wantDumps: 1,
      wantLog: /watchdog: dsh web still UNRESPONSIVE after dump .* — restarting dsh/,
      wantRearmed: false,
    },
    {
      name: 'slow but alive after patient probe',
      probes: [miss, miss, miss, { ok: true, status: 303 }],
      ticks: 3,
      armedAtAgoMs: 300000,
      wantKills: 0,
      wantDumps: 0,
      wantLog: /watchdog: dsh web slow but alive after 3 miss\(es\) \(probe 303, \d+ms\) — no dump, no restart/,
      wantRearmed: true,
    },
    {
      name: 'startup grace: 4 misses stay below the threshold',
      probes: [miss, miss, miss, miss],
      ticks: 4,
      armedAtAgoMs: 60000,
      wantKills: 0,
      wantDumps: 0,
      wantLog: /watchdog: dsh web miss 4\/5 \(startup, /,
      wantRearmed: true,
    },
    {
      name: 'startup grace: 5 misses still dump and restart',
      probes: [miss, miss, miss, miss, miss, miss, miss],
      ticks: 5,
      armedAtAgoMs: 60000,
      wantKills: 1,
      wantDumps: 1,
      wantLog: /watchdog: dsh web still UNRESPONSIVE after dump/,
      wantRearmed: false,
    },
    {
      // ⑥ CPU-aware 扩展：第一次 5s 窗口 70% busy ⇒ extend；第二次窗口内应答 ⇒ 不 dump 不重启。
      name: 'busy stall keeps extending, then answers',
      probes: [miss, miss, miss, miss, miss, { ok: true, status: 303 }],
      cpu: [1000, 4500, 9500, 14000],
      ticks: 3,
      armedAtAgoMs: 300000,
      wantKills: 0,
      wantDumps: 0,
      wantLog: /watchdog: dsh web slow but alive after 3 miss\(es\) \+ \d+s busy stall/,
      wantAlso: /watchdog: stalled but busy — extending patience/,
      wantRearmed: true,
    },
    {
      // ⑦ 空闲（4% 单核）⇒ 不走扩展，立即回到 dump+restart。
      name: 'idle stall goes straight to dump and restart',
      probes: [miss, miss, miss, miss, miss, miss],
      cpu: [1000, 1200],
      ticks: 3,
      armedAtAgoMs: 300000,
      wantKills: 1,
      wantDumps: 1,
      wantLog: /watchdog: dsh web stalled but IDLE/,
      wantNoLog: /watchdog: stalled but busy/,
      wantRearmed: false,
    },
    {
      // ⑧ 一直 busy ⇒ 每 5s 扩展，到 60s ceiling 后仍然 dump+restart。
      name: 'busy stall hits the ceiling and restarts',
      probes: new Array(20).fill(miss),
      cpu: new Array(40).fill(0).map((_, index) => 1000 + index * 4000),
      ticks: 3,
      armedAtAgoMs: 300000,
      wantKills: 1,
      wantDumps: 1,
      wantLog: /reached the 60s ceiling/,
      wantRearmed: false,
    },
    {
      // ⑨ 启动阶段（URL 刚 arm 30s）的冷启动忙卡顿：5 次 miss 后 patient 失败，随后
      // 7 个 5s 窗口一直 busy（= 62s > steady 的 60s ceiling），第 8 个窗口内应答。
      // 期望：startup ceiling 180s ⇒ 全程 extend、不 dump、不 kill、重新 arm；
      // 恒定 60s 的实现在 waited=62s 处就会走 ceiling ⇒ dump+restart（负向对照）。
      // probes = 5 ticks + 1 patient + 7 扩展窗口 的 miss，最后 1 个 ok。
      name: 'startup busy stall outlives the steady ceiling and answers',
      probes: [...new Array(13).fill(miss), { ok: true, status: 303 }],
      cpu: new Array(20).fill(0).map((_, index) => 1000 + index * 4000),
      ticks: 5,
      armedAtAgoMs: 30000,
      wantKills: 0,
      wantDumps: 0,
      wantLog: /watchdog: dsh web slow but alive after 5 miss\(es\) \+ 6\d+s busy stall/,
      wantAlso: /watchdog: stalled but busy — extending patience \(cpu \d+%, \d+s\/180s since first miss\)/,
      wantRearmed: true,
    },
    {
      name: 'second stall skips the dump',
      probes: [miss, miss, miss, miss, miss],
      ticks: 3,
      armedAtAgoMs: 300000,
      restarts: 1,
      wantKills: 1,
      wantDumps: 0,
      wantLog: /dump already captured for this manager run/,
      wantAlso: /still UNRESPONSIVE after dump .* — restarting dsh/,
      wantRearmed: false,
    },
    {
      name: 'two restarts then give up',
      probes: [miss, miss, miss, miss, miss],
      ticks: 3,
      armedAtAgoMs: 300000,
      restarts: 2,
      wantKills: 1,
      wantDumps: 0,
      wantLog: /giving up; manual recovery required/,
      wantRearmed: false,
    },
  ]
  let failed = 0
  try {
    for (const scenario of scenarios) {
      const logs = []
      const kills = []
      const dumps = []
      const giveUps = []
      let turn = 0
      // 假时钟：patient 探针按真实耗时（15s）推进，扩展循环的 sleep 也推进，
      // 这样 ceiling 算术与真实时间线一致，而测试本身零等待。
      let clock = 1000000
      const now = () => clock
      const probe = async (_url, timeoutMs) => {
        if (timeoutMs === PRE_DUMP_PATIENCE_MS) clock += PRE_DUMP_PATIENCE_MS
        // 顺序返回；越界后重复最后一个结果，避免"没桩可喂"被静默当成恢复/失败。
        const result = scenario.probes[Math.min(turn, scenario.probes.length - 1)]
        turn += 1
        return result
      }
      const sleep = async (ms) => { clock += ms }
      const cpuValues = scenario.cpu ?? [null]
      let cpuTurn = 0
      const sampleCpu = async () => {
        const value = cpuValues[Math.min(cpuTurn, cpuValues.length - 1)]
        cpuTurn += 1
        return value
      }
      // 起点 = "第 1 次 miss 之前"：已 arm、已过启动宽限、无历史 miss。
      watchdogUrl = 'http://127.0.0.1:12345/?token=SELF-TEST-SECRET'
      watchdogArmed = true
      watchdogArmedAt = clock - (scenario.armedAtAgoMs ?? 0)
      watchdogMisses = 0
      watchdogFirstMissAt = 0
      watchdogRestarts = scenario.restarts ?? 0
      watchdogRecovering = false
      currentChildPid = 4242
      restartRequested = false
      const hooks = {
        probe,
        now,
        sleep,
        sampleCpu,
        log: (line) => logs.push(line),
        waitDumpDone: async () => true,
        dispatchDump: (event) => dumps.push(event),
        kill: (pid) => { kills.push(pid); restartRequested = true },
        giveUp: (code) => giveUps.push(code),
      }
      console.log(`watchdog self-test: ${scenario.name}`)
      for (let tick = 0; tick < scenario.ticks; tick++) { await watchdogTick(hooks); clock += WATCHDOG_MS }
      for (const line of logs) console.log(`  log: ${line}`)
      const problems = []
      if (kills.length !== scenario.wantKills) problems.push(`kill 次数 ${kills.length}，期望 ${scenario.wantKills}`)
      if (!logs.some((line) => scenario.wantLog.test(line))) problems.push(`缺少期望日志 ${scenario.wantLog}`)
      if (scenario.wantAlso !== undefined && !logs.some((line) => scenario.wantAlso.test(line))) problems.push(`缺少期望日志 ${scenario.wantAlso}`)
      if (scenario.wantNoLog !== undefined && logs.some((line) => scenario.wantNoLog.test(line))) problems.push(`出现了禁止的日志 ${scenario.wantNoLog}`)
      const wantDumps = scenario.wantDumps ?? 1
      if (dumps.length !== wantDumps) problems.push(`dump-web 应发 ${wantDumps} 次，实际 ${dumps.length}`)
      if (watchdogArmed !== scenario.wantRearmed) problems.push(`watchdogArmed=${watchdogArmed}，期望 ${scenario.wantRearmed}`)
      if (logs.some((line) => line.includes('SELF-TEST-SECRET') || line.includes('token='))) {
        problems.push('日志泄露了 token / 完整 URL')
      }
      if (problems.length) {
        failed += 1
        for (const problem of problems) console.error(`  FAIL ${problem}`)
      } else {
        console.log(`  PASS (kill=${kills.length}, dump=${dumps.length})`)
      }
    }
  } finally {
    watchdogUrl = saved.watchdogUrl
    watchdogArmed = saved.watchdogArmed
    watchdogArmedAt = saved.watchdogArmedAt
    watchdogMisses = saved.watchdogMisses
    watchdogFirstMissAt = saved.watchdogFirstMissAt
    watchdogRecovering = saved.watchdogRecovering
    currentChildPid = saved.currentChildPid
    restartRequested = saved.restartRequested
    watchdogRestarts = saved.watchdogRestarts
  }
  let total = scenarios.length
  // ⑩ probeLiveness 必须剥掉 ?token=（否则每次探活都让 dsh 签发新的
  // device-credential 并整文件重写 .credentials.yaml → 100% CPU 自旋）。
  total += 1
  console.log('watchdog self-test: probe strips the launch token from the URL')
  {
    const { createServer } = await import('node:http')
    const seen = []
    const server = createServer((req, res) => {
      seen.push(req.url)
      res.writeHead(401, { 'content-type': 'text/plain' })
      res.end('no')
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const port = server.address().port
      const result = await probeLiveness(`http://127.0.0.1:${port}/?token=SELF-TEST-SECRET&lang=zh`)
      const problems = []
      if (!(result.ok && result.status === 401)) problems.push(`probe result ${JSON.stringify(result)}，期望 ok:true/status:401`)
      if (seen.length !== 1 || seen[0] !== '/') problems.push(`探活请求应剥掉 query（实际 ${JSON.stringify(seen)}）`)
      if (problems.length) {
        failed += 1
        for (const problem of problems) console.error(`  FAIL ${problem}`)
      } else {
        console.log('  PASS (status=401, url=/)')
      }
    } catch (err) {
      failed += 1
      console.error(`  FAIL ${err?.message ?? err}`)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  }
  return { failed, total }
}

/** Ask the supervisor to re-spawn dsh (kill the current child if any). */
// ── manager.log migration self-test (--self-test-log-redact) ───────────────
// Exercises the REAL startupLogPrelude / migrateManagerLogSecrets (no second
// implementation of the judgement). scripts/test-manager-log-redact.mjs calls
// this, then injects six mutations into a temporary copy (disable the migration,
// strip only the value leaving `token=`, drop the Bearer rule, drop the 8 MiB
// bound, normalize CRLF, move the migration after the first log line); each
// mutant must turn this self-test red.
function runLogRedactSelfTest() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-log-redact-'))
  const savedRuntimeDir = args.runtimeDir
  const secret = 'SYNTHETIC-MANAGER-LOG-SECRET-9f3c'
  const fixtureLines = [
    '2026-12-05T09:59:58.000Z preinstalled bundles: dsh-kanban, dsh-model-reasoning',
    `2026-12-05T09:59:59.000Z dsh web: http://127.0.0.1:58994/?token=${secret}`,
    '2026-12-05T10:00:00.000Z launching dsh web (runtime=C:\\Users\\alice\\AppData\\Roaming\\dsh)',
    `2026-12-05T10:00:01.000Z dsh web: http://127.0.0.1:58995/?token=${secret}&token=SECOND-${secret}&lang=zh`,
    `2026-12-05T10:00:02.000Z header: Authorization: Bearer ${secret}`,
    '2026-12-05T10:00:03.000Z 中文取证行：X-Token: keep-me 不是查询参数',
    '2026-12-05T10:00:04.000Z X-Token: keep-me (not a query parameter)',
  ]
  // CRLF/LF mixed + no trailing newline + invalid UTF-8 bytes: all must survive
  // verbatim (a utf8 decode/encode round-trip would rewrite the invalid tail).
  const invalidTail = Buffer.from([0x74, 0x61, 0x69, 0x6c, 0x3a, 0xff, 0xfe])
  const fixture = Buffer.concat([
    Buffer.from(fixtureLines.slice(0, 4).join('\r\n') + '\r\n', 'utf8'),
    Buffer.from(fixtureLines.slice(4).join('\n') + '\n', 'utf8'),
    invalidTail,
  ])
  const countText = (buf, text) => buf.toString('latin1').split(text).length - 1
  const expect = (condition, message) => { if (!condition) throw new Error(message) }
  const equal = (actual, expected, message) => {
    if (actual !== expected) throw new Error(`${message}（实际 ${actual}，期望 ${expected}）`)
  }
  const runtimeFor = (name) => {
    const dir = join(root, name)
    mkdirSync(dir, { recursive: true })
    return { dir, logPath: join(dir, 'manager.log') }
  }
  const usePreludeRuntime = (rt) => { args.runtimeDir = rt.dir; return rt }
  let total = 0
  let failed = 0
  const scenario = (name, fn) => {
    total += 1
    console.log(`log-redact self-test: ${name}`)
    try {
      args.runtimeDir = null
      fn()
      console.log('  PASS')
    } catch (err) {
      failed += 1
      console.error(`  FAIL ${err?.message ?? err}`)
    }
  }
  try {
    scenario('历史 token/Bearer 行被脱敏，其余字节逐字节保留', () => {
      const { dir, logPath } = runtimeFor('redact')
      writeFileSync(logPath, fixture)
      const migration = migrateManagerLogSecrets(dir)
      const migrated = readFileSync(logPath)
      const text = migrated.toString('latin1')
      equal(migration.changed, true, '迁移未执行：历史文件没有被重写（禁用迁移 ⇒ 本条必须红）')
      equal(migration.size, fixture.length, '迁移读取的字节数不等于迁移前的文件长度')
      equal(migration.redactions, 4, '应替换 4 处凭据')
      // Bearer 先判：去掉 Bearer 规则时 secret 仍会以 Bearer 值的形式留下，
      // 先判通用 secret 会把诊断引到错误的方向。
      expect(!text.includes(`Bearer ${secret}`), 'Bearer 凭据未被替换')
      expect(!text.includes(secret), '迁移后历史凭据仍在原文件（?token= 的值没被替换）')
      expect(!text.includes('token='), '迁移后仍有 token= 片段（只删值、留参数名 ⇒ 日志扫描仍当凭据）')
      expect(text.includes('?<redacted>'), '缺少 ?<redacted> 标记')
      expect(text.includes('&<redacted>'), '缺少 &<redacted> 标记')
      expect(text.includes('&lang=zh'), 'token 之后的其它查询参数被吞掉')
      equal(countText(migrated, '\r\n'), countText(fixture, '\r\n'), 'CRLF 数量变了（换行被归一化）')
      equal(countText(migrated, '\r'), countText(fixture, '\r'), 'CR 数量变了')
      equal(countText(migrated, '\n'), countText(fixture, '\n'), 'LF 数量变了')
      for (const line of fixtureLines.filter((l) => !l.includes(secret) && !l.includes('token='))) {
        // 按字节比：text 是 latin1 视图，中文行直接用字符串 includes 会因编码不同而假红。
        expect(migrated.includes(Buffer.from(line, 'utf8')), `非凭据行被改动或丢失：${line}`)
      }
      expect(migrated.subarray(migrated.length - invalidTail.length).equals(invalidTail), '文件尾部字节被改动（结尾无换行 / 非法 UTF-8 字节没保留）')
      expect(!existsSync(`${logPath}.redact.tmp`), '迁移留下了临时文件')
    })
    scenario('迁移在第一条新日志之前执行，且只追加不覆盖', () => {
      const rt = runtimeFor('prelude-order')
      const fixture2 = Buffer.concat([fixture, Buffer.from('\n')])
      writeFileSync(rt.logPath, fixture2)
      usePreludeRuntime(rt)
      const migration = startupLogPrelude()
      const final = readFileSync(rt.logPath)
      const text = final.toString('utf8')
      equal(migration.size, fixture2.length, `迁移读取的字节数 ${migration.size} != 迁移前的文件长度 ${fixture2.length}：有一条日志在迁移之前就写入了（顺序契约被破坏）`)
      const marker = 'dsh-desktop manager started'
      const lastHistoryLine = '2026-12-05T10:00:04.000Z X-Token: keep-me (not a query parameter)'
      expect(text.includes(lastHistoryLine), '历史尾部行丢失')
      expect(text.indexOf(marker) > text.indexOf(lastHistoryLine), `第一条新日志没有落在历史区之后：${JSON.stringify(text.slice(-160))}`)
      equal(countText(final, marker), 1, '新日志行数量不对')
      expect(text.includes('manager.log 历史脱敏：4 处凭据已替换为 ?<redacted>'), '迁移结果没有写进 manager.log（成功也必须可取证）')
      expect(text.indexOf('?<redacted>') < text.lastIndexOf(marker), '脱敏标记出现在新日志行之后（说明迁移晚于日志写入）')
      expect(!text.includes(secret), '历史凭据没有被清掉')
      equal(countText(final, '\r\n'), countText(fixture2, '\r\n'), '追加新日志时改动了历史区的换行')
      expect(final.length > fixture2.length, '迁移后没有追加新日志')
    })
    scenario('幂等：已脱敏的文件不再重写（mtime 不变）', () => {
      const { dir, logPath } = runtimeFor('idempotent')
      writeFileSync(logPath, fixture)
      migrateManagerLogSecrets(dir)
      const first = readFileSync(logPath)
      const stamp = new Date(1500000000000)
      utimesSync(logPath, stamp, stamp)
      const migration = migrateManagerLogSecrets(dir)
      equal(migration.changed, false, '第二次迁移仍然重写了文件（不幂等）')
      expect(readFileSync(logPath).equals(first), '第二次迁移改动了脱敏结果')
      const mtime = statSync(logPath).mtimeMs
      expect(Math.abs(mtime - stamp.getTime()) < 2, `文件被重写（mtime ${mtime} != ${stamp.getTime()}）—— 仅在变化时重写 不成立`)
    })
    scenario('超过 8MiB 的文件不改写且显式上报（不截断证据）', () => {
      const rt = runtimeFor('oversized')
      const big = Buffer.alloc(MANAGER_LOG_REDACT_LIMIT_BYTES + 1, 0x40)
      const tailLine = Buffer.from(`\ndsh web: http://127.0.0.1:1/?token=${secret}\n`, 'utf8')
      tailLine.copy(big, big.length - tailLine.length)
      writeFileSync(rt.logPath, big)
      usePreludeRuntime(rt)
      const migration = startupLogPrelude()
      // 8MiB > 2MiB 轮转阈值 ⇒ 第一条日志落盘时该文件已被轮转换成 `.1`（只改名，不改字节）。
      // 判据仍是“逐字节保留”：旧内容的完整副本要么在当前文件头部、要么在 `.1`。
      const backup = rt.logPath + '.1'
      const preserved = existsSync(backup) ? readFileSync(backup) : null
      const final = readFileSync(rt.logPath)
      equal(migration.changed, false, '超过 8MiB 的文件不得被读取/重写（无需重写却报告 changed）')
      equal(migration.skipped, 'oversized', '超限必须显式标记 skipped=oversized')
      equal(migration.size, big.length, '上报的字节数不等于文件大小')
      expect(
        preserved ? preserved.equals(big) : final.subarray(0, big.length).equals(big),
        '超限文件的字节被改动（截断/部分改写 = 证据丢失；轮转只能改名，不能改字节）',
      )
      expect(preserved ? preserved.length === big.length : final.length >= big.length, '超限文件的长度变了')
      const appended = (preserved ? final : final.subarray(big.length)).toString('utf8')
      expect(appended.includes('历史脱敏跳过'), `超限必须在 manager.log 里显式上报，实际追加：${JSON.stringify(appended)}`)
      expect(appended.includes(String(big.length)), '上报必须带上文件大小')
    })
    scenario('恰好 8MiB 的文件仍然脱敏（上限含等号）', () => {
      const { dir, logPath } = runtimeFor('boundary')
      const boundary = Buffer.alloc(MANAGER_LOG_REDACT_LIMIT_BYTES, 0x40)
      const tailLine = Buffer.from(`?token=${secret}`, 'utf8')
      tailLine.copy(boundary, boundary.length - tailLine.length)
      writeFileSync(logPath, boundary)
      const migration = migrateManagerLogSecrets(dir)
      const text = readFileSync(logPath).toString('latin1')
      equal(migration.changed, true, '恰好 8MiB 的文件没有被处理（边界写错成 >=）')
      expect(!text.includes(secret), '边界文件的凭据没被替换')
      expect(text.endsWith('?<redacted>'), '边界文件的尾部标记不对')
      equal(readFileSync(logPath).length, boundary.length - tailLine.length + '?<redacted>'.length, '边界文件大小不对')
    })
    scenario('原子写失败时显式上报且原文件不被破坏', () => {
      const rt = runtimeFor('write-failure')
      writeFileSync(rt.logPath, fixture)
      mkdirSync(`${rt.logPath}.redact.tmp`)
      usePreludeRuntime(rt)
      const migration = startupLogPrelude()
      const final = readFileSync(rt.logPath)
      equal(migration.changed, false, '写失败却报告 changed=true')
      expect(typeof migration.error === 'string' && migration.error.length > 0, '写失败必须给出 error（不能静默）')
      expect(final.subarray(0, fixture.length).equals(fixture), '写失败时原文件被破坏（既没脱敏又丢了内容）')
      expect(final.subarray(fixture.length).toString('utf8').includes('历史脱敏失败'), '写失败必须在 manager.log 里显式上报')
    })
    scenario('缺失/空文件/非普通文件都显式处理', () => {
      const missing = migrateManagerLogSecrets(runtimeFor('missing').dir)
      equal(missing.present, false, '缺失的 manager.log 应显式 present=false')
      equal(missing.changed, false, '缺失的 manager.log 不应报告重写')
      const empty = runtimeFor('empty')
      writeFileSync(empty.logPath, '')
      const emptyResult = migrateManagerLogSecrets(empty.dir)
      equal(emptyResult.present, true, '空文件应 present=true')
      equal(emptyResult.changed, false, '空文件不应重写')
      const dirAsLog = runtimeFor('dir-as-log')
      mkdirSync(dirAsLog.logPath)
      const notFile = migrateManagerLogSecrets(dirAsLog.dir)
      equal(notFile.skipped, 'not-a-regular-file', 'manager.log 是目录时必须显式 skipped=not-a-regular-file')
      equal(notFile.changed, false, 'manager.log 是目录时不得重写')
    })
  } finally {
    args.runtimeDir = savedRuntimeDir
    try {
      rmSync(root, { recursive: true, force: true })
    } catch { /* fail-open-ok: 自检临时目录清理失败不影响已独立完成的逐场景论断 */ }
  }
  if (failed) console.error(`log-redact self-test: ${failed}/${total} 场景失败`)
  return { failed, total }
}

// ── manager.log rotation self-test (--self-test-log-rotation) ───────────────
// Exercises the REAL log() → appendWithRotation wiring (no second implementation of
// the judgement). scripts/test-log-rotation.mjs calls this, then injects mutations
// into a temporary copy (disable rotation / ignore the size bound / drop the backup
// shift / drop fail-open); every mutant must turn this self-test red.
function runLogRotationSelfTest() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-log-rotation-'))
  const savedRuntimeDir = args.runtimeDir
  // 一行 ~256KiB：8 行必然跨过 2MiB，轮转会真的发生，但自检本身只有几十毫秒。
  const PAYLOAD_BYTES = 256 * 1024
  const expect = (condition, message) => { if (!condition) throw new Error(message) }
  const equal = (actual, expected, message) => {
    if (actual !== expected) throw new Error(`${message}（实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}）`)
  }
  const runtimeFor = (name) => {
    const dir = join(root, name)
    mkdirSync(dir, { recursive: true })
    return { dir, logPath: join(dir, 'manager.log') }
  }
  let total = 0
  let failed = 0
  const scenario = (name, fn) => {
    total += 1
    console.log(`log-rotation self-test: ${name}`)
    try {
      args.runtimeDir = null
      fn()
      console.log('  PASS')
    } catch (err) {
      failed += 1
      console.error(`  FAIL ${err?.message ?? err}`)
    }
  }
  try {
    scenario('预存文件超过 2MiB：写第一条新日志之前轮转成 .1，当前文件从空开始', () => {
      const rt = runtimeFor('rotate-existing')
      writeFileSync(rt.logPath, Buffer.alloc(MANAGER_LOG_MAX_BYTES + 1024, 0x40))
      args.runtimeDir = rt.dir
      log('first-after-rotation')
      expect(existsSync(rt.logPath + '.1'), '超过 2MiB 的 manager.log 没有轮转出 .1（禁用轮转 ⇒ 本条必须红）')
      equal(statSync(rt.logPath + '.1').size, MANAGER_LOG_MAX_BYTES + 1024, '备份不是轮转前的完整文件（证据丢失）')
      expect(statSync(rt.logPath).size < 64 * 1024, `当前文件没有从空开始（实际 ${statSync(rt.logPath).size} 字节）`)
      expect(readFileSync(rt.logPath, 'utf8').includes('first-after-rotation'), '新日志没有落在当前文件')
    })
    scenario('跨过阈值自动轮转：当前文件不超过 2MiB，最新一行在当前文件里', () => {
      const rt = runtimeFor('bound')
      args.runtimeDir = rt.dir
      for (let i = 0; i < 8; i += 1) log(`gen1-${i} ${'x'.repeat(PAYLOAD_BYTES)}`)
      const current = statSync(rt.logPath).size
      expect(current <= MANAGER_LOG_MAX_BYTES, `当前文件 ${current} 字节超过 2MiB（忽略上限 ⇒ 本条必须红）`)
      expect(existsSync(rt.logPath + '.1'), '没有产生 .1 备份')
      expect(readFileSync(rt.logPath, 'utf8').includes('gen1-7'), '最新一行不在当前文件（先追加后轮转 ⇒ 顺序契约被破坏）')
      expect(readFileSync(rt.logPath + '.1', 'utf8').includes('gen1-0'), '第一代内容不在 .1（备份内容错了）')
      const backups = readdirSync(rt.dir).filter((n) => /^manager\.log\.\d+$/.test(n))
      equal(backups.length, 1, `备份份数不是 1（实际 ${backups.join(',')}）`)
    })
    scenario('只保留当前 + .1：第二次轮转丢弃更老的一代', () => {
      const rt = runtimeFor('generations')
      args.runtimeDir = rt.dir
      for (let i = 0; i < 16; i += 1) log(`gen${i} ${'x'.repeat(PAYLOAD_BYTES)}`)
      expect(!existsSync(rt.logPath + '.2'), '留下了 .2 备份（备份份数没有收敛到 1）')
      const backup = readFileSync(rt.logPath + '.1', 'utf8')
      expect(backup.includes('gen8'), '第二轮的 .1 不是上一代内容（备份后移缺失 ⇒ 本条必须红）')
      expect(!backup.includes('gen0 '), '最老的一代仍留在 .1（没有被替换）')
      expect(readFileSync(rt.logPath, 'utf8').includes('gen15'), '最新内容不在当前文件')
    })
    scenario('恰好填满不轮转、多一个字节才轮转（边界含等号）', () => {
      const rt = runtimeFor('boundary')
      const first = appendWithRotation(rt.logPath, 'a'.repeat(64), { maxBytes: 64 })
      equal(first.rotated, false, '正好等于上限时就轮转了（边界写错成 >=）')
      equal(statSync(rt.logPath).size, 64, '第一次写入的大小不对')
      const second = appendWithRotation(rt.logPath, 'b', { maxBytes: 64 })
      equal(second.rotated, true, '越过上限没有轮转')
      equal(readFileSync(rt.logPath, 'utf8'), 'b', '轮转后的当前文件内容不对')
      equal(readFileSync(rt.logPath + '.1', 'utf8'), 'a'.repeat(64), '轮转前的文件没有完整进 .1')
    })
    scenario('轮转失败不阻断写入（fail-open：日志写入优先）', () => {
      const rt = runtimeFor('fail-open')
      writeFileSync(rt.logPath, 'y'.repeat(128))
      mkdirSync(rt.logPath + '.1') // 备份目标被目录占住 ⇒ 删除/改名失败
      const line = 'AFTER-FAILURE\n'
      const outcome = appendWithRotation(rt.logPath, line, { maxBytes: 64 })
      equal(outcome.rotated, false, '轮转失败却报告 rotated=true（假成功）')
      expect(typeof outcome.error === 'string' && outcome.error.length > 0, '轮转失败必须给出 error（不能静默）')
      equal(statSync(rt.logPath).size, 128 + line.length, '轮转失败后这一行没有被写入（fail-open 被破坏）')
      expect(readFileSync(rt.logPath, 'utf8').endsWith('AFTER-FAILURE\n'), '轮转失败后写入的内容不对')
    })
    scenario('禁用轮转 ⇒ 同一断言形态必然越界（负向对照）', () => {
      const rt = runtimeFor('negative-control')
      for (let i = 0; i < 3; i += 1) {
        const outcome = appendWithRotation(rt.logPath, 'z'.repeat(64), { maxBytes: Infinity })
        equal(outcome.rotated, false, 'Infinity 上限（显式禁用）不应轮转')
      }
      const size = statSync(rt.logPath).size
      // 第 2 个场景的判据是 `current <= maxBytes`；这里证明它在轮转被禁用时必然为假：
      // 谁把轮转从 log() 里摘掉/关掉，第 2 条的 expect 就会抛错 ⇒ 自检变红。
      expect(size > 64, `负向对照失效：禁用轮转后文件仍被限制在 ${size} 字节`)
    })
  } finally {
    args.runtimeDir = savedRuntimeDir
    try {
      rmSync(root, { recursive: true, force: true })
    } catch { /* fail-open-ok: 自检临时目录清理失败不影响已经独立完成的逐场景论断 */ }
  }
  if (failed) console.error(`log-rotation self-test: ${failed}/${total} 场景失败`)
  return { failed, total }
}

function requestRestart() {
  restartRequested = true
  // A restart APPLIES whatever op asked for it, so the "restart to apply"
  // hint must not survive it. Clear the op-status and tell the shell, or the
  // console would re-show "✓ 完成 — 重启后生效" on the freshly loaded page.
  // Use null (not {op:null,done:false}): the busy guard `activeOp && !done`
  // must not mistake a cleared state for an op in progress.
  activeOp = null
  emit({ t: 'op-status', op: null, done: false })
  if (currentChild) killTree(currentChild.pid)
}

/** Register a task the supervisor must await before re-spawning (e.g. update install). */
function setPendingTask(task) {
  pendingTask = task
}

async function launchDsh(runtimeDir, patchPath, cwd) {
  const entry = dshEntry(runtimeDir)
  if (!existsSync(entry)) throw new Error(`${PACKAGE} not installed at ${entry}`)
  // 注入插件的地板守卫：每次拉起都重算（dsh 可能在 manager 生命周期里被升降级），
  // 命中时返回受控 overlay 副本；见 materializePatchOverlay 的长注释。
  try {
    patchPath = materializePatchOverlay(runtimeDir, patchPath)
  } catch (err) {
    // fail-open：守卫自己出错也绝不能挡住 dsh 启动（"起不来"比"白屏风险"更糟），
    // 但要留一条能定位的日志。守卫内部的读写失败在函数里已各自兜住。
    log(`plugin-floor: 注入插件的地板守卫异常（${err.message}）— 按原 overlay 启动`)
  }
  // dsh CLI regression（0.1.2-rc.1 起）：--patch 参数如果含空格（安装目录
  // "DSH Smoothly Desktop"），overlay 以空白切分导致路径截断、启动失败
  // （0.1.1-rc.2 正常）。兼容处理：把 patch 复制到无空格路径
  // <runtime>/dsh-desktop.patch.yml 再传参——新旧版本均适用，幂等。
  const SPACE_FREE_PATCH = 'dsh-desktop.patch.yml'
  let patchArg = patchPath
  if (/[\s]/.test(patchPath)) {
    const mirror = join(runtimeDir, SPACE_FREE_PATCH)
    try {
      cpSync(patchPath, mirror, { force: true })
      patchArg = mirror
      log(`patch overlay 路径含空格（dsh ${installedVersion(runtimeDir) ?? '?'} CLI 截断 regression）→ 改用无空格镜像 ${mirror}`)
    } catch (err) {
      log(`patch 无空格镜像失败（fallback 原路径）: ${err.message}`)
    }
  }
  // Desktop-owned DSH_HOME (default <runtime>/dsh-home): keeps data
  // self-contained and — crucially — makes the profile's module resolver walk
  // up to <runtime>/node_modules so the injected plugin package resolves.
  // Ambient $DSH_HOME is deliberately NOT inherited, so the desktop app never
  // writes into the browser version's ~/.dsh. Pass --home to override.
  // `--no-open`: dsh web would otherwise open the system default browser;
  // the shell has its own webview that navigates to the reported URL.
  const dshHome = args.home ?? join(runtimeDir, 'dsh-home')
  // `--patch` must come BEFORE any web-app flag: dsh's launcher consumes its
  // own options until the first token it does not recognize, then passes
  // everything after it to the booted app verbatim. `--no-open` is a web-app
  // flag, so it must trail `--patch` or the patch overlay would be handed to
  // the web app ("unknown option '--patch'").
  // dsh web 子进程的 NODE_OPTIONS（唯一注入点；manager 自身保持干净）：
  //  - --max-http-header-size=65536：Node 默认 16384B 且**请求行也计入**，
  //    而 dsh 的鉴权 cookie 名绑定端口、壳每轮新端口 → Cookie 头单调增长；
  //    页面上唯一 >1KB 的 URL（客户端插件批 bundle ≈2.85KB）会第一个被
  //    `431 Request Header Fields Too Large` 打掉 → 全部客户端插件
  //    import failed →「Failed to load plugins」。壳侧已在导航前清理陈旧
  //    cookie（src-tauri/src/lib.rs prune_stale_auth_cookies），此处把硬悬崖
  //    抬到 64KB 作纵深防御。顺序语义：追加在用户值之后（Node 取最后一个
  //    同名 flag），最终值写入 manager.log 便于取证与回滚。
  //  - --report-*：崩溃现场（OOM/fatal/uncaught）落到 <runtime>/reports。
  const childNodeOptions = [
    process.env.NODE_OPTIONS ?? '',
    '--max-http-header-size=65536',
    `--report-on-fatalerror --report-uncaught-exception --report-compact --report-dir=${join(runtimeDir, 'reports').replaceAll('\\', '/')}`,
  ].filter(Boolean).join(' ')
  log(`dsh web NODE_OPTIONS: ${childNodeOptions}`)
  const child = spawn(process.execPath, [entry, 'web', '--patch', patchArg, '--no-open', '--host', '127.0.0.1', '--port', '0'], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    // Node crash reports (OOM / fatal / uncaught exception) land in
    // <runtime>/reports so a hard death of dsh web is diagnosable even without
    // WER. Only the dsh web child gets NODE_OPTIONS; the manager itself stays
    // clean.
    env: {
      ...process.env,
      DSH_HOME: dshHome,
      NODE_OPTIONS: childNodeOptions,
      // dsh 0.1.6 起插件管理在 dsh 内部（Web 侧边栏 Plugins 页），它按 PATH 找
      // pnpm（launcher facts 的 packageManager 只能由进程内调用方注入，CLI 路径
      // 拿不到）→ 必须挂上壳内置的 pnpm shim，否则插件页装不了插件。
      PATH: `${pnpmShimDir(runtimeDir)}${delimiter()}${process.env.PATH ?? ''}`,
    },
    windowsHide: true,
  })
  mkdirSync(join(runtimeDir, 'reports'), { recursive: true })
  child.stdout.on('data', (buf) => {
    for (const line of String(buf).split(/\r?\n/)) {
      if (!line) continue
      const m = line.match(URL_RE)
      if (m) {
        emit({ t: 'url', url: m[1] })
        // 记录最新 URL，供 report-url 重发（壳首启丢事件时主动索要）。
        currentUrl = m[1]
        // Watchdog: re-arm on every announced URL (a new URL = a respawn).
        watchdogUrl = m[1]
        watchdogMisses = 0
        watchdogArmed = true
        watchdogArmedAt = Date.now()
        watchdogStart()
      }
      log(line)
    }
  })
  child.stderr.on('data', (buf) => {
    for (const line of String(buf).split(/\r?\n/)) if (line) log(line)
  })
  currentChild = child
  currentChildPid = child.pid
  const code = await new Promise((resolvePromise) => child.on('exit', (c, s) => resolvePromise(c ?? (s === 'SIGKILL' ? 137 : 1))))
  if (currentChild === child) currentChild = undefined
  // Child gone: disarm the watchdog until a fresh URL is announced.
  watchdogUrl = null
  watchdogArmed = false
  watchdogMisses = 0
  currentChildPid = null
  return { code, pid: child.pid }
}

/**
 * Supervisor loop: keep dsh alive across requested restarts. After a child
 * exit, an awaited pending task (update install) runs first, then a requested
 * restart re-spawns; otherwise the loop returns the exit code.
 */
async function supervise(runtimeDir, patchPath, cwd) {
  while (true) {
    restartRequested = false
    let code
    try {
      ({ code } = await launchDsh(runtimeDir, patchPath, cwd))
    } catch (err) {
      log(`launch failed: ${err.message}`)
      return 1
    }
    if (pendingTask) {
      await pendingTask
      pendingTask = null
    }
    if (restartRequested) {
      log('restarting dsh (requested)')
      continue
    }
    log(`dsh exited with code ${code}`)
    return code
  }
}

// ── command channel (Rust shell → manager) ──────────────────────────────────
async function updateDshAndRestart(version) {
  log(`update requested by user${version ? ` -> ${version}` : ''}`)
  // Stop dsh first: a live dsh locks native modules npm must replace.
  requestRestart()
  const task = (async () => {
    try {
      const updated = await installDshUpdate({ version })
      if (updated) {
        // `npm install @deepseek-ai/dsh --prefix <runtime>` reifies the runtime
        // tree and prunes the copied-only packages (@dsh-desktop/* plugins and
        // preinstalled bundles) not listed in runtime/package.json — restore
        // them before dsh restarts so the injected plugins still load.
        ensurePlugin(args.runtimeDir, args.resourceDir)
        ensurePreinstalled(args.runtimeDir, args.resourceDir)
        shellManifest = readShellManifest(args.runtimeDir)
        log('dsh updated — restarting service')
      }
    } catch (err) {
      log(`update failed: ${err.message}`)
      // 如实回报 UI：op-status error 让「检查更新」弹窗显示失败原因，
      // 而不是让用户看着 update-status 的"可升级"误以为成功。
      emitOpStatus({ op: 'update-dsh', done: true, ok: false, error: err.message })
      emitUpdateStatus(false)
    }
  })()
  setPendingTask(task)
  await task
}

function handleCommand(cmd) {
  switch (cmd?.cmd) {
    case 'check-update': void checkDshUpdate({ frozen: shellManifest.devMode === true }); break
    case 'check-shell-update': void checkShellUpdate(); break
    case 'update-dsh': void updateDshAndRestart(cmd?.version); break
    case 'restart-dsh': log('restart-dsh requested'); requestRestart(); break
    case 'report-url':
      // 壳启动早期可能丢首个 URL 事件（stdout reader 未就绪）→ 黑屏。
      // 壳主动索要：重发当前 dsh web 地址（带 token），让导航兜底能工作。
      if (currentUrl) { emit({ t: 'url', url: currentUrl }); log('report-url: re-emitted current url') }
      else { log('report-url: no current url yet') }
      break
    case 'dump-done':
      // 壳已抓完挂起现场（或该 URL 早已抓过）：立刻允许 watchdog 重启 dsh。
      dumpDoneAt = Date.now()
      if (dumpDoneResolve) { const resolve = dumpDoneResolve; dumpDoneResolve = null; resolve(true) }
      break
    default: log(`unknown manager command: ${cmd?.cmd}`)
  }
}

function setupCommandChannel() {
  // Manual console runs have a TTY: keep the command channel off so typing
  // does not become commands. The real shell pipes stdin (JSON lines).
  if (process.stdin.isTTY) return
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    for (const line of String(chunk).split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let cmd = null
      try { cmd = JSON.parse(trimmed) } catch { log(`bad manager command: ${trimmed}`); continue }
      handleCommand(cmd)
    }
  })
  process.stdin.on('error', () => { /* stdin closed by the shell; ignore */ })
}

// ── user-installed plugins (P5, 方案 X: bundled pnpm + `dsh plugin` CLI) ────
// The upstream CLI already does the whole job: init the web profile, run
// pnpm add/remove/update in it, and reconcile dsh.profile.bundles against the
// installed state. The shell only has to (a) provide pnpm (bundled into the
// runtime dir on first use, exposed via a shim on PATH) and (b) stream the
// CLI's output back as log lines + op-status events.

/** Bundled pnpm's entry script (node_modules/pnpm/bin/pnpm.cjs). */
function pnpmEntry(runtimeDir) {
  return join(runtimeDir, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs')
}

/** Directory holding the platform pnpm shim (prepended to PATH). */
function pnpmShimDir(runtimeDir) {
  return join(runtimeDir, 'bin')
}

/** Install pnpm into the runtime dir (lazy: only on first plugin operation). */
async function ensurePnpm(runtimeDir) {
  if (existsSync(pnpmEntry(runtimeDir))) {
    // Pre-seeded pnpm (or a prior install): still make sure the shim exists.
    writePnpmShim(runtimeDir)
    return
  }
  log('installing bundled pnpm (plugin management)…')
  // CRITICAL: never `npm install --prefix <runtime>` — npm reifies the whole
  // runtime tree and PRUNES packages not listed in runtime/package.json
  // dependencies, deleting the copied-only plugins (@dsh-desktop/*) and
  // preinstalled bundles. Install into a temp prefix and copy the package in.
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-pnpm-'))
  const fallback = REGISTRY === 'https://registry.npmjs.org/'
    ? 'https://registry.npmmirror.com'
    : 'https://registry.npmjs.org/'
  let lastErr = null
  /** One npm attempt that installs the pinned pnpm into the runtime. */
  const installPnpm = async (reg) => {
    // 固定 pnpm 版本（11.24.0 在 node 24 全链路验证过；pnpm 12.x 在 node 24.18 上 cjs loader
    // 启动崩溃——2026-09-06 smoke 踩到，且不固定会让用户机器升级/装插件时被上游新版本带崩）。
    await npm(['install', 'pnpm@11.24.0', '--prefix', tmp, '--no-audit', '--no-fund', '--no-progress', '--loglevel=http', '--registry', reg], { stream: true, timeoutMs: 600_000 })
    const src = join(tmp, 'node_modules', 'pnpm')
    if (!existsSync(src)) throw new Error('npm 未产出 pnpm')
    const dest = join(runtimeDir, 'node_modules', 'pnpm')
    rmSync(dest, { recursive: true, force: true })
    mkdirSync(dirname(dest), { recursive: true })
    cpSync(src, dest, { recursive: true })
    log('pnpm installed')
    writePnpmShim(runtimeDir)
  }
  try {
    try {
      await installPnpm(REGISTRY)
    } catch (err) {
      lastErr = err
      const kind = classifyInstallError(errorText(err))
      log(`pnpm install failed (${REGISTRY}, 分类=${kind}): ${err.message}`)
      if (kind === 'local') {
        log('[install] pnpm 安装本地资源类失败 ⇒ 2s 后重试同一 registry')
        await new Promise((resolveSleep) => setTimeout(resolveSleep, 2000))
        try {
          await installPnpm(REGISTRY)
          lastErr = null
        } catch (err2) {
          lastErr = err2
          log(`pnpm install retry failed (${REGISTRY}): ${err2.message}`)
        }
      } else {
        try {
          await installPnpm(fallback)
          lastErr = null
        } catch (err2) {
          lastErr = err2
          log(`pnpm install failed (${fallback}): ${err2.message}`)
        }
      }
    }
    if (lastErr !== null) {
      throw new Error(`pnpm 安装失败：${lastErr?.message ?? 'unknown'}`)
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

/** Create `pnpm` / `pnpm.cmd` shims that run the bundled pnpm under our Node. */
function writePnpmShim(runtimeDir) {
  const binDir = pnpmShimDir(runtimeDir)
  mkdirSync(binDir, { recursive: true })
  const node = process.execPath
  const entry = pnpmEntry(runtimeDir)
  const sh = `#!/bin/sh\nexec "${node}" "${entry}" "$@"\n`
  const exe = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
  const path = join(binDir, exe)
  if (existsSync(path)) return
  if (process.platform === 'win32') {
    writeFileSync(join(binDir, 'pnpm.cmd'), `@echo off\r\n"${node}" "${entry}" %*\r\n`)
    writeFileSync(join(binDir, 'pnpm'), sh)
  } else {
    writeFileSync(join(binDir, 'pnpm'), sh)
    chmodSync(join(binDir, 'pnpm'), 0o755)
  }
  log(`pnpm shim ready at ${join(binDir, exe)}`)
}

// Active manager op, mirrored to the shell via {t:'op-status'} (the shell's
// check-update dialog renders progress and the failure reason).
let activeOp = null

function emitOpStatus(status) {
  activeOp = status
  emit({ t: 'op-status', ...status })
}

function delimiter() {
  return process.platform === 'win32' ? ';' : ':'
}

// ── main ───────────────────────────────────────────────────────────────────
async function main() {
  const startupT0 = Date.now()
  let startupLast = startupT0
  /** 启动阶段计时（P2-1，2026-12-13）：每段一行，供启动慢归因；不改行为。 */
  function startupPhase(name) {
    const now = Date.now()
    log(`startup phase=${name} ms=${now - startupLast}`)
    startupLast = now
  }
  ensureRuntimeDir(args.runtimeDir)
  // 顺序契约：先迁移历史 manager.log（旧版本原样落盘的 ?token=），再写第一条
  // 日志；整段早于 supervise()/spawn。见 --self-test-log-redact。
  startupLogPrelude()
  shellManifest = readShellManifest(args.runtimeDir)
  startupPhase('runtime')
  // The built-in forward proxy must be up BEFORE the first npm/dsh child:
  // the fresh install/update and every later request ride the choke point.
  try {
    await startForwardProxy()
  } catch (err) {
    log(`forward proxy start failed (continuing without it): ${err.message}`)
  }
  startupPhase('proxy')
  // Auto-install dsh when missing OR broken (fresh install, the runtime copy
  // was removed, or a killed install left package.json without lib/bin.js) —
  // without this the launcher hangs on "dsh 服务已退出" forever.
  if (!dshInstalled(args.runtimeDir)) {
    try {
      log('dsh missing or broken — installing automatically')
      await installDshUpdate()
    } catch (err) {
      log(`auto-install dsh failed: ${err.message}`)
    }
  }
  startupPhase('install')
  // 0.3.4 migration: 0.3.3 的 pnpm isolated 布局会让预装插件/host bundle 解析
  // dsh 内部包失败（黑屏）。检测到该布局就删掉 node_modules 并全新安装为
  // hoisted（warm store 下 ~6s；原地 re-link 反而慢且可能留半转换状态）。
  if (dshInstalled(args.runtimeDir) && isIsolatedPnpmLayout(args.runtimeDir)) {
    try {
      log('检测到 pnpm isolated 布局（0.3.3）— 重建为 hoisted 布局以修复插件加载')
      rmSync(join(args.runtimeDir, 'node_modules'), { recursive: true, force: true })
      await installDshUpdate()
    } catch (err) {
      log(`isolated→hoisted 布局迁移失败：${err.message}`)
    }
  }
  startupPhase('layout')
  // 兼容闸门：壳依赖 dsh 0.1.6-alpha.2 起的自带插件管理（壳内自建管理已移除）。
  // 已装版本低于地板时先升到地板（npm latest 仍是 0.1.5-rc.2，全新安装/老用户
  // 都可能落在没有插件管理的版本上）。失败不阻塞启动——用户仍可用壳菜单的
  // 「停用全部第三方插件…」自救。devMode（dsh.json）是"别动我的 dsh"的显式
  // 开关，与更新检查同语义：冻结时只告警，不擅自升级。
  if (dshInstalled(args.runtimeDir)) {
    const gateCurrent = installedVersion(args.runtimeDir)
    if (gateCurrent !== null && versionGt(MIN_DSH_VERSION, gateCurrent)) {
      if (shellManifest.devMode === true) {
        log(`dsh ${gateCurrent} 低于最低要求 ${MIN_DSH_VERSION}，但 devMode 冻结了 dsh 升级 — 保持原样（插件管理不可用）`)
      } else {
        log(`dsh ${gateCurrent} 低于最低要求 ${MIN_DSH_VERSION}（该版本没有插件管理）— 升级到地板版本`)
        try {
          await installDshUpdate({ version: MIN_DSH_VERSION })
        } catch (err) {
          log(`兼容闸门升级失败（继续启动，插件管理不可用）: ${err.message}`)
        }
      }
    }
  }

  startupPhase('floor')
  // 残留嵌套包修复：上一版升级可能留下旧版内部包（pnpm hoisted 不清理嵌套目录），
  // 而 Node 解析时嵌套副本优先 → dsh 启动即 ERR_PACKAGE_PATH_NOT_EXPORTED（黑屏）。
  // 已经在装上的用户不该等到下次升级才被修好，所以启动时也检查一次；修复只是删掉
  // 那些副本目录（不重建树、不需要联网），devMode 冻结时同样不动。
  if (dshInstalled(args.runtimeDir) && shellManifest.devMode !== true) {
    const removedStale = removeStaleNestedDshPackages(args.runtimeDir)
    if (removedStale.length > 0) {
      log(`清理了 ${removedStale.length} 个残留嵌套包（如 ${removedStale[0]}）— 避免 dsh 解析到旧版内部包`)
    }
  }

  startupPhase('stale-scan')
  // Launch dsh FIRST; the update check runs in the background (it must never
  // delay the UI — a slow registry lookup used to block dsh startup for
  // seconds behind a dark/white launcher). It reports via update-status events.
  void checkDshUpdate({ frozen: shellManifest.devMode === true }).catch(() => {})
  startupPhase('update-kickoff')
  ensurePlugin(args.runtimeDir, args.resourceDir)
  startupPhase('client-plugins')
  // Recover a plugin backup left by a killed install (user retried mid-install,
  // or the app was closed): restore the protected plugins before they are
  // re-ensured, so user-updated versions are not lost.
  const leftoverBackup = join(args.runtimeDir, '.plugin-backup')
  const prevLeftoverBackup = join(args.runtimeDir, '.plugin-backup.prev')
  // 取舍（2026-10-07 审计）：主备份存在 ⇒ **只用它**（它是本次安装的现场、比 .prev 新，避免"把用户更新过的
  // 插件版本回退"这一反向风险）；仅当主备份不存在而 .prev 存在（安装死在"挪走旧备份"与"建立新备份"之间）
  // 才用 .prev 兜底 —— 那种情形下它是唯一的拷贝。
  const recoverFrom = existsSync(leftoverBackup)
    ? [leftoverBackup]
    : (existsSync(prevLeftoverBackup) ? [prevLeftoverBackup] : [])
  if (recoverFrom.length) {
    try {
      const nodeModules = join(args.runtimeDir, 'node_modules')
      for (const dir of recoverFrom) {
        for (const entry of readdirSync(dir)) {
          const to = join(nodeModules, entry)
          rmSync(to, { recursive: true, force: true })
          cpSync(join(dir, entry), to, { recursive: true, force: true })
        }
        rmSync(dir, { recursive: true, force: true })
      }
      log('restored interrupted-install plugin backup')
    } catch (err) {
      log(`plugin backup recovery failed: ${err.message}`)
    }
  }
  startupPhase('backup-recovery')
  ensurePreinstalled(args.runtimeDir, args.resourceDir)
  startupPhase('preinstalled')
  shellManifest = readShellManifest(args.runtimeDir)
  startupPhase('manifest')

  const cwd = args.cwd && existsSync(args.cwd) ? args.cwd : process.env.HOME ?? process.cwd()
  log(`startup phase=total ms=${Date.now() - startupT0}`)
  log(`launching dsh web (runtime=${args.runtimeDir})`)
  setupCommandChannel()

  const shutdown = () => {
    clearTimeout(persistHostsTimer)
    clearInterval(providersTimer)
    try { forwardProxy?.close() } catch { /* already closed */ }
    if (currentChild) killTree(currentChild.pid)
    process.exit(0)
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)

  try {
    const code = await supervise(args.runtimeDir, args.patch, cwd)
    // Explicit exit: the open stdin pipe would otherwise keep the process
    // alive after dsh has gone, and the shell needs the stdout EOF (server-down).
    process.exit(code === 0 ? 0 : 2)
  } catch (err) {
    log(`fatal: ${err.message}`)
    process.exit(1)
  }
}

if (process.argv.includes('--self-test-watchdog')) {
  runWatchdogSelfTest()
    .then(({ failed, total }) => {
      if (failed) {
        console.error(`watchdog self-test: ${total - failed}/${total} passed, ${failed} FAILED`)
        process.exit(1)
      }
      console.log(`watchdog self-test: ${total}/${total} passed`)
      process.exit(0)
    })
    .catch((err) => {
      console.error(`watchdog self-test crashed: ${err?.stack ?? err}`)
      process.exit(1)
    })
} else if (process.argv.includes('--self-test-log-redact')) {
  try {
    const { failed, total } = runLogRedactSelfTest()
    if (failed) {
      console.error(`log-redact self-test: ${total - failed}/${total} 场景通过，${failed} FAILED`)
      process.exit(1)
    }
    console.log(`log-redact self-test: ${total}/${total} passed`)
    process.exit(0)
  } catch (err) {
    console.error(`log-redact self-test crashed: ${err?.stack ?? err}`)
    process.exit(1)
  }
} else if (process.argv.includes('--self-test-log-rotation')) {
  try {
    const { failed, total } = runLogRotationSelfTest()
    if (failed) {
      console.error(`log-rotation self-test: ${total - failed}/${total} 场景通过，${failed} FAILED`)
      process.exit(1)
    }
    console.log(`log-rotation self-test: ${total}/${total} passed`)
    process.exit(0)
  } catch (err) {
    console.error(`log-rotation self-test crashed: ${err?.stack ?? err}`)
    process.exit(1)
  }
} else {
  main().catch((err) => {
    log(`fatal: ${err.message}`)
    process.exit(1)
  })
}
