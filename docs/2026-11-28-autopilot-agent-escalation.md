# 自动适配的 AI 值班（autopilot → agent 诊断请求）

> 2026-11-28 起。配套：`scripts/lib/escalation.mjs`、`scripts/autopilot-escalation.mjs`、
> `scripts/dsh-release-autopilot.mjs` 的 `[escalate]` 分支；定期任务「自动适配值班」。

## 为什么需要它

自动适配是**确定性脚本链**（`dsh-watch` → `dsh-rehearse` → `dsh-adapt` → autopilot → build）。
它擅长执行既定八步，但三类失败它自己修不了：

1. **上游破坏性变更**：如 `0.2.3-alpha.2` 退役旧官方插件页 seam `settings.plugins.tab`；
   （2026-11-28 首轮值班复核：这次 RED 其实是探针锚点过期 —— 预装 bundle 早已注册
   `plugins.bundle.config`，修法是更新探针而不是插件迁移。案例保留：它演示的正是"脚本判红 ≠ 真不可适配"）；
2. **门禁自身坏了**：如 `test-autopilot-release-resume` 在 adapt 环境稳定 60/4，手工复现不出来；
3. **runner/环境漂移**：如 windows runner 的 PowerShell 7.5 让 `Expand-Archive -Force` 失效。

2026-11-18→28 的 204 轮连败、10 天停摆就是这三类的叠加：脚本只会退避重试 + 开 SLA 单，
没有人（或 agent）介入，链就一直死着。

## 触发与落盘

- 触发：autopilot 里同一目标连续失败 **≥ `--escalate-after`（默认 3）** 次；
- 冷却：同一个 target 在 **24h** 内被处理过（`handled/` 里有 `finishedAt`）就不再重复派；
- 位置：`~/.dsh/state/autopilot-escalations/pending/<target>.json`（原子写、按 target 合并）；
- 字段：`target/channel/attempts/floor/firstSeenAt/lastAttemptAt/lastError/adaptDetailPath/issue/autopilotLogPath/hint`；
- 日志：autopilot 打一行 `[escalate] 已写入 agent 诊断请求：<path>（值班会话每 2h 扫一次；只开 PR、不合并）`。

## 值班 agent 协议

定时任务「自动适配值班」（每 2 小时，`new_once`：所有轮次复用**同一个**会话，不刷屏）：

```
node scripts/autopilot-escalation.mjs list
node scripts/autopilot-escalation.mjs show <target>
node scripts/autopilot-escalation.mjs finish <target> --outcome pr-opened|blocked|none [--pr N] [--note "…"]
```

- `list` 为空 ⇒ 立刻结束（不做别的事，控制成本）；
- 一次最多处理 **1 条**（优先 attempts 最大的），时间盒 30 分钟；修不动就 `finish --outcome blocked`；
- 修复方式：读 `lastError`/`adaptDetailPath`/`autopilotLogPath` → 复现 → 改代码/门禁/插件 → 临时分支 →
  `./scripts/gh pr create`；**不合并**（合并由 Lead 看 CI 后做），不 push main；
- **不许**重启任何服务、动正在运行的正式版壳或用户任务；
- `finish` 会把请求移到 `handled/` 并写 `finishedAt`，冷却期由此计算。

## 与目标回退（failover）的分工

- **failover**（`scripts/lib/target-fallback.mjs`）：保证一个不可适配的版本**不堵死整条链** ——
  连续失败 3 次后自动降到下一个高于地板的候选；
- **escalation**：保证被跳过的版本**仍有人跟进** —— 落请求、值班 agent 诊断；
- 两者共用同一个失败计数文件（`dsh-release-autopilot-attempts.json`），阈值可分别调。

## 验证

- 单测（gates `sla` 组）：未达阈值不派 / 达阈值派 / 冷却期不重复派 / 合并保留 `firstSeenAt` 并累计 `seenCount`；
- CLI 端到端：`write → list → show → finish`（`--state-dir` 指向临时目录），finish 后 `list` 为空；
- 线上：下一次 autopilot 失败达到阈值时，`~/.dsh/state/autopilot-escalations/pending/` 出现文件，
  值班会话下一轮（≤2h）读取并处理。

## 关闭 / 调参

- 关闭请求写入：autopilot 加 `--no-escalation`（演练/人工接管时）；
- 调阈值：`--escalate-after <n>`；
- 停用值班会话：在「自动化任务」里停掉「自动适配值班」；请求会留在 `pending/` 等你手工处理。