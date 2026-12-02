# Plan Audit: long-term stability 0.29.4 (round 2)
Status: FAIL
Auditor: plan-auditor-longterm
Date: 2026-12-03
Plan: /home/karoc/dsh-desktop/docs/plans/2026-12-03-long-term-stability.md

## 1. 需求可测性
GAP: 使用量仍可被 agent/Lead/测试会话伪造（sourceSessionId 不区分）；良性重启与“非预期重启”冲突；P1 接受无 owner/日期/记录位置；P0 清单混入发布 gate；通知无延迟阈值。
修复: 限定用户 workspace/会话并排除 agent/Lead/test；用户重启标记/白名单；P0 只列缺陷卡；P1 逐项 owner/日期/记录；通知定义可接受阈值。

## 2. 代码事实
GAP: release-please 仍依赖 steps.release.outputs.prs，PR 在别的 run 创建时同步会 skip；/alive 是 POST 且有 CLIENT_READY/clear_upgrade_marker 副作用，不能作只读 liveness；soak 内存集合漏 msedgewebview2；不存在 session DB；release needs 仍无 linux-smoke；tag-dispatch 10min 依赖本机 timer。
修复: workflow 显式查询 open release PR + skip-case 自测；GET /shell/status；内存纳入 msedgewebview2 并断言 renderer；inventory 按 dsh-home 实际路径；linux-smoke 决策写死；加 timer 检查/手动 dispatch 回退。

## 3. 失败/并发/数据
GAP: 72h 任务自动删除与“作废重开”冲突；重启白名单/窗口寿命未定义；inventory 漏 settings/storages/credentials/workspace archive；探针无 run start 的日志 offset 落点。
修复: 任务寿命 > 最大窗口并支持延长；用户重启标记；有效 72h 重开重置；inventory 实际路径；记录日志 offset/PID start。

## 4. 安全/隐私
GAP: POST /alive 会清除 upgrade marker、伪造就绪；探针可能落原始 token 日志；W3 release build 拒绝端口的测试命令未指定；T4 安装会关闭用户 dev app，与全局规则冲突。
修复: 只读 GET /shell/status；探针派生字段 + 合成 token 负向；指定 feature/构建/运行测试；T4 build-only，用户安装/重启。

## 5. 测试/负向对照
GAP: soak 探针无 error-predicate self-test（UNRESPONSIVE/manager exit 历史计数存在）；W1 修订后未明确保留 poll-pause/failed-save/aria-live 断言；linux-smoke 仍是“或”；T7 仍是“after revision”无 scope。
修复: fixture 每 token 一行 + NODE_OPTIONS 排除 + 干净 fixture；W1 保留并加 poll-pause 变异；linux-smoke 二选一写死；T7 实现后/发布前复跑并出证据。

## 6. 发布/可复现
GAP: release-please skip 路径未修；linux-smoke 与 release needs 不一致；tag-dispatch 本机 timer 无回退；T2 bootstrap 需先提交 main 的 0.29.3 Cargo.lock sync；T4 源树/命令未写死。
修复: open-PR 查询 + skip 自测；release needs 加 linux-smoke 或 blocking gate；timer 检查 + 手动 dispatch；T2 先 sync 0.29.3；T4 指定树/源/命令/feature。

## 7. 团队/写域
GAP: T4 build/install 与用户安装冲突；T4 构建树/命令未写死；T6 修复无 owner；T7 无 scope/时点。
修复: T4 build-only + handoff；指定 D:\Dev\dsh-desktop-0294、0.29.4 源、bundle:dev/feature；T6 修复另开 owner；T7 在 T1–T6 后/T8 前独立复跑。

## 8. 时间/用户边界
GAP: 72h 重启窗口无缓冲/重算；Day 0 发布链无失败重试窗口；用户动作缺 Task Scheduler 授权、72h 不重启/记录、T4 安装归属；sub2api 可能污染使用量分类。
修复: 有效 72h + 1 天评审、重启预留 1–2 天；发布链失败重试窗口；用户 checklist 补齐；soak 报告分离 sub2api 中断与产品错误。

## 假设台账
- [已验证: release-please.yml:41,48 + run 46917466002] PR 在别的 run 创建时 prs 为空会 skip，同步 failure 仍可合并 → 影响: tag 不可复现 → 处理: 显式 open-PR 查询 + skip 自测
- [已验证: lib.rs:3184-3195,3512-3515] /alive POST 写 CLIENT_READY/清 upgrade marker；GET /shell/status 只读 → 影响: 探针副作用 → 处理: 只用 GET status
- [已验证: Get-Process msedgewebview2] dev shell 30348 下有 127.6MB 等 WebView2 子进程，不在 node children → 影响: 内存漏计 → 处理: 纳入集合并断言 renderer
- [已验证: dsh-home] 无 session DB；实际 sessions/<encoded>、storages、profiles、settings、credentials → 影响: inventory 漏数据 → 处理: 按实际路径
- [已验证: verify-edit-ui.mjs:191-217] poll-pause/failed-save/aria-live 断言存在 → 影响: detail 提升后回归 → 处理: W1 保留 + 变异
- [已验证: build.yml:305-307,517-575] release needs 无 linux-smoke → 影响: smoke 红仍出包 → 处理: release needs 加 smoke 或 blocking gate
- [已验证: tag-dispatch.yml:5-7] 10min 依赖本机 timer → 影响: 发布等待小时级 → 处理: timer 检查 + 手动 dispatch
- [已验证: D:\Dev\dsh-desktop-dev 0.26.5] 构建树/日志不一致 → 影响: T4 构建错版本 → 处理: 指定 0294 树/源/命令
- [假设] WebView2 --remote-debugging-port 可用 → 影响: CDP 失败 → 处理: 含 Windows 构建/安装 spike；release 测试命令写死
- [假设] Windows Task Scheduler 可运行 Node 探针 → 影响: soak 中断 → 处理: 试运行；fallback 生命周期明确
- [假设] 用户 72h 真实使用 dev → 影响: 空置假通过 → 处理: 用户会话/workspace 限定 + 确认
- [不可验证] 通知 UIA → 影响: 需用户点击 → 处理: 试 UIA，失败登记；P1 owner/日期
- [不可验证] 插件首开上游修复 → 影响: 可能达不到 <3s → 处理: 上游 issue + 接受记录
- [不可验证] sub2api 断流 → 影响: 使用量污染 → 处理: 用户切通道；soak 分类
- [假设-缺失] release-please 同一 run 总有 prs → 被条件反驳 → 影响: skip → 处理: open-PR 查询
- [假设-缺失] /alive 只读 → 被源码反驳 → 影响: 伪造就绪/清标记 → 处理: GET status
- [假设-缺失] WebView2 渲染器在 shell 内存内 → 被进程树反驳 → 影响: 漏计 → 处理: 显式集合
- [假设-缺失] 存在 session DB → 被 dsh-home 反驳 → 影响: inventory 漏数据 → 处理: 实际路径
- [假设-缺失] T4 可关闭用户 dev 应用 → 与全局规则冲突 → 影响: 违规 → 处理: build-only + 用户安装
- [假设-缺失] T7 是实现后验证 → 原“after revision”不明确 → 影响: 只有 Lead 自检 → 处理: T1–T6 后/T8 前独立复跑

## 必须修复
1. W4 内存集合必须包含 msedgewebview2 后代（renderer/GPU），启动断言 renderer 存在。
2. W4 liveness 只用 GET /shell/status；禁止 POST /alive；写明 bridge 端口由 manager --bridge-port 发现。
3. W6 inventory 按 dsh-home 实际路径（sessions/<encoded>、storages、profiles、settings.yaml、.credentials.yaml、各 workspace KANBAN/archive），不写 session DB。
4. release-please 在 prs 为空时显式查询 open release PR 并同步；加 skip-case 自测；Lead 合并前检查为 backstop。
5. soak 探针加 error-predicate self-test（每 token 一行 + NODE_OPTIONS 排除 + 干净 fixture，断言 ALERT/OK）。
6. T4 只 build + handoff；用户安装/重启；指定 D:\Dev\dsh-desktop-0294、0.29.4 源、bundle:dev + webview-debug feature。
7. T7 放在 T1–T6 后/T8 前，独立复跑 W1 负向、W2 tag 门禁、W3 CDP 身份、W4 soak 报告、W6 inventory，产出证据文件。
8. W4 定义用户重启标记/白名单；任务寿命 > 最大窗口并支持延长；有效 72h 重开重置；排除 agent/Lead/test 会话与 fixture workspace。
9. linux-smoke 二选一写死（release needs 加 smoke 或 blocking gate）；tag-dispatch 加本机 timer 检查 + 手动 dispatch 回退。

## 结论
FAIL。第二轮已关闭首轮多数方向，但仍存在 9 项必须修复，其中 /alive 副作用、内存漏 WebView2、session DB 不存在是修订版新引入的代码事实错误。修复后重审。
