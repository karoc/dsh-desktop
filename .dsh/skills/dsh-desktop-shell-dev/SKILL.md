---
name: dsh-desktop-shell-dev
description: 开发 karoc/dsh-desktop（Tauri 2 桌面壳）的壳自身功能：无边框顶栏与窗口三键、注入式壳菜单栏（SHELL_MENUS 定义点）、环回桥端点（/window/*、/shell/*）、本地/远程双通道动作、独立开发版打包（tauri.dev.conf.json 身份隔离，与正式版同机并存）、开发版本地构建工作流（D:\Dev\dsh-desktop-dev，不上 GitHub Actions）。触发词：加壳菜单、改顶栏、窗口控制、开发版打包、bundle:dev、同机并存、环回桥、注入 chrome、SHELL_MENUS、壳独有功能。不要用于：外部 dsh 插件开发（用 dsh-plugin-development）、Windows 安装/启动排障（用 windows-desktop-shell-debugging）、预装插件版本同步（用 dsh-preinstalled-plugin-sync）。
---

# dsh-desktop 壳开发技能（顶栏 / 菜单栏 / 注入 chrome / 桥 / 开发版身份）

来源：2026-08-27 一轮实战（自定义壳顶栏 + 壳菜单栏 + 独立开发版 + 本地构建约定，提交见
feat/shell-menu-bar 分支）。本技能是"改壳自身功能"的操作手册：加菜单、加桥端点、出开发版、
同机调试，照这个走，不要重新发明。

## 1. 架构速览（先记住这三个事实）

1. **主窗口（label `main`）两个阶段**：启动页 `index.html`（tauri://localhost，**有** `__TAURI__`）→
   就绪后 `w.navigate()` 到 `http://127.0.0.1:<port>` 的 dsh 远程页（**没有** `__TAURI__`，tauri#11934）。
   所以壳功能必须"双通道"：本地页走 `tauri.core.invoke`，远程页走环回桥。
2. **环回桥**：`start_bridge()` 起的 127.0.0.1:0 HTTP 服务（CORS-open，std 实现），`BRIDGE_PORT`
   静态变量持有端口。远程页动作全部经它转发（客户端通知插件就是这个模式）。
3. **壳 chrome 是注入的**：`src-tauri/resources/ui/shell-chrome.js` 被 lib.rs `include_str!`
   编译期内嵌，`on_page_load` 里对 `label=="main"` 的 webview `w.eval()` 注入（启动页和 dsh 页
   每次都注入）。Tauri 2 的 `Menu` 在 **Windows 不渲染窗口菜单栏**（只用于托盘/上下文菜单），
   所以菜单栏必须自绘注入——这是本架构的根因。

## 2. 壳顶栏与菜单栏开发

### 2.1 菜单定义点（加菜单只改一个文件）

`src-tauri/resources/ui/shell-chrome.js` 顶部两个常量：

- `SHELL_MENUS`：菜单结构。条目形态：`{id, label, items:[...]}`（下拉，items 内支持
  `{id,label}` / `{type:'sep'}` / `{type:'checkbox',id,label}`）或 `{id, label, action:'actionId'}`
  （直开动作，如「代理设置…」）。
- `ACTIONS`：每个 id → `{ipc:'<命令>', bridge:'/路径'}` 双通道映射；只读状态查询加 `method:'GET'`。
- **壳内就地动作不进 ACTIONS、不占桥**：纯壳内完成的菜单项（关于/检查更新=壳内模态弹窗）——
  契约测试对它们豁免，避免为 UI 造无意义的 IPC/桥端点。
- **插件管理不在壳里**（2026-09-21 起）：dsh 0.1.6-alpha.2 自带 `@deepseek-ai/dsh-plugin-manager`
  + Web 侧边栏 Plugins 页，壳内的插件管理窗口/页内面板/`/plugins/*` 桥端点已**整体移除**。
  壳只保留一个**不依赖 dsh** 的安全网菜单项「停用全部第三方插件…」（把 profile
  `dsh.profile.bundles` 回退到 dsh 自带两层，改动前备份 `package.json`）。**不要再把插件
  管理加回壳里**——那会与 dsh 的插件管理器双写同一份 profile 状态。工具窗（settings）在
  window-state `with_denylist` 排除，固定居中。

**加一个壳菜单 = SHELL_MENUS 加条目 + ACTIONS 加一行 + lib.rs 加对应命令/桥端点**
（或明确归入"壳内就地动作"豁免并同步契约测试）。
契约测试 `scripts/test-shell-chrome.mjs` 守护三方不漂移（见 §6）。

### 2.2 注入机制要点

- **include_str! 编译期内嵌**（`const SHELL_CHROME: &str = include_str!("../resources/ui/shell-chrome.js")`）
  —— 编辑 JS 触发 cargo 增量重建；不要改成运行时读 resource 文件（多一层探测失败面）。
- **注入前缀**：`window.__DSH_SHELL_VERSION__`、`window.__DSH_PRODUCT_NAME__`（serde_json 转义）、
  `window.__DSH_BRIDGE_PORT__`（桥端口，`BRIDGE_PORT>0` 时才写；首帧竞态时本地页走 IPC 兜底）。
- **Shadow DOM**（`attachShadow({mode:'open'})`）：隔离第三方页面 CSS 双向污染，顶栏样式全在
  shadow root 内。
- **MutationObserver 自愈**：dsh SPA 重渲染 body 会清掉注入 DOM → 观察 body childList，宿主被移除
  就重挂（shadow root 跟随宿主元素，重挂不丢）。**自愈是在 0.18.0 出事后才显出价值的**：那一版
  顶层在挂载之后抛 `ReferenceError`，自愈（在致命行之后）永不执行 ⇒ 顶栏一旦被 SPA 清掉就永久消失。
- **引导上报（2026-10-16 起，查"顶栏消失"先看这个）**：chrome 把引导拆成五个上报点，走环回桥
  `/log` 落进 `dsh-desktop-session.log`（有界 ≤12 条/次、永不抛、无桥端口时静默放弃）：
  `inject`（eval 到了）/ `mounted`（宿主在 DOM，带 `bar=<top>px h<h> hidden=<bool> btns=<n>` 摘要）/
  `ready`（整段跑完）/ `fatal`（`stage=<阶段> <错误名>: <消息> @<文件:行:列>`）/ `remount`（自愈重挂）。
  判读：**没有 inject ⇒ 根本没注入；有 mounted 无 ready ⇒ 中途死了（看 fatal）；bar 为负或 hidden=true
  ⇒ 挂上了但不可见**。四个阶段（mount / auth-probe / auth-probe-now / observe）各自走 `boot()`，
  ⚠️ **boot() 的口径是"可见"不是"不致命"**：它只保护这 4 个调用点，未被包住的顶层语句抛异常
  **仍会吃掉其后全部**（0.18.0 就是这种形态），区别是现在会被兜底上报成 `fatal stage=…`。
  新增顶层动作时一并包进 `boot()`。引导窗口内另有 `window` error 兜底（ready 后摘掉）。
  改 chrome 时**不要**删掉文件末尾的 `ready` 上报 —— 它是"chrome 全须全尾活着"的唯一判据
  （门禁 `npm run test:chrome-real` 断言它）。
- **防重复**：`if (document.getElementById('dsh-shell-chrome')) return;`。
- 顶栏是**浮层**（fixed 36px + 半透明 + backdrop-filter），盖住页面顶部 36px，不推挤第三方布局。
- **全屏浮层自适应（插件无需感知壳）**：第三方插件全屏页（`position: fixed; inset: 0`，
  如 dsh-kanban 看板 .kb-overlay）相对视口、不受 html padding 推挤 → 菜单栏会遮住其顶部
  信息与右上角按钮。壳侧通用解法（shell-chrome.js「全屏浮层自适应」段）：
  - 每 800ms 在菜单栏下方 48px 两条采样点 `document.elementFromPoint`，向上找
    `position:fixed` 且覆盖视口 ≥90% 的祖先（壳自身不算；壳内模态 dialog 打开/页面
    document.hidden 时跳过探测）；
  - 命中 → `host.classList.add('fullscreen-hidden')`：host `pointer-events:none`、bar
    `translateY(-100%)`，全屏页顶部完全露出可点；
  - 顶缘 **4px 常驻悬停条**（`.edge-strip`）→ mouseenter 唤出菜单栏（盖在浮层上），
    无操作/菜单弹窗关闭 ~3s 自动收起；浮层关闭 → 探测不命中 → 自动恢复；
  - 另向 dsh 远程页 `:root` 注入 `--dsh-shell-menubar-h: 36px`，供「顶部悬浮但非全屏」
    的 UI 显式 `padding-top: var(--dsh-shell-menubar-h, 0px)` 适配（纯 dsh 无壳时回退 0）。
  - 回归用 `scripts/verify-fullscreen-adaptation.mjs`（真实 Chromium 桩页，需 playwright，
    可选不进 npm test）。

### 2.3 窗口控制（无边框）

- `tauri.conf.json` main 窗口：`decorations:false` + `shadow:true`（Windows 阴影），保留
  `resizable:true`（边缘拖拽缩放仍可用）。settings 窗口保持原生边框（默认）。
- 三键动作：Rust 命令 `window_control(action)` + 桥端点 `/window/minimize|toggle-maximize|close|drag`
  与 `GET /window/state`。`close` = `w.close()` → 现有 CloseRequested 处理 → **隐藏到托盘**（语义不变）。
- **拖动**：远程页没有 `data-tauri-drag-region` 的 JS API（那是 `__TAURI_INTERNALS__` 注入的，
  只在本地页存在）→ 顶栏空白区 mousedown → 桥 `POST /window/drag` → `w.start_dragging()`。
  这是远程页唯一可靠路径；**不要**叠加 CSS `-webkit-app-region`（与 mousedown 互斥、平台支持不一）。
- **最大化图标同步**：Aero 拖拽/Win+↑ 会漂移 → `resize`/`focus` 事件重查 `/window/state` 换图标；
  双击空白区切换最大化。
- chrome 区域 `contextmenu` preventDefault；菜单 Esc/点外关闭（document mousedown 用
  `composedPath().includes(host)` 穿透 shadow 边界）。

### 2.4 桥端点约定

- 扁平 `match (method, path)`，动作都是固定字符串（CORS-open 端点不许参数化动作）。
- 已有：`/window/*`、`/shell/open-settings|dev-mode-toggle|open-data-dir|about|quit`、
  `GET /shell/state`；复用 `/refresh` `/restart` `/check-update` `/update-dsh`。
- 新端点命名按现有风格，别造新路由族。
- **E0716 陷阱**：`app.state::<ServerState>().update.lock().unwrap()` 直接取锁会因临时 State
  被提前释放而编译失败——**先 `let state = app.state::<ServerState>()` 再锁**（`/shell/state` 踩过）。

### 2.4 UI 设计 token（样式统一）

样式规范唯一真源：`docs/2026-09-02-ui-design-tokens.md`（圆角 8/12/14、按钮规格、
主按钮纯色 accent、backdrop、字号、动效、键盘/焦点、无原生 confirm）。两处独立打包无法
共享 CSS，按规范分别实现：壳 `shell-chrome.js` STYLE、设置窗/启动页 `styles.css`。
不许引入新的圆角/字号/按钮规格。

## 3. 开发版身份隔离（与正式版同机并存）

正式版已装时，覆盖安装会动工作数据。开发版 = **独立 identity 的安装包**，全维度隔离：

```bash
npm run bundle:dev   # = tauri build --config src-tauri/tauri.dev.conf.json --bundles nsis
```

- `src-tauri/tauri.dev.conf.json` 只放两个顶层标量：`productName:"DSH Smoothly Desktop Dev"`、
  `identifier:"dsh.smoothly.desktop.dev"`（正式版 `dsh.smoothly.desktop`，2026-09 品牌统一；
  早期曾为 `dev.dsh.desktop`，`dev` 是命名空间前缀并非"开发版"）。`--config` 是**深合并**：
  对象键合并、数组整体替换——**不要**在 dev 配置里写 `windows` 数组（会整组覆盖主配置，
  丢 decorations 等）。
- **不要覆盖 version**：tauri-cli 强制 tauri.conf.json 与 Cargo.toml 版本一致，覆盖会报错。
- **改 identifier 必须带数据迁移**（已内置 `migrate_legacy_data`：启动时把旧
  `%APPDATA%\<legacy-id>` 整目录 rename 到新目录、写 `.dsh-migration-ok` 标记、
  新目录已有内容则不覆盖、rename 失败不丢旧数据下次重试。改 identifier 前先扩
  `LEGACY_IDENT_MIGRATIONS` 表并补 `migration_tests` 单测）。
- identifier 驱动的隔离（全部自动）：应用数据 `%APPDATA%\<identifier>`（runtime/dsh 本体/
  DSH_HOME/proxy.json 独立）、单实例互斥 **`{identifier}-sim`**（源码核实，两版可同时运行）、
  任务栏 AUMID、NSIS 安装目录/开始菜单/卸载项（按 productName）。
- **toast 激活必须参数化**（否则两版互抢注册）：AUMID 用 `app.config().identifier`；
  激活 CLSID 用 `toast_clsid(identifier)`（正式版保持历史固定 GUID，其它 identifier 用 FNV-1a×2
  派生稳定 GUID）；开始菜单快捷方式名按 productName 生成候选。窗口标题/托盘 tooltip
  用 `app.package_info().name`；「关于」是**壳内模态弹窗**（chrome 内，数据来自注入前缀
  `__DSH_SHELL_VERSION__`/`__DSH_BUILD_DATE__`/`__DSH_PRODUCT_NAME__` + `/update-status`
  的 dsh 当前版本）——开发版标识随 productName 自带「Dev」，无需 Rust 侧 is_dev_build。
- chrome 应用菜单标签用注入的 `__DSH_PRODUCT_NAME__`；下拉/弹窗有明显的 `SHELL_MENUS`、
  `dialog-backdrop` 等标记。

### 4a. 验收用进程的纪律（2026-10-05 用户实测 GPU 事故后新增）

- **用完即关**：CDP 浏览器、dev/prod 桌面壳都是"验收工具"，验完立刻关；不要留在后台渲染 dsh 页面（WebView2 会持续吃 GPU，实测用户 GPU 被拉到 >90% 近十分钟）。
- **按记录的 PID 关，不要按窗口标题过滤**：`Get-Process chrome | Where-Object { $_.MainWindowTitle -eq '' } | Stop-Process` **会误杀用户自己 Chrome 的渲染/GPU 子进程**（它们同样没有窗口标题）。正确做法：`Start-Process -PassThru` 记下 PID → 关闭时 `Stop-Process -Id <pid>`；或 `--user-data-dir` 唯一化后按命令行匹配。
- **验收动作本身要顾及用户正在看的界面**：大截图、长输出、高频连续工具调用都会让用户的 PWA 长时间高负载 —— 只贴必要的一张图，其余用文字结论。

## 4. 开发版本地构建工作流（流程约定，用户指定）

**开发版不上 GitHub Actions；GitHub 仓库/Release 只承载正式版。** 开发版固定本机构建：

- 目录：`D:\Dev\dsh-desktop-dev`（= WSL 的 `/mnt/d/Dev/dsh-desktop-dev`，同一目录）。
- 步骤：`git pull` + 检出目标分支 → `npm install` → `npm run bundle:dev`。
- **⚠️ 两个会让"验证"变假的陷阱（2026-10-05 实测，各踩一次）**：
  1. **`git checkout -f <branch>` 不会更新已存在的本地分支** —— dev 树里那个分支还停在旧提交，`-f` 只是丢弃工作区改动。结果：**构建的是旧代码，而你以为是新代码**（我因此白跑一次构建，产物里没有刚推的修复）。要拉最新：`git fetch origin && git checkout -f -B <branch> origin/<branch>`，并在构建前断言 `git log --oneline -1` 与远端一致。
  2. **构建必须在 Windows 侧跑**：dev 树的 `node_modules` 是 Windows 装的，从 WSL 跑 `npm run bundle:dev` 会 `MODULE_NOT_FOUND`（`@tauri-apps/cli` 缺 Linux 原生绑定）。用 PowerShell 执行（`npm run` 的输出会有乱码，属正常）。
- **⚠️ 构建前先停掉 dev 壳**：`dsh-desktop-dev.exe` 正在运行会锁住产物，`cargo` 报 `另一个程序正在使用此文件 (os error 32)` → 先 `Stop-Process`（只停自己启动的那个）再构建。
- 产物：`src-tauri\target\release\bundle\nsis\DSH Smoothly Desktop Dev_<version>_x64-setup.exe`（~28MB）。
- **本机 WSL 的 `/mnt/c`、`/mnt/d` 是 9p 只读挂载**——D 盘任何写入（clone/install/build）必须
  经 Windows interop：`/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -NoProfile
  -Command "..."`（以 Windows 用户身份运行，可写 D:\）。
- **PowerShell 调用陷阱**：命令字符串里**不能出现 `$` 变量**（`$LASTEXITCODE`/`$?` 会被 bash
  展开成空）——避免 if 分支，用顺序执行 + 看输出判断。
- 完成后必须**告知用户**安装包位置。

### 4.1 正式版本地构建（宿主机，排查/验证优先于此，别等 CI）

`D:\Dev\dsh-desktop`（正式版工作目录，与开发版同机并存）。**排障要验证"包内容对不对"时，
本地构建 + 静默安装 + 启动验证比 GitHub CI（15-20min）快一个数量级（Rust 缓存后约 40s）：**

```powershell
Set-Location "D:\Dev\dsh-desktop"
git fetch origin; git checkout -- src-tauri/Cargo.toml src-tauri/Cargo.lock  # 丢弃本地杂散（多为换行）
git merge --ff-only origin/main
npm install
npm run tauri -- build --bundles nsis   # 或 npm run bundle
# 产物：src-tauri\target\release\bundle\nsis\DSH Smoothly Desktop_<v>_x64-setup.exe
Start-Process -FilePath "<setup>" -ArgumentList "/S" -Wait   # 静默安装（覆盖同 productName）
Start-Process "C:\Users\<u>\AppData\Local\DSH Smoothly Desktop\dsh-desktop.exe"
# 验证首启导航（黑屏根治判据）：session.log 出现新 client-ready
```

### 4.2 manager 真源/副本契约（改 manager 必读，别重蹈 0.5.0/0.6.0 打包旧版覆辙）

- **真源 = `scripts/server-manager.mjs`**；`sync-resources.mjs` 构建时覆盖到
  `resources/manager/server-manager.mjs`（tauri 打包副本）。
- **改 manager 只改真源**，然后同步副本（`cp scripts/server-manager.mjs src-tauri/resources/manager/`）。
  只改副本 + 就地部署 = CI 构建的安装包还是旧版（0.5.0/0.6.0 实测回退事故）。
- 改完检查：`node --check scripts/server-manager.mjs && cmp scripts/server-manager.mjs src-tauri/resources/manager/server-manager.mjs`。

### 4.3 黑屏导航机制（改导航相关代码前先懂它）

- **首启黑屏根因**：WebView2 冷启动 navigate 竞态（首个 server-url 事件丢失 →
  `LIVE_DSH_URL` 恒空）+ 首启 URL 事件可能在 shell stdout reader 就绪前发出。
- **治本三层**（都在壳内，改时保持）：① Rust 导航兜底守护线程（setup 起，每 2s 检查主窗口
  仍在本地页且有 live URL → 强制导航）；② 首启 URL 索要（start_server 后 2s/2s/4s 若
  LIVE_DSH_URL 空 → 发 `report-url` 给 manager，manager 重发当前 URL）；③ launcher 页轮询
  `get_shell_state.liveUrl`。
- **dsh 0.1.2-rc.1 起**：URL 带 `?token=`（URL_RE 必须 `\d+[^\s]*` 保留 token，watchdog/导航
  快照都靠它）；`--patch` 空格路径截断（manager 复制到 `<runtime>/dsh-desktop.patch.yml` 无空格镜像）。

### 4.4 开发版 UI 自动验收（WSL interop，不必等用户肉眼）

dev 版**就是给 agent 做验证的**（用户明确要求）：装包 → 启动 → 用 `scripts/verify-dev-ui.ps1`
（Windows 侧执行）驱动真实 WebView2。

⚠️ **脚本必须在 Windows 可见的路径上执行**：本机 Windows **读不到 WSL 文件系统**——
`wslpath -w` 给出的 `\\wsl.localhost\Ubuntu-24.04\...` 在 Windows 侧 `Test-Path` 为 False、
`-File` 报"无法识别"。做法：在 `D:\Dev\dsh-desktop-dev` 里 `git fetch && git checkout -f <branch>`，
然后跑该 clone 内的脚本（分支已包含脚本本体）：

```sh
PS=/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe
U="$PS -NoProfile -ExecutionPolicy Bypass -File"
# 静默安装 + 启动（产物路径见 §4；旧实例先 Stop-Process -Name dsh-desktop-dev）
"$PS" -NoProfile -Command "Start-Process -FilePath '<setup.exe>' -ArgumentList /S -Wait"
"$PS" -NoProfile -Command "Start-Process 'C:\Users\<u>\AppData\Local\DSH Smoothly Desktop Dev\dsh-desktop-dev.exe'"
"$U" 'D:\Dev\dsh-desktop-dev\scripts\verify-dev-ui.ps1' -Action dump          # 元素/坐标快照
"$U" 'D:\Dev\dsh-desktop-dev\scripts\verify-dev-ui.ps1' -Action shot -Out "D:\Dev\_shots\x.png"
"$U" 'D:\Dev\dsh-desktop-dev\scripts\verify-dev-ui.ps1' -Action invoke -Key kanban
"$U" 'D:\Dev\dsh-desktop-dev\scripts\verify-dev-ui.ps1' -Action click  -Key close
"$U" 'D:\Dev\dsh-desktop-dev\scripts\verify-dev-ui.ps1' -Action hover         # 顶缘悬停唤出
# 服务异常退出全链路（kill → 检测/取证/不自动重启 → 手动重启恢复）：
"$U" 'D:\Dev\dsh-desktop-dev\scripts\verify-manager-guard.ps1' -Action all -WaitSec 10
# dsh web 挂起全链路（NtSuspendProcess 冻结 → 壳 dump → manager 等回执后重启）：
"$U" 'D:\Dev\dsh-desktop-dev\scripts\verify-hang-dump.ps1' -Action hang
"$U" 'D:\Dev\dsh-desktop-dev\scripts\verify-hang-dump.ps1' -Action check -WaitSec 75
```

**`verify-hang-dump.ps1`** 用 `Add-Type` 内联 `NtSuspendProcess` 冻结真实 dsh web（免管理员、无需额外工具），
断言 session.log 的 `probe miss 3/3` + `dump saved` + `dshweb-hang-*.dmp`（实测 313 MiB）+ manager 的
`dump ready — restarting dsh`；`-Action state` 打印当前 URL/PID/壳状态。挂起 dump 全内存、体积大，壳内保留 2 份（2026-11-18 由 3 降为 2；单份实测可达 663MB）。

**busy 卡顿不抓 dump（2026-11-18 起）**：dump 前先用 `GetProcessTimes` 取两次 CPU（2.5s 窗口）；
忙（≥10% 单核）⇒ 记 `dsh web hang: busy stall (cpu N%) — skip dump` 并把 miss 清零（视为慢而非死）；
空闲/采样失败才按原路径抓。判定是纯函数 `web_dump::decide_hang_action`（`cargo test --lib` 覆盖），
`dump-web` 请求路径不变。真机验收两条：

```powershell
# 忙路径：inspector 忙循环 20s ⇒ 不得出现新 dump，日志有 busy stall，且 dsh web 未被重启
"$U" 'D:\Dev\dsh-desktop-dev\scripts\verify-hang-dump.ps1' -Action busy -BusySeconds 20
# 负向对照：壳用 DSH_HANG_BUSY_GATE=off 启动后，同样忙循环必须重新产生 dump
"$U" 'D:\Dev\dsh-desktop-dev\scripts\verify-hang-dump.ps1' -Action busy-control -BusySeconds 20
```

忙路径的忙循环经 shell 自带 node + inspector（`process._debugProcess(pid)`）注入 `Runtime.evaluate`，
脚本会先等过壳的 30s 启动宽限（否则是空测试），并断言确实出现过 `probe miss 3/3`——没有 miss 的通过不算通过。

**外部守护（G1，已装）**：`scripts/install-hang-guard.ps1 [-App prod|dev] [-AutoRestart] [-Uninstall]` 把
`dsh-hang-guard.ps1` 拷到 `%LOCALAPPDATA%\dsh-hang-guard\` 并在当前用户启动文件夹建隐藏窗口快捷方式
（免管理员）。**改了守护脚本要重跑安装器刷新副本**。守护默认 detect-only，日志
`%LOCALAPPDATA%\dsh-hang-guard-<app>.log`（2MB 轮转），证据 `%LOCALAPPDATA%\dsh-hang-<app>-<ts>\`。

**`verify-manager-guard.ps1` 动作**：`kill`（taskkill 掉 manager 并打印时间）/ `check`（等待后断言：
无自动重启、证据目录 + 5 个文件、summary 退出码 1/0x00000001、session.log 有 `manager exit:`、
`/shell/status` 的 `managerAlive=false` 与 `lastManagerExit.hex`）/ `status`（打印桥状态）/
`restart`（POST /restart 并等 manager 回来）/ `cleanup`（杀残留 node 树）/ `all`（kill+check）。
dev 数据目录 = `%APPDATA%\dsh.smoothly.desktop.dev`，证据 = `<runtime>\reports\manager-crash-*-genN\`。

要点（都是实测结论）：
- **UIAutomation 能穿透 WebView2**：DOM 按钮（新建会话/看板入口…）与壳注入的菜单栏按钮、
  `.edge-strip` 悬停条（`[Group] 显示菜单栏`）都在 UIA 树里；坐标是**物理像素**，菜单栏
  收起时其按钮 `BoundingRectangle.Y` 为负（实测 -55）——这就是"收起/恢复"的判据。
- **`PrintWindow(hwnd,hdc,2)` 可在不抢焦点**的前提下截窗口（DWM 合成内容，WebView2 有效）；
  ⚠️ **2026-10-16 实测的假阴性**：窗口被遮挡时合成器可能不产出完整帧，**顶栏的 GPU 合成图片层会缺**
  —— 截图里表现为"顶栏/左上 logo 消失"，而日志与页面内测量（`logoPx=128 logoDone=1 logoBox=20x20`）
  都说明它好端端在那儿。**判"看得见吗"之前先 `-Bring`**（`verify-dev-ui.ps1 -Action shot -Bring`：
  最小化再还原强制重绘，会抢焦点所以是可选开关）；顺序是 **① 日志/页面内测量 → ② 截图**，
  不要反过来把一张可能陈旧的截图当成产品缺陷的证据（上一轮交接卡的"看不到顶栏"就是这么来的）。
  截图落在 D 盘，WSL 侧 `/mnt/d` 只读可读，配 `read_image` 直接看。
- **真实点击验证**用 `SetCursorPos + mouse_event`（脚本自动复位鼠标）；同名控件（看板的"关闭"
  vs 壳窗口的"关闭"）必须用坐标区分——壳三键固定在右侧 x≈2495 起，取 `x < 2490` 即页面自己的按钮。
- PowerShell 脚本**保持纯 ASCII**（中文用 `[regex]::Unescape("\uXXXX")` 构造）：PS 5.1 按 ANSI
  解码无 BOM 的 UTF-8 文件，脚本里的中文注释/字面量会乱码甚至引发 ParserError。
- PS 5.1 两个数据陷阱（都已在脚本内规避）：**CimInstance 标量没有 `.Count`**（`Get-CimInstance`
  命中 1 条时 `.Count` 为空串，判断会误判为 0）→ 调用点一律 `@(...)` 包裹；**`Get-Content -Raw`
  按 ANSI 解码**，读 UTF-8 的 `summary.json` 会乱码并让 `ConvertFrom-Json` 报错 → 用
  `[IO.File]::ReadAllText($p, [Text.Encoding]::UTF8)`。
- PS 5.1 探活/时间两个陷阱：**`Invoke-WebRequest` 对 4xx/5xx 抛异常**（不像 curl/fetch 返回状态码）
  ——带 token 的 dsh URL 去掉 token 后恒 401，`catch { return $false }` 会让守护永远不 arm；要在
  `catch` 里读 `$_.Exception.Response.StatusCode` 判 2xx–4xx 为存活。**`[DateTime]::UtcNow` 不能和
  `Get-Process.StartTime`（本地时）相减**——差值为负会让"最近 2 秒"过滤命中所有进程。
- `[string]::Concat([char]...)` 在 PS 5.1 会抛 ArgumentNullException → 用 `[regex]::Unescape` 或 `+`。
- 置前不可靠（`AppActivate`/`UIA SetFocus` 实测失败），**不要靠抢焦点**，用 PrintWindow + UIA。

### 4.5 gh token 与 PR（agent 必读：**别用裸 `gh`**）

本项目按项目隔离 GitHub 凭据（详见 CONTRIBUTING「gh token（按项目隔离）」）：项目专用 fine-grained PAT 放在
`~/.config/gh-dsh-desktop/token`（600，`#` 注释行忽略），只授权 `karoc/dsh-desktop`，权限含 **Pull requests / Administration / Actions → write**。

- **开 PR / 调 GitHub API 一律用包装命令**：`./scripts/gh pr create …`（等价 gh，但带项目 token）。
- **裸 `gh` 会踩坑**：agent 的 bash 会话是非交互 `bash -c`，**direnv 不生效**（`.envrc` 不会被加载）→ `GH_TOKEN` 为空
  → gh 退回全局 `~/.config/gh/hosts.yml` 的 token，那枚**没有** PR 写权限 → `gh pr create` 报
  `403 Resource not accessible by personal access token`。
- **判定技巧（区分"token 缺权限"与"参数写错"）**：看响应头 `X-Accepted-Github-Permissions: pull_requests=write`
  —— 403 + 该头 = token 缺这项权限；**422 + 该头 = 授权已通过**（只是 head/参数不合法）。用无效 head 做探测即可零副作用验证：
  `./scripts/gh api -i -X POST repos/karoc/dsh-desktop/pulls -f title=probe -f head=no-such-branch -f base=main`
- `git push` 走 SSH key（`git@github.com:…`），与 token 无关；CI 用 `secrets.GITHUB_TOKEN`，也与个人 token 无关。

### 4.6 Rust 改动的本地验证必须覆盖 **host 目标**（别只跑 Windows 目标）

CI 的 `check` 作业跑的是 **host（ubuntu）** 的 `cargo clippy -- -D warnings`；而 WSL 本地为了绕过 `llvm-rc`
通常只跑 `--target x86_64-pc-windows-msvc`。**两者不等价**：只被 `#[cfg(not(target_os = "linux"))]` 分支引用的
函数/常量，在 Linux 的 lib 构建里就是 dead code → CI 红（2026-09-26 实录：`close_needs_confirmation` /
`close_confirmed` / `CLOSE_HIDE_ACTION` 三项）。

- 修法：`#[cfg_attr(target_os = "linux", allow(dead_code))]`（**不要**直接 `#[cfg(target_os = "linux")]` 掉——
  ubuntu job 还要跑纯函数的单测）。
- 机制自证（无需 GTK 依赖，`rustc` 即可）：`fn unused(){}` + `-D warnings` → 报 `never used`；加
  `#[allow(dead_code)]` → 通过。
- WSL 本地跑不了 host 目标（缺 GTK/WebKit 系统依赖，`cairo-sys-rs` 等直接失败）⇒ **Linux 侧只能靠 CI 判定**，
  推完必须看 `./scripts/gh pr checks <n>` 的 `check` 作业。

### 4.7 提交一律走 PR；误直推 `main` 的补救（2026-09-27 实录）

`main` 的分支保护**禁止 force-push**（`GH006: Cannot force-push to this branch`）但**不禁止**普通直推
（`enforce_admins` 关闭）——所以误直推一旦发生，**历史无法倒退**，唯一补救是两支 PR：

1. `revert` 走 PR 撤回该提交（撤回时**排除 `KANBAN.json``：看板是持久记忆不是代码状态，
   `git checkout HEAD -- KANBAN.json` 把它从 revert 里剔掉，否则看板内容会跟着回退）；
2. 再用分支 + PR 重新提交同一批改动（revert PR #57 + 重新提交 PR #58 就是这么做的）。

- **已有机制挡这一脚（2026-10-04 补，PR #74）**：`scripts/git-hooks/pre-commit` 在 `main` 上提交时**直接拒绝**。

  安装（每个 clone 一次）：`cp scripts/git-hooks/pre-commit .git/hooks/pre-commit && chmod +x .git/hooks/pre-commit`；

  确需直推时 `ALLOW_MAIN_COMMIT=1 git commit …`。写进这里的原因：第二次误直推发生在本节落地**之后** ——

  **纪律靠自觉会失效，机制不会**。

- **动手前先看分支**：`git branch --show-current` —— 改完一堆文件、且刚做过 `git checkout main` 时最容易踩。
- 普通 PR 的 `check`/`test` 会正常上报，走正常合并即可；`--admin` 只留给 release-please 的 bot PR。
- 直推 main 会触发全量 CI 兜底（`check`+`test`+`windows`+`linux`），内容仍会被验证，但"**没走评审**"这点 CI 弥补不了。

### 4.8 与 WebView2 内容交互：用 `invoke`，不要用 `click`（2026-09-29 dsh 0.2 回归实录）

`verify-dev-ui.ps1` 的两种点法在 **WebView2 页面内容**上结果相反（同一按钮、坐标落在 UIA rect 中心）：
- `-Action click`（真实鼠标移+点）→ **弹窗不消失**（试两次都无效）；
- `-Action invoke`（UIA InvokePattern）→ **立即生效**。

⇒ 走查页面内容一律用 `invoke`；`click` 只用于**本身就要验证鼠标命中路径**的场景（如壳顶栏悬停唤出）。
反例：`设置` 这类侧栏项**没有 InvokePattern**（`NO-INVOKE-PATTERN`），需要 click 或键盘——遇到就换目标或用键盘，别怀疑页面坏了。


**当 UIA 点不到页面内容时，用 CDP 驱动 headless Chrome 直连 dsh web**（2026-09-29 实测有效，绕开 WebView2 的 UIA 局限）：
```bash
# 1) Chrome 无头 + CDP（必须给大视口，否则侧栏不渲染）
"$PS" -Command "Start-Process 'C:\Program Files\Google\Chrome\Application\chrome.exe' -ArgumentList '--headless=new','--disable-gpu','--window-size=1920,1200','--remote-debugging-port=9335','--user-data-dir=C:\Temp\cdp-dsh','<dsh web url + token>'"
# 2) Windows 侧 node 连 CDP：Runtime.enable → Emulation.setDeviceMetricsOverride{1920,1200} → Runtime.evaluate 点按钮/读 innerText
& 'C:\Program Files\nodejs\node.exe' D:\Dev\_cdp.mjs 9335
```
要点：① `Emulation.setDeviceMetricsOverride` 必须设（默认 800×600 下侧栏不渲染）② 点击目标用「叶子节点 + `closest('button,[role=button],a,li')`」（SPA 无 `<a href>`）③ token 只放命令行/临时文件，**不落任何持久媒介**。
### 4.9 dsh 0.2 的 CLI / 首启差异（回归时踩到）

- **`dsh web` 不接受 `--profile`**：`dsh web --profile web` → `error: option '--profile <name>' … select a profile only once`。
  正确：`dsh web --patch <file> --no-open --host 127.0.0.1 --port 0`（**我们 manager 的启动参数本来就是对的**）；
  要 dump 配置仍用**全局形式**：`dsh --profile web --dump-config`（0.2 上实测可用，门禁就是这么调的）。
- **首启是两步引导**：`预览版说明`（按钮 `继续`）→ `添加一个 API Key 开始使用`（`稍后配置` / `保存并继续`）。
  自动化走查必须用 `invoke` 过这两步，否则侧栏控件在 UIA 里不可见、什么都点不到。
- **`settings.yaml` 的一次性迁移**：0.2 会把 `<home>/settings.yaml` **先改名 `.imported` 再逐段搬进 profile**；
  被拒的段只留在 `.imported`（不丢）。dev 首启要求重填 API Key 是正常的（dev 旧设置只有 `ui-onboarding`/`welcomeNoticeVersion`，密钥在 `.credentials.yaml`）。

### 4.10 本地验证的三个陷阱（2026-09-29/10-04 实录，踩过才写下来）

**① 复用 `CARGO_TARGET_DIR` 会让新构建带上旧 resources。** tauri 把 `src-tauri/resources/**` 拷进
`target/<triple>/release/resources/`，但**不会清理**目标目录里已有的旧文件。跨 checkout 共享一个 target
目录时，新构建的产物会残留旧 patch / 旧预装插件。本次实录：用共享 target 构建后，产物的
`patch/dsh-desktop.patch.yml` 还带着早已删除的 `desktop-plugin-console`、`plugin/` 下还留着
`@dsh-desktop/plugin-console` —— 于是"0.2 回归"其实跑在旧 patch 上（结论仍成立，但**测的不是当时的仓库代码**）。
对策：本地验证构建用**独立 target 目录**；或构建后核对
`target/*/release/resources/{patch/dsh-desktop.patch.yml,preinstalled/*/package.json,manager/*.mjs}`。

**② 先确认"启动的是哪个二进制"，再谈结论。** runtime 里预装插件的版本由**被启动的那个 app 的 resources**决定
（manager 每次启动从自己的 resources 同步）。本次实录：启动 9-25 的**已安装旧版** → runtime 从 turn-nav 0.4.6
**降到 0.4.4**；启动 `D:\Dev\...\target\release\dsh-desktop-dev.exe` → 升到 0.4.7。所以"插件版本不对"时先查
`Get-Process <exe> | Select-Object Path,StartTime` 与 `runtime/dsh.json` 的 `preinstalledVersions`，别先怀疑插件。

**③ 壳侧 manager 改动可以热更新，不必重建。** manager 是**运行时从 resources 读的 JS**
（`resources/manager/*.mjs`），把仓库 `src-tauri/resources/manager/*.mjs` 拷进产物目录即可让下次启动生效；
只有 `include_str!` 的 `resources/ui/shell-chrome.js` 与 Rust 代码才必须重新构建。**别把 rebuild 当验证手段**
（10 分钟一次，还不一定测到你想测的那段）。

### 4.11 Windows 实机验收配方（CDP 真实输入，2026-10-31 起）

需要验证**只在 Windows WebView2 里才成立**的行为（外链右键/中键、壳条幅、重试按钮、原生菜单）时，UIA 只能读、
不能发右键/中键，也不能把文本送进 composer（前台锁 + SendKeys 实测不可靠）。用「临时 CDP + 真实输入事件」：

**一次性准备（dev 树 `D:\Dev\dsh-desktop-dev`）**
1. PowerShell 更新：`git fetch origin; git checkout -f -B main origin/main; npm install; npm run bundle:dev`
   （WSL 对 /mnt/d 只读，写操作必须走 Windows 互操作）。
2. 给 `src-tauri/tauri.conf.json` 的 `app.windows[0]` 临时加 `"additionalBrowserArgs": "--remote-debugging-port=9333"`，
   重建。**必须 UTF-8 无 BOM**（PowerShell 5.1 `Set-Content -Encoding UTF8` 会写 BOM ⇒ tauri build 报
   `unable to parse JSON Tauri config`）；`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 环境变量**无效**
   （wry 会传程序化 additional args，env 被覆盖）。
3. 安装：静默安装器对**同版本会跳过覆盖**（实测 exe 时间戳不变）⇒ 停掉 dev 壳后直接
   `Copy-Item target\release\dsh-desktop-dev.exe "$env:LOCALAPPDATA\DSH Smoothly Desktop Dev\"`，再启动；
   `http://127.0.0.1:9333/json/version` 有响应即 CDP 就绪。

**驱动（Windows node 24，全局 `WebSocket`，零依赖）**
- `/json/list` 取 page target → WebSocket → `Runtime.evaluate`。
- **不要 `Page.navigate`**：壳的导航守卫会把非 live origin 弹回 dsh；要测页面交互就留在当前页注入
  （`document.body.appendChild` 一个 `position:fixed` 的 `<a target=_blank>`），用
  `Input.dispatchMouseEvent`（button=right/2、middle/4）发**真实输入**。
- 输入文本：JS `el.focus()` + `Input.insertText` + `Input.dispatchKeyEvent`（Enter）——不依赖 OS 焦点，
  在用户正用机器时也安全。
- 断言通道（按需组合）：① 本地 stub 的命中日志（外链是否真打开）② `dsh-desktop-session.log` 的
  `bridge: /shell/open-url` 行数 ③ 页面 DOM + **shadowRoot**（`document.getElementById('dsh-shell-chrome').shadowRoot`
  —— 壳条幅在这里，UIA 看不到）④ 顶层窗口枚举（原生菜单 = WebView2 进程出现 `Chrome_WidgetWin_1` 弹窗；
  fresh launch 基线无此窗口）。
- 收尾：revert `tauri.conf.json` → 重建干净 → 覆盖安装 → 停 dev 壳；**不要截图**（用户在用桌面时
  CopyFromScreen 会抓到前台别的窗口 —— 隐私 + 误证，实测踩过）。

**P2 鉴权误报设备验证（可复用）**
- dev 实例 `profiles/web/cordis.patch.yml`：`agent-default-model.provider=stub403` + `model=stub-model`；
  `stub403` provider 已存在（baseURL `http://127.0.0.1:41803/v1`、`apiKeyEnv: STUB_KEY`，`.env` 里有值）。
  **必须删掉 `reasoningEffort`**（stub 模型不支持 ⇒ 直接 `UNSUPPORTED_REASONING_EFFORT`，请求根本不出网）。
- 桩：HTTP 403 + `{"type":"server_error","code":"server_error","message":"..."}` ⇒ 页面「API 密钥无效」⇒
  壳条幅出现；负向对照用 404（非 AUTH）⇒ 条幅不得出现。**条幅状态（authShown）按页面存**：换会话不重置，
  负向对照需「新建会话 → Page.reload → 发消息」。
- 已知边界（2026-10-31 实测）：AUTH 失败态 dsh **不渲染任何重试控件**，壳「重试本轮」只能回退 toast
  「未找到重试入口…」——见看板卡 `card-d9ec479a`（文案过度承诺，待决策）。

## 5. Tauri 2 踩坑速查（本轮新踩，先查再写）
| 坑 | 真相 |
|---|---|
| 注入脚本顶层抛异常 = **其后整段静默死亡** | `w.eval()` 即使脚本抛异常也只报"派发成功"（JS 异常不回传），日志里一字没有。0.18.0 实测：`scheduleAuthProbe()` 抛 ReferenceError（定义被误插进函数作用域），其后的自愈/图标同步/菜单关闭**以及 window 级点击分发器**全没装上 ⇒ 顶栏先可见、"菜单点不开"、被 SPA 清掉后永久消失。对策：顶层动作走 `boot(stage, fn)` 隔离 + 引导上报（见 §2.2），并用 `npm run test:chrome-real` 的真实注入自检兜住（`test-shell-chrome.mjs` 因 TEST_HOOK 提前 return **测不到**这条路径）。⚠️ 注意 `boot()` 只买到"可见"，不买"不致命" |
| "全部空安全"式修复会漏行 | 2026-10-15 给契约块三行加了 `if (rootEl)`，**漏了 `captionPlan.dataset` 那一行**；2026-10-16 审计发现并用夹具复现 `Cannot read properties of null (reading 'dataset')`（契约开 + 最早期注入 ⇒ 与 0.18.0 同签名：host 在但只有 4 个按钮、自愈失效、契约静默降级）。修同类"补守卫"时按**同一作用域内的兄弟行逐行对照**，并让门禁真的走到那条分支（`test-chrome-real-init.mjs` 的 prefix 加 `__DSH_TITLEBAR_CONTRACT__=true;`，否则 dataset 永远走空转分支、门禁结构上看不见） |
| `main page load` 每秒成百上千行 = **导航守卫失控**（CPU 打满、确认窗都渲染不出来） | `on_page_load` 里"origin 不同就 `navigate(live)`"在**目标不可达**时紧循环：**失败的导航不会改变 webview 的 URL** ⇒ 判定恒真 ⇒ 导航→失败→再触发。0.18.2 及更早没有去重；0.18.3 起判定抽成 `nav_guard_decision` + 按 `nav_fallback_interval_secs` 曲线去重，并写 `nav-guard: navigate -> … (attempt N)`。**导航兜底自 F1 修复起有硬上限**（`NAV_FALLBACK_MAX_ATTEMPTS=8`）：终态日志是 `nav-fallback: terminal after N automatic reloads without client-ready; awaiting manual retry`，旧日志 `nav-fallback: giving up fast retries` **已删除**（它只覆盖定时器路径，别再按它排查）。恢复入口：chrome 条幅「重试加载」；环回桥 bind 失败时 chrome 拿不到状态，用**托盘菜单**「重试加载」/「刷新页面」（两者都会先清零终态）。看到 `nav-fallback: navigate` 最多 8 条即停属预期。触发条件很常见：dsh 启动失败 / 刚跑过「清理缓存」删了 `runtime/node_modules` / 升级出错 |
| Windows 菜单栏 | `Menu` 只在 macOS 渲染窗口菜单栏；Windows 仅托盘/上下文 → 自绘注入 |
| 远程页无 `__TAURI__` | tauri#11934；一切走环回桥，桥端口靠注入前缀传递 |
| `set_title` / notify-rust `app_id` | 接收 **`&str`** 不是 `Into<String>`；Windows 专属路径的错误只在 Windows 侧编译暴露（Linux cargo check 发现不了）→ 改了通用代码后必须等 CI windows job |
| E0716 | `app.state()` 临时值先 `let` 绑定再锁 |
| drag region | `data-tauri-drag-region` 是 JS API（本地页才有）；远程页用桥 `/window/drag`→`start_dragging` |
| 工具窗居中闪跳 | window-state 插件在窗口创建时 `restore_state` 会**覆盖 builder 的 `.center()`**（弹窗先闪一下居中、又跳回上次的旧位置）→ 工具窗（settings / plugins）用 `Builder::with_denylist(&["settings", "plugins"])` 排除跟踪；主窗口保留记忆 |
| 升级 dsh 后启动即崩（ERR_PACKAGE_PATH_NOT_EXPORTED） | pnpm 的 hoisted 安装**不清理嵌套目录**：`<pkg>/node_modules/@deepseek-ai/` 下留着上一版的内部包，Node 解析嵌套副本优先 → 子路径导出缺失。实测 0.1.5-rc.2 → 0.1.6-alpha.2 后 `dsh-session-persistence-jsonl` 下留了 3 个旧包。壳在升级后 + 每次启动调 `removeStaleNestedDshPackages()` 只删这些副本（判据：嵌套版本 ≠ 父包版本；`@deepseek-ai/*` 同版本发布）。**别改成 `rm -rf node_modules` 重建** —— 安装失败会把「有点脏」变成「没有 dsh」 |
| 外网 / registry 访问 | **一律走 npm / curl 的传输，不要裸 `fetch`**：Node 的 fetch 不读 npm 的 `.npmrc` 代理配置，且代理变量与 `NODE_USE_ENV_PROXY` 在**进程启动时**采样（脚本内再设无效）。2026-09-22 一天内因此踩到三处：`audit-preinstalled` 在零数据上打印通过、`release-body` 把 dsh 版本写成裸 `unknown`、`fetch-node` 全新构建下不到 Node（一直没暴露是因为二进制已缓存）。判据 grep：`grep -rn "fetch(" scripts/` |
| 插件管理放哪 | **不放壳里**（2026-09-21 起）：dsh 0.1.6-alpha.2 自带插件管理（Web 侧边栏 Plugins 页），壳内自建管理会与它双写同一份 profile 状态。壳只保留不依赖 dsh 的安全网「停用全部第三方插件…」（`disable_third_party_plugins`，备份后回退 bundles） |
| 构建日期/版本信息 | `build.rs` 用 civil_from_days 算法（无 chrono）输出 `cargo:rustc-env=DSH_BUILD_DATE`，注入前缀带 `__DSH_BUILD_DATE__`，壳内「关于」弹窗展示 |
| dev 配置合并 | `--config` 深合并数组整体替换；version 不许覆盖（与 Cargo.toml 强制一致） |
| 单实例互斥名 | `{identifier}-sim`（Windows），改 identifier 即隔离 |
| 启动闪命令窗口 | **任何**从壳 spawn 的控制台程序（powershell.exe / taskkill / reg.exe / node.exe / 卸载器）都必须 `no_console_window()`（`creation_flags(0x08000000)` = CREATE_NO_WINDOW）。`powershell_lines()` 是重灾区——cleanup 后台扫描 + launcher `checkLegacy`（`legacy_process_running`/`shortcut_target`）每次启动都会跑，漏配就闪黑窗。Node 侧（manager）对应 `windowsHide: true`。新增任何 `Command::new` 后 grep 自查：`grep -n "Command::new" src-tauri/src/lib.rs` 逐个确认已配 |
| dev 安装后行为没变（装了新版仍是旧行为） | NSIS 静默安装**跳过被占用的 exe**：应用还开着时安装会成功但 exe 不替换（本次实测：安装的 exe 哈希 ≠ 新构建、时间戳更旧）。流程：`Stop-Process -Name dsh-desktop-dev -Force` → 安装 → 核对 `Get-FileHash` 与构建产物一致 → 再启动。临时验证也可直接 `Copy-Item target\release\dsh-desktop-dev.exe <安装目录>` 覆盖（仅 dev）。 |
| 视觉现象"无法远程确认"（部分已证伪） | 壳窗口的**布局/遮挡/点击命中**可经 interop 自动验证，不必等用户：`scripts/verify-dev-ui.ps1 -Action dump\|shot\|invoke\|click\|hover`。关键事实：**UIAutomation 能穿透 WebView2**（DOM 按钮、壳注入的菜单栏按钮/悬停条都在 UIA 树里，坐标为物理像素，收起时 y 为负值）；`PrintWindow(hwnd,hdc,2)` 能在**不抢焦点**的前提下截 DWM 合成内容。仍须用户亲测的只剩：动效观感、多显示器/DPI 差异、真实拖拽手感、黑屏时序类现象 |
| `:host.cls` 复合选择器在 Chromium 不匹配 | 实测 `:host.fullscreen-hidden { ... }` 完全不生效（`getComputedStyle(host)` 仍是基础值），**只有 `:host(.cls)` 函数式可靠** —— 壳内所有 host 状态样式一律用函数式 |
| 收起把手按状态切 `display` → 无限显示↔隐藏循环 | 收起瞬间把手（`.edge-strip`）在静止鼠标下重新出现会触发**合成 mouseenter** → 唤出 → 3s 收起 → 又出现 → ……死循环（Chromium 实测）。**把手必须常驻**（不切 display/pointer-events），只在收起态给悬停底色提示 |
| Windows 本地页 URL 是 `http://tauri.localhost/` | WebView2 不支持自定义 scheme，Tauri 2 在 Windows 用 `<scheme>.localhost` 代管；判定本地页必须同时认 `tauri://` 与 `*.localhost`（`is_shell_local_url`）。只写 `scheme()=="tauri"` 在 Windows 恒 false |
| setup 阶段 `w.url()` 是 `about:blank` | 窗口刚建、尚未导航；把它当启动页 URL 会让"故障回退导航"落到 about:blank 黑屏。权威采集点 = `on_page_load`（真实加载完成） |
| 判活/取退出码 | `Child::try_wait()` 是权威信号且**状态被缓存**（后续再调用仍返回同一退出码）；`child.is_some()` 判活是错的（进程死了句柄还在）。`stop_child` 必须先 `try_wait`，否则会对已退出（可能被复用）的 PID 再 `taskkill` |
| 故障事件与页面导航的时序 | `server-down` 之类的 emit 发生在"导航回启动页"之前，新加载的页面**收不到**该事件 → 页面必须主动 `invoke` 一次状态查询，否则停在"正在启动…"的假象上 |
| windows crate 的 feature 门控 | 函数是否可用由它引用的类型决定：`MiniDumpWriteDump` 需要 `Win32_System_Diagnostics_Debug` **+** `Win32_Storage_FileSystem` + `Win32_System_Kernel` + `Win32_System_Memory`；`CreateFileW`/`CreateJobObjectW` 因 `SECURITY_ATTRIBUTES` 还需要 `Win32_Security`。少一个就报 "no `X` in `Y`"（Linux 侧 cfg 掉，CI 的 ubuntu check 发现不了）→ 改 FFI 后必须在 Windows 本地 `cargo check` |
| windows 0.61 常量/签名 | `GENERIC_WRITE` 在 `Win32::Foundation`（不在 `Storage::FileSystem`）；`OpenProcess` 第二参是 `bool` 不是 `BOOL`；`MiniDumpWriteDump` 返回 `Result<()>` |
| HANDLE 不能进 Tauri state | `HANDLE` 是裸指针，非 Send/Sync → 用 `AtomicUsize` 存原始值，用时 `HANDLE(v as *mut c_void)` 还原；job 句柄要活到进程结束（句柄关闭 = kill-on-close 触发） |
| Job Object 与 dsh 兼容 | 只设 `KILL_ON_JOB_CLOSE` + `BREAKAWAY_OK`，**不设** UI 限制：dsh 自己会 `AssignProcessToJobObject`（嵌套 job）和可能的 breakaway spawn，限制住会让它启动失败。失败只记日志，别让壳起不来 |
| dump/取证类"回执"必须绑定完成 | 去重命中就回执 → 等待方（manager）会抢先杀掉被挂起进程，dump 归零（实测 OpenProcess 0x80070057）。回执只能在**写盘完成后**发；等待方再配上"最近回执时间"容忍相位差 |

## 5.5 桥的准入与危险动作确认（2026-09-25 起，改桥前后必读）

**准入（`bridge_request_decision`，lib.rs 纯函数）**：`Host` 必须精确等于
`127.0.0.1:<当前桥端口>` / `localhost:<当前桥端口>`；`Origin` 缺省放行、出现须在白名单
（`tauri://localhost`、`http://tauri.localhost`、回环任意端口）；**非 GET/HEAD/OPTIONS
必须带 `X-DSH-Shell: 1`**。响应头由 `bridge_cors_headers(origin)` 生成（**不再通配
`*`**，`Allow-Headers` 含 `content-type, x-dsh-shell`）。

- 新增桥 POST 端点时：调用方（`shell-chrome.js` 的 `bridge()` 或插件）自动带头 ✅；
  但如果你在别处手写 `fetch` 打桥，必须自己加 `'X-DSH-Shell': '1'`，否则 403。
- 改白名单/新增头时**必须同步改两处**：`bridge_origin_allowed` 与 `Allow-Headers`；
  漏改 Allow-Headers 的症状是"浏览器预检通过不了 → 远程页整条壳菜单静默失效"。
- 只读 GET 端点不受影响。

**危险动作（`dangerous_bridge_action` 表 + 确认窗）**：表里的端点桥**不执行**，只登记
一次性槽位（一次一个 / 60s 过期 / 同动作去重）并打开壳确认窗 `src/confirm.html`，立即
返回 `202 {pending:true}`；执行发生在 `resolve_pending_action`（**必须
`#[tauri::command(async)]`**，同步命令会冻住主线程 = 确认窗自己点不动）。

- 加危险端点 = 三处同改：① `dangerous_bridge_action` 表（文案由 Rust 生成，调用方只能
  给 action id）② `execute_danger_action` 的执行分支 ③ chrome 的 `ACTIONS` 标 `confirm: true`
  （契约测试会双向核对：标了 confirm 的桥路径必须在表里，表里的关键路径必须能执行）。
- 只有 `tauri:` 协议的 launcher/settings 面板与托盘走 IPC、**不经确认窗**；**Windows 上主窗口是
  `http://tauri.localhost`（`shell-chrome.js` 判 `protocol==='tauri:'` 为 false）→ 走桥 → 经确认窗**。
  "本地页不经确认窗"这句因此有平台差异（2026-09-27 评审澄清；行为上更严，无害）。
- 改 window-state denylist 时记得 `["settings", "confirm"]` 一起；确认窗的权限在
  `capabilities/launcher.json` 的 `windows` 里，漏加 = invoke 不可用。

**关窗语义**：Windows 首次隐藏到托盘前确认一次（标记 `<app_data>/background-close-confirmed`，
合成动作 `close-hide`）；Linux 最小化、不确认。

## 5.6 升级归因与顶栏契约（两个 flag 的边界）

- `<runtime>/upgrade.json`：manager 安装成功后原子写（只在确有旧版本时写，同一
  `(from,to)` 失败累加 `attempts`，回退记 `kind='rollback'`）；壳随 `manager-exit` 上报、
  页面 `POST /alive` 时删除。启动页在 `attempts < 2` 时才给「回退到 vA」（**只切版本，
  不还原数据**）。
- `dsh.json` 的 `webview.titlebarContract`（默认 **false**）：开启后
  `computeCaptionPlan(true)` → 不推挤 + `html[data-windows-titlebar]` +
  `--dsh-windows-titlebar-height: 40px` + `:host(.caption)`（`.bar` 透明 +
  `pointer-events:none`，**只能加在 `.bar` 上**：加在 `:host` 会让下拉/模态点不动 —— 真
  Chromium 实测）。菜单起点 `var(--dsh-windows-menu-start, 48px)`；拖动/双击挂显式
  拖动区；注入晚于首帧，切换后必须刷新。
- 本机（WSL/Linux）**跑不了 Windows 二进制**：Rust 侧只能
  `PATH=<llvm-rc 桩>:$PATH cargo check/clippy --target x86_64-pc-windows-msvc --lib --tests`；
  纯函数单测可用"机械抽取 + `rustc --test`"在本机真实执行（见计划文档 §10）。

## 6. 验证与门禁

- 快速契约：`node scripts/test-shell-chrome.mjs`（vm 沙箱加载 chrome 暴露配置——文件内有
  `__DSH_CHROME_TEST__` 测试钩子，命中则只暴露不渲染；断言菜单 id ↔ ACTIONS ↔ lib.rs
  桥端点/命令注册三方不漂移 + dev identity 配置 + **manager 看护契约**：退出处理区域不得出现
  `start_server`/`restart_server`/`Command::new`（D1 不自动重启）、`stop_child` 必须先 `try_wait`、
  `/shell/status` 字段名、`is_shell_local_url`）。
- 全量：`npm test`（**13 套**：manager/代理/通知插件/壳契约/副本一致性/启动页与扫描 + 清单门禁
  `test-manifest-consistency.mjs` + overlay 目标行门禁 `test-patch-targets.mjs` +
  升级标记 `test-upgrade-marker.mjs`；慢速行为测试 `npm run test:slow` 走 CI 的 linux job）。
- 改 chrome 渲染逻辑后：用最小 DOM 桩跑渲染路径（createElement/attachShadow/querySelector 等
  手写桩，注意 createTextNode 也要桩；断言宿主/下拉数/按钮数）。
- Rust 单测：`cargo test --manifest-path src-tauri/Cargo.toml --lib`（纯逻辑：证据目录写入/保留、
  退出码语义、ISO 时间、日志尾读；CI 也跑）。**宿主机 Windows 有 cargo**（`%USERPROFILE%\.cargo\bin\cargo.exe`，
  经 interop 在 `D:\Dev\dsh-desktop-dev` 里跑，不必等 CI）——改 Rust 后先本地 clippy+test 再推。
- CI：`cargo check`（ubuntu，系统依赖齐全）→ windows（NSIS + 布局断言 + runtime smoke，**真正的
  编译门禁，Windows 专属代码错误在这暴露**）→ linux。`linux-smoke` 是 main 上**既有的失败**
  （空日志，与改动无关，不阻塞），别被它误导。
- 行为验证：dev 包实机（§4.4 的 `verify-dev-ui.ps1` + `verify-manager-guard.ps1`），
  **不要交给用户肉眼验收**——用户明确要求 agent 自己装包、启动、kill、断言。

## 7. 维护（常用常新）

**触发更新的场景**：加/改壳菜单或桥端点、改顶栏交互、改开发版身份逻辑、新踩 Tauri 坑。

每次改动后：
1. 同步更新 `SHELL_MENUS`/`ACTIONS` 与 `scripts/test-shell-chrome.mjs` 的断言（契约测试就是
   "常新"的守护，别让它漂移）。
2. 新踩的坑追加到 §5 表格（一行）。
3. 流程/路径变了（如部署目录、产物名）同步改 §4 与 README「开发版」小节。
4. 发布正式版后：`git pull` 同步 `D:\Dev\dsh-desktop-dev`，下次出开发版前先确认最新。

自检命令（改动后跑一遍）：
```bash
node scripts/test-shell-chrome.mjs          # 契约
npm test                                     # 全量（可选，慢）
git status --short                           # 确认无意外文件
```

### 7.1 工作区纪律（提交与清理；违反会造成不可逆损失）

本仓库的工作区经常**同时存在多个会话/多轮的未提交改动**。清理前必须分类，破坏性操作
只作用于自己那部分：

1. **先看清再动手**：`git status --short` 逐项定性 —— ① 本会话产出 ② 更早会话遗留
   （典型形态：只热部署到宿主机、仓库侧从未提交）③ 派生物（dump/会话转录/临时目录）。
   **②一律不动**：有价值就提交，拿不准就问用户。
2. **禁止把破坏性命令放进 `||` 兜底链**。真实事故（2026-09-19）：
   `git checkout -b main origin/main 2>/dev/null || { git checkout main && git reset --hard origin/main; }`
   —— 因本地分支已存在而走了兜底，**静默**丢弃 4 个文件的未提交改动（含
   `scripts/dsh-hang-guard.ps1` 的 `-WaitForAppSec`，当时宿主机热部署版是唯一残留）。
   同步远端只用 `git merge --ff-only origin/main`（拒绝快进即报错，不做任何破坏）；
   诊断与清理分步执行，命令里别吞 stderr。
3. **热部署必须与提交配对**：把 manager/guard 改完拷到宿主机后立刻提交 —— 否则仓库成了
   落后的一侧，下次重装/升级就把它回退掉（`server-manager.mjs` 有真源/副本契约，见 §4.2）。
4. **git 救不了未提交内容**：`reflog` 只记 HEAD 移动，不含文件内容；`fsck --lost-found`
   的悬空 blob 只在内容曾被 `git add` 过时才存在（两条路都实测验证过，均无）。
   恢复顺序：**带外副本**（宿主机部署目录 `%LOCALAPPDATA%\<dir>\`、安装目录、已发布产物）
   → git 层 → 按 Note 重实现；恢复后**逐行 diff 验证方向**（只能"副本 ⊇ 仓库版"，
   绝不能把旧逻辑倒灌回仓库）。
5. 提交一律走 PR（`gh` 在本仓库走项目级 token，见仓库根 `.envrc`；非交互 shell 需
   `direnv exec . gh …`）。**`main` 的必需检查对 admin 直推无效**——直推会静默跳过门禁
   （GitHub 只回一行 `Bypassed rule violations`）。

完整记录与决策依据：`.agents/notes/implemented/process/2026-09-19-workspace-cleanup-discipline.md`。

真源：本文件（仓库 `.dsh/skills/`，dsh-skill-filesystem 自动发现 project-dsh 层）。相关技能：
- 安装/启动排障 → `windows-desktop-shell-debugging`
- 预装插件版本同步 → `dsh-preinstalled-plugin-sync`
- 外部 dsh 插件开发 → `dsh-plugin-development`

## 8. 相关产物

- `src-tauri/resources/ui/shell-chrome.js` —— 顶栏全部前端（SHELL_MENUS/ACTIONS 定义点）
- `src-tauri/tauri.dev.conf.json` + `package.json` 的 `bundle:dev` —— 开发版打包
- `scripts/test-shell-chrome.mjs` —— 壳↔壳契约测试
- `src-tauri/src/lib.rs` —— `inject_shell_chrome` / `window_control` / `get_shell_state` /
  `toggle_dev_mode_impl` / `disable_third_party_plugins`（插件安全网）/ `toast_clsid` / 桥端点
- `docs/archive/2026-09-21-dsh-0.1.6-alpha.2-upgrade-plan.md` —— 0.1.6-alpha.2 升级方案（含壳内
  插件管理整体移除的决策、移除清单、能力对账与验证计划）
- 验收清单：README「壳菜单栏」「开发版」小节（Windows 实机：拖动/三键/Aero 最大化图标/SPA 自愈）
- `scripts/verify-dev-ui.ps1` —— dev 壳 UI 自动验收（dump / shot / invoke / 点击，WSL interop）
- Windows 实机验收记录：`.agents/notes/implemented/testing/2026-10-31-windows-dev-shell-link-acceptance-cdp.md`
  （外链右键/中键）与 `.agents/notes/implemented/testing/2026-10-31-auth-hint-device-verification-403-stub.md`
  （403 误报提示 + 重试按钮实测）
