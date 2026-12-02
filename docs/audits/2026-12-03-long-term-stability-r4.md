# Plan Audit: long-term stability 0.29.4 (round 4)
Status: FAIL
Auditor: plan-auditor-longterm
Date: 2026-12-03
Plan: /home/karoc/dsh-desktop/docs/plans/2026-12-03-long-term-stability.md

## 1. 需求可测性
GAP: W6 整树哈希无法定义“前后一致”（应用会写 .credentials/sessions/storages）；W4 未知 session fail-closed 会误杀用户正常新会话；P1 插件首开记录写到了 done 的 kanban 0.2.16 卡。
修复: 用户数据 manifest + 明确对比规则；workspace 级 allowlist；新建/复用一个插件性能卡作为记录位置。

## 2. 代码事实
GAP: W6 整树含应用可写数据，不能整树哈希；W4 scope 是 denylist，未知 session 必须 fail-closed 不可行；P1 卡 card-bf22f08b 是 done 的 kanban 0.2.16；T3 spike 源写 0.29.4 tag 有时序歧义；W3 release 测试未指定 CI job；W2#2 仍把 sync 放 build.yml 的 release PR 分支，与无 PR CI 冲突。
修复: 用户数据 manifest（attachments/settings.imported/profiles/storages/boards 哈希；credentials 记录数；sessions 允许新增）；workspace allowlist；正确记录卡；T3 源 T3 分支/含 feature main；W3 CI job；W2#2 改为 release-please workflow。

## 3. 失败/并发/数据
GAP: W6 基线时点未写“托盘退出后、安装前”；合法迁移/会话新增会改变整树；并发/锁本身 OK。
修复: 退出后基线；manifest 对比规则；负向对照删附件/改 settings 必红。

## 4. 安全/隐私
GAP: W6 报告可能打印附件文件名；soak-scope/restarts 含用户路径/session，需 0600 且不进报告。
修复: 报告只出总数/哈希；scope/restarts 0600 本地。

## 5. 测试/负向对照
GAP: W3 release 测试没有具体 npm script/CI job；W6 manifest 缺负向对照；W4 self-test 已分层但需干净 fixture 断言不 ALERT。
修复: 指定 job/命令；删附件/改 settings 必红；干净 fixture 不 ALERT。

## 6. 发布/可复现
GAP: W2#2 把 sync 放在 build.yml 的 release PR 分支不成立（release PR 无 CI）；T3 spike 源 0.29.4 tag 尚未存在；W3 release 测试 CI 未指定。
修复: build.yml 普通 PR 只跑原始树门禁；release-please workflow 对版本 PR 分支 sync+门禁；T3 源 T3 分支/含 feature main；W3 job 写死。

## 7. 团队/写域
GAP: P1 插件记录卡错误；T6 修复 owner 仍泛；T3 spike 树/源已独立。
修复: 新插件性能卡或 card-9f56e152；T6 修复 owner 指定 agent-kanban-0217/agent-webview2-cdp。

## 8. 时间/用户边界
GAP: 72h 重开后固定 Day 5–7 未重算；T3 release 构建的 CI 时长未留具体缓冲；用户动作基本齐。
修复: 有效 72h 结束 +1 天评审、重开重算；Day0–1 加 release CI 缓冲。

## 假设台账
- [已验证: prod dsh-home] attachments 144/33MB、storages 511、sessions 6、settings.yaml.imported、无 settings.yaml、.credentials mtime 2026-12-01 → 影响: 整树哈希把合法写入判失败 → 处理: 用户数据 manifest + 退出后基线
- [已验证: KANBAN.json card-bf22f08b] 是 done 的 kanban 0.2.16 卡 → 影响: P1 记录不可追溯 → 处理: 新建插件性能卡/复用 card-9f56e152
- [已验证: plan:68] soak-scope 是 denylist，未知 session fail-closed → 影响: 用户新会话误杀 → 处理: workspace 级 allowlist
- [已验证: lib.rs:2650-2675,3184-3195,3512-3515] GET /shell/status 只读；POST /alive 有副作用 → 影响: none → 处理: 只用 GET status
- [已验证: Get-Process msedgewebview2] 渲染器不在 node children → 影响: 内存漏计 → 处理: 已纳入集合
- [已验证: release-please.yml:41,48 + run 46917466002] skip/failure → 影响: tag 不可复现 → 处理: open-PR 查询 + self-test
- [已验证: build.yml:305-307,517-575] release needs 无 linux-smoke → 影响: smoke 红仍出包 → 处理: needs 加 linux-smoke
- [已验证: tag-dispatch.yml:5-7] 10min 依赖 timer → 影响: 等待小时级 → 处理: systemctl 检查 + only_tag
- [已验证: verify-edit-ui.mjs:191-217] poll-pause/failed-save/aria-live → 影响: none → 处理: 保留+变异
- [假设] WebView2 接受 remote-debugging-port → 影响: CDP 不可用 → 处理: Windows 构建/安装 spike；失败人工+coverage gap
- [假设] Task Scheduler 可运行 Node 探针 → 影响: soak 中断 → 处理: 120h 任务+试运行
- [假设] 用户 72h 真实使用 dev → 影响: 空置假通过 → 处理: workspace allowlist + 用户确认
- [不可验证] 通知 UIA → 影响: 需用户点击 → 处理: 试 UIA，失败登记
- [不可验证] 插件首开上游 → 影响: 可能 <3s 难达 → 处理: issue + 接受记录
- [不可验证] sub2api 断流 → 影响: 使用量污染 → 处理: 用户切通道；分类记录
- [假设-缺失] W6 整树哈希可直接对比 → 影响: 合法写入判失败/漏丢 → 处理: manifest 对比
- [假设-缺失] 用户新 session 在 scope 内 → 影响: 误杀 → 处理: workspace 级 allowlist
- [假设-缺失] card-bf22f08b 是性能卡 → 影响: 记录错位 → 处理: 新卡/card-9f56e152
- [假设-缺失] T3 可从 0.29.4 tag 构建 spike → 影响: tag 前无源 → 处理: T3 分支/含 feature main
- [假设-缺失] W3 release 测试无需 CI job → 影响: 不可重复 → 处理: 指定 job/命令
- [假设-缺失] T6 修复 owner 可泛写 → 影响: 空转 → 处理: 指定 agent

## 必须修复
1. W6 改为用户数据 manifest（attachments/settings.yaml.imported/profiles/storages/各 workspace KANBAN+archive 路径+内容哈希；.credentials 只校验可解析/记录数；sessions 允许新增、预存保留；cache/日志/临时排除），托盘退出后安装前基线；报告不打印附件文件名；负向对照删附件/改 settings 必红。
2. W4 改为 workspace 级 allowlist：未知 workspace fail-closed；allowlist 内任意 session 视为用户会话，除非排除 agent/Lead/test id/测试前缀/fixture；scope/restarts 0600 本地，不进报告。
3. P1 插件首开记录改到新建插件性能卡（或 card-9f56e152），不要写 done 的 card-bf22f08b；上游 issue URL/接受记录放该卡+docs/audits。

## 结论
FAIL。第四版新增的整树哈希/未知 session fail-closed/P1 记录位置仍有判据问题；修复这 3 项后重审。
