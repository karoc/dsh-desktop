#!/usr/bin/env node
// 门禁可信度对照（2026-10-08 起，npm test 链上第 34 套）：**注入真实缺陷 ⇒ 对应套件必须变红；还原 ⇒ 必须变绿**。
//
// 为什么需要：覆盖率只说明"跑过多少行"，不说明"断言是否真的会失败"。恒真的门禁比没有门禁更糟（给出虚假安心）。
// 每个对照都刻意选择**改语义**而不是"改某个精确字符串"，避免夹具与被测文本耦合：
//   ① 篡改资源副本        ⇒ test-copy-consistency 必须红（它存在的意义就是两份一致）
//   ② 篡改 package.json 版本 ⇒ test-manifest-consistency 必须红（四版本一致是它的核心断言）
//   ③ 在 manager 注入一个空 catch ⇒ test-silent-failures 必须红（这正是该门禁声称能抓的缺陷）
//   ④ 让 tree-guard 忽略未提交改动 ⇒ test-tree-guard 必须红（dirty 判定是它的一半判据）
//   ⑤ 让 cmpVersion 把正式版判成与同号预发布相等 ⇒ test-version-compare-parity 必须红（审计 P0-1 的核心）
//   ⑥ 关掉 logrotate 的 @HOME@ 残留检查 ⇒ test-install-logrotate 必须红（该检查就是事故形态的防线）
//   ⑦ 删掉代理 CONNECT 的早期 clientSocket error 监听 ⇒ test-proxy 必须红（2026-11-01 两次线上
//      manager 崩溃的根因；门禁若抓不住它，等于这条回归线不存在）
//   ⑧ 去掉 tag-dispatch 逐族资产的尾锚（.deb.sig 被当成安装包）/ 去掉 dispatch 的 --repo
//      ⇒ test-tag-dispatch-scan / -workflow 必须红（2026-12-02：这两条判据是 PR1 的核心；
//      除了套件内部的变异自证，这里验证真实文件被改坏时整条 npm test 真会红）
//   ⑨ 删掉导航兜底的自动重载上限 / 把导航日志改回插值原始 URL ⇒ test-shell-chrome 必须红
//      （源码审计 F1：/alive 缺失时不再无限 30s 重载；启动 token 不落日志）
//   ⑩ 托盘刷新不再清零导航兜底终态 / 退回直接 reload / 删掉原生「重试加载」托盘项 /
//      桥不可用时不发原生通知 ⇒ test-shell-chrome 必须红（F1 复核 R1-9：BRIDGE_PORT=0
//      时 chrome 条幅与重试都经桥、不可达，原生托盘是唯一恢复入口）
//   ⑪ 桥测试钩子去掉 dev identity 守卫 ⇒ test-shell-bridge-testhook 必须红
//      （R3：`webview-debug` + dev identifier 双重锁，正式版误带 feature 也必须拒绝 env）
//   ⑫ 往随包资源注入本机 HOME 路径 ⇒ test-no-personal-paths 必须红
//      （SEC-4：安装包曾把作者本机路径与内部工作区名发给每个用户；该门禁是这条约定的唯一守卫）
//   ⑬ 桥端口烘焙退回只替换占位符（旧端口不重烘）⇒ test-bake-bridge-port 必须红
//   ⑭ manager 禁用 profile 层 @dsh-desktop 遮蔽清理 ⇒ test-control-plane 必须红
//   ⑮ profile 遮蔽扫描不校验中间目录链接（会穿越移走 runtime 插件）⇒ test-control-plane 必须红
//
// 约定（2026-10-31 起）：新增/修改一个"守行为"的门禁，就同时给这里加一条注入对照；确实不能加（如纯静态
// 文档门禁），在 PR 里写明理由。没有这一条，门禁本身的可失败性就没人验证。
//
// 本地跑前先 `node scripts/sync-cargo-lock-version.mjs`（或在干净 checkout 上跑）：② 的"还原后必须绿"
// 会读 manifest 门禁，而 main 上 Cargo.lock 在发布后本来就是旧的（CI 会先 sync，本地不 sync 会假红）。
//
// 安全约束：**只在干净工作树上运行**（否则拒绝）；每个对照组用 try/finally 还原，并在还原后验证"变绿"。
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const sh = (args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim()
// 对照只会改这些路径；脏树检查必须**只**看它们。记录层（KANBAN.json / .agents）几乎永远是脏的，
// 若把它算进来，本机会永远 SKIP（2026-10-31 实测：提交后仍因看板改动跳过）—— 那等于本地从没跑过对照。
const MUTATION_PATHS = ['scripts', 'src-tauri/resources', 'src-tauri/src', 'package.json', '.github/workflows']
const node = (script) => {
  try {
    execFileSync(process.execPath, [join(ROOT, script)], { cwd: ROOT, stdio: 'pipe' })
    return 0
  } catch (err) { return err.status ?? 1 }
}

// 工作树有未提交改动 ⇒ **显式跳过**（不是失败）：开发中工作树本来就是脏的，若在这里判失败，
// 整条 `npm test` 会在"正在改代码"时必然变红 —— 那是假信号（2026-10-08 我自己就被它误导过一次）。
// 对照只在干净树上才有意义，CI 的 checkout 永远是干净的 ⇒ 由 CI 保证它真的跑。
// 跳过必须是**响亮**的，不能与"对照通过"混淆。
if (sh(['status', '--porcelain', '--untracked-files=no', '--', ...MUTATION_PATHS]) !== '') {
  console.log('SKIP: 对照可触达的路径（' + MUTATION_PATHS.join('、') + '）有未提交改动 ⇒ 门禁可信度对照跳过' +
    '（这些改动会被注入/还原覆盖；记录层 KANBAN.json / .agents 不计入）')
  process.exit(0)
}

const controls = [
  {
    name: '篡改资源副本 ⇒ 一致性门禁必须红',
    target: 'src-tauri/resources/manager/server-manager.mjs',
    mutate: (s) => s + '\n// mutation-control: 故意让两份不一致\n',
    suite: 'scripts/test-copy-consistency.mjs',
  },
  {
    name: '篡改 package.json 版本 ⇒ 四版本一致门禁必须红',
    target: 'package.json',
    mutate: (s) => s.replace(/"version":\s*"[^"]+"/, '"version": "9.9.9-mutation"'),
    suite: 'scripts/test-manifest-consistency.mjs',
  },
  {
    name: '在 manager 注入空 catch ⇒ 静默失效审计必须红',
    target: 'scripts/server-manager.mjs',
    mutate: (s) => s.replace('function npm(', 'function mutationControl() { try { void 0 } catch { } }\nfunction npm('),
    suite: 'scripts/test-silent-failures.mjs',
  },
  {
    name: 'tree-guard 忽略未提交改动 ⇒ 守卫门禁必须红',
    target: 'scripts/lib/tree-guard.mjs',
    mutate: (s) => s.replace('result.drifted = result.diffFiles.length > 0 || result.dirtyFiles.length > 0',
      'result.drifted = result.diffFiles.length > 0 // mutation-control: 故意忽略 dirtyFiles'),
    suite: 'scripts/test-tree-guard.mjs',
  },
  {
    name: '版本比较把正式版判成与同号预发布相等 ⇒ parity 必须红',
    target: 'scripts/lib/version-compare.mjs',
    mutate: (s) => s.replace('  if (x.length === 0) return 1', '  if (x.length === 0) return 0 // mutation-control'),
    suite: 'scripts/test-version-compare-parity.mjs',
  },
  {
    name: '关掉 logrotate 安装器的 @HOME@ 残留检查 ⇒ 安装器门禁必须红',
    target: 'scripts/install-logrotate.mjs',
    mutate: (s) => s.replace('  if (content.includes(PLACEHOLDER)) {', '  if (false) { // mutation-control'),
    suite: 'scripts/test-install-logrotate.mjs',
  },
  {
    // 2026-11-01：正式版 manager 两次死于客户端在 CONNECT 握手窗口里 RST（read ECONNRESET）。
    // 这条监听器就是那次事故的修复；删掉它，test-proxy scenario 13 必须立刻变红。
    name: '删掉代理 CONNECT 的早期 clientSocket error 监听 ⇒ 代理 socket 隔离门禁必须红',
    target: 'scripts/proxy.mjs',
    mutate: (s) => s.replace("clientSocket.on('error', () => { clientGone = true; dropPending() })", ''),
    suite: 'scripts/test-proxy.mjs',
  },
  {
    // 2026-11-17：`--patch` 注入插件的地板守卫。摘除是**行级手术** —— 若图省事"整份丢弃"
    // （最省事的错误实现），ui-sidebar-browser 的覆盖会跟着消失（壳失去浏览器页），
    // patch 插件的地板守卫就变成了"用一次更大的破坏换白屏"。
    name: 'patch overlay 摘除改成整份丢弃 ⇒ 其它 overlay 条目丢失，地板守卫门禁必须红',
    target: 'scripts/plugin-floor.mjs',
    mutate: (s) => s.replace(
      "  const next = lines.filter((_, i) => !dropLines.has(i)).join(",
      "  const next = '' // mutation-control: 整份丢弃",
    ),
    suite: 'scripts/test-plugin-floor.mjs',
  },
  {
    // 2026-11-17 同一处：守卫写了却没接线 = 本缺陷的原状（applyPluginFloorGuard 只扫预装目录）。
    // 把 manager 侧新增的插件输入去掉，0.1.5 下 patch 插件不再被拦 ⇒ E2E 必须红。
    name: '去掉 manager 的 patch 插件守卫输入 ⇒ 0.1.5 的注入插件不被拦，地板守卫门禁必须红',
    target: 'scripts/server-manager.mjs',
    mutate: (s) => s.replace(
      'const plan = planPatchPluginGuard({ installedDsh: installedVersion(runtimeDir), plugins })',
      'const plan = planPatchPluginGuard({ installedDsh: installedVersion(runtimeDir), plugins: [] }) // mutation-control',
    ),
    suite: 'scripts/test-plugin-floor.mjs',
  },
  {
    // 2026-12-02：逐族资产判据是 PR1 的核心；去掉 deb 族尾锚后 .deb.sig 会被当成安装包，
    // scan 套件的近名文件 fixture 必须立刻红（不是只检查"代码里有这个正则"）。
    name: 'tag-dispatch 的 deb 族去掉结尾锚（.deb.sig 被当成安装包）⇒ scan 门禁必须红',
    target: '.github/workflows/tag-dispatch.yml',
    mutate: (s) => s.replace('/_amd64\\.deb$/', '/_amd64\\.deb/'),
    suite: 'scripts/test-tag-dispatch-scan.mjs',
  },
  {
    // 无 checkout 的 job 里裸 `gh` 会因 "not a git repository" 直接失败（run 46454930752）。
    // --repo 是载荷参数：从真实工作流里删掉它，workflow 契约门禁必须红。
    name: 'tag-dispatch 的 dispatch 行去掉 --repo ⇒ workflow 契约门禁必须红',
    target: '.github/workflows/tag-dispatch.yml',
    mutate: (s) => s.replace(' --repo "$REPO"', ''),
    suite: 'scripts/test-tag-dispatch-workflow.mjs',
  },
  {
    // 2026-12-02（PR3）：e2e-create-release 是常驻 main、带 contents: write 的**写入工具**。
    // 把权限降成 read（或反向越权）都必须被契约门禁立刻抓住——它是这条门禁存在的理由。
    name: 'e2e-create-release 的 contents 写权限被改掉 ⇒ e2e 契约门禁必须红',
    target: '.github/workflows/e2e-create-release.yml',
    mutate: (s) => s.replace('permissions:\n  contents: write', 'permissions:\n  contents: read'),
    suite: 'scripts/test-e2e-tag-dispatch.mjs',
  },
  {
    // 2026-12-04 源码审计 F1（条件性 P1）：/alive 缺失时旧实现每 30s 无限整页重载。
    // 删掉重载上限 ⇒ 有界终态契约（test-shell-chrome 第 12 节）必须立刻红。
    name: '导航兜底删掉自动重载上限 ⇒ 有界终态契约必须红',
    // 2026-12-14：状态机搬到零依赖模块 nav_recovery.rs（Linux 也能 rustc --test），
    // 变异点随代码走；接线门禁（test-shell-chrome 第 12 节）断言的是模块里的上限。
    target: 'src-tauri/src/nav_recovery.rs',
    mutate: (s) => s.replace(
      'if self.attempts >= NAV_FALLBACK_MAX_ATTEMPTS {',
      'if false { // mutation-control: 去掉有界终态',
    ),
    suite: 'scripts/test-shell-chrome.mjs',
  },
  {
    // F14：live URL 的 query 带启动 token。把导航日志改回直接插值原始变量
    // （= 旧实现形态）⇒ 脱敏契约必须红。
    name: '导航日志改回直接插值原始 URL ⇒ token 脱敏契约必须红',
    target: 'src-tauri/src/lib.rs',
    mutate: (s) => s.replaceAll('redacted_nav_target(&live)', 'live'),
    suite: 'scripts/test-shell-chrome.mjs',
  },
  {
    // 2026-12-05 F1 复核 R1-9：桥 bind 失败（BRIDGE_PORT=0）时 chrome 条幅/重试
    // 不可达，托盘「刷新页面」是唯一恢复入口；去掉 reload 前的清零 ⇒ 必须红。
    name: '托盘刷新不再清零导航兜底终态 ⇒ 桥不可用恢复契约必须红',
    target: 'src-tauri/src/lib.rs',
    mutate: (s) => s.replace(
      'retry_nav_fallback_impl(app, source);',
      '// mutation-control: 刷新不再清零导航兜底终态',
    ),
    suite: 'scripts/test-shell-chrome.mjs',
  },
  {
    // 退回旧实现形态（只 reload，不清零）⇒ 兜底线程仍停在 Terminal，必须红。
    name: '托盘刷新退回直接 reload ⇒ 桥不可用恢复契约必须红',
    target: 'src-tauri/src/lib.rs',
    mutate: (s) => s.replace(
      '"refresh" => refresh_main_page(app, "tray"),',
      '"refresh" => { if let Some(w) = app.get_webview_window("main") { let _ = w.reload(); } },',
    ),
    suite: 'scripts/test-shell-chrome.mjs',
  },
  {
    // 删掉原生「重试加载」托盘项：桥不可用时没有任何原生重试入口，必须红。
    name: '删掉原生「重试加载」托盘项 ⇒ 桥不可用恢复契约必须红',
    target: 'src-tauri/src/lib.rs',
    mutate: (s) => s.replace(
      '&[&show, &refresh, &retry_load, &restart,',
      '&[&show, &refresh, &restart,',
    ),
    suite: 'scripts/test-shell-chrome.mjs',
  },
  {
    // 2026-12-05 R3：F1 桥测试钩子的 identifier 锁。去掉 webview_debug_allowed
    // 守卫 ⇒ 正式版误带 feature 时 DSH_SHELL_TEST_DISABLE_BRIDGE=1 也能关桥；
    // 源码契约 + 产物扫描门禁必须立刻红。
    name: '桥测试钩子去掉 dev identity 守卫 ⇒ 桥钩子门禁必须红',
    target: 'src-tauri/src/lib.rs',
    mutate: (s) => s.replace(
      'if webview_debug_allowed(identifier) {\n        BridgeTestHook::Disabled',
      'if true { // mutation-control: 去掉 dev identity 守卫\n        BridgeTestHook::Disabled',
    ),
    suite: 'scripts/test-shell-bridge-testhook.mjs',
  },
  {
    // 桥不可用时不再发原生通知：用户只看到页面静默停住，必须红。
    name: '桥不可用时不再发原生终态通知 ⇒ 桥不可用恢复契约必须红',
    // 2026-12-14：纯判定（含桥可用性）随状态机搬到 nav_recovery.rs。
    target: 'src-tauri/src/nav_recovery.rs',
    mutate: (s) => s.replace(
      'if bridge_available {\n        return None;\n    }',
      'if true { // mutation-control: 永远不发原生通知\n        return None;\n    }',
    ),
    suite: 'scripts/test-shell-chrome.mjs',
  },
  {
    // 2026-12-14（P2-2）：manager.log 的 2MiB 轮转是“磁盘占用有界”的唯一入口。
    // 退回裸 append（= 本缺陷的原状）⇒ 日志留存套件必须立刻红。
    name: '禁用 manager.log 轮转（模块忽略体积上限）⇒ 日志留存门禁必须红',
    target: 'scripts/lib/log-rotation.mjs',
    mutate: (s) => s.replace(
      '  return current > 0 && current + incoming > maxBytes',
      '  return false // mutation-control: 忽略体积上限',
    ),
    suite: 'scripts/test-log-rotation.mjs',
  },
  {
    // 报告留存被“关掉”（份数改大）时，源码契约必须红 —— 否则这份策略只是名义上的。
    name: '把 Node 报告留存份数改大（等于禁用）⇒ 日志留存门禁必须红',
    target: 'src-tauri/src/retention.rs',
    mutate: (s) => s.replace('NODE_REPORT_KEEP: usize = 10', 'NODE_REPORT_KEEP: usize = 10_000'),
    suite: 'scripts/test-log-rotation.mjs',
  },
  {
    // SEC-4（2026-12-06）：随包 dsh-kanban 的 README/SKILL 曾带着作者本机 HOME 路径与内部
    // 工作区名，安装包把这些发给了每个用户。往**真实随包资源**里注入一条本机路径，
    // no-personal-paths 门禁必须立刻红（不是只检查源码里有没有那条正则）。注入值用虚构
    // 用户名，避免对照代码本身再写进一个真名。
    name: '往随包资源注入本机路径 ⇒ no-personal-paths 门禁必须红',
    target: 'src-tauri/resources/preinstalled/dsh-kanban/README.md',
    mutate: (s) => s + '\n<!-- mutation-control: /home/dshleak/projects/dsh-kanban -->\n',
    suite: 'scripts/test-no-personal-paths.mjs',
  },
  {
    // 2026-12-14（card-6cffbf64）：dump 预算「模块里有单测」不等于防得住磁盘风暴 ——
    // 真正起作用的是两条触发路径都过同一个落点。删掉 dump_dsh_web 里的预算判定 ⇒
    // 接线门禁必须立刻红（否则这份预算可以整段删掉而门禁全绿）。
    name: '删掉 dump_dsh_web 的跨 URL 预算判定 ⇒ dump 预算接线门禁必须红',
    target: 'src-tauri/src/lib.rs',
    mutate: (s) => s.replace(
      'budget.try_acquire(dump_budget_now(), &dump_budget::HANG_DUMP_BUDGET)',
      'budget.mutation_control()',
    ),
    suite: 'scripts/test-dump-budget.mjs',
  },
  {
    // 2026-12-14（card-9e2253a5）：旧实现每 2 秒对**整页**做 textContent + innerText 序列化
    // （启动后 30 次），长会话页面文本越多越贵。换回整页读取 ⇒ 有界探测门禁（假 document
    // 的 body 读取次数必须为 0）必须立刻红 —— 否则"有界"只是注释里的一句话。
    name: '插件失败探测换回整页 textContent ⇒ 有界探测门禁必须红',
    target: 'src-tauri/resources/ui/shell-chrome.js',
    mutate: (s) => s.replace(
      'return pluginFailureFromLines(pluginProbeLines(doc || document));',
      "return pluginFailureFromLines([((document.body && document.body.textContent) || '')]); // mutation-control",
    ),
    suite: 'scripts/test-shell-chrome.mjs',
  },
  {
    // 2026-12-18（card-7f367306）：关于弹窗 dsh 本体 v—。删掉 checkDshUpdate catch 里的
    // emitUpdateStatus(false) ⇒ 关于弹窗 dsh 版本门禁必须红。
    name: '更新检查失败不再 emitUpdateStatus ⇒ 关于弹窗 dsh 版本门禁必须红',
    target: 'scripts/server-manager.mjs',
    mutate: (s) => s.replace(
      /(log\(`update check failed[^\n]*`\)\n)\s*\/\/[^\n]*\n\s*\/\/[^\n]*\n\s*emitUpdateStatus\(false\)\n/,
      '$1',
    ),
    suite: 'scripts/test-shell-chrome.mjs',
  },
  {
    // 2026-12-18（card-7f367306）：关于弹窗不读 shell-state 的 dshVersion ⇒ 门禁必须红。
    name: '关于弹窗不读 shell-state dshVersion ⇒ 门禁必须红',
    target: 'src-tauri/resources/ui/shell-chrome.js',
    mutate: (s) => s.replace(/r\.dshVersion/g, 'updateInfo.current'),
    suite: 'scripts/test-shell-chrome.mjs',
  },
  {
    // 2026-12-23（card-c6c42f9a）：跨重启旧桥端口不重烘。退回只替换占位符的实现 ⇒ 换端口用例必须红。
    name: '桥端口烘焙退回只替换占位符（旧端口不重烘）⇒ 烘焙门禁必须红',
    target: 'scripts/bake-port.mjs',
    mutate: (s) => s.replace(
      'const normalized = normalizeBakedBridgePort(raw)',
      'const normalized = raw // mutation-control: 旧桥端口不再归一化重烘',
    ),
    suite: 'scripts/test-bake-bridge-port.mjs',
  },
  {
    // 2026-12-23（card-c6c42f9a）：profile 层旧 @dsh-desktop 符号链接/副本遮蔽 runtime 烘焙副本。
    // 禁用清理调用 ⇒ scenario 11/12 必须红。
    name: 'manager 禁用 profile 层 @dsh-desktop 遮蔽清理 ⇒ control-plane 门禁必须红',
    target: 'scripts/server-manager.mjs',
    mutate: (s) => s.replace(
      '  quarantineProfileClientPluginShadows(runtimeDir, dshHome, shippedShellPlugins, { externalHome })',
      '  // mutation-control: 禁用 profile 层 @dsh-desktop 遮蔽清理',
    ),
    suite: 'scripts/test-control-plane.mjs',
  },
  {
    // 2026-12-23（card-c6c42f9a）审计补强：profiles/web 等中间层若是链接，扫描不得穿越。
    // 去掉中间层检查 ⇒ scenario 13 会移走 runtime 自己的烘焙插件，门禁必须红。
    name: 'profile 遮蔽扫描不校验中间目录链接 ⇒ control-plane 门禁必须红',
    target: 'scripts/server-manager.mjs',
    mutate: (s) => s.replace(
      'const blockedAncestor = firstNonRealComponent(homeRoot, nodeModulesDir)',
      'const blockedAncestor = null // mutation-control: 不校验中间目录链接',
    ),
    suite: 'scripts/test-control-plane.mjs',
  },
]

let failures = 0
for (const c of controls) {
  const path = join(ROOT, c.target)
  const original = readFileSync(path, 'utf8')
  const mutated = c.mutate(original)
  if (mutated === original) {
    console.error(`  FAIL ${c.name}：变异未生效（夹具与被测文本已脱钩）`)
    failures++
    continue
  }
  let red = 0, greenAfter = 0
  try {
    writeFileSync(path, mutated)
    red = node(c.suite)
  } finally {
    writeFileSync(path, original)
    greenAfter = node(c.suite)
  }
  const ok = red !== 0 && greenAfter === 0
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${c.name}（注入后 exit=${red}，还原后 exit=${greenAfter}）`)
  if (!ok) failures++
}

if (failures) { console.error(`FAILED: ${failures} 项对照未通过（门禁不可信）`); process.exit(1) }
console.log(`PASS: 门禁可信度对照（${controls.length}/${controls.length}：注入必红、还原必绿）`)
