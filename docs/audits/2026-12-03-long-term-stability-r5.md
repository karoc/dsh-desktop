# Plan Audit: long-term stability 0.29.4 (round 5)
Status: PASS
Auditor: plan-auditor-longterm
Date: 2026-12-03
Plan: /home/karoc/dsh-desktop/docs/plans/2026-12-03-long-term-stability.md

## 1. 需求可测性
OK: W6 用户数据 manifest 可数（预存路径存在+哈希、sessions 允许新增、合法迁移白名单、删附件/改 settings 负向）；W4 workspace allowlist；P1 有 owner/截止日/记录位置。

## 2. 代码事实
OK: W6 覆盖 attachments/settings.yaml.imported/profiles/storages/sessions/.anonymous-user-id/llm-deepseek/.credentials，明确无 settings.yaml；W4 只对未知 workspace fail-closed，allowlist 内新 session 不误杀；P1 改到 open 的 card-7c1982b1。

## 3. 失败/并发/数据
OK: W6 基线在托盘退出后/安装前；预存路径必须存在且哈希一致，sessions 允许新增，合法迁移白名单；负向对照删附件/改 settings 必红。W4 新 session 语义已修正。

## 4. 安全/隐私
OK: scope/restarts 0600、仅本地、不进报告；报告不打印附件文件名；credentials 只哈希/计数；探针 GET /shell/status 不 POST /alive；合成 token self-test。

## 5. 测试/负向对照
OK: W6 负向对照；W4 未知 workspace fail-closed；W1 poll-pause/aria-live、W2 tag 树、W3 Edg/Chrome、W4 self-test、linux-smoke 维持前轮已核对。

## 6. 发布/可复现
OK: T3 spike 源改为 T3 分支/含 feature main；W3 verify:webview-release + windows job step；W2#2 build.yml 普通 PR 原始树门禁、release-please 做版本 PR sync+门禁；T6 owner；72h 重开重算+1 天。

## 7. 团队/写域
OK: P1 记录 card-7c1982b1；T6 修复 owner 指定；T3 spike 树/T4 树分离；T7 时点/证据路径。

## 8. 时间/用户边界
OK: 72h 重开重新计算、评审顺延、Day 5–7 是目标；Day0–1 失败顺延不压 soak；用户动作含 scope 确认/重启记录/安装/OTP。

## 假设台账
- [已验证: plan:85-87] W6 基线/manifest/对比规则/负向 → 影响: none → 处理: 保留
- [已验证: plan:68-69] W4 workspace allowlist/未知 workspace fail-closed/0600 → 影响: none → 处理: 保留
- [已验证: KANBAN.json card-7c1982b1 + plan:22] P1 卡 open/记录位置正确 → 影响: none → 处理: 保留
- [已验证: prod dsh-home] attachments 144/33MB、settings.yaml.imported、无 settings.yaml、storages 511、sessions 6 → 影响: none → 处理: manifest 覆盖
- [假设] WebView2 remote-debugging-port 可用 → 影响: CDP 不可用 → 处理: Windows 构建/安装 spike；失败人工+coverage gap
- [假设] Task Scheduler 可运行 Node 探针 → 影响: soak 中断 → 处理: 120h 任务+试运行
- [假设] 用户 72h 真实使用 dev → 影响: 空置假通过 → 处理: workspace allowlist + 用户确认
- [不可验证] 通知 UIA / 插件首开上游 / sub2api → 影响: 用户点击/上游/外部 → 处理: P1 记录
- [假设-缺失] W4 allowlist 内新 agent 会话 → 影响: 小概率自造使用量 → 处理: T6 fixture/更新排除表（非阻塞）
- [假设-缺失] .credentials 记录数精确相等 → 影响: 启动写 browser-session 假失败 → 处理: 预存保留/新记录允许（非阻塞）
- [假设-缺失] plan 旧卡引用 → 影响: P1 记录错位 → 处理: 已同步 card-7c1982b1

## 必须修复
无

## 结论
PASS。第四轮 3 项 must-fix 均关闭；无新增 must-fix。3 条非阻塞残余（T6 新 agent 会话、credentials 记录数语义、旧卡引用）已在计划中修正或记录。
