# E2E：release-please 无 push 路径验收（PR3）

> 真源：workflow [`.github/workflows/e2e-create-release.yml`](../.github/workflows/e2e-create-release.yml)、
> 编排器 [`scripts/e2e-tag-dispatch.mjs`](../scripts/e2e-tag-dispatch.mjs)、
> 契约门禁 [`scripts/test-e2e-tag-dispatch.mjs`](../scripts/test-e2e-tag-dispatch.mjs)。
> 本文只写操作与判定；行为/契约改动必须在**同一提交**里更新本文。

## 1. 验收什么（以及不验收什么）

release-please 用 `secrets.GITHUB_TOKEN`（Releases API）打 tag/release；GitHub 的递归保护让
GITHUB_TOKEN 写操作**不触发**其它 workflow，因此 `v*` tag 不会自动触发 `build.yml`，补派发由
`tag-dispatch.yml` 承担（`v*` + 资产不全 + 无在飞/success run ⇒ `workflow_dispatch build.yml --ref <tag>`）。

本 E2E 在真实仓库上验证这条链的**可观测结论**：

1. 一个常驻 main 的 dispatch-only workflow 能用 `GITHUB_TOKEN` 经 Releases API 建出 tag+release；
2. 建出 release 之后，该 tag 上没有 `event=push` 的 `build.yml` run；
3. 默认心跳（`only_tag` 为空）看不见这个**非 v** tag；`only_tag` 白名单能看见；
4. 补派发产生的结果态 run 是 `event=workflow_dispatch`、`actor=github-actions[bot]`、`head_branch=<tag>`；
5. 全流程有界、可清理：release/tag 删除并核验 404，该 tag 的 run 全部 cancel 到终态。

**不声称**：不把「无 push」归因给 token 身份或创建路径中的某一项。历史观测是
GITHUB_TOKEN + Releases API 无 push（v0.29.0 实测）、PAT + git/refs 有 push（v0.0.0–v0.0.3 实测）；
两次实验 token 与路径同时变。也不声称覆盖 tag-dispatch 的冷却/触顶分支（见 §8）。

## 2. 组成

| 文件 | 作用 |
|---|---|
| `.github/workflows/e2e-create-release.yml` | 常驻 main、**只有 `workflow_dispatch`** 的 fixture 创建器：校验 tag 命名空间/confirm/actor/残留 ⇒ 用 `secrets.GITHUB_TOKEN` 执行 `gh release create <tag> --target main --prerelease` ⇒ 回读 release。权限**只有** `contents: write`。它不清理（清理是编排器的事），失败时 job 必须红。 |
| `scripts/e2e-tag-dispatch.mjs` | 本地编排器（纯 Node，零依赖）：preflight → dispatch → 有界轮询/断言 → finally 清理 → 证据 JSON。支持 `--dry-run` / `--self-test` / `--keep-on-failure` / `--evidence-out`，SIGINT/SIGTERM 先清理再退出。 |
| `scripts/test-e2e-tag-dispatch.mjs` | 契约门禁：workflow dispatch-only/最小权限/输入只经 env/tag 命名空间/GITHUB_TOKEN 创建，脚本 finally 清理与不碰 token；对真实文件注入 10 类 workflow 缺陷 + 2 类脚本缺陷必须判红；并跑一遍 `--self-test`（gh 桩，无网络）。**不在测试里 dispatch 真实 workflow**。 |

为什么 workflow 必须常驻 main：GitHub 只允许 dispatch 已存在于**默认分支**的 workflow；临时分支上的
新 workflow 首次无法 dispatch（2026-12-01 审计结论）。它是仓库里的工具，不是发布物的一部分。

## 3. 运行前置（这些是真实条件，不是建议）

- `e2e-create-release.yml` **已合入 main**。未合入时：`--dry-run` 会打印 warning 并以 0 退出（只读）；真跑在
  preflight 就以 exit 2 拒绝（dispatch 必 404）。
- 用项目专用 fine-grained PAT（`./scripts/gh` 包装，`~/.config/gh-dsh-desktop/token`）。需要：
  **Actions: write**（dispatch / cancel run）、**Contents: write**（删除 release/tag）、**Metadata: read**。
  细粒度 PAT 的 scope 不能经 API 读出，所以 preflight 只能证明「读」可用；写权限不足会在 dispatch 或
  cleanup 处失败暴露（不会静默）。
- 本机 `dsh-tagdispatch.timer`（每 10 分钟）会跑**默认** tag-dispatch：它按 `v*` + `MIN_TAG` 过滤，
  看不见非 v tag，所以不会与 E2E 抢派发；E2E 仍显式断言这一点（§4 第 3 条）。
- tag 必须是 `^e2e-[0-9]{8}T[0-9]{6}Z$`（本地按 UTC 生成，例如 `e2e-20261201T120000Z`）。
  非 v 前缀是刻意的：避开正式版本命名空间，也避开默认心跳的 `v*` 过滤。

## 4. 运行

```bash
# ① 只读预检：不 dispatch、不删除、不 cancel（合并前后都可跑）
node scripts/e2e-tag-dispatch.mjs --dry-run

# ② 契约 + 桩自测（无网络；CI 门禁同一条）
node scripts/test-e2e-tag-dispatch.mjs
node scripts/e2e-tag-dispatch.mjs --self-test

# ③ 真跑（~2–5 分钟；会临时建非 v* release/tag 并在同一次运行内删掉）
node scripts/e2e-tag-dispatch.mjs --evidence-out docs/reports/e2e-$(date -u +%Y%m%dT%H%M%SZ).json
```

常用参数：`--repo owner/name`、`--tag <tag>`、`--poll-ms <n>`（默认 5000）、`--timeout-s <n>`（默认 180）、
`--build-wait-s <n>`（默认 60）、`--push-watch-s <n>`（release 创建后「无 push run」的观察窗口，默认 30s）、
`--no-default-scan-check`、`--keep-on-failure`。
进度打到 stderr，最终**证据 JSON 打到 stdout**（`--evidence-out` 时同时落盘）。

真实 E2E 由 Lead 在 workflow 合入 main 后执行一次；执行者必须能拿 PAT 的 Actions/Contents 写权限。

## 5. 判定标准（exit code + 断言）

| exit | 含义 |
|---|---|
| 0 | 全部断言成立（dry-run 时 = 只读预检通过/合并前 warning 已显式记录） |
| 1 | E2E 或清理失败（含断言失败、超时、清理不完整） |
| 2 | 用法或 preflight 不满足（workflow 不在 main / actor≠owner / 残留未清 / 默认分支不是 main） |
| 130/143 | 被 SIGINT/SIGTERM 中断（已尽力清理，再按一次立即退出） |

真跑时必须同时成立（`evidence.assertions` 逐条可查）：

1. `preflight`：token 用户 == 仓库 owner；默认分支 main；`e2e-create-release.yml` 在默认分支且 active；
   目标 tag 的 release/ref/run 均不存在。
2. `e2e-create-release` run 成功，且 release 真实存在、tag 一致、非 draft。
3. release 创建后的 **30s 有界观察窗口**（`--push-watch-s`）内，`build.yml?branch=<tag>` 里**没有任何**
   `event=push` 的 run（发现即 cancel 并判失败）；清理前再复查一次，晚期出现的 push run 也会判失败。
4. 默认心跳（`--dry_run=true`，无 `only_tag`）的日志里不含该 tag（被 `v*`/MIN_TAG 过滤）。
5. `tag-dispatch.yml --only_tag=<tag>` 的 run 成功；日志含 `已补派发构建`（补充证据）。
6. `build.yml?branch=<tag>` 中存在 `event=workflow_dispatch`、`head_branch=<tag>`、
   `actor` 与 `triggering_actor` 均为 `github-actions[bot]` 的 run（主判据：结果态，不是日志行）。
7. `finally` 清理：该 tag 的全部 run 被 cancel 到 completed；release/tag 删除后**都**核验 404。

## 6. 证据 JSON（schema `dsh-e2e-tag-dispatch/v1`）

| 字段 | 说明 |
|---|---|
| `tag` / `repo` / `actor` / `owner` | 本次 fixture 与操作者 |
| `started_at` / `finished_at` / `duration_ms` | 时间边界（UTC ISO） |
| `preflight` | 只读检查结果、`workflow_on_default_branch`、`required_pat_permissions`、`tag_absent` |
| `would_run` | 仅 dry-run：真正运行时会执行的命令清单 |
| `dispatched` | 每次 dispatch 的 workflow / inputs / 时刻 |
| `e2e_workflow_run` | `{id,url,event,status,conclusion,actor,triggering_actor,head_branch,created_at,…}` |
| `release` | `{tag_name,url,created_at,draft,prerelease,asset_count}` |
| `default_scan_run` | 默认心跳探针：run 摘要、`tag_visible_in_log`、`scan_stats` |
| `tag_dispatch_run` | only_tag run 摘要、`log_marker_dispatched`、`scan_stats` |
| `build_run` / `build_runs` | 主判据 run（及该 tag 全部 build run 快照） |
| `push_runs` | 若出现 push run：完整记录（含 cancel 结果） |
| `assertions` / `failures` / `warnings` | 逐条断言与失败原因（可失败对照的证据面） |
| `cleanup` | run 取消清单、release/tag 删除结果、`release_gone`/`tag_gone`、`residual_runs`、`errors` |
| `limitations` | 本 E2E 的诚实边界（见 §8），与本文同步 |

## 7. 失败处置

| 症状 | 含义与处理 |
|---|---|
| preflight exit 2 `dispatch 会 404` | workflow 还没合入 main：先合并 PR，再跑。 |
| preflight exit 2 `actor=… owner=…` | 当前 token 用户不是仓库 owner；`e2e-create-release` 的 actor 校验会拒绝。 |
| preflight exit 2 `release/ref 已存在` | 上一个 fixture 没清掉，或 tag 撞车；换 tag 或先按 §7 手工清理。 |
| dispatch 后 run 失败 | 读 run 日志（证据 `e2e_workflow_run` 的 `url`）；常见原因：PAT 缺 Contents: write、tag 被并发创建。 |
| `等待超时：build run` | 读 `tag_dispatch_run` 的 `url`/`scan_stats`：若日志说 0 命中，说明 scan 没看到 release（资产判据/过滤）；若日志说已派发而无 run，检查 Actions 配额/权限。 |
| 发现 `event=push` 的 build run | 说明 push 路径这次真的被触发了（与历史观测不符）。脚本会 cancel 它并判失败；证据里保留 id/url，**不要**手动删 run（不可删）。 |
| `cleanup.errors` 非空 / exit 1 | 输出末尾会打印可复制的删除命令；release/tag 仍在时按打印的命令执行。清理失败**绝不**静默（exit 1 + `evidence.cleanup.errors`）。 |

手工清理（幂等，存在才需要执行）：

```bash
./scripts/gh release delete <tag> --yes --cleanup-tag --repo karoc/dsh-desktop
./scripts/gh api -X DELETE repos/karoc/dsh-desktop/git/refs/tags/<tag>
# 若仍有 run 未终止（RUN_ID 从 evidence.cleanup 里取）：
./scripts/gh run cancel <run_id> --repo karoc/dsh-desktop
```

## 8. 残留与已知限制（诚实边界）

- **cancelled workflow run 不可删除**（GitHub API 403）。清理会保留它们，并在
  `evidence.cleanup.residual_runs` 登记；这是设计内的不可清理残留。
- `e2e-create-release` 与 `tag-dispatch` 的 run 记录（均成功）也保留在 Actions 历史里（正常审计记录，不删）。
- **不创建任何分支**：workflow 常驻 main，`gh release create --target main` 只建 tag。因此「finally 清理
  release/tag/branch」里的 branch 项为空；这是与「临时分支 + push 触发」旧方案的关键差异。
- 用**非 v** tag ⇒ `build.yml` 的 `push: tags: ['v*']` 本来就不会匹配。因此「无 push run」只证明本轮没有
  push 构建，**不能**证明 GITHUB_TOKEN 建 tag 不触发 push 事件；要验证 push 路径本身需要另一次 `v*` 实验
  （会短暂污染正式版本页面与 Release 列表，未做）。
- 「默认心跳看不见非 v tag」的证据来自一次显式 `dry_run` dispatch（不是等 10 分钟 timer）。若恰有本机
  timer run 并发完成，取到的可能是它——对结论等价（同一套 scan 过滤）。
- 未覆盖 `tag-dispatch` 的冷却/触顶分支：E2E 用 `only_tag` 首次派发，policy 走 dispatch 分支；冷却/触顶由
  `scripts/test-automation-gates.mjs` 的 flow 组与 `scripts/test-tag-dispatch-policy.mjs` 覆盖。
- 细粒度 PAT 权限不可经 API 读出（`GH_TOKEN` 不暴露 scope），preflight 只验证读；写权限不足在失败处暴露。

## 9. 负向对照（门禁可信度）

`scripts/test-e2e-tag-dispatch.mjs` 对**真实文件**注入以下缺陷，`checkWorkflowContract` 必须各自抛错：
加 push 触发器、加 `actions: write`、删 confirm 校验、删 tag 命名空间校验、删 actor 校验、换 PAT secret、
去掉 `--target main`、把 `inputs` 插值进 run 块、去掉 `--prerelease`、删 release 残留检查；脚本侧：
cleanup 不在 finally 执行、`GH_BIN` 缺省成裸 gh。另跑 `--self-test` 的 8 个 gh 桩场景：
dry-run 零写 / 合并前 dry-run / happy path（bot dispatch run + 30s 观察窗口 + 清理）/ 中途失败仍清理 /
push run 抓到 / 清理失败不静默 / 用法错误 exit 2（不接触 gh）/ workflow 未合入 main 时真跑拒绝。

## 10. 2026-12-01 验收记录（真实执行）

在 main `0c3d285` 上执行 `node scripts/e2e-tag-dispatch.mjs --evidence-out docs/reports/e2e-20261201T123643Z.json`，`ok=true`，耗时 146s：

- e2e-create-release run `46647872543`：success（`workflow_dispatch@main`，GITHUB_TOKEN 建 tag+release，0 资产）；
- tag-dispatch run `46648085609`：success，日志 marker `已补派发构建` 命中，`only_tag=e2e-20261201T123643Z`；
- build run `46648107817`：`event=workflow_dispatch`、`actor=github-actions[bot]`、`triggering_actor=github-actions[bot]`、`head_branch=e2e-20261201T123643Z` —— 证明 GITHUB_TOKEN 派发链路；
- 脚本随即 cancel（conclusion=cancelled）、删除 release（`--cleanup-tag`）；release/tag 均 404；
- 不可清理残留：该 cancelled build run（API 403 不可删），证据 JSON `cleanup.residual_runs` 登记。

边界（照 §8）：非 v tag 的「无 push run」不能证明 GITHUB_TOKEN 建 tag 不触发 push；push 触发器是 `tags: [v*]`，本实验只到可观测层。
