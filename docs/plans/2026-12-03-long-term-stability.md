# 长期稳定版差距闭环计划（0.29.4，审计后修订）

Status: r5 independent audit PASS; pending implementation
Date: 2026-12-03
Owner: Lead

## 0. 审计修正说明

首轮独立审计（docs/audits/2026-12-03-long-term-stability.md）为 FAIL。本版逐条修正，未关闭前不实施。修正要点：复用现有四版本门禁；调整 CI sync 顺序；release-please 同 run 同步并禁止失败合并；0.29.4 版本 PR 分支同步；补 0.2.17 preinstalled sync 与 dev 构建 owner；WebView2 编译期隔离/身份判据/依赖；edit 验收迁 fixture workspace；空归档改为唯一播报断言；soak 判据与脱敏；回滚 inventory；开工前同步 main/environment。

### r5 审计后残余关闭

r5 审计报告将 3 条列为非阻塞残余；当前计划已逐条关闭，r5 报告仅作为历史快照保留该表述：

- `.credentials.yaml`：已明确为“预存记录保留、新记录允许”，不再要求记录数精确相等（W6 §2）。
- T6 新 agent/Lead/test 会话：已要求使用 fixture workspace，或在 T6 前加入排除表（W4 §4）。
- P1 插件首开记录：已从旧卡 card-bf22f08b 改到 card-7c1982b1 + docs/audits/2026-12-10-perf-acceptance.md（§1、假设台账）。

## 1. 目标与判定

达到可长期日常使用的 0.29.4：

1. 72h Windows 原生 soak：当前 dev run 0 次非预期重启/崩溃；0 个未处理错误；内存不超过约定上限；使用量达标。
2. tag 可复现：package.json、tauri.conf.json、Cargo.toml、Cargo.lock 四处一致，干净 tag 树无需预同步即可通过门禁。
3. 真实 WebView2 壳内验收通过（Browser.getVersion=Edg/ + 壳内标记），外部 Chrome 不能冒充。
4. P0 清单关闭；P1 关闭或明确接受（owner/日期/记录位置）。
5. 正式版升级/回滚 inventory 演练通过，且用户明确许可。

P0 清单仅列缺陷卡：card-86f60701（空归档 live region/status 关闭详情）、card-7b2e4a1c（Cargo.lock/release gate）。W2/W3 是发布 gate，不混入 P0 缺陷计数。
P1 记录：card-db409715（通知点击；owner Lead，接受阈值 ≤5s 或用户签字，记录在该卡，评审日 2026-12-07）；插件首开 5–7s（owner user/Lead，上游 issue URL/接受记录写入 card-7c1982b1 备注，并落 docs/audits/2026-12-10-perf-acceptance.md，截止 2026-12-10）；真实 SR/并发（owner agent-stress-a11y，证据文件 docs/audits/2026-12-07-stress-a11y.md）。

## 2. 当前事实（审计修正后）

- `[已验证: test-manifest-consistency.mjs:1-90]` 现有门禁已检查四处版本；计划不再新增三处脚本，只扩展/复用。
- `[已验证: build.yml:133-145]` 当前在 npm test 前无条件 sync-cargo-lock-version，会修绿漂移；必须把 sync 移到原始树门禁之后，或只在 release PR 分支做。
- `[已验证: release-please.yml:35-59 + run 46917466002 + PR #346 statusCheckRollup=[]]` GITHUB_TOKEN 创建的事件不触发其它 workflow；同步步骤实际 failure，PR 仍可合并；只修 pull_request 条件无效。
- `[已验证: tag v0.29.3 树 + test-manifest-consistency]` package/tauri.conf/Cargo.toml 0.29.3，Cargo.lock 0.29.2，门禁 exit 1。
- `[已验证: lib.rs:5401-5422,2477-2483,5724]` GPU 开时移除 WEBVIEW2 参数，无 remote-debugging；devMode 是运行时开关，生产托盘也能开，不能作为“仅 dev”保证。
- `[已验证: BoardPage.tsx:1133,1140 + check-a11y.mjs:46-48,120-132]` 空归档是分页 live region 与空态 live region 两个不同文案；check-a11y 只做存在性，恢复重复不会红。
- `[已验证: verify-edit-ui.mjs:10-13,123-134]` edit 验收直接写当前 workspace 的 KANBAN.json；archive 已有 fixture workspace 方案。
- `[已验证: dsh-desktop HEAD 528eb08；origin/main 9b6100f；D:\Dev\dsh-desktop-dev 为 0.26.5]` 本地树落后，dev 构建源树与 0.29.3 日志路径不一致；计划文件此前未跟踪。
- `[已验证: dsh-kanban main 2512ea0]` archive 自包含验收 8/8；dev PID 30348 v0.29.3；prod PID 25648 v0.29.2。

## 3. W1：kanban 0.2.17

1. 空归档修复：合并/收敛 live region，使“归档为空”同一时刻只有一个播报；不是删除任意一个不同文案的 region；新增唯一性断言并放入 test-negative-controls。
2. detail 提升：BoardPage 持有 live detail `{id, editing}`，按当前 cards 查找，在列外渲染一个 CardDetail；status 改列后不卸载，焦点回 Edit。
3. edit GUI 验收迁到 fixture workspace（复用 gui-workspace create/delete），绝不写真实 KANBAN.json；保留 verify-edit-ui 的 15s poll-pause、失败保存草稿、aria-live、焦点断言；失败也清理。
4. 负向对照：移除 detail 提升 → status 测试红；恢复双播报 → 唯一性测试红；移除 poll pause → 测试必须红；edit 测试写真实 workspace → 测试必须拒绝。
5. 版本/CHANGELOG/README 同步；npm test/typecheck/bundle；0.2.17 发布需用户 OTP。
6. 任务：agent-kanban-0217；写域 dsh-kanban src/client/**、scripts；不改 DSH。

## 4. W2：发布一致性

1. 扩展现有 `test-manifest-consistency`（package.json/tauri.conf.json/Cargo.toml/Cargo.lock 四处）；不新增重复脚本。T2 先提交 main 的 0.29.3 Cargo.lock sync 作为 bootstrap，否则启用原始树门禁会让所有 PR 红。
2. build.yml 的普通 PR 只跑原始树门禁（sync 之前）；release-please workflow 对版本 PR 分支在 bump 后执行 sync-cargo-lock，同 run 再跑门禁，失败 exit 1（版本 PR 无 build.yml PR CI，不能把 sync 放这里）。
3. 删除“依赖 pull_request 事件”的方案；release-please 在 `prs` 为空（PR 由别的 run 创建）时也必须显式查询 open release PR 并同步；加 `scripts/test-release-pr-sync.mjs` 的 skip-case 自测；Lead 合并前读取 PR head 的 Cargo.lock 仅作 backstop，不能替代 workflow gate。
4. 0.29.4 发布顺序：版本 PR 分支 bump 后同步 → 门禁绿 → 合并 → 检查 `systemctl --user is-active dsh-tagdispatch.timer`；未运行则手动 `gh workflow run tag-dispatch.yml -f only_tag=v0.29.4` → Windows/Linux 构建 → 资产逐族核验。
5. linux-smoke 决策写死为：`release` job 的 `needs` 增加 `linux-smoke`（并保持 smoke 不 skip）；不再保留“或单独 gate”的二义性。
6. v0.29.3 保持历史；0.29.4 失败不移动 tag，发 0.29.5；yank 只在严重安全/数据事故时使用并记录。
7. 负向对照：在未同步 tag 树跑门禁必须红；sync 之后的树必须绿；release-please skip-case 有自动自测。

## 5. W3：真实 WebView2 验收

1. shell 增加编译期隔离的 dev 调试 Cargo feature `webview-debug`（仅 dev build 启用）；生产 release build 即使 devMode=true 也拒绝端口；release 测试命令：build release 后带 devMode 启动，断言端口不监听。
2. 固定 loopback 端口；`Browser.getVersion` 必须含 `Edg/`，并断言壳内标记；外部 Chrome 连接同一套断言必须失败（负向对照）。
3. dsh-desktop 声明 `playwright-core` 并提交连接/验收脚本与 npm script；不放 dsh-kanban；release 测试写成 `npm run verify:webview-release`，在 build.yml 的 windows job 增加独立 step（构建约 20min，给超时/缓冲）。
4. spike 命令写死：T3 独立树 `D:\Dev\dsh-desktop-0294-webview-spike`，源=T3 分支/含 feature 的 main（0.29.4 tag 尚未存在时不能从 tag 构建），`npm run bundle:dev -- --features webview-debug`，NSIS 安装+启动；不是 10 分钟，含 Windows 构建/安装缓冲。T4 从 0.29.4 tag 构建 `D:\Dev\dsh-desktop-0294`，不复用 spike 树。
5. agent-webview2-cdp；写域 shell src-tauri/lib.rs、scripts、package deps；不碰 DSH。

## 6. W4：72h Windows 原生 soak

1. Windows Task Scheduler（不是 WSL systemd）运行 `dev-soak-probe.mjs`，5min 间隔；任务寿命 120h（大于有效窗口），有效 72h 后自停并写 summary；有效窗口因用户重启/注销重开时重置计时并延长任务；先做一次试运行。
2. 错误谓词：run start（shell PID/start time）+ 记录 manager/session log offset，只扫描新行；regex 包括 status-error/fatal/panic/uncaught/pageerror/manager exit/watchdog UNRESPONSIVE；排除 `NODE_OPTIONS --report-on-fatalerror` 行；`runtime/reports` 新增报告目录/文件计入失败；用户重启白名单由用户标记或托盘 restart 日志提供，不能把正常重启算崩溃。
3. 内存：固定进程集合 = shell + manager + dev node children + shell 的 msedgewebview2 后代（renderer/GPU）；启动断言 renderer 存在；T+1h 基线；5min 采样；失败阈值：24h 斜率 >25MiB/day 或 max > baseline+200MiB。
4. 使用量：Lead 在 soak 前生成 `soak-scope.json`（用户 workspace 绝对路径 allowlist、排除 agent/Lead/test session id、测试前缀、fixture 根），由用户确认；**只对未知 workspace fail-closed**；allowlist workspace 内任意 session 视为用户会话，除非命中排除 id/前缀/fixture。阈值 ≥10 张卡在 soak 后更新且 ≥3 个不同用户 sourceSessionId；不足只算 idle liveness。T6 期间新增 agent/Lead/test 会话必须用 fixture workspace，或在 T6 前加入排除表；用户确认 scope 是 backstop。
5. 重启/注销：记录 Windows boot ID/登录会话；变化即作废窗口并重开；用户正常重启 dev 用 `soak-restarts.json` 白名单标记；scope/restarts 文件 0600，仅本地，不进报告。
6. 隐私：探针只输出派生计数/状态码；禁止复制原始日志行；test 用合成 token 断言报告 JSON 不含 token；liveness 只用 GET `/shell/status`（bridge 端口由 manager `--bridge-port` 取得），禁止 POST `/alive`（会写 CLIENT_READY 并清 upgrade marker）。
7. 探针 self-test：日志谓词抽成纯解析模块在 Linux npm test 跑；Windows probe 集成跑；fixture 每个 error token 一行 + 一行 NODE_OPTIONS 排除 + 干净 fixture，断言 ALERT/OK，并加合成 token 断言报告不含 token。
8. agent-dev-soak；写域 dsh-desktop scripts、Windows Task；不写产品源码。

## 7. W5：并发/a11y/通知/性能

1. 并发：临时 workspace 造 130 张 done 卡（注意 MAX_DONE_CARDS=100 会把 30 张归档），断言 live+archive id 并集无丢失；加写入进程 kill 场景。
2. a11y：WebView2 CDP 下 keyboard/AX；Narrator smoke；空归档唯一播报；真实 SR 覆盖缺口记录。
3. 通知：UIA 或用户一次点击；记录 in-process/-Embedding 与延迟；修复或明确接受。
4. 插件首开 5–7s：上游 issue + 接受 owner/日期/记录位置；不本地预暖。
5. 测试进入可重复脚本；一次性人工验收不作为门禁。
6. agent-stress-a11y；修复另开任务/PR，不混写。

## 8. W6：正式版升级/回滚

1. 基线时点：托盘退出后、安装前做 inventory；不能在应用运行时做（.credentials/sessions 会被写）。
2. 用户数据 manifest：attachments/、settings.yaml.imported、profiles/、storages/、各 workspace KANBAN.json/archive 做路径+内容哈希；.credentials.yaml 只校验可解析与记录数，规则为“预存记录保留、新记录允许”；sessions 允许新增，预存文件保留并校验哈希；**没有 settings.yaml**；cache/日志/临时排除；报告只出总数/哈希，不打印附件文件名。
3. 对比规则：预存路径必须存在且哈希一致；新增 sessions 允许；合法迁移需显式列白名单并解释；负向对照：删除一个 attachment、改 settings.yaml.imported 一行，对比必须红。
4. 隔离 profile 先演练 0.29.2 读 0.29.4 数据；若旧版不能读新数据，明确禁止降级，改前滚修复。
5. 正式版需用户明确许可：托盘退出→安装→启动→检查 exe/dsh/preinstalled kanban/status；回滚用 0.29.2 安装包 + manifest 比对。
6. 不自动升级/自动重试。

## 9. 团队、写域、依赖

| 任务 | Agent | 写域 | 依赖 |
|---|---|---|---|
| T1 0.2.17 | agent-kanban-0217 | dsh-kanban src/client/**、scripts | 无 |
| T1b preinstalled sync | agent-preinstalled-sync | dsh-desktop plugins/preinstalled、resources | T1 publish |
| T2 release gate/workflow | agent-release-integrity | dsh-desktop .github/workflows、scripts/test-manifest-consistency、Cargo.lock sync；先合并 0.29.3 sync bootstrap，其他 PR 再 rebase | 无 |
| T3 WebView2 | agent-webview2-cdp | dsh-desktop src-tauri/lib.rs、scripts、package deps | T2 可并行 |
| T4 dev 0.29.4 build-only | agent-dev-build | D:\Dev\dsh-desktop-0294; source 0.29.4 tag/main; `npm run bundle:dev -- --features webview-debug`; 交付安装包，不关闭用户 app | T1b+T2+T3 release |
| T4b install/restart | user | NSIS 安装/启动；如需 agent 关闭 dev app，用户显式授权 | T4 |
| T5 soak | agent-dev-soak | dsh-desktop scripts, Windows Task | T4b |
| T6 stress/a11y/notification | agent-stress-a11y | test scripts/reports；通知修复 owner=agent-webview2-cdp，a11y/kanban 修复 owner=agent-kanban-0217，另开 PR | T5 start |
| T7 independent verifier | agent-plan-verifier | none (read-only)；复跑 W1 负向、W2 tag 树/skip-case、W3 Edg/Chrome、W4 报告/self-test、W6 inventory，证据写 docs/audits/2026-12-07-final-verification.md | T1–T6 后/T8 前 |
| T8 release/production | Lead + user | releases/install; user permission | all |

开工前：`git pull --ff-only`，提交本计划/审计；所有 agent 基于 0.29.3+ 最新 main；同一文件单写者；agent 不合并；Lead 检查 job 级 CI/负向对照。

## 10. 时间线与用户动作

- Day 0：同步 main/提交计划；T2 先合并 bootstrap；T1/T3 并行；0.2.17 发布（OTP）。
- Day 0–1：0.29.4 版本 PR 同步/门禁/合并；tag-dispatch（≤10min 或手动）；Windows/Linux 构建；资产逐族核验；T3 spike/release 测试（含 Windows 构建缓冲）；T4 dev 构建。若任一步失败，Day 1 顺延，不压 soak。
- Day 1–2：dev 0.29.4 安装；WebView2 验收；启动 72h soak。
- Day 1–4：soak + T6；自动报告；不做手工巡检。若 reboot/注销重开，有效 72h 重新计算，评审顺延，不压窗口。
- 有效 72h 结束后 +1 天评审；用户许可后正式版升级/回滚（Day 5–7 是目标，不是保证）。

用户动作清单（一次批齐）：npm 0.2.17 OTP；授权 Windows Task Scheduler 创建 72h 任务；确认 `soak-scope.json`（用户 workspace/排除会话/测试前缀）；dev 0.29.4 安装/重启（T4 build-only，安装由用户执行，除非显式授权 agent 关闭）；Narrator smoke；通知中心点击（如 UIA 不可用）；确认 72h 内正常使用 dev，若重启则把时间写入 `soak-restarts.json` 白名单；正式版退出/安装/回滚（明确许可）。sub2api 中断单独记录，不与产品错误合并。

## 11. 验收矩阵与负向对照

| 项 | 通过标准 | 负向对照 |
|---|---|---|
| 0.2.17 | 空归档唯一播报；status 改列详情保持/焦点正确 | 去掉修复，测试红 |
| 0.29.4 | 干净 tag 树四版本一致；job 名单全绿；资产逐族 | 未同步 tag 树/改坏 Cargo.lock 必须红 |
| WebView2 | Edg/ + 壳内标记；edit/archive 通过 | 外部 Chrome 必须失败 |
| soak | 72h 无意外重启/崩溃/未处理错误；使用量达标；内存阈值 | 停 dev/重启/合成 token 必须失败 |
| 并发 | 130 done 并发写 live+archive id 并集无丢失 | 去锁/kill 写进程必须红 |
| a11y | 键盘/AX/Narrator smoke；唯一播报 | 恢复双播报必须红 |
| 回滚 | 托盘退出后 manifest：预存路径存在/哈希一致；sessions 允许新增；旧版读新数据验证；报告无附件文件名 | 删一个 attachment/改 settings 一行必须红；无备份/旧版不兼容不得称通过 |

## 12. 假设台账

- `[已验证: test-manifest-consistency.mjs:1-90]` 已有四版本门禁 → 影响: none → 处理: 复用并前置
- `[已验证: build.yml:133-145]` sync 在 test 前 → 影响: 漂移被修绿 → 处理: 移到原始树门禁之后
- `[已验证: release-please.yml + PR #346/run 46917466002]` 同步失败仍合并 → 影响: tag 不可复现 → 处理: 同 run gate + 合并前 PR head 检查
- `[已验证: BoardPage.tsx:1133,1140]` 两个不同 live region，非重复相同 p → 影响: 原负向失效 → 处理: 唯一播报断言
- `[已验证: verify-edit-ui.mjs:10-13,123-134]` 会写真实 KANBAN → 影响: 数据污染 → 处理: fixture workspace
- `[已验证: lib.rs:5401-5422,5724]` devMode 生产可开 → 影响: 生产调试面 → 处理: 编译期隔离 + release 测试
- `[已验证: manager.log token=167 / session log 276]` 日志含凭据 → 影响: 探针泄密 → 处理: 派生字段白名单 + 合成 token 负向
- `[已验证: D:\Dev\dsh-desktop-dev 0.26.5; HEAD 528eb08]` 源树/基线不一致 → 影响: 构建错版本 → 处理: 指定构建树/先同步 main
- `[假设]` WebView2 接受 `--remote-debugging-port` → 影响: CDP 不可用 → 处理: 含 Windows 构建/安装的 spike；失败人工+coverage gap
- `[假设]` Windows Task Scheduler 可运行 Node 探针 → 影响: soak 中断 → 处理: 先试运行；失败用定义好生命周期的 Windows 后台进程
- `[假设]` 用户在 dev 真实使用 72h → 影响: 空置假通过 → 处理: 使用量阈值 + 用户确认
- `[不可验证]` 通知 UIA 能否定位 toast → 影响: 需用户一次点击 → 处理: 先试 UIA，失败登记用户动作
- `[不可验证]` 插件首开 5–7s 上游修复时间 → 影响: 可能达不到 <3s → 处理: 上游 issue + 接受记录
- `[不可验证]` sub2api 断流 → 影响: 使用体验/使用量污染 → 处理: 用户切通道/账号；作为 blocked-user 关联结论
- `[假设-缺失]` 0.29.2 能读 0.29.4 数据 → 影响: 回滚丢数据 → 处理: 隔离 profile inventory/哈希演练；不兼容禁止降级
- `[假设-缺失]` 0.2.17 会自动进 0.29.4 → 影响: 壳内仍是 0.2.16 → 处理: T1b preinstalled sync + 验收版本检查
- `[假设-缺失]` Playwright 在 dsh-desktop 可用 → 影响: 新机失败 → 处理: 声明 playwright-core 或移脚本
- `[假设-缺失]` soak 跨重启有效 → 影响: 窗口无效 → 处理: boot ID/登录会话变化即作废重开
- `[已验证: lib.rs:3184-3195,3512-3515]` POST /alive 写 CLIENT_READY/清 upgrade marker；GET /shell/status 只读 → 影响: 探针副作用 → 处理: 只用 GET status
- `[已验证: Get-Process msedgewebview2]` WebView2 渲染器不在 node children → 影响: 内存漏计 → 处理: 纳入进程集合并断言 renderer
- `[已验证: dsh-home]` 无 session DB；实际 attachments/storages/sessions/profiles/settings.yaml.imported/.credentials，应用会写 credentials/sessions → 影响: 整树哈希/漏项不可判 → 处理: 用户数据 manifest + 退出后基线 + 对比规则
- `[已验证: release-please.yml:41,48]` PR 在别的 run 创建时 prs 为空会 skip → 影响: tag 不可复现 → 处理: 显式 open-PR 查询 + skip-case 自测
- `[已验证: build.yml:305-307,517-575]` release needs 无 linux-smoke → 影响: smoke 红仍出包 → 处理: release needs 加 linux-smoke
- `[已验证: tag-dispatch.yml:5-7]` 10min 依赖本机 timer → 影响: 发布等待小时级 → 处理: timer 检查 + 手动 dispatch 回退
- `[假设-缺失]` T4 可关闭用户 dev 应用 → 影响: 违反全局进程规则 → 处理: T4 build-only，用户安装/重启
- `[假设-缺失]` T7 是实现后验证 → 影响: 只有 Lead 自检 → 处理: T1–T6 后/T8 前独立复跑并出证据
- `[假设-缺失]` linux-smoke 与 release needs 二选一可留“或” → 影响: 门禁不确定 → 处理: 写死 release needs 加 linux-smoke
- `[假设-缺失]` W6 inventory 只需手挑文件 → 影响: 丢 attachments/settings.imported 仍假通过 → 处理: dsh-home 整树（排除 cache/日志）哈希，只哈希不打印内容
- `[假设-缺失]` W4 使用量无需排除清单 → 影响: agent/Lead 自造卡满足 → 处理: Lead 生成 soak-scope.json + 用户确认 + 未知 fail-closed
- `[假设-缺失]` T3 spike 可用 T4 树 → 影响: 写域冲突/循环依赖 → 处理: T3 独立 D:\Dev\dsh-desktop-0294-webview-spike
- `[假设-缺失]` playwright 可二选一 → 影响: 跨仓库写域/不确定 → 处理: dsh-desktop 声明 playwright-core + 脚本/CI
- `[假设-缺失]` T2 bootstrap 可与其他 PR 并行 → 影响: 首 PR 因 main Cargo.lock 旧而全红 → 处理: 先合并 bootstrap，其他 PR rebase
- `[假设-缺失]` P1 插件首开接受记录可泛写 → 影响: 接受无落点 → 处理: 上游 issue URL + card-7c1982b1 备注 + docs/audits 记录
- `[假设-缺失]` tag-dispatch 手动命令无需 only_tag → 影响: 误派发/等待不确定 → 处理: systemctl 检查 + `gh workflow run tag-dispatch.yml -f only_tag=v0.29.4`
- `[假设-缺失]` W4 self-test 可在 Windows npm test 跑 → 影响: Linux CI 失败/不可重复 → 处理: 纯解析模块 Linux npm test + Windows probe 集成
- `[假设-缺失]` T7 复跑清单可泛写 → 影响: 验证范围空洞 → 处理: 列 W1 负向/W2 tag+skip/W3 Edg+Chrome/W4 报告+self-test/W6 inventory 与证据路径

- `[假设-缺失]` W6 整树哈希可直接对比 → 影响: 合法写入判失败或漏丢 → 处理: manifest + 预存路径/哈希 + sessions 允许新增 + 删附件负向
- `[假设-缺失]` 用户新 session 在 scope 内 → 影响: 未知 session 误杀 → 处理: workspace allowlist，未知 workspace 才 fail-closed
- `[假设-缺失]` card-bf22f08b 可记录插件性能 → 影响: 记录错位 → 处理: card-7c1982b1 + docs 记录

## 13. 非目标

- 不改 /srv/deepseek-harness（DSH 源码）。
- 不移动 v0.29.3 tag；不在已发布版本热改。
- 不做壳侧预暖/本地插件缓存补丁。
- 不自动升级/关闭正式版，不自动清理会话。
- 不把外部 Chrome 的通过冒充 WebView2 通过。
