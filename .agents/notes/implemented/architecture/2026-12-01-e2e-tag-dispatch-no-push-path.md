# Agent Note: e2e-tag-dispatch-no-push-path

Status: implemented

## Problem

release-please 用 GITHUB_TOKEN 的 Releases API 打 tag，递归保护让 v* tag 不触发 build；tag-dispatch 负责补派发。这条链在 PR1 里只被脚本级测试覆盖（scan/policy/flow），「真实仓库上确实产生 bot 的 workflow_dispatch build run」从未被端到端验证过。要验证就得在真实仓库创建 tag/release，而任何 fixture 都可能污染正式版本命名空间、留下删不掉的 run 记录，或与每 10 分钟的 tag-dispatch 心跳互相抢派发。

## Decision

新增两个常驻件（都随 main 合并，不是一次性脚本）：`.github/workflows/e2e-create-release.yml` 是 workflow_dispatch-only 的 fixture 创建器——permissions 只有 `contents: write`，输入 tag 必须匹配 `^e2e-[0-9]{8}T[0-9]{6}Z# Agent Note: e2e-tag-dispatch-no-push-path

Status: implemented

## Problem

release-please 用 GITHUB_TOKEN 的 Releases API 打 tag，递归保护让 v* tag 不触发 build；tag-dispatch 负责补派发。这条链在 PR1 里只被脚本级测试覆盖（scan/policy/flow），「真实仓库上确实产生 bot 的 workflow_dispatch build run」从未被端到端验证过。要验证就得在真实仓库创建 tag/release，而任何 fixture 都可能污染正式版本命名空间、留下删不掉的 run 记录，或与每 10 分钟的 tag-dispatch 心跳互相抢派发。

## Decision

、confirm==yes、actor==仓库 owner，tag/release 已存在则失败；它用 `secrets.GITHUB_TOKEN` 执行 `gh release create <tag> --target main --prerelease` 并回读结果。`scripts/e2e-tag-dispatch.mjs` 是本地编排器：preflight（只读）→ dispatch → 有界轮询 → 断言结果态（`build.yml?branch=<tag>` 里存在 `event=workflow_dispatch`、`actor`/`triggering_actor` 均为 `github-actions[bot]`、`head_branch=<tag>` 的 run；release 存在期间该 tag 上不得有任何 `event=push` run）→ finally 清理（cancel 该 tag 全部 run、`gh release delete --cleanup-tag`、核验 release/ref 双 404）。`--dry-run` 零写、`--self-test` 用 PATH gh 桩覆盖 happy path/中途失败仍清理/清理失败不静默/push run 被抓/合并前拒绝，SIGINT/SIGTERM 先清理再退出。清理只删「本次创建」的 release：e2e run 未成功时先读日志找 `release_url=` 标记，找不到就不删同名对象。E2E 用非 v tag（默认心跳的 v*/MIN_TAG 过滤看不见它），并显式断言「默认心跳日志无该 tag、only_tag 日志有『已补派发构建』」。不创建任何分支，`--target main` 只建 tag。契约由 `scripts/test-e2e-tag-dispatch.mjs` 守（10 类 workflow 变异 + 2 类脚本变异必须红），并在 `test-controls.mjs` 里挂一条真实的「contents: write 被改掉 ⇒ 契约必须红」注入对照。
## Alternatives considered

**临时分支 + push 触发**（原 v1 方案）：GitHub 只允许 dispatch 已存在于默认分支的 workflow，临时分支上的新 workflow 首次无法 dispatch，故不可行。**用 v* tag 让 build.yml 的 push 触发器参与验证**：能真正测到 push 路径，但会短暂进入正式版本命名空间与 Release 列表（且 release-please/版本工具会看到它），合并后一旦残留影响发布页；已放弃，并在文档与证据 `limitations` 里写明「非 v tag 使无 push 断言只到『本轮无 push run』」。**用 PAT 建 tag**：PAT 会触发 push（v0.0.0–v0.0.3 实测），与 release-please 的真实路径相反，且属凭据面扩张；只用 GITHUB_TOKEN。**把 fixture 的创建/清理塞进 workflow 自己**：清理失败会留下公开 tag/release 且没人重试；编排器在 finally 里清理并能打印可复制命令，更可控。**断言 tag-dispatch 的标准输出某一行作为主证据**：日志会因 GitHub 输出/并发 timer run 变化，改为断言结果态 run（日志只作补充）。
## Consequences

代价：每次真跑会留下 2–3 个已完成 workflow run 与至少 1 个 cancelled build run（GitHub API 403 不可删除），作为不可清理残留登记进证据；E2E 有 ~2–5 分钟窗口会有一个 `--prerelease` 的非 v release（不会成为 Latest）。收益：release-please 无 push 路径第一次有真实仓库的结果态证据（Lead 在 workflow 合入 main 后执行）；契约门禁把「常驻 main + contents: write」这个权限面的回归变成可失败断言。未覆盖：`v*` push 路径本身、tag-dispatch 的冷却/触顶分支（由 flow/policy 测试覆盖）、细粒度 PAT 写权限的事前验证（只能失败后暴露）。

## Acceptance (2026-12-01)

真实执行通过：e2e-create-release run 46647872543（success，GITHUB_TOKEN 建 release）、tag-dispatch run 46648085609（success，only_tag 命中并派发）、build run 46648107817（event=workflow_dispatch、actor/triggering_actor=github-actions[bot]、head_branch=e2e-20261201T123643Z）；随后 cancel，release/tag 均 404。不可清理残留：该 cancelled run（API 403）。
