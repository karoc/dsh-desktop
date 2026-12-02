# Plan Audit: long-term stability 0.29.4 (round 3)
Status: FAIL
Auditor: plan-auditor-longterm
Date: 2026-12-03
Plan: /home/karoc/dsh-desktop/docs/plans/2026-12-03-long-term-stability.md

## 1. 需求可测性
GAP: W4 使用量排除清单仍无可执行来源；W6 数据无损 inventory 漏 attachments/settings.imported 等；P1 插件首开接受记录位置未写；P0 卡在看板上仍是 P3，需同步优先级。
修复: 增加 soak-scope.json；整树 inventory；P1 记录路径；看板优先级同步。

## 2. 代码事实
GAP: W6 的 prod dsh-home 实际有 attachments（144 文件/33MB）、storages（511）、sessions（6 workspace）、settings.yaml.imported、.anonymous-user-id、llm-deepseek，且无 settings.yaml；计划清单漏这些。W3 playwright 选择仍二选一；T3 spike 源与 T4 写域冲突；release 测试无脚本/CI。
修复: 整树 inventory；W3 选择 declare playwright-core + release 测试脚本/CI；T3 独立 spike 树；tag-dispatch 命令/timer 检查写死。

## 3. 失败/并发/数据
GAP: W4 使用量排除清单无来源；W6 漏附件/设置；W4 self-test 未说明 Linux npm test vs Windows 探针；重启白名单格式未定义。
修复: soak-scope.json + fail-closed；整树 inventory；self-test 纯解析模块/Windows job；重启白名单格式。

## 4. 安全/隐私
GAP: W6 inventory 必须哈希 attachments/settings 但不打印内容；W4 self-test 缺合成 token 脱敏断言。
修复: 只哈希不落明文；token fixture 断言报告不含 token。

## 5. 测试/负向对照
GAP: W4 self-test 平台/干净对照未写；T7 复跑清单泛；W3 release 测试未进 CI；tag-dispatch 手动命令未写 only_tag/timer 命令。
修复: 纯解析 self-test + 干净 fixture；T7 列命令/证据路径；W3 release test script/CI；tag-dispatch 命令写死。

## 6. 发布/可复现
GAP: release-please skip-case 自测机制未写；T2 bootstrap 顺序可能让首 PR 全红；linux-smoke 已写死但 release needs YAML 未落；tag-dispatch 命令未写死。
修复: skip-case 单测/workflow 模拟；T2 bootstrap 先合并；build.yml needs 落地；命令写死。

## 7. 团队/写域
GAP: T3 spike 源 D:\Dev\dsh-desktop-0294 属于 T4 写域且 T4 依赖 T3；W3 playwright 选择未决；T7 清单泛；P1 插件记录路径未写。
修复: T3 独立 spike 树；declare playwright-core；T7 复跑清单；P1 记录 issue/卡。

## 8. 时间/用户边界
GAP: T3 spike 与 W3 release 测试的 Windows 构建/安装没在 Day 0 留明确时段；72h 重启预留/有效窗口 +1 天评审未写；用户动作缺“记录重启时间”的格式/位置；sub2api 中断需与产品错误分类。
修复: Day 0 拆发布链/构建链；有效 72h +1 天评审；重启记录文件；soak 报告分类。

## 假设台账
- [已验证: lib.rs:2650-2675,3184-3195,3512-3515] GET /shell/status 只读，POST /alive 有副作用 → 影响: none → 处理: 只用 GET status
- [已验证: Get-Process msedgewebview2] WebView2 渲染器 17196/4100/6120/18140 → 影响: 内存漏计 → 处理: 已纳入集合
- [已验证: prod dsh-home] attachments 144 文件/33MB、storings 511、sessions 6 workspace、settings.yaml.imported、无 settings.yaml → 影响: 现 inventory 漏数据 → 处理: 整树 inventory（排除 cache/日志）
- [已验证: release-please.yml:41,48 + PR #346] skip/失败仍合并 → 影响: tag 不可复现 → 处理: 显式 open-PR 查询 + skip-case 自测
- [已验证: build.yml:305-307,517-575] release needs 无 linux-smoke → 影响: smoke 红仍出包 → 处理: needs 加 linux-smoke
- [已验证: tag-dispatch.yml:5-7] 10min 依赖本机 timer → 影响: 等待小时级 → 处理: systemctl 检查 + gh workflow run -f only_tag
- [已验证: verify-edit-ui.mjs:191-217] poll-pause/failed-save/aria-live 存在 → 影响: none → 处理: 保留+变异
- [已验证: /home/karoc/node_modules/playwright 1.59.1] ambient 安装 → 影响: 新机失败 → 处理: declare playwright-core
- [假设] WebView2 接受 --remote-debugging-port → 影响: CDP 不可用 → 处理: Windows 构建/安装 spike；失败人工+coverage gap
- [假设] Windows Task Scheduler 可运行 Node 探针 → 影响: soak 中断 → 处理: 试运行 + 120h 任务
- [假设] 用户 72h 真实使用 dev → 影响: 空置假通过 → 处理: soak-scope.json 排除 agent/Lead/test + 用户确认
- [不可验证] 通知 UIA → 影响: 需用户点击 → 处理: 先试，失败登记用户动作；P1 owner/日期
- [不可验证] 插件首开上游 → 影响: 可能达不到 <3s → 处理: 上游 issue + 接受记录
- [不可验证] sub2api 断流 → 影响: 使用量污染 → 处理: 用户切通道；soak 分类
- [假设-缺失] soak 排除清单来源 → 影响: 阈值可被 agent 自造 → 处理: soak-scope.json + fail-closed
- [假设-缺失] W6 inventory 覆盖 attachments/settings.imported → 影响: 数据丢失假通过 → 处理: 整树 inventory
- [假设-缺失] T3 spike 树独立于 T4 → 影响: 写域冲突 → 处理: 独立 spike 树或 T4 交付
- [假设-缺失] W3 playwright 选择/release 测试 → 影响: 不可重复 → 处理: declare playwright-core + script/CI
- [假设-缺失] T7 复跑清单 → 影响: 验证泛化 → 处理: 列命令/证据路径
- [假设-缺失] T2 bootstrap 先于 T1b/T3 门禁 → 影响: 首 PR 全红 → 处理: 先合并 bootstrap
- [假设-缺失] P1 插件记录路径 → 影响: 接受无落点 → 处理: issue URL/卡 id

## 必须修复
1. W6 inventory 改为对 dsh-home 整树（排除 cache/日志）做路径/数量/哈希，覆盖 attachments、storages、sessions、settings.yaml.imported、.anonymous-user-id、llm-deepseek、.credentials.yaml；只哈希不打印内容；无 settings.yaml 这一不存在路径。
2. W4 增加 soak-scope.json（Lead 生成，用户确认）：排除 agent/Lead/test session id、用户 workspace 绝对路径、测试前缀、fixture 根；探针遇到未知 workspace/session fail-closed。

## 结论
FAIL。第三版已关闭第二轮 9 项；剩余 2 项 must-fix 是实际数据/实际判据硬缺口：W6 inventory 漏 144 附件/33MB 等，W4 使用量排除清单无来源。修复后重审。
