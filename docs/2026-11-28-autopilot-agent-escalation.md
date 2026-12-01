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

### 失败计数何时重置（2026-12-02 起）

旧实现是纯数字且只增不减：达到 `--failover-after` 后**永久**跳过，哪怕根因已经修好
（实测 `0.2.3-alpha.3` 被 `{alpha.3:3}` 卡了 70+ 小时，修好探针锚点也不重试）。
现在条目形状是 `{count, fingerprint, lastFailureAt}`，autopilot 每轮**选目标前**先调
`decayAttempts` 衰减（`scripts/lib/target-fallback.mjs`，纯函数、不读写文件、不调 gh）：

- **旧纯数字**：无法证明与当前根因相同 ⇒ 迁移为对象并清零（日志 `[fallback] … 旧格式失败计数…迁移并重置失败计数`）；
- **根因指纹变化** ⇒ 清零重试。指纹 = 下面 7 个文件的**排序后内容 sha256**（`pipelineFingerprint`）：
  `scripts/dsh-adapt.mjs`、`scripts/dsh-compat-probe.mjs`、`scripts/dsh-rehearse.mjs`、
  `scripts/dsh-release-autopilot.mjs`、`scripts/lib/target-fallback.mjs`、
  `scripts/test-autopilot-release-resume.mjs`、`scripts/fixtures/dsh-web-app-patch-ids.json`
  —— 它们就是「人能修的东西」；文件缺失用固定占位符参与哈希（缺失也是稳定状态，不会产生假的新指纹）；
- **同指纹但距上次失败 > 24h（TTL）** ⇒ 清零重试（即使没人改代码也不能永久堵链）；
- **同指纹且未过 TTL** ⇒ 保留跳过；**适配成功** ⇒ 删除该版本条目；
- 边界：指纹变化触发的重置要满足 **最短重试间隔 5 分钟**（避免相邻两次运行把同一波失败反复清零）；
  算不出指纹时**不**做指纹重置（只留 TTL/legacy 兜底）；低于 `failover-after` 的计数不衰减；
  `--dry-run` 只打印不写盘。

### 传输类失败不计入目标计数（2026-12-02 起）

自动适配的 ② 会在克隆里 `git fetch autopilot main`；2026-11-26、12-02 共 4 次实测
`exit=128 / Connection closed by UNKNOWN port 65535` 的网络/SSH 抖动（`~/.dsh/git.detail.log`）。
旧实现把这种失败算成「目标适配失败」——3 次抖动就会把一个可适配的版本永久隔离。现在：

- `git fetch`（② 的 main / canary 分支两处）**有界重试 3 次、2/5/10s 退避、单次 timeout 120s**
  （`scripts/lib/transport-retry.mjs` 的 `FETCH_RETRY`），日志逐次打印 `[retry] git fetch … 第 n/3 次失败…`；
- 重试仍失败时错误带 `transport=true`：autopilot **不增加**目标版本失败计数（只让 A6 退避状态机记录环境失败），
  日志 `[fallback] <ver> 本轮失败是传输/环境类（…）—— 不计入目标失败计数，只走退避`；
- 判据（`countsAsTargetFailure` / `isTransportFailure`）：显式标记、`Connection closed/reset/refused/timed out`、
  `ssh: connect to host`、`Could not resolve host`、`unable to access`、`the remote end hung up unexpectedly`、
  raw 子进程 `status=128` 等；门禁红、探针 RED 等真正的适配失败**照常计数**；
- 完整 stderr 仍落 `<state-dir>/git.detail.log`（与 `dsh-watch` 同一约定）。

效果：修好根因或时间流逝都会自动解除跳过；同一个根因 24h 内仍不会反复重试吃 SLA。

### gh / GraphQL 的传输重试（2026-12-02 起）

2026-12-02 01:48 的 ⑤ 合并实测 `proxyconnect tcp: dial tcp 127.0.0.1:44955: connect: connection refused`：
`run-with-proxy.sh` 注入的代理端口已死，而 GitHub 直连可用；旧实现一次抖动就让整轮失败（还会计入目标失败计数）。
现在 `scripts/lib/transport-retry.mjs` 的 `GH_RETRY` / `isGhTransportFailure` / `retryGh` 收口 autopilot 的
全部 gh 调用（`gh()` / `ghJson()`）：

- **读调用**（`pr view` / `release list` / `api` …）最多 3 次、2/5/10s 退避、单次 120s；
- **最后一次尝试清空** `HTTPS_PROXY/HTTP_PROXY/https_proxy/http_proxy` 直连：读=第 3 次；只有 2 次尝试的写=第 2 次；
  只尝试 1 次的调用不动代理（没有重试机会，不悄悄改网络策略）；其余环境变量（`GH_TOKEN`/`PATH`）原样保留；
- 每次失败打 `[retry] gh … 第 n/3 次失败（…），Ns 后重试`，恢复打 `第 n 次成功`；
- **401/403/404/422 永不重试**（请求已到服务端，重试只会重复同一拒绝）；重试耗尽的错误带 `transport=true`，
  与 git fetch 一样**不计入**目标失败计数（日志 `[fallback] … 本轮失败是传输/环境类…`）。

写调用必须先证明「上一次没生效」才允许重试（`retryGh` 的幂等 guard）：

| 调用 | 规则 |
|---|---|
| `pr merge` | 传输失败后先 `pr view`，已 `MERGED` ⇒ 视为成功、不重复合并；合并报错后也会再对账一次（对已合并 PR 再 merge 会返回 422 类错误） |
| `pr create` | 先按 head 查重，已存在 ⇒ 复用、不重复开单；最多只重试 1 次 |
| `workflow run` | 先 `buildRunCount`：>0 ⇒ 视为已派发；=0 才重试 1 次；查询失败 ⇒ guard 抛错、保守放弃（不盲派发） |
| `issue comment` | 既有 digest 去重就是幂等键；查询失败 ⇒ 保守不重试（宁可这条回复失败也不刷屏） |
| `label create` | 可重试（同名 label 已存在返回 422，非传输、不重试，不会重复副作用） |
| `issue create` | 没有可靠幂等键 ⇒ **不重试**（外层三种 label 组合仍是兜底） |

### runner 的 fetch 重试（2026-12-02 起）

`scripts/automation-runner.sh` 的 `git fetch` 改为 **3 次、2/5/10s 退避、单次 120s 超时**，
并且**只有 fetch 真正成功才写** `.automation-fetch-at`；最终失败明确告警（`连续 3 次失败 —— 沿用旧 checkout`）
并照常 `reset --hard` 到已知 `origin/main`、执行目标命令（下一个节流窗口会再试）。旧实现一次失败就放弃，
代理/SSH 抖动会让后续若干轮心跳继续跑旧代码、日志里也没有「正在重试」的痕迹。
测试可用 `DSH_AUTOMATION_FETCH_ATTEMPTS` / `DSH_AUTOMATION_FETCH_BACKOFFS`（秒，空格分隔）/
`DSH_AUTOMATION_FETCH_TIMEOUT`（秒）覆盖，正常环境不要设。

## 验证

- 单测（gates `sla` 组）：未达阈值不派 / 达阈值派 / 冷却期不重复派 / 合并保留 `firstSeenAt` 并累计 `seenCount`；
- 计数衰减（gates `sla` 组，2026-12-02）：legacy 迁移清零 / 同指纹未过 TTL 保留 / 指纹变化清零 / 超过 TTL 清零 /
  成功删除 / 对象格式计数同样驱动回退 / 指纹函数稳定且缺失文件稳定；负向对照 2 条
  （删掉指纹比较、删掉 TTL ⇒ 套件必须变红）；
- 传输失败（gates `sla` 组 + `test-autopilot-release-resume`，2026-12-02）：重试参数 3 次/2-5-10s/120s、
  两次失败后成功、一直失败 3 次后放弃、非传输立即放弃、分类矩阵；集成用例用 git 桩模拟
  `Connection closed` ⇒ 3 次 fetch、`error.transport=true`、**计数文件不写**；负向对照（克隆失败非传输）⇒ count=1；
- gh 传输重试（gates `sla` 组 + `test-autopilot-release-resume` case15-18，2026-12-02）：分类矩阵
  （proxyconnect/refused/reset/i-o timeout/TLS handshake/EOF/no such host ⇒ 传输；401/403/404/422 ⇒ 非传输）、
  **最后一次尝试直连**（读 3 次第 3 次 / 写 2 次第 2 次 / 单次尝试不动代理）、写守卫三态（已生效 / 未生效 /
  无法确认 ⇒ 保守放弃）、404 零退避；集成用例：读代理失败 ×2 → 第 3 次清空代理恢复、merge 已 MERGED 不重复合并、
  dispatch 已有 run 不重复派发、404 不重试（merge 仅 1 次、零「后重试」行）；
- runner fetch 重试（gates `flow` 组，2026-12-02）：假 git 让 fetch 连续失败 ⇒ 3 次尝试、默认 2/5s 真实退避、
  **不写** fetch stamp、仍 reset 并执行目标命令；第 2 次成功 ⇒ 只尝试 2 次且推进 stamp；
- 变异对照：git 2 条（重试退化成 1 次 / 传输失败当目标失败）+ gh 3 条（gh 重试退化成 1 次 / 把 404 当传输 /
  禁止最后一次直连）⇒ 套件必须变红；
- CLI 端到端：`write → list → show → finish`（`--state-dir` 指向临时目录），finish 后 `list` 为空；
- 线上：下一次 autopilot 失败达到阈值时，`~/.dsh/state/autopilot-escalations/pending/` 出现文件，
  值班会话下一轮（≤2h）读取并处理。

## 关闭 / 调参

- 关闭请求写入：autopilot 加 `--no-escalation`（演练/人工接管时）；
- 调阈值：`--escalate-after <n>`；
- 停用值班会话：在「自动化任务」里停掉「自动适配值班」；请求会留在 `pending/` 等你手工处理。