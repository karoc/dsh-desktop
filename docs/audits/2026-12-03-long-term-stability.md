# Plan Audit: long-term stability 0.29.4
Status: FAIL
Auditor: plan-auditor-longterm
Date: 2026-12-03
Plan: /home/karoc/dsh-desktop/docs/plans/2026-12-03-long-term-stability.md

## 1. 需求可测性
GAP: 72h 判据没有可失败指标（内存集合/基线/斜率、未处理错误谓词、预期重启白名单）；使用量阈值可被空会话/测试数据伪造；P0/P1 没有 ID；数据无损没有 inventory；外部 Chrome 负向没有身份判据。
修复: 每条改成可数断言；内存定义进程集合与 24h 斜率上限；错误定义锚定 regex + run 起始时间 + reports 新增计数；使用量排除 sourceSessionId 测试来源；列出 P0/P1 清单；补 inventory 命令与期望计数。

## 2. 代码事实
GAP: 已有四版本门禁 test-manifest-consistency 检查 package/tauri.conf/Cargo.toml/Cargo.lock；计划却要新写三处脚本且漏 tauri.conf。build.yml 在 npm test 之前无条件 sync-cargo-lock，会把漂移修绿。release-please 同步步骤实际 failure（run 46917466002），PR #346 无 check 仍合并。v0.29.3 tag 树四版本测试 exit 1。W3 的 devMode 是运行时开关，生产版也能打开；Playwright 未在 dsh-desktop 声明；verify-edit-ui 会写真实 workspace。
修复: 复用并扩展现有四版本检查，放在 sync 之前；用 tag 干净树做变异；修正 release-please 同步失败/合并 gate；WebView2 用编译期隔离或明确生产调试面；声明 playwright-core 或把脚本移到 dsh-kanban；edit 验收改用 fixture workspace。

## 3. 失败/并发/数据
GAP: soak 漏 runtime/reports 崩溃证据；未定义 reboot/logoff 后窗口作废；restart/fatal 谓词未定义（全量 122 条 fatal 多为 NODE_OPTIONS 误匹配）；回滚数据兼容未验证；130 done fixture 会触发 MAX_DONE_CARDS=100 自动归档，未定义丢卡比对键与 kill 场景。
修复: 把 reports 新文件计入失败；定义 run start/PID 与重启白名单；记录 boot ID/登录会话，重启作废窗口；并发 fixture 造 130 done 并断言 live+archive id 并集；加写入进程 kill 对照。

## 4. 安全/隐私
GAP: W3 的 CDP 端口挂在运行时 devMode，生产二进制也有开发者模式开关，不是真正 dev-only；manager.log token= 167 次，session log 276 次；探针未定义 token 获取方式，可能从日志解析并落盘；没有脱敏负向对照。
修复: 编译期隔离或 release 测试证明 devMode=true 仍拒绝端口；探针只输出派生计数/状态码，禁止复制原始日志行；用合成 token 断言报告不含 token；探针改走 loopback /alive 或受控注入，不从 manager.log 读 token。

## 5. 测试/负向对照
GAP: build.yml 先 sync 后测试会修绿 Cargo.lock 负向；check-a11y 只做存在性检查，重复空态不会红；WebView2 外部 Chrome 无身份判据；verify-edit-ui 会写真实用户 board；并发/a11y/通知是一次性人工验收。
修复: 把 W1/W2 变异放进 test-negative-controls；空归档加“同一时刻只有一个播报”断言；WebView2 断言 Browser.getVersion 为 Edg/ 并加普通 Chrome 对照；edit 迁到 fixture workspace；并发丢卡纳入可重复临时 workspace 测试。

## 6. 发布/可复现
GAP: “三处版本一致”不是可复现且漏 tauri.conf；release-please 用 GITHUB_TOKEN，pull_request 触发方案不会发生；同步失败 PR 仍可合并；在 main 手工 sync 只能得到 0.29.3，release-please 随后 bump 0.29.4 又会让 lock 落后；tag-dispatch 有 ≤10min 等待；job 级绿未定义，release needs [windows, linux]，linux-smoke 不在其中；回滚 tag 策略未定义。
修复: 用四版本门禁 + release-please 同一 run 同步后立即校验并 fail；同步失败禁止合并；版本 PR 分支 bump 后同步；把 tag-dispatch 等待/资产逐族核验写入时间线；明确 release job 名单；定义 0.29.5/yank 的回滚 tag 策略。

## 7. 团队/写域
GAP: 缺 0.2.17 的 shell 预装同步任务；缺 dev 0.29.4 构建/安装 owner；T5 修复暂无 owner；GUI 验收由写代码同一 agent 执行；T2/T3/T4 的 scripts 文件未列清；当前 HEAD 528eb08 落后 origin/main 9b6100f 3 个提交，计划未跟踪。
修复: 增加 preinstalled sync 任务（T1 后）；增加 dev 0.29.4 build/install 任务与源树/命令；给 T5 修复指定 owner/写域；指定独立 verifier 复跑 W1/W2/W3；先 git pull --ff-only 并提交计划。

## 8. 时间/用户边界
GAP: WebView2 spike 忽略 Windows Rust/Tauri 重建+安装，不是 10 分钟；Day 1 无缓冲；用户动作（OTP、dev 重启/安装、Narrator、通知点击、正式版升级/回滚、release PR 合并）未批齐；72h 落在周末且用户是否切 dev 未承诺；sub2api 可能污染使用量结论。
修复: 拆发布链与 dev 安装/验收两条带缓冲时间线；列用户动作 checklist；明确 72h 期间使用 dev 的承诺与验收人；把 sub2api 与插件首开作为显式 blocked/accepted 项关联到结论。

## 假设台账
- [已验证: git show v0.29.3:src-tauri/Cargo.lock + node scripts/test-manifest-consistency.mjs] v0.29.3 lock=0.29.2，四版本门禁 exit 1 → 影响: none → 处理: 保留坐标，复用既有门禁
- [已验证: Get-Process + VersionInfo] dev PID 30348 v0.29.3，prod PID 25648 v0.29.2 → 影响: none → 处理: soak 期间重新采样
- [已验证: src-tauri/src/lib.rs:5401-5422] GPU 开启时移除 WEBVIEW2 参数，无 remote-debugging → 影响: W3 必须改壳 → 处理: spike + 编译期隔离
- [已验证: BoardPage.tsx:1133,1140 + check-a11y.mjs] 空归档是两个不同文案 live region，不是重复相同 p；检查只做存在性 → 影响: 原负向对照失效 → 处理: 改成唯一播报断言并进 test-negative-controls
- [已验证: release-please.yml + run 46917466002] 同步步骤 failure，PR #346 无 check 仍合并 → 影响: 仅修条件不够 → 处理: 同一 run 同步+校验+fail，合并前 Lead 读 PR head
- [假设] WebView2 接受 --remote-debugging-port 且 Tauri 传递 → 影响: CDP 可能不可用 → 处理: 含 Windows 构建/安装的 spike；失败回退人工+coverage gap
- [假设] Windows Task Scheduler 可运行 Node 探针读取 Windows 路径 → 影响: soak 中断 → 处理: 先试运行；失败用管理的 Windows 后台进程并定义生命周期
- [假设] 用户会在 dev 真实使用 72h → 影响: 空置假通过 → 处理: 使用量阈值必须排除空会话/测试来源
- [不可验证] 通知中心 UIA 能否稳定定位 toast → 影响: 可能需用户一次点击 → 处理: 先试 UIA，失败登记用户动作
- [不可验证] 插件首开 5–7s 上游修复时间 → 影响: 可能达不到 <3s → 处理: 上游 issue + 明确接受 owner/日期/记录位置
- [不可验证] sub2api 断流 → 影响: 使用体验不稳并污染 soak 使用量 → 处理: 用户切通道/账号；作为 blocked-user 关联结论
- [假设-缺失] release PR 有 CI/ tag 前可跑门禁 → 被 PR #346 空 check 反驳 → 影响: 计划缺口未覆盖 → 处理: 同一 run gate + 合并前人工读 PR head
- [假设-缺失] 当前 checkout 在 origin/main → 实际落后 3 个提交 → 影响: 计划缺口未覆盖 → 处理: 开工前 git pull --ff-only + 提交计划
- [假设-缺失] 0.2.17 会被打进 0.29.4 → 无 sync 任务 → 影响: 计划缺口未覆盖 → 处理: 增加 preinstalled sync owner/任务
- [假设-缺失] Playwright 在 dsh-desktop 可用 → 实际来自 /home/karoc/node_modules → 影响: 计划缺口未覆盖 → 处理: 声明 playwright-core 或移到 dsh-kanban
- [假设-缺失] CDP 能区分壳内 WebView2 与外部 Chrome → 无身份判据 → 影响: 计划缺口未覆盖 → 处理: Browser.getVersion Edg/ + 壳内标记 + 普通 Chrome 对照
- [假设-缺失] 0.29.2 能读 0.29.4 数据 → 未验证 → 影响: 计划缺口未覆盖 → 处理: 隔离 profile inventory/哈希演练；不兼容则禁止降级
- [假设-缺失] soak 跨重启/注销有效 → 未处理 → 影响: 计划缺口未覆盖 → 处理: boot ID/登录会话；重启作废窗口

## 必须修复
1. 版本门禁复用现有四版本检查（含 tauri.conf），放在 build.yml 的 sync 之前；tag 干净树变异必须红。
2. release PR 在同一 run 同步 Cargo.lock 后立即校验；失败不得合并；删除无效 pull_request 方案。
3. 修正 0.29.4 发布序列：版本 PR bump 后同步；加入 tag-dispatch ≤10min 等待、资产逐族核验、明确 job 级绿名单。
4. 补 0.2.17 preinstalled sync 任务；0.29.4 验收检查随包/runtime 的 kanban 版本。
5. W3 用编译期隔离或 release 测试证明生产拒绝端口；声明 playwright-core 或移脚本；断言 Edg/ + 普通 Chrome 对照。
6. edit 验收迁到 fixture workspace；空归档唯一播报断言进 test-negative-controls。
7. soak 定义错误谓词/内存集合/斜率/使用量排除测试；把 runtime/reports 新文件计入失败；重启/注销作废窗口；探针 token 脱敏负向对照。
8. 回滚定义 inventory/哈希/隔离 profile 演练；验证 0.29.2 能否读 0.29.4 数据，不兼容则禁止降级。
9. 开工前同步 main 并提交计划；指定 dev 0.29.4 构建/安装 owner；用户动作批齐（OTP、重启/安装、Narrator、通知点击、正式版升级/回滚）。

## 结论
FAIL。方向可执行，但按计划文字无法保证 tag 可复现、72h soak/WebView2/回滚能真正失败：发布 PR 无 check、CI 先 sync 后测试、soak 无判据是结构性缺口；W3 的 dev-only、W1 的负向对照和真实数据隔离还有具体缺陷。修复上述 9 项后重审。
