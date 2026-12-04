---
name: windows-desktop-shell-debugging
description: "排障 Windows 桌面壳（Tauri + 内置 Node 运行时 + 安装/升级/冷安装）的\"装不上/启动失败/安装卡死\"类问题。覆盖：如何通过 WSL 挂载直接读取 Windows 宿主机的应用运行时、manager.log、代理配置与 node_modules 现场；如何用受控实验隔离\"包管理器挂起\"的变量（代理/镜像/工具/Node 版本）；如何端到端验证修复。当用户报告 Windows 版安装卡住、`launch failed: not installed`、升级后白屏/服务退出、冷安装长时间无进展时使用。不要用于纯前端/非 Tauri 项目的调试。"
---

# Windows 桌面壳安装/启动排障技能

来源：karoc/dsh-desktop 的 0.3.0→0.3.3 实战（"删本地数据后冷安装卡死"→"半截安装"→"npm 对 monorepo 树挂起，改 pnpm 根治"）。本技能把**能复用的方法论**沉淀下来，任何"Windows 上装了/升级了但起不来"的问题都先按这个走。

## 0. 先拿到 Windows 宿主的"现场"，不要靠猜

用户机器如果开了 WSL（大多数开发者环境有），**直接从 Linux 侧读 Windows 文件系统**，比让用户贴日志快一个数量级：

```bash
/mnt/c/Users/<user>/AppData/Roaming/<app-identifier>/   # 应用数据（Tauri: %APPDATA%）
/mnt/d/Dev/<repo>                                       # 用户在 Windows 的仓库
```

- 关键文件：`<data>/runtime/manager.log`（进程日志，含每次安装的失败原因）、`proxy.json`（上游代理配置）、`dsh.json`（壳清单）、`node_modules/<pkg>/package.json` 与 `lib/bin.js`。
- 判定 dsh 安装状态三分类：`package.json` 缺失 = 未装；`package.json` 在但 `lib/bin.js` 缺 = **半截安装**（被中断的 reify 留下）；都在 = 已装。
- 查 Windows 进程/端口（WSL interop）：`cmd.exe /c "netstat -ano | findstr :PORT"` 拿 PID，`powershell.exe -NoProfile -Command "Get-Process -Id PID | select ProcessName,Path"` 认进程（如 `verge-mihomo` = Clash）。

## 1. 诊断链（按顺序，别跳步）

1. **读完整 manager.log**（不只是启动页 5 行字幕——它只留最后 5 行，真相在文件里）。
2. **读配置文件**：`proxy.json`（是否把 registry 路由进了上游代理）、`dsh.json`。
3. **看现场状态**：`node_modules` 里有什么、dsh 包是否半截、`.pnpm`/`.npm` 缓存里有没有半成品。
4. **看进程/网络**：包管理器子进程还活着吗？CPU 是空转还是干等？连接建到哪一步？
5. **受控实验**（见 §2）定位根因。
6. **端到端验证修复**（见 §4），不是只跑单元逻辑。

## 2. 包管理器"安装挂起"的变量隔离（核心方法论）

症状"装到一半没输出"有无数可能。用**每次只动一个变量**的对照实验定位：

| 变量 | 对照 |
|---|---|
| 代理 | 直连 vs 走上游代理（Clash 等）——注意：绕过一个代理层 ≠ 全链路，真实链路可能是 npm→壳内代理→上游代理→镜像 |
| 镜像 | npmjs vs npmmirror |
| 包管理器 | **npm vs pnpm**（最重要） |
| Node 版本 | Node 22 vs 24 |
| npm 版本 | npm 10 vs 11 |

**关键教训：npm 的依赖解析器对"monorepo 型依赖树"会静默无限挂起**——即几十个互相依赖的 scoped 包（如 `@deepseek-ai/dsh` 的 55-61 个 `@deepseek-ai/*` 包）。特征：
- npm 调试日志停在 `silly placeDep` 后**不再发任何网络请求**（`NODE_DEBUG=http` 确认无新 outgoing message）；
- CPU 空转/干等、无任何输出、任何 registry/代理/Node/npm 版本都复现；
- **换 pnpm 同一个包 5.9s 装完**（dsh 自己就是 pnpm monorepo）。
- 判定法：`npm install <小包>`（如 commander）419ms 正常 + `npm install <目标包>` 挂起 → 是树的问题，不是环境。

看 npm 在干什么的三个工具：
- `~/.npm/_logs/*-debug-*.log`（npm 自己的详细日志，含 `fetch manifest` / `placeDep` 进度与停点）；
- `NODE_DEBUG=http npm ...`（确认是否还在发请求）；
- `npm install` 加 `--loglevel=http`（manager 侧用 `--loglevel=http` 流式）。

## 3. 常见"装了还是起不来"的三层原因（按出现频率）

1. **半截安装**：被 kill 的 reify 留下 `package.json` 无 `lib/bin.js`。修复要"双检"：`dshInstalled = package.json 存在 AND lib/bin.js 存在`；自动安装闸门和"已是最新"跳过都要用它；破损时先物理删掉包目录再重装（npm 可能认为同版本已 reify 而跳过重新解压）。
2. **包管理器对依赖树挂起**（§2）：把 dsh 这类包的安装切到 pnpm，并用 `pnpm-workspace.yaml` 的 `allowBuilds` 放行原生 postinstall（koffi/node-pty 等；npm 11 对应 `.npmrc` 的 `allow-scripts`）。
3. **网络/镜像/上游代理**：`--fetch-timeout`（npm 11 是 socket 空闲超时，慢速流式下载不受影响）+ registry 降级链 + 无输出卡死检测（如 180s 无输出即 kill）。

## 4. 端到端验证（必须做）

不要只改代码 + 跑单测。用"真实 manager + 空 runtime + 真实 registry"复刻用户场景：

```bash
node scripts/server-manager.mjs \
  --runtime-dir <空runtime> --resource-dir <resources> --patch <patch> \
  --cwd <tmp> --home <tmp>/home --registry https://registry.npmmirror.com
```

断言：`install-status done` + dsh 启动上报 `"t":"url"` + 页面含注入插件（curl `/` 找 `__DSH_BOOT__` 与插件名）。dsh 的插件注入走 profile 模块向上解析，pnpm isolated 布局（`.pnpm` 符号链接）不影响它——**已验证**。

## 5. 沙箱/环境坑（本技能踩过，别再踩）

- **只读 HOME**：沙箱 HOME 只读 → npm 报 `EROFS .../_cacache`，先设 `HOME=<可写目录>` 再跑 npm/pnpm。
- **`/tmp` 每次命令被清**：跨命令的临时文件放 workspace，别放 /tmp。
- **pnpm 向上找 workspace**：在仓库子目录跑 `pnpm install` 会向上找到 `pnpm-workspace.yaml` 并把整棵树装进仓库根 `node_modules`，污染仓库（还会改写 package.json/lockfile！）。测试目录自建 `pnpm-workspace.yaml` 或删掉仓库根的多余 workspace 文件。
- **管道吞退出码**：`timeout 120 cmd | tail` 的 `$?` 是 tail 的，不是 cmd 的——要 `$PIPESTATUS` 或重定向到文件再取码。
- **`pkill -f` 自杀**：模式匹配到当前命令自身的命令行会 kill 自己，改用精确 PID。
- **npm debug 日志中的 `fetch manifest` 顺序**与显示顺序可能不一致（显示节流 300ms），以日志为准。

## 6. 相关产物

- `scripts/diagnose.ps1`：Windows 一键诊断（装在哪、装了什么版本、dsh 状态分类、manager.log 标记、30s 实跑 manager）。**保持纯 ASCII**（Windows PowerShell 5.1 把无 BOM 的 UTF-8 当 GBK 读，中文会炸解析）。
- `scripts/smoke-windows.mjs`：Windows 运行时冒烟（真实 manager 冷安装 + 报 URL），CI 发布门禁用。
- 发布检查清单见仓库 `ENGINEERING-NOTES.md` 相关章节。

## 7. 反模式

- 只改"超时/检测"不解决根因：卡死检测能把"20 分钟静默"变"3 分钟报错"，但**装不上还是装不上**——要找到"为什么解析器挂起"并用能装的工具（pnpm）替换。
- 在用户机器上反复让用户跑命令贴日志：先尝试 WSL 直读现场。
- 把"勾选框/卸载器行为"当成自己的 bug 修：Tauri NSIS 模板的行为（如"删除应用数据"勾选框）是上游无条件默认，先用自定义 NSIS 模板评估成本再决定是否 fork，别默认是我们的问题。

## 8. dsh 启动器 flag 顺序坑（--no-open 引发 unknown option '--patch'）

`dsh web` 的启动器**解析到第一个它不认识的 flag 就停止**，把剩余参数原样透传给被启动的应用。
所以**启动器自己的 flag（`--patch`、`--profile`）必须放在 web 应用的 flag（`--host`、`--port`、`--no-open`）之前**。
否则 `dsh web --no-open --patch x.yml` 会让 `--patch` 被透传给 web 应用 → `error: unknown option '--patch'`。
正确顺序：`dsh web --patch x.yml --no-open --host 127.0.0.1 --port 0`。这也是"桌面壳要用 `--no-open` 防止默认浏览器被打开一遍"时的必踩坑。

## 9. 宿主机实操速查（2026-09 黑屏/升级/导航多轮实战沉淀）

排障时**直接在宿主机上操作**（WSL 直读 + Windows interop + 本地构建），比等 CI/让用户贴日志快一个数量级。以下全是踩过弯路的正确姿势。

### 9.1 Windows interop 调用（最关键，绕路最多）

- WSL 里调 Windows exe：`/mnt/c/Windows/System32/<exe>` 全路径；`powershell.exe` 不在 PATH 时同理。
- **PowerShell 输出编码**：powershell 对管道输出 UTF-16LE，直接看乱码。**统一方案 = EncodedCommand**（绕开所有引号/中文/$ 转义）：
  ```bash
  PS='<PowerShell 代码>'; ENC=$(printf '%s' "$PS" | iconv -f utf-8 -t utf-16le | base64 -w0)
  /mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe -NoProfile -EncodedCommand "$ENC"
  ```
- **输出到文件再读**（跨域最稳）：PS 里 `... | Out-File (Join-Path $env:TEMP "x.txt") -Encoding utf8` → WSL 侧 `cat /mnt/c/Users/<u>/AppData/Local/Temp/x.txt`。中文输出必须 UTF-8 BOM（PS 5.1 无 BOM 按 GBK 读 → 乱码/解析崩）。
- **cmd.exe 继承 WSL UNC 工作目录会崩**（"当前目录无效"）→ 先 `Set-Location 'C:\'` 再 `cmd /c ...`。
- **WSL 环境变量不传给 Windows 进程**（除非 WSLENV）→ 手动传 env 用 `Start-Process` + 先 `$env:VAR=...`，或在 PS 内设环境变量。
- **9p 只读挂载**：`/mnt/c`、`/mnt/d` 只读 → 写 Windows 侧必须经 PowerShell（Windows 用户身份）；在 WSL 侧改文件则放 workspace。

### 9.2 宿主机状态速查

```bash
# 进程（壳/node）：
PS='Get-CimInstance Win32_Process | Where-Object { $_.Name -match "^dsh|^node" -and $_.CommandLine -match "dsh|manager|web" } | ForEach-Object { $_.ProcessId.ToString()+" | "+$_.Name+" | "+$_.CreationDate.ToString("HH:mm:ss") } | Out-File ...'
# 壳 exe 版本：
(Get-Item "C:\Users\<u>\AppData\Local\DSH Smoothly Desktop\dsh-desktop.exe").VersionInfo.FileVersion
# 当前 dsh web 端口（manager.log 尾部 URL 行）
```

### 9.3 日志与转录（三处现场）

- `%APPDATA%\dsh.smoothly.desktop\dsh-desktop-session.log`：壳侧（epoch 秒；`date -d @ts` 换算）
- `%APPDATA%\dsh.smoothly.desktop\runtime\manager.log`：manager（UTC ISO；+8 转本地）；关键行：`dsh web:` URL、`watchdog:`、`report-url:`、`update failed:`、`dsh exited with code`
- `%APPDATA%\dsh.smoothly.desktop\runtime\dsh-home\sessions\<ws>\<sid>\session.jsonl.zstd`：**会话转录，多帧 zstd**（每次落盘一帧，魔数 `28 B5 2F FD` 切帧）→ 用内嵌 node（`DSH Smoothly Desktop\resources\node\win32-x64\node.exe`）的 `node:zlib` `zstdDecompressSync` 逐帧解压后 grep——**这是"死前最后动作"的唯一权威来源**（工具调用/时间戳/崩溃恢复标记）
- 崩溃恢复语义：会话被非正常中断后，重启的新 web 会补写 `turn/end reason:interrupted` + `session/end-seed`（**复用最后事件时间戳**）——看到"interrupted"≠用户停止，是崩溃恢复修补。
- watchdog/崩溃产物：`runtime/reports/`（node report + watchdog dump dshweb-*.dmp）；`%LOCALAPPDATA%\CrashDumps\dsh\`（WER LocalDumps，需管理员配置 HKLM）。

### 9.4 黑屏/导航类问题（本季最重灾区）

**机制**：壳冷启动 → WebView2 初始化需数秒 → manager 1.5s 就报 dsh web URL → **Rust `w.navigate()` 在窗口就绪前调用会丢失** → 界面停黑色启动页（黑屏）；"重启 dsh 服务"时窗口已就绪 → navigate 成功 → 恢复。**web 服务本身健康**（看 URL+watchdog 即可区分，别误判成服务挂）。

**判据**：
- `session.log` 有无新 `client-ready`（=webview 到达 dsh 页）：有=导航成功；无=仍黑屏
- watchdog miss 行：区分"web 不响应"vs"导航问题"（web 响应正常但黑屏 = 导航问题）

**治本机制（已在壳内）**：Rust 导航兜底守护线程（每 2s：主窗口仍在本页且有 live URL → 强制导航）+ 首启 URL 索要（`report-url`：壳启动早期向 manager 重发 URL，防首个 URL 事件在 stdout reader 就绪前丢失）+ launcher 轮询（`get_shell_state.liveUrl`）。**出现黑屏先查这三层是否工作**（manager.log 的 report-url 行、session 的 client-ready）。

**0.1.2-rc.1 起的两个 dsh 侧回归（壳必须适配）**：
- `--patch` 空格路径截断（`C:\...\DSH Smoothly Desktop\...` 被按空白切）→ manager 把 patch 复制到无空格路径（`<runtime>/dsh-desktop.patch.yml`）再传
- web URL 带 `?token=` → **watchdog/导航快照必须保留完整 URL**（URL_RE `\d+[^\s]*`），存活判定放宽到 2xx-4xx（401/404 也是"在听"）

### 9.5 升级/安装侧新坑（2026-09）

- **真源/副本漂移（发布内容错的元凶）**：manager 真源是 `scripts/server-manager.mjs`，`sync-resources.mjs` 构建时覆盖到 `resources/manager/`（tauri 打包副本）。**改 manager 必须改 scripts/ 真源**，否则 CI 构建的安装包是旧版（0.5.0/0.6.0 实测：用户装新版反而回退旧 manager → 症状加重）。git 里 `M resources/manager/...` 不代表构建生效。
- **pnpm store 路径失配**：0.3→0.4 标识迁移 rename runtime 后，`node_modules/.modules.yaml` 里 `storeDir/virtualStoreDir` 还是旧绝对路径 → pnpm 报 `ERR_PNPM_UNEXPECTED_STORE` → **升级永远失败但 UI 显示"成功"**（只看 update-status 的远端版本）。修复：升级前 `ensureStorePathsMatch` 重写这两个字段（幂等）。
- **pnpm 版本必须固定**：`ensurePnpm` 用 `npm install pnpm`（不固定）→ 上游发 pnpm 12.x 后，node 24.18 上 cjs loader 启动崩溃（cold-install/升级全挂）。固定 `pnpm@11.24.0`。
- **预发布通道**：`resolveRemoteVersions` 读全量 `dist-tags`（不是只读 next）；只提示"高于 latest 的预发布"（避免 alpha 比 rc 旧还引导升级）；`versionGt` 的 pre-release 排序 alpha<beta<rc<正式。npm 上版本 ≠ GitHub tag（`dsh-v0.1.3-alpha.1` 可能只在仓库 tag，未 publish → 壳看不到是正常的）。
- **迁移连带断链**：标识迁移 rename 整目录 → 用户手动 link 到 runtime 的 junction（`node_modules/@deepseek-ai/*`）断链 → dsh web 启动 `ERR_MODULE_NOT_FOUND`。重建用 `cmd mklink /J`（**PowerShell `New-Item -ItemType Junction` 会静默失败**：删除成功、创建失败无报错）。
- **预发布升级后黑屏三连排查顺序**：patch 空格 → token/watchdog → store 失配 → pnpm 版本（按 §9.4/9.5 逐项查 manager.log 关键字）。

### 9.6 本地构建与安装验证（宿主机，别等 CI）

```powershell
# 宿主机 D:\Dev\dsh-desktop（正式版）或 D:\Dev\dsh-desktop-dev（开发版）：
Set-Location "D:\Dev\dsh-desktop"
git fetch origin; git merge --ff-only origin/main   # 先同步；本地杂散改动可 checkout -- 丢弃
npm install
npm run tauri -- build --bundles nsis               # 约 40s-5min（Rust 缓存后）
# 产物：src-tauri\target\release\bundle\nsis\DSH Smoothly Desktop_<v>_x64-setup.exe
# 静默安装 + 启动 + 验证（首启导航）：
Start-Process -FilePath "<setup>" -ArgumentList "/S" -Wait
Start-Process "C:\Users\<u>\AppData\Local\DSH Smoothly Desktop\dsh-desktop.exe"
# 验证：session.log 出现新 client-ready = 首启导航成功（黑屏根治判据）
```
比 GitHub CI（15-20min）快得多，且能直接安装验证"包内容对不对"（绕过打包漂移）。

### 9.7 截屏查看宿主机

模型不支持读图时，用 vision 辅助：PowerShell 截屏（System.Drawing CopyFromScreen）→ PNG → `node ~/.agents/skills/image-vision/vision.js <png> "描述窗口内容"`。

### 9.8 反模式补充

- 别在 WSL 里 `cat`/`grep` Windows 侧大文件（9p 慢）；用 grep 工具/分页。
- 别改 `resources/manager/*` 后不修真源（§9.5）。
- 别在 `curl` 时用无 token 的 URL 判断 web 存活（0.1.2-rc.1 起 401 是正常）；用 manager.log 的完整 URL。

### 9.8b 431 类故障（"页面能加载但插件全挂"）速查（2026-09-20 实战）

**症状**：壳窗口显示 `Failed to load plugins / web boot: N entries did not activate … import failed`，`session.log` 里 `nav-fallback: navigate` 反复出现（旧实现每 3s 一条、实测最多 535 次；F1 修复后最多 8 条即进入终态），`client-ready` 永不出现；**或** WebView2 直接显示 `HTTP ERROR 431` 页面。

**机制**：dsh web 是 Node HTTP 服务，头预算 = 默认 `maxHeaderSize` **16384B 且请求行计入**；越限回 `HTTP/1.1 431 Request Header Fields Too Large`（无 Date/Content-Type/Server）。dsh 的鉴权 cookie 名绑定 authority（`dsh-auth-<hash(host:port)>`）而壳每轮新端口 → Cookie 头单调增长；页面上唯一 >1KB 的 URL（客户端插件批 bundle，≈2.85KB）第一个被打掉，且 `prefetchImmediateTier().catch(()=>{})` 把加载错误吞掉，只报 `import failed`。

**诊断三步**（都只读）：
1. `python3 scripts/hdrprobe.py --port <dsh端口> --token <token>` → A/B/C 段给阈值与"长 URL 先死"的机读证据，D 段给 431 指纹。
2. 数 cookie：`%LOCALAPPDATA%\<identifier>\EBWebView\Default\Network\Cookies` 是 SQLite，**只能在应用关闭后读**（运行期被 WebView2 独占，PowerShell 六种 FileShare 都 sharing violation）：
   `SELECT count(*) FROM cookies WHERE name LIKE 'dsh-auth-%'`；单条 ≈226B，悬崖 ≈ (16384 − 请求行长度) / 226 条。
3. 看 `session.log` 是否出现 `dsh-auth cookies: jar=… stale_before=… deleted=… remaining=…`（修复后的机读证据；`remaining` 必须为 0）。

**修复（已随壳发布）**：壳在导航前用 Tauri cookie API 清掉 `dsh-auth-*`（只回环 host），见 `src-tauri/src/lib.rs` 的 `prune_stale_auth_cookies` / `spawn_auth_cookie_janitor`；manager 给 dsh 子进程注入 `--max-http-header-size=65536`。**改这块必须守三条硬约束**（契约测试 `scripts/test-shell-chrome.mjs` 会拦）：① `cookies()` 只能在后台线程调用（Windows 上 `setup`/`on_page_load`/同步 command 里会死锁，wry#583）；② 清理必须早于 `handle.emit("server-url")`（launcher 页自己也会导航）；③ 只在启动与 authority 变化时清（同一 authority 重复事件会删掉在用的 cookie）。

**复现/验证手法**（dev 版，隔离 profile）：关掉 dev 壳 → 备份 `Cookies` → 用**壳自带 node.exe**（含 `node:sqlite`）纯 SQL 克隆现有 `dsh-auth-*` 行到 ≥90 条（**不要**用 JS 读整行再写回：`creation_utc` 超过 2^53，`node:sqlite` 会抛 `ERR_OUT_OF_RANGE`；克隆要复用 `encrypted_value`（DPAPI v10，用户级）只改 `name`）→ 起未修复构建应看到 431/错误页 → 起修复后构建应看到 `deleted=N remaining=0` + `client-ready`。

### 9.9 导航兜底终版机制（2026-09-07 定案，黑屏根治）

**页面可用信号 = 桥收到 client 的 `/alive`（client-ready）**，不是 `window.url()`、也不是 `on_page_load`：
- 前两者在"navigate 空转"（URL 变但 WebView 未渲染）时也成立 → 兜底过早撒手 → 黑屏保持
- `/alive` 只有页面 JS 真跑起来才发（`plugins/dsh-client-notifications/client.js`）→ 唯一可靠信号
- 实现：`CLIENT_READY` AtomicBool，`/alive` handler 置 true，`server-url` 事件（新地址）时 reset；
  兜底线程：LIVE 有值 && !CLIENT_READY → 3s/3s/3s/6/12/24/30s 退避，**最多自动 navigate 8 次**；
  仍无 alive ⇒ 进入终态（停止自动重载），写 `lastError` + 日志
  `nav-fallback: terminal after N automatic reloads without client-ready; awaiting manual retry`
- 恢复：chrome 条幅「重试加载」；**环回桥 bind 失败（`BRIDGE_PORT=0`）时**条幅/按钮都经桥、
  不可达 ⇒ 用**托盘菜单**「重试加载」/「刷新页面」（都会先清零终态；壳另发系统通知说明原因）。
  新 live URL / 迟到 alive / 手动重试都会清零终态
- 验证链（session.log）：`nav-fallback: navigate -> <url>` 出现 + 随即 `client-ready` = 成功
- 若 nav-fallback 零日志：查 LIVE 是否空（report-url 索要）/ CLIENT_READY 是否被误置 / 线程是否启动
- 旧日志 `nav-fallback: giving up fast retries` **已删除**，看到旧文档引用它说明文档未同步

### 9.10 宿主机本地构建的坑（多次白折腾，务必遵守）

1. **构建前必须确认宿主机工作区 commit == 要验证的 commit**（`git log --oneline -1`）——
   之前多次"构建了但没生效"实为工作区停在旧 commit（merge 因本地改动被 abort）。先
   `git fetch` + `git checkout -- <被改文件>` + `git merge --ff-only origin/main`，验证 log 再 build。
2. **NSIS 同版本不覆盖**：安装包与已装版本号相同（本地构建未 bump 时常见）→ 安装器跳过覆盖。
   手动覆盖 exe 即可（比改版本号快）：先杀 dsh 进程树（含 node/msedgewebview2），再
   `Copy-Item target\release\dsh-desktop.exe 安装目录\dsh-desktop.exe -Force`。
3. **杀壳进程要连树**：`Stop-Process` 只杀 exe，manager/web node 树会残留成孤儿（两个 dsh web 并存
   → 导航目标混乱）。用 `taskkill /T /F` 或遍历 `node.exe CommandLine -match "dsh.smoothly"` 全杀。
4. `powershell.exe -EncodedCommand` 的 bash 命令默认 60s 超时——构建用后台 job 或加 timeout。
5. **覆盖 exe 后必须同步安装目录的 `resources/`**（2026-09-07 实测又踩）：壳运行时从
   `安装目录\resources\manager\server-manager.mjs` 加载 manager（不是从 exe 内提取）！
   `Copy-Item` 覆盖 exe 后，安装目录 resources 仍是**旧安装快照** → 新 manager 逻辑
   （如升级后 bundles 恢复）不生效，且 exe 与 manager 版本错位。部署步骤：
   杀进程 → 覆盖 exe → `Copy-Item src-tauri\resources\manager\* 安装目录\resources\manager\`
   （server-manager.mjs + proxy.mjs；patch/plugin/preinstalled/node 目录构建时若资源变过
   也应同步，比对 hash 决定）→ 重启验证 manager.log 行为。构建产物
   `src-tauri\resources\` 是 tauri 打包副本（含全部打包资源），与安装目录一一对应。

### 9.11 孤儿进程防驻留（2026-09-07 实现并 dev 验证）

**问题**：壳被强杀/崩溃时 manager/web 的 node 树无父死子清 → 残留（多个 dsh web 并存干扰
导航、占端口）。**修复**：壳 setup 早期 `cleanup_stale_service_tree`——按本身份 runtime 路径
（`%APPDATA%\<identifier>\runtime`）匹配 `node.exe` 命令行 → `taskkill /T /F` 连树清理；
dev/正式各自只清自己（标识隔离）；幂等（正常退出后无残留为空操作）。session.log 留痕
`stale service node <pid> killed (startup cleanup)`。

**dev 验证方法**（D:\Dev\dsh-desktop-dev 构建 → 装 dev 版）：循环"杀壳 exe（只杀壳留孤儿）→
重启"多次，断言：每轮 `stale service node` +2、`client-ready` +1（新壳导航正常）、最终
进程数恒为 3（1 壳+2 node）——无驻留累积、无导航异常。dev/正式互不误伤（正式 session.log
无 stale 记录）。

**准确性审计（2026-09-07 加固版）**：子串匹配 `-like '*<runtime>*'` 会把
`runtime-backup` / `runtime_old` / `runtime-extra` 等相似路径误命中（实测 5 例全误判）→
改为 `[regex]::Escape` 转义路径 + 正则前瞻边界 `(?=[\\"'\s]|$)`（runtime 后随
`\`/引号/空白/行尾才算命中）。验证矩阵：manager(`--runtime-dir ...\runtime ` 后空格)、
web(`runtime\node_modules\` 后反斜杠)、`...\runtime` 结尾 → 全部命中；runtime-backup/
_old/-extra/desktopX → 全部不命中。CommandLine null 显式排除。**测试坑**：tasklist 的
`grep "^PID "` 会因 PID 列对齐空格误报"进程死了"——精确检查用
`Get-CimInstance Win32_Process -Filter "ProcessId=N"`。

### 9.12 manager 被「客户端 RST」打死（CONNECT 握手窗口）——2026-11-01 两次正式版崩溃

**症状**：壳窗口退回启动页（D1：不自动重启，用户得手动点「重启服务」）；`runtime/manager.log` 末段是
`fatal(uncaughtException) Error: read ECONNRESET` + `at TCP.onStreamRead (node:internal/stream_base_commons:216:20)`。

**根因（已修）**：`scripts/proxy.mjs` 的 `server.on('connect')`。Node 的 http server 把 socket 交给
'connect' 监听器时会摘掉自己的 'error' 处理，而从这一刻到 `pipeTunnel`（要等上游 CONNECT 握手或 TCP 建连完成）
之间，`clientSocket` 无人接 'error' —— 客户端在这段窗口里 RST，就是 uncaughtException → 整个 manager 退出。
触发者可以是任何客户端：dsh 自己取消的请求、被终止的子进程（工具命令 / `Select-Object -First` 类的管道提前
结束）、npm/curl 之类的子 CLI。

**判定三步（全只读）**：
1. `runtime/reports/manager-exception-<ts>.txt` 在 ⇒ manager 自身未捕获异常（不在而 code=1 ⇒ 更像外部
   TerminateProcess）。同目录 `manager-report-<pid>-<ts>.json` 是完整 node 诊断报告。
2. 读该 report 的 `libuv` 段找指纹：同时出现「已建立的非 loopback tcp 隧道」+「`remoteEndpoint:null`、
   `readable:false/writable:false`、有 `localEndpoint` 的 tcp（= connect 还没完成）」+「一个已 destroy 的
   inactive tcp（= 刚 RST 掉的那个）」，就是「客户端在等建连的窗口里 RST」。
3. 解码会话转录（§9.3）看崩溃瞬间在跑什么；注意 `turn/end reason:interrupted` 是 resume 时补写的
   crash-orphan 标记（时间回填最后真实事件），**不**等于用户停止（用户停止记 `aborted`）。

**最小复现（任何平台；Windows 用宿主自带 node.exe，已验证 node 24.18 栈坐标与线上一致）**：
`net.connect` 到代理 → 发 `CONNECT <host>:443` → 让代理的上游/直连建连保持 pending（黑洞 IP：`10.255.255.1`，
或只收不回 CONNECT 的假上游）→ 客户端 `socket.resetAndDestroy()`。修前：进程 uncaughtException `read ECONNRESET`
（exit 1）；修后：无 uncaught 且同一代理实例仍能建新隧道（exit 0）。现成断言见 `scripts/test-proxy.mjs` scenario 13。

**同一缺陷族**（修 socket 层时要一起看）：普通 HTTP 转发路径的 `upRes`/`req`/`res` 流没 error 监听、
`headersSent` 之后又 `writeHead` 抛 `ERR_HTTP_HEADERS_SENT`、把已建立隧道当 HTTP 响应通道写 502 —— 都能以同样
方式打死 manager。**不要**用全局 `uncaughtException` 兜底来"修"它：那会把真缺陷变成静默（manager 的 fail-fast +
取证是设计）。
