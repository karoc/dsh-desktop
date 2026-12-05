# 72h Windows 原生 soak 探针（0.29.4 W4）

状态：脚本与 self-test 已实现；**尚未在 Windows 上真跑 72h**。真跑属于 T5（T4b 装上 dev 版、用户授权 Task Scheduler 之后），本目录不创建定时任务、不启动任何计时器。

实现：

- `scripts/soak-parse.mjs` — 纯解析/判定层（无 fs/网络 import），Linux `npm test` 可跑。
- `scripts/dev-soak-probe.mjs` — Windows 一次性探针（Task Scheduler 每 5min 调一次）。
- `scripts/test-soak-probe.mjs` — self-test（纯逻辑 + 真实 CLI 集成 + 源码负向对照，每条判据都有负向对照）。
- `scripts/soak/register-task.ps1` — 注册/移除定时任务（**只有用户授权后才运行**）。
- `scripts/soak/fixtures/` — 每个 error token 一行 + NODE_OPTIONS 排除行 + 干净日志 + 进程/状态夹具。

## 1. 探针测什么

| 维度 | 判据 | 负向对照（会红） |
|---|---|---|
| 存活 | 只用 `GET /shell/status`（桥端口取自 manager `--bridge-port`）；`managerAlive=true`、PID 与进程集一致、`lastError` 只记 presence | 停 dev / 连接超时 / manager 死 / PID 不符 |
| 崩溃/错误 | 只扫日志**新增行**；`manager-exit` / `watchdog-unresponsive` / `pageerror` / `status-error` / `panic` / `fatal` / `uncaught`；`NODE_OPTIONS --report-on-fatalerror` 整行排除 | 任一 token 出现；把 NODE_OPTIONS 行算错误（会误报）；历史日志算到本次（会误报） |
| 报告 | `runtime/reports` 下新增文件/目录（递归）任何一项都算失败 | 新建 report / 在既有 crash 目录里新增文件 |
| 重启 | Windows BootId（fallback LastBootUpTime）+ `whoami /logonid` 登录会话；变化即作废窗口；`soak-restarts.json` 或托盘 restart 日志可白名单 | 未声明的 boot 变化 / 未声明的 manager exit / shell PID 或 start time 变化 |
| 内存 | 进程集 = dev shell + manager + manager 的 node 子进程 + shell 的 `msedgewebview2` 后代（renderer/GPU）；T+1h 基线；5min 采样；24h 斜率 >25MiB/day 或 max > 基线+200MiB | 渲染器缺失（窗口启动断言）/ WS 读不到 / 阈值超限 |
| 使用量 | 只算 `soak-scope.json` allowlist workspace 内、窗口后更新的卡；排除 agent/Lead/test session 与测试标题前缀；归档卡 `.agents/notes/archive.json` 也计入；≥10 卡且 ≥3 个不同用户 session | 9 卡 / 2 会话 / 未知 workspace 有活动 / scope 未确认 / 归档文件坏 |
| 隐私 | JSONL/state/summary 只存派生计数与枚举；不存原始日志行、片段、workspace 路径、session id、token；合成 token 集成测试断言不落盘 | 任何 token 出现在证据文件 |
| 权限 | state/JSONL/summary 0600、数据目录 0700；scope/restarts 读入时强制 0600（POSIX）或 owner-only ACL（Windows） | 0644 / 目录 0755 |

## 2. 结论怎么算

`soak-summary.json` / `soak-summary.md` 的 `verdict`：

- **PASS**：有效窗口满 72h、本窗口 0 个未白名单告警、0 个探针错误、内存 `ok`、使用量有效且 `userConfirmed=true`、≥10 卡/≥3 会话、至少观测到一次 WebView2 renderer、restarts 文件合法。
- **IDLE**：窗口满 72h 且除使用量外都通过，但使用量不足 / `--liveness-only`。**不是 PASS**，只证明空闲存活。
- **FAIL**：告警、探针错误、内存超限/证据不足、使用量无效、renderer 从未出现、restarts 文件坏、寿命到期但窗口未满。
- **INCOMPLETE**：`--final` 提前出报告且窗口未满。
- **SIMULATED**：任何测试开关（`--processes-file` / `--status-file` / `--now`）都会打上 simulated，**永远不可能 PASS**。

“窗口”不会在探针刚启动时空转：窗口起点是**第一次看到 dev shell + manager + `/shell/status` 健康**的那次运行。窗口起点会同时基线化日志 offset、`reports` 清单、`lastManagerExit` 与 `lastError` 状态 —— soak 之前的历史崩溃/错误不会被算到这次窗口里。所以用户重启后探针先跑、dev 还没起来，不算失败，窗口只是还没开始。boot/logon 变化会作废并重开窗口；探针寿命 120h，重开时自动延长到 `窗口起点 + 72h + 1h`（Task Scheduler 的重复时长默认注册 240h，给一次重开留余量；达到 72h 或寿命后探针会 `schtasks /Change /DISABLE` 自停并写 summary）。

## 3. 文件与默认值

数据目录默认 `%LOCALAPPDATA%\dsh-desktop-soak`（0600 文件 / 0700 目录）：

```
soak-scope.json      用户 allowlist（由 Lead 生成、用户确认；0600）
soak-restarts.json   用户声明的正常重启窗口（可缺省；0600）
soak-state.json      跨 run 状态（offset、窗口、告警计数、内存样本）
soak.jsonl           每 run 一行派生记录（不追加 already-complete 的 run）
soak-summary.json    完成/--final 时的最终判据
soak-summary.md      人读版
```

其余默认值：app data `%APPDATA%\dsh.smoothly.desktop.dev`，runtime `<app-data>\runtime`，dev shell exe `dsh-desktop-dev.exe`。

## 4. 用法（T5）

```bash
# 0) 先跑一次试运行（只读，不写 state/JSONL；Windows 上验证 PowerShell 进程采集/桥状态）
node scripts/dev-soak-probe.mjs --dry-run --json

# 1) 查看全部参数
node scripts/dev-soak-probe.mjs --help

# 2) 单次生产运行（Task Scheduler 调的就是它）
node scripts/dev-soak-probe.mjs --scope "%LOCALAPPDATA%\dsh-desktop-soak\soak-scope.json" \
  --task-name DSH-Desktop-Soak --json
```

注册任务（**用户明确授权后**）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\soak\register-task.ps1 `
  -TaskName DSH-Desktop-Soak `
  -Scope "$env:LOCALAPPDATA\dsh-desktop-soak\soak-scope.json"
```

脚本做四件事：每 5min 运行一次、只在该用户登录时运行、同一时刻只允许一个实例、单次运行上限 30min；重复时长默认 240h，探针自己会在 72h 有效窗口或 120h 寿命后 disable 任务。移除：`-Remove`。

## 5. soak-scope.json

见 `soak-scope.example.json`。规则：

- `version` 必须为 `1`；`workspaces` 必须是非空、绝对路径数组（Windows 路径用 `\\`）。
- `fixtureRoots` 内的工作区视为测试夹具：不计数，也不算“未知 workspace”。
- `excludeSessionIds` / `excludeSessionPrefixes` / `excludeTitlePrefixes` 用来排除 agent/Lead/test 自造活动。
- `userConfirmed` 必须是布尔；`false` 时使用量无效（结论最多 IDLE）。
- **未知 workspace 有窗口内活动 ⇒ usage 无效 ⇒ 不能 PASS**；只对未知 workspace fail-closed，allowlist 内的任意用户 session 都算用户会话（除非命中排除项）。
- 文件在读取时会被强制为 0600（Windows：先 `icacls /reset` 去掉历史显式 ACE，再 `/inheritance:r /grant:r <current user>`，仅当前用户，不继承父目录；已验证会清掉 CodexSandboxUsers/未解析沙箱 SID）；损坏/相对路径/空 allowlist 直接 exit 2。

## 6. soak-restarts.json

见 `soak-restarts.example.json`。`from` 必填（ISO 或 epoch），`to` 可省（默认 +2h），`reason` 必填。用途：用户正常重启 Windows 后，让 boot/logon 变化和重启窗口内的 liveness/manager-exit 告警变成白名单；**未声明的重启仍然算失败**。文件损坏 → 最终 FAIL（`restarts-invalid`）。

## 7. 证据与复跑

- 每 run 的证据：`soak.jsonl`（`window.started/elapsedHours`、`alerts.run`、`alerts.total`、`memory`、`usage`、`probeErrors`、`selfStop`）。
- 最终证据：`soak-summary.json` + `.md`（T7 复跑读这两个）。
- 复跑 self-test：

```bash
node scripts/test-soak-probe.mjs
```

## 8. 已知边界（不要当成通过）

- 本 PR 只做脚本/self-test；**没有**创建任务、没有启动 72h、没有改 dev/生产进程。
- Windows 上的真实 PowerShell 进程采集/`/shell/status` 连通性需要 T5 先 `--dry-run` 试跑验证；本机 Linux 集成测试用 `--processes-file` / `--status-file` 夹具（所以 verdict 只能是 SIMULATED）。
- `--liveness-only` 只证明存活，结论最多 IDLE。
- 合成 token 的 redaction 是第二道防线：主要边界是**从不复制原始日志行/片段**；redaction 覆盖 `token=`、Bearer、query、已知 token 形状、PEM、长 hex/blob。
- Task Scheduler 重复时长默认 240h 是为“一次窗口重开”留的余量；多次重开可能超出，按 summary 的 `selfStop`/`lifetime.extended` 判断是否需要重新注册。

## 9. 给 Lead 的 package.json test-chain 行

`package.json` 的 `test` 脚本由 Lead/T2 维护，本 PR 不改。建议在 `node scripts/test-webview-debug.mjs` 之后插入：

```text
&& node scripts/test-soak-probe.mjs
```

即：`... && node scripts/test-webview-debug.mjs && node scripts/test-soak-probe.mjs && node scripts/test-controls.mjs && ...`。
