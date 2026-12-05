# Agent Note: dev-only-bridge-test-hook

Status: implemented

## Problem

F1 的「桥不可用」终态（`BRIDGE_PORT=0` 时的有界重载、终态横幅、原生托盘恢复/通知）在真机 E2E 里需要一个**可控地让环回桥不可用**的入口。直接在测试机杀进程/改端口既不可复现，也会污染用户环境；而任何"用 env 关桥"的入口如果泄漏到正式版，就是一个可以被环境变量关闭安全恢复通道的后门。需要同时满足：dev 可测、release 不可触发（即使误把 dev-only feature 编进正式包）。

## Decision

`start_bridge` 在进入 bind 线程之前先做一次启动钩子判定。判定是纯函数 `bridge_test_hook(identifier, raw)`（`#[cfg(any(test, all(windows, feature = "webview-debug")))]`，返回 `BridgeTestHook::{Disabled,Refused,Inactive}`）：只有 env `DSH_SHELL_TEST_DISABLE_BRIDGE` 精确等于 `"1"` 且 `webview_debug_allowed(identifier)` 为真时才 `Disabled`；feature 开启但 identifier 是正式版 `dsh.smoothly.desktop` 时为 `Refused`；其余一律 `Inactive`。运行时块本身又包在 `#[cfg(all(windows, feature = "webview-debug"))]` 里：

- `Disabled`：写 stderr 与 `<app_data>/dsh-desktop-session.log`（"bridge disabled by ... (dev test hook)"），然后 `return`，不创建监听线程，`BRIDGE_PORT` 保持 0；页面侧照常走桥不可用终态。
- `Refused`：写 "DSH_SHELL_TEST_DISABLE_BRIDGE refused: production identifier ... (bridge stays enabled)"，**继续**正常 bind，桥保持可用。
- 没有 feature 的 release 二进制里整段代码不存在（env 被忽略、无日志），误带 feature 的 release 由 identifier 锁拒绝。

负向保证（边界）：钩子不是"任意 devMode 开关"——`dsh.json` 的 `devMode` 不参与判定；不是独立 Cargo feature，必须复用 `webview_debug_allowed`（compile-time feature + 非正式 identifier）；不会在 release 中返回"已禁用"的任何成功信号。

守门：`scripts/test-shell-bridge-testhook.mjs`（进 `npm test`）做源码契约 + 产物扫描。源码契约要求：env 只在 `start_bridge` 的 feature-gated 块内出现、判定必须经 `bridge_test_hook(&identifier, raw.as_deref())`、必须复用 `webview_debug_allowed`、`Disabled` 必须在 bind 前 return、`Refused` 必须留 refusal 日志；并用 9 个内存变异逐一证明审计会红（去 cfg、放宽 env 值、去 identifier 守卫、去 return、去 refusal 日志、把 env 读泄漏到块外、release bundle 加 feature、删 CI feature 测试、删 CI 产物扫描）。产物扫描目标固定为可执行文件 `src-tauri/target/release/dsh-desktop.exe`（拒绝 NSIS installer 名），release 期望 0 次出现 `DSH_SHELL_TEST_DISABLE_BRIDGE`；dev feature 构建 `dsh-desktop-dev.exe` 是正向对照，必须 ≥1（本 checkout 没有该产物时显式 SKIP，不冒充通过）。CI 两层硬门禁：check job 跑 `cargo test --lib --features webview-debug`（feature-on 时 `production_identifier` ⇒ `Refused`，dev ⇒ `Disabled` 的语义负向；PR/main 都跑），windows job 在 `npm run bundle` 之后跑 `--require-release` 扫描真实 release exe（windows job 只在 main/tag 跑，因为 PR 不产 release 产物——PR 阶段由 check job 的语义测试与 npm test 的源码/合成扫描兜住）。`scripts/test-controls.mjs` 另加一条真实文件变异（去掉 identifier 守卫 ⇒ 本套件必须红），避免只有内存变异自证。

## Alternatives considered

**无条件 env 钩子（不 feature-gate）**：实现最简单，但任何用户/恶意进程都能用 env 关掉桥，直接破坏恢复通道；release 必须"代码不存在"而不是"运行时判断"。

**用 runtime `devMode`（`dsh.json`）判断**：release 启动时用户可写 `devMode=true`，等于把开关交给用户数据；且与现有 CDP 端口的既定决策冲突（0.29.4 已明确 `devMode` 不参与 feature 判定）。

**只 feature-gate、不看 identifier**：CI 可能误把 `--features webview-debug` 传给正式包（历史上有过 feature 误配的担心），此时压缩包里仍是正式 identifier，env 会关桥；identifier 锁是第二道门。

**扫描 NSIS installer 而不是 exe**：installer 是压缩容器，字符串扫描会因压缩/分块产生假阴性或假阳性，且不能证明实际执行的二进制行为；任务书也明确要求目标为 `dsh-desktop.exe`。

**CI 每次额外构建 `bundle:dev:webview-debug` 作为正向对照**：Windows 打包 ~20 分钟，且 R3 与 R2/E2E 串行、当前禁止安装/E2E；真实 dev 产物正向对照留到有产物时跑，源码契约 + 合成扫描对照 + Rust feature 测试仍在 CI 硬跑。

## Consequences

代价：dev 侧必须打 `npm run bundle:dev:webview-debug` 才能用钩子（普通 `bundle:dev` 忽略 env，符合预期）；CI 只在 main/tag 的 windows job 有 release 产物可扫，PR 迭代不扫描（但 check job 的 feature 语义测试与源码/合成扫描在 PR 就跑）。买入：dev 可重复地进入桥不可用终态，正式版即使误带 feature 也拒绝 env；release 产物泄漏字符串会在打包后的门禁红。

已知覆盖缺口（显式记录，不判 PASS）：**没有**在 R3 中构建"release + `webview-debug`"二进制并启动它观察 env 被拒绝（需要 dev 安装/E2E 窗口，按任务要求等 R2 完成后再做；`verify-webview-release.mjs` 会写 production profile，本机 production 运行期间禁止跑）。当前覆盖到的是语义层（`cargo test --features webview-debug` 的 `Refused` 断言）、源码层、以及真实 release 产物 0 命中的扫描；真实 dev feature 产物的正向对照也要等下一次 `bundle:dev:webview-debug`。这些缺口在 PR 描述与后续 verifier 任务中继续跟踪。
