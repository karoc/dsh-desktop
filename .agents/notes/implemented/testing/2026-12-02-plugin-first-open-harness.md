# Agent Note: plugin-first-open-harness

Status: implemented (tool retained; experiment closed 2026-12-02)

## Problem

「插件页首开 5-7s」该走哪条修（OS 缓存预暖 / 上游缓存 / 什么都不做），取决于一个可复跑的数字；但此前所有数字都是一次性手工测的：`2026-11-18-plugin-rpc-prewarm-feasibility` 里的冷态 5201–6680ms、热态 2110–3124ms 是「整页重载 + 点开」的人肉计时，口径没写死、无法在别的机器（尤其 Windows 真机）复跑，也没有回答「点开这一下本身要多久」和「期间服务端还活不活」这两个问题。没有统一口径，任何修复都无法证伪。

## Decision

新增 `scripts/measure-plugin-first-open.mjs`（Playwright，不新增 npm 依赖），把首开定义成一条可判定的时间轴，并在同一窗口内给出服务端与渲染端两条健康线。

**测量口径**：新 browser context → 打开带 token 的 URL → 等 `button[aria-label="Plugins"]` 可见 → 静置 800ms（让应用自身的启动流量落定）→ 点击 → 等三个插件管理 RPC **全部有响应**（`/api/pluginInventory/list`、`/api/pluginManager/listBundles`、`/api/pluginManager/listPlugins`）→ 两帧 rAF → 断言 `document.body.innerText` 增长 ≥200 字符。三条缺一即 `ok:false`，不静默通过。

选这三个 RPC 是因为实测（dsh 0.2.3-alpha.3）：点击后页面体先只有 header（body 文本约 70 字符），三个 RPC 全回来后 Built-in settings 与 Installed plugins 才一次画出（约 3.2k 字符）；两帧 rAF 用来区分「数据到手」和「画到屏幕」。

**报告字段**（`--out` 的 JSON）：`timestamp`、`platform{os,release,arch,node,cpu,memGiB,loadavg}`、`dshVersion`（默认从页面 UI 读，`--dsh-version` 覆盖）、`url{origin,hasToken}`（**不含 token**）、`browser`、`mode`、`results[]`、`summary`、`gate`。每次 run 记录：`clickToReadyMs`、`clickToReadyNetMs`、`navToSidebarMs`、`clickLatencyMs`、`rpcMs`、`paintToReadyMs`、`rpcWallMs`、`rpcs{key:{startMs,endMs,durationMs,status}}`、`bodyTextLenAtClick/AtReady/Growth`、`pageStall{frames,maxFrameGapMs,over100msFrames}`、`serverProbe{samples,maxMs,p95Ms,errors,trace[]}`、`blockedSessionCreates`、`pageErrors`。汇总：`p50Ms/bestMs/worstMs/meanMs/firstRunMs/p50NetMs/bestNetMs/serverStallMaxMs/pageStallMaxMs/sessionsBlocked`，`gate{warmP50Under1500,bestUnder2000,passed}`。

**两条健康线**：`serverProbe` 在点击后每 100ms `GET /`（带 context 的鉴权 cookie；先预热 keep-alive 连接，否则会把 TCP 建连耗时误记成服务端卡顿），取最大延迟，回答「服务端事件循环在首开期间是否被拖住」；`pageStall` 用页面内 rAF 间隔统计渲染进程的最大卡顿。两者都不是吞吐指标。

**token 纪律**：URL 三个来源（`--url` / `--url-file` / `~/.local/bin/dsh-web-url`），只在内存里用；报告只写 origin 与 `hasToken`；所有对外文本过 `maskSecrets`（只打码「看起来像 token 的值」，避免误吃帮助文本里的 `?token=` 说明）。脚本不重启服务、不 kill 进程、不写 profile/settings。

**默认拦 `POST /api/session/create`**：冷 context 打开 GUI 时宿主会自动建一个空会话（每次一个），5 次测量就会在用户会话列表里塞 5 个空会话。拦掉后插件页照常完整渲染（实测 body 约 3.2k 字符），报告记 `blockedSessionCreates`；`--allow-session-create` 可关掉该拦截。

**自检（负向对照，证明不是恒真）**：`--inject-delay-ms 3000` 把插件管理 RPC 各延迟 3s，实测报出 `clickToReadyMs=3358.3`（RPC 3322.1ms，2026-12-02）——harness 会如实报慢。401 负向对照：传不带 token 的 URL，脚本以 exit 1 退出并给出「URL 里没有可用 token」的明确文案，而不是把超时伪装成慢。

**WSL 热态基线**（2026-12-02，dsh 0.2.3-alpha.3-841f76d，Linux/WSL2，headless Chrome 158，5 次）：`p50=360.1ms / best=346.3ms / worst=390.7ms`（click→ready），扣掉 Playwright 点击派发后 `p50Net=289.6ms`；RPC 分项 `pluginInventory≈54–71ms`、`listBundles/listPlugins≈191–225ms`；服务端峰值 127–171ms（出现在 RPC 窗口内；空闲样本 3–5ms）；页面最大帧间隔 34–46ms；5 次 run 全 ok，5 个 session create 被拦。**这是热态**：本机 dsh web 进程没有重启（纪律禁止），OS page cache 已热，不能当冷启动真值。

**Windows 怎么跑（用户动作）**：Windows 上没有 `~/.local/bin/dsh-web-url`，用壳的 `runtime\manager.log`（壳把 `dsh web` 的启动行原样落盘，含当轮 URL）喂 `--url-file`；需要 Node 18+ 与 playwright（`npm i -g playwright`，或设 `PLAYWRIGHT_MODULE` 指向已有模块），浏览器缺失时脚本自动回退系统 Chrome/Edge。冷启动真值只有在**壳刚冷启动、第一次点 Plugins 之前**跑才有意义：先重启壳（用户动作），等界面出来立刻执行，第 1 次 run 即冷态。

```sh
# Linux/WSL（token 自动取；报告不含 token）
node scripts/measure-plugin-first-open.mjs --runs 5 --out /tmp/plugin-first-open-linux.json

# 负向对照（必须报出 ~3s，否则 harness 失效）
node scripts/measure-plugin-first-open.mjs --runs 2 --inject-delay-ms 3000 --out /tmp/control.json

# Windows PowerShell（正式版；dev 版把 dsh.smoothly.desktop 换成 dsh.smoothly.desktop.dev）
$log = "$env:APPDATA\dsh.smoothly.desktop\runtime\manager.log"
node scripts/measure-plugin-first-open.mjs --url-file $log --runs 5 --out plugin-first-open-windows.json
```

manager.log 里的 URL 含当轮 launch token（等同 bearer 凭据）：**不要贴进聊天 / issue / 看板**；脚本只把它留在内存里。

## Alternatives considered

**用真实 WebView2 / GUI 自动化计时**：最贴近用户感知，但需要桌面会话 + 壳暴露自动化接口（当前没有），Windows 上无法无头复跑；作为常规口径不可持续，只适合事后抽查。<br>
**直接打 dsh web 的 HTTP 接口计时**：插件页那三个读由页面侧发起，HTTP 侧没有等价入口（见 [plugin-rpc-prewarm-feasibility](../../upstream-issues/2026-11-18-plugin-rpc-prewarm-feasibility.md) 的 route inventory），打 `/api/plugin-manager/detail-file` 只能暖一个 sweep，测出来的不是首开成本。<br>
**重启 dsh web 拿冷值**：纪律禁止（用户服务，重启打断会话并换发 token），也会打扰同机进行中的工作。<br>
**允许 `/api/session/create`**：最省事，但每次 run 留一个空会话，5 次就污染用户侧边栏；拦掉后功能不受影响，故选拦。<br>
**只用 DOM 标题（Installed plugins）当 ready**：标题先于数据画出，拿它当 ready 会把真实的 5-7s 等待测成几百毫秒；因此改用 RPC 完成 + 绘制帧作判据。

## Consequences

实验已于 2026-12-02 关闭：harness 是工具而不是门禁，**不再要求用户在 Windows 跑 Node/Playwright**。冷启动仍是覆盖缺口，但“不测”是决策而非待办——Windows 热态 2.1–3.1s 已证明 OS-cache 预暖的天花板就是热态，壳侧无法 <2s；唯一真正路线是上游缓存。若未来上游缓存落地或出现新的 Windows 回归，再重新启用本工具，并放到已有自动通道里，而不是人工卡。

测量含 Playwright 派发点击的固定开销（约 70ms；`clickToReadyNetMs` 已扣，gate 用未扣的保守值）；headless Chromium 与 WebView2 的渲染差异未验证。ready 判据绑定具体 RPC 名：若新 dsh 改名或把这三个读挪到 WebSocket，脚本会超时并以 `ok:false` 报错（有意 fail-loud），需按版本更新 `RPC_SPECS`。

与旧口径不可直接比较：旧 note 的 2110–3124ms 是「整页重载 + 打开」，本 harness 量的是 click→ready；本机实测 nav→侧边栏 717–829ms + click→ready 346–391ms（合计约 1.1–1.2s），明显低于旧热态数，可能来自 dsh 版本、有头/无头、或旧计时含人工操作开销。该差异保留为历史；预暖实验已关闭，不再以 Windows 冷态为待办。

