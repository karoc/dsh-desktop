# Agent Note: autopilot-gh-transport-retry

Status: implemented

## Problem

2026-12-02 01:48 autopilot 的 ⑤ 合并实测 `proxyconnect tcp: dial tcp 127.0.0.1:44955: connect: connection refused`：run-with-proxy.sh 注入的代理端口已死，而 GitHub 直连可用。gh（HTTPS+代理）的调用当时没有任何传输重试 —— 一次代理抖动就让整轮失败，还会被记成目标版本失败；同一天已经为 git fetch（SSH）加了 FETCH_RETRY，gh 与 automation-runner 是同类剩余缺口。另一面，写调用不能盲重试：重复 pr create / issue comment / workflow run 会产生重复副作用（重复 PR、刷屏、重复派发把 cancel-in-progress 的构建取消）。

## Decision

`scripts/lib/transport-retry.mjs` 现在同时导出 git 与 gh 两套传输重试：`GH_RETRY = { attempts: 3, retriesForWrite: 1, backoffsMs: [2000, 5000, 10000], timeoutMs: 120000 }`、`PROXY_ENV_KEYS`（HTTPS_PROXY/HTTP_PROXY/https_proxy/http_proxy）、`isGhTransportFailure`、`proxyEnvForAttempt`、`retryGh`；原有 FETCH_RETRY/retryTransport 不变。`isGhTransportFailure` 认 proxyconnect / connection refused|reset|closed|timed out / i-o timeout / TLS handshake / EOF / no such host，**401/403/404/422 一律不算传输**（显式 `transport` 标记也不能覆盖这条）。`proxyEnvForAttempt(attempt, env, { attempts })` 在**本次调用的最后一次尝试**清空四个 proxy 变量直连（读 3 次 → 第 3 次；只有 2 次尝试的写 → 第 2 次；只尝试 1 次的调用不动代理 —— 没有重试机会就不悄悄改网络策略），其它 env（GH_TOKEN/PATH）原样保留。`retryGh(execute, opts)` 是同步执行器：只有传输失败才重试；每次传输失败（含最后一次尝试之后）调用调用方给的 `guard`，`{done:true}` ⇒ 合成 status=0 当成功（`guarded:true`），`{done:false}` ⇒ 允许重试，**guard 抛错 ⇒ 保守放弃、不重试**。

autopilot 的 `gh()`/`ghJson()` 全部收口到 retryGh：读调用默认 3 次/2-5-10s/单次 120s，每次失败打 `[retry] gh … 第 n/N 次失败（…），Ns 后重试`，恢复打 `第 n 次成功`，重试耗尽的错误带 `transport=true`（`AutopilotError.transport`，主 catch 据此不计目标失败计数）。写调用逐一给幂等守卫：`pr merge` 传输失败后先 `pr view`，已 MERGED 即成功（默认 3 次；合并报错后还会再对账一次，覆盖「对已合并 PR 再 merge 返回 422」）；`pr create` 先按 head 查重、存在即复用，最多 2 次尝试；`workflow run` 先 `buildRunCount(tag)`，>0 视为已派发、0 才重试 1 次、查询失败 guard 抛错保守放弃；`issue comment` 用既有 digest 去重当幂等键；`label create` 可重试（同名 label 422 非传输 ⇒ 不重试）；`issue create` 没有可靠幂等键 ⇒ 显式 `attempts: 1` 不重试。`buildRunCount` 改为返回 `{count, transport}`（count=null 表示查不到，shipTag 不盲派发）。

`scripts/automation-runner.sh` 的 fetch 改为 3 次、2/5/10s、单次 120s（`timeout` 存在时强制超时），**只有 fetch 成功才写** `.automation-fetch-at`；最终失败打印 `连续 3 次失败 —— 沿用旧 checkout（可能是旧代码）；下一轮会再试`，仍照常 reset 到已知 origin/main 并执行目标命令。测试注入用 DSH_AUTOMATION_FETCH_ATTEMPTS / DSH_AUTOMATION_FETCH_BACKOFFS / DSH_AUTOMATION_FETCH_TIMEOUT，正常环境不设。

覆盖：test-automation-gates 的 sla 组（分类矩阵、最后一次直连、guard 三态、404 不重试、写重试上限）与 flow 组（假 git：3 次尝试/默认 2+5s 真实退避/不写 stamp/仍 reset 并 exec；第 2 次成功推进 stamp）；test-autopilot-release-resume case15（读代理失败 ×2 → 第 3 次四 proxy 变量全 null 恢复）、case16（merge 响应丢失但服务端已 MERGED → pr merge 仅 1 次）、case17（dispatch 响应丢失、runCount+1 → workflow run 仅 1 次、api ≥2 次）、case18（404 → merge 仅 1 次、零「后重试」行、exit 1）。变异自查 3 条：gh 重试退化成 1 次 / 把 404 当传输 / 禁止最后一次直连，sla 组都必须变红。

## Alternatives considered

**复用 git 的 isTransportFailure**：它的特征表是 git/SSH 的（`ssh: connect to host`、`status=128`），漏掉 gh 真实的 `proxyconnect` / `i/o timeout` / `no such host`，也没有「4xx 永不重试」的负向保证；否决，单独一套判据。

**所有 gh 调用统一盲重试 3 次（含写）**：pr create 会重复开单、issue comment 会刷屏、workflow run 会重复派发（build 的 cancel-in-progress 会取消正在跑的构建）；否决，写调用必须先有幂等守卫。

**写调用只保留 2 次尝试但仍沿用全局「第 3 次直连」**：这是本实现第一版，Lead 复核指出——代理真死时写调用的两次尝试都走代理，永远到不了直连，⑤ 合并仍会失败；否决，改成 `proxyEnvForAttempt` 按本次调用的 attempts 取「最后一次」。

**所有尝试都直连（不读代理）**：会绕开企业代理/镜像策略，正常环境也不需要；否决，只有最后一次尝试降级。

**无界重试 / 指数退避到分钟级**：autopilot 是 10 分钟 timer 轮次，单轮拖太久没有收益；否决，固定 3 次、总成本 ≤7s。

**把 merge 的「already merged」422 当失败**：服务端已合并却被报成失败（正是本次事故的镜像）；否决，mergePr 在报错后再做一次只读 pr view 对账。

**issue create 也重试**：没有可靠幂等键，重复开单无法自动对账；否决，保留外层三种 label 组合的兜底。

**新增第 43 套测试**：README/CONTRIBUTING 的「全量 42 套」由 test-manifest-consistency 钉住，且本改动是既有套件的判据扩展；否决，测试放进既有 sla/flow 组与 resume 套件。

## Consequences

代价：每次重试耗尽的读调用最多多花 7s（2+5s 退避），失败轮次总体变慢但仍有界；写调用只有 1 次重试（pr create/workflow run 之外）且 guard 需要额外一次 gh 查询，代理死掉时写路径最坏 2 次尝试 + 2 次 guard 查询。直连回退意味着代理死掉时 gh 流量会绕过代理（可能绕过企业审计）—— 只在最后一次尝试、且已有事故证据证明直连可用。`buildRunCount` 返回形状从 number|null 变成对象，调用点只有 shipTag/guard 两处，已同步。

买到：gh 读/写不再因一次代理抖动整轮失败，且写调用不会重复副作用；runner 的 fetch 抖动不再静默把心跳锁在旧代码上（stamp 只在成功时推进）。保留的保守缺口：guard 无法确认副作用时仍放弃重试（宁可有界失败也不重复写）；401/403/404/422 与 issue create 永远不重试；`--dry-run` 不写任何文件（persistDetail 的已有承诺不变）。未覆盖：没有在真实代理被 kill 的机器上跑 E2E（用 stub 注入 proxyconnect）；没有真的 dispatch/merge/cancel 任何 workflow（按纪律）；GraphQL 调用只覆盖 autopilot 的 gh 出口，dsh-watch/dsh-doctor/dsh-sla-report 的 gh 调用不在本次范围。关联：[autopilot 失败计数衰减](2026-12-02-autopilot-attempt-decay.md)（同一「环境抖动不该永久隔离版本」问题、git fetch 侧实现）、docs/2026-11-28-autopilot-agent-escalation.md、.dsh/skills/dsh-upstream-adaptation/SKILL.md §2.5 与「心跳入口」小节。
