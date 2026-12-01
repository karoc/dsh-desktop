# Agent Note: tag-dispatch-bounded-scan-and-asset-semantics

Status: implemented

## Problem

tag-dispatch（release-please 用 API 打 tag、不触发 push ⇒ 必须补派发 build）长期存在三个会静默失效或破坏生产的边界：`per_page=20` 的窗口会把旧 tag 永久挤出视野；资产判据是 `assets.length >= 3`，三个零字节或近名文件（`.deb.sig` / `.AppImage.zsync` / `.exe.sha256`）就能让半成品 Release 通过；`runs?branch=<tag>` 的 head_branch 行为未文档化、没有客户端纵深防御，且 workflow 没有任何可调输入/演练入口。2026-12-01 四份审计把这些问题列为 PR1 阻断项。

## Decision

`.github/workflows/tag-dispatch.yml` 现在是：三个 `workflow_dispatch` 输入（`retry_cooldown_seconds` 默认 1800、`only_tag` 默认空、`dry_run` 默认 false）**只经 `env:`** 进入脚本，run 块内禁止任何 `${{ … }}`；bash 用 `: "${VAR:=默认}"` 兜底并校验（cooldown 0 合法、0..86400；only_tag 空或 v 前缀 + `[0-9A-Za-z.+-]`；dry_run 仅 true/false），非法值 `::error::` + exit 1。扫描固定为 `gh api "repos/$REPO/releases?per_page=100" --jq '.[]'` 的**单页**（禁止 `--paginate`），内联 Node 程序（`SCAN_NODE_BEGIN/END`）过滤 draft / `untagged-*` / 非 v*，以 `MIN_TAG=v0.9.0` 做版本比较并计数旧 release；`only_tag` 精确匹配时绕过 v*/MIN_TAG，重复 tag 取第一条并 warning。资产判据是**逐族**的：`*_x64-setup.exe`、`*_amd64.AppImage`、`*_amd64.deb` 各 ≥1、`size>0`、`digest` 字段存在时必须非空字符串；规范定义在 `scripts/lib/release-assets.mjs`，workflow 内联副本由 `scripts/test-tag-dispatch-scan.mjs` 用同一组 fixtures 做**行为矩阵**对照（不是正则文本比对）。派发前先查 `git/ref/tags/<tag>`，失败只 warning + skip；读 runs、dispatch、404 都只 `failed++` 并 continue，最后汇总 planned/dry_run/failed，有 failed 才 exit 1。policy 先按 `head_branch === <当前 tag>` 过滤（服务端 `runs?branch=<tag>` 之外的纵深防御），head_branch 为 null/缺失时 fail-closed 跳过（`skip: unknown-head-branch`）。`dry_run=true` 只打印 `would dispatch build.yml for <tag>`，echo 里不出现 `gh workflow run` 字面量。

边界（负向保证）：`only_tag` 的 bash 校验目前只接受 v 前缀（任务书 A1 的 `^v[0-9A-Za-z.+-]+# Agent Note: tag-dispatch-bounded-scan-and-asset-semantics

Status: implemented

## Problem

tag-dispatch（release-please 用 API 打 tag、不触发 push ⇒ 必须补派发 build）长期存在三个会静默失效或破坏生产的边界：`per_page=20` 的窗口会把旧 tag 永久挤出视野；资产判据是 `assets.length >= 3`，三个零字节或近名文件（`.deb.sig` / `.AppImage.zsync` / `.exe.sha256`）就能让半成品 Release 通过；`runs?branch=<tag>` 的 head_branch 行为未文档化、没有客户端纵深防御，且 workflow 没有任何可调输入/演练入口。2026-12-01 四份审计把这些问题列为 PR1 阻断项。

## Decision

），scan 层虽然允许非 v 的精确匹配（A2/B 的 E2E 例外），真实 E2E 仍必须用 `v0.0.0-e2e-<ts>` 这类 tag，否则会先被 bash 拒绝；放宽需把校验改成正则 `^[0-9A-Za-z][0-9A-Za-z.+-]*# Agent Note: tag-dispatch-bounded-scan-and-asset-semantics

Status: implemented

## Problem

tag-dispatch（release-please 用 API 打 tag、不触发 push ⇒ 必须补派发 build）长期存在三个会静默失效或破坏生产的边界：`per_page=20` 的窗口会把旧 tag 永久挤出视野；资产判据是 `assets.length >= 3`，三个零字节或近名文件（`.deb.sig` / `.AppImage.zsync` / `.exe.sha256`）就能让半成品 Release 通过；`runs?branch=<tag>` 的 head_branch 行为未文档化、没有客户端纵深防御，且 workflow 没有任何可调输入/演练入口。2026-12-01 四份审计把这些问题列为 PR1 阻断项。

## Decision

。扫描超过 100 条后的旧 release 不可见，只能用 `only_tag` 人工恢复；**分页没有验证**（仓库现有 64 条）。`dsh-release-autopilot.mjs` 的 `releaseAssets()` 仍是自己的一份等价实现，本 PR 未改成 import（写域外）。
## Alternatives considered

**保留 `per_page=20` 窗口**：窗口会老化，v0.29.0 在 64 条里排第 62，更旧的 tag 永远看不到；改为 100 单页后旧 release 由 `MIN_TAG` 显式跳过并计数，比隐形丢失可观测。
**`--paginate` 扫全历史**：会被 v0.1.0/v0.2.0（各 1 资产）命中，而 build.yml 的 release job 会删除并重建已有 Release ⇒ 每 10 分钟破坏一次历史 Release。有界扫描 + `MIN_TAG` + `only_tag` 恢复是代价更小的选择。
**继续用「资产数 ≥ 3」或宽泛后缀**：审计已证明三个近名/零字节文件可以通过；逐族 matcher 锚定 `# Agent Note: tag-dispatch-bounded-scan-and-asset-semantics

Status: implemented

## Problem

tag-dispatch（release-please 用 API 打 tag、不触发 push ⇒ 必须补派发 build）长期存在三个会静默失效或破坏生产的边界：`per_page=20` 的窗口会把旧 tag 永久挤出视野；资产判据是 `assets.length >= 3`，三个零字节或近名文件（`.deb.sig` / `.AppImage.zsync` / `.exe.sha256`）就能让半成品 Release 通过；`runs?branch=<tag>` 的 head_branch 行为未文档化、没有客户端纵深防御，且 workflow 没有任何可调输入/演练入口。2026-12-01 四份审计把这些问题列为 PR1 阻断项。

## Decision

`.github/workflows/tag-dispatch.yml` 现在是：三个 `workflow_dispatch` 输入（`retry_cooldown_seconds` 默认 1800、`only_tag` 默认空、`dry_run` 默认 false）**只经 `env:`** 进入脚本，run 块内禁止任何 `${{ … }}`；bash 用 `: "${VAR:=默认}"` 兜底并校验（cooldown 0 合法、0..86400；only_tag 空或 v 前缀 + `[0-9A-Za-z.+-]`；dry_run 仅 true/false），非法值 `::error::` + exit 1。扫描固定为 `gh api "repos/$REPO/releases?per_page=100" --jq '.[]'` 的**单页**（禁止 `--paginate`），内联 Node 程序（`SCAN_NODE_BEGIN/END`）过滤 draft / `untagged-*` / 非 v*，以 `MIN_TAG=v0.9.0` 做版本比较并计数旧 release；`only_tag` 精确匹配时绕过 v*/MIN_TAG，重复 tag 取第一条并 warning。资产判据是**逐族**的：`*_x64-setup.exe`、`*_amd64.AppImage`、`*_amd64.deb` 各 ≥1、`size>0`、`digest` 字段存在时必须非空字符串；规范定义在 `scripts/lib/release-assets.mjs`，workflow 内联副本由 `scripts/test-tag-dispatch-scan.mjs` 用同一组 fixtures 做**行为矩阵**对照（不是正则文本比对）。派发前先查 `git/ref/tags/<tag>`，失败只 warning + skip；读 runs、dispatch、404 都只 `failed++` 并 continue，最后汇总 planned/dry_run/failed，有 failed 才 exit 1。policy 先按 `head_branch === <当前 tag>` 过滤（服务端 `runs?branch=<tag>` 之外的纵深防御），head_branch 为 null/缺失时 fail-closed 跳过（`skip: unknown-head-branch`）。`dry_run=true` 只打印 `would dispatch build.yml for <tag>`，echo 里不出现 `gh workflow run` 字面量。

边界（负向保证）：`only_tag` 的 bash 校验目前只接受 v 前缀（任务书 A1 的 `^v[0-9A-Za-z.+-]+# Agent Note: tag-dispatch-bounded-scan-and-asset-semantics

Status: implemented

## Problem

tag-dispatch（release-please 用 API 打 tag、不触发 push ⇒ 必须补派发 build）长期存在三个会静默失效或破坏生产的边界：`per_page=20` 的窗口会把旧 tag 永久挤出视野；资产判据是 `assets.length >= 3`，三个零字节或近名文件（`.deb.sig` / `.AppImage.zsync` / `.exe.sha256`）就能让半成品 Release 通过；`runs?branch=<tag>` 的 head_branch 行为未文档化、没有客户端纵深防御，且 workflow 没有任何可调输入/演练入口。2026-12-01 四份审计把这些问题列为 PR1 阻断项。

## Decision

），scan 层虽然允许非 v 的精确匹配（A2/B 的 E2E 例外），真实 E2E 仍必须用 `v0.0.0-e2e-<ts>` 这类 tag，否则会先被 bash 拒绝；放宽需把校验改成正则 `^[0-9A-Za-z][0-9A-Za-z.+-]*# Agent Note: tag-dispatch-bounded-scan-and-asset-semantics

Status: implemented

## Problem

tag-dispatch（release-please 用 API 打 tag、不触发 push ⇒ 必须补派发 build）长期存在三个会静默失效或破坏生产的边界：`per_page=20` 的窗口会把旧 tag 永久挤出视野；资产判据是 `assets.length >= 3`，三个零字节或近名文件（`.deb.sig` / `.AppImage.zsync` / `.exe.sha256`）就能让半成品 Release 通过；`runs?branch=<tag>` 的 head_branch 行为未文档化、没有客户端纵深防御，且 workflow 没有任何可调输入/演练入口。2026-12-01 四份审计把这些问题列为 PR1 阻断项。

## Decision

。扫描超过 100 条后的旧 release 不可见，只能用 `only_tag` 人工恢复；**分页没有验证**（仓库现有 64 条）。`dsh-release-autopilot.mjs` 的 `releaseAssets()` 仍是自己的一份等价实现，本 PR 未改成 import（写域外）。
 才能排除 `.deb.sig` / `.AppImage.zsync` / `.exe.sha256`。
**把 scan/policy 抽成仓库里的 .mjs 脚本再调用**：dispatch job 没有 actions/checkout（不能为了几个正则 clone 仓库），GitHub 只接受内联 `node -e`；因此采用「内联镜像 + lib 规范 + 行为矩阵测试」而不是引入 checkout。
**把 `${{ inputs.* }}` 直接写进 run 块**（最短写法）：会绕过 bash 校验（非法值由 GH 表达式静默变成空串）并让值进入 shell 上下文；全部走 env + bash 校验，run 块零插值由 workflow 契约测试强制。
**head_branch 缺失时照常派发**：服务端 `runs?branch=<tag>` 行为未文档化，一旦 API 返回不可归属的 run，照常派发会变成每 10 分钟重复派发风暴；fail-closed 跳过并计数是审计选定的方向。
## Consequences

有界扫描把「旧 release 不可见」写成了显式边界（only_tag 人工恢复），代价是 >100 条时必须人工介入；换来的是不再分页扫历史、不可能重建 v0.1.0/v0.2.0。内联 scan/policy 与 `scripts/lib/release-assets.mjs` 是两份实现，必须靠 `test-tag-dispatch-scan.mjs` 的行为矩阵保持一致 —— 改任一边的规则（尤其 digest 语义）会立刻让另一边的 fixture 变红；这是为「job 无 checkout」付出的维护成本。测试面新增 `test-tag-dispatch-scan.mjs`（尚未进 `npm test` 链，由 Lead 统一添加）与 gates `flow` 组（逐字抽取 run 块 + gh 桩跑 scan→policy→dispatch，20 条断言）；`test-controls` 新增 2 条注入并把 `.github/workflows` 纳入脏树检查 —— 本地改 workflow 时 controls 会显式 SKIP（CI 干净 checkout 上仍会真跑）。`only_tag` 校验与 E2E 非 v tag 的冲突已作为任务书不一致登记在 PR #327；未擅自放宽，等 Lead 决定。

