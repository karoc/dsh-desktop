# Agent Note: preinstalled-plugin-sync-kanban-0.2.18

Status: implemented

## Problem

壳的预装拷贝 `plugins/preinstalled/dsh-kanban/` + 随包副本 `src-tauri/resources/preinstalled/dsh-kanban/` 停在 0.2.17，而 0.2.18（K1 跨宿主锁 fencing、C1 空 live region 可访问，即 G39/G40/G41）已经在本地构建并验证，**尚未发布到 npm**：`curl https://registry.npmjs.org/dsh-kanban` 实测 `dist-tags.latest=0.2.17`、`versions["0.2.18"]` 不存在。发布需要用户 OTP，而 0.29.9 发行链是「提交 → release-please 版本 PR → tag」的第一步，同步不能等 OTP 之后再做，否则 0.2.18 只能挤进再下一个版本。

## Decision

基准从「npm 已发布 tarball」临时切到「**已验证的待发布 tarball**」：`node scripts/sync-preinstalled-plugin.mjs dsh-kanban --tarball /home/karoc/dsh-kanban-0.2.18.tgz`（tarball `sha256=7722f7631be1a50041d5d6082d4c01440bf84a7754576f19ad832db39f94fe6b`、166539 B，即 `npm publish` 会原样上传的产物），随后 `node scripts/sync-resources.mjs`。同步结果：包内 12 个文件 → **收录 8 / 按约定丢弃 4**（`README.zh.md`、`CHANGELOG.md`、`CONTRIBUTING.md`、`lib/client.js.map`），**新增 0 / 变更 4 / 删除 0 / 不变 4**；变更的是 `package.json`（0.2.17→0.2.18，`files` 未变，新增 `release:preflight` script）、`lib/index.js`（host 半区：提交前重读锁 token 的 fencing + `BoardLockStolenError`）、`lib/client.js`、`README.md`（G39 措辞、G40 1px 裁剪、测试计数 117→120）。相对 0.2.17 这次 **host 半区也变了**（锁 fencing 在 host 侧），而随包技能资产 `skills/kanban-use/SKILL.md`、`scripts/install-skill.mjs`、`cordis.patch.yml`、`LICENSE` 与旧版逐字节一致。分支 `feat/preinstalled-kanban-0.2.18` 基于**当时的 origin/main `3861754`（release 0.29.8）**，不是任务书写的 `2e1ea5b`：origin/main 在分派后已前移，`2e1ea5b` 是 `3861754` 的祖先（`git merge-base --is-ancestor` 成立），PR 要能对当前 main 合并就必须以后者为基。壳版本号不动：由 release-please 从 conventional commit 生成，本提交是 `fix(preinstalled):` 型。**PR 保持 open，不合并、不发布**，直到用户 OTP 完成 0.2.18 发布。

验证坐标（全部本机实跑）：与 tarball 逐文件 `cmp` 的 7 个随包文件全部 `IDENTICAL`（`package.json`/`lib/index.js`/`lib/client.js`/`cordis.patch.yml`/`LICENSE`/`skills/kanban-use/SKILL.md`/`scripts/install-skill.mjs`），4 个丢弃项确认不存在；README 与「上游原文删去含 `README.zh.md` 的整行及其后空行、保留其前空行」逐字节相同（标题与徽章之间仍是一个空行，无坏链）；源树与随包副本 `diff -r` 输出 `IDENTICAL`；`node --check` 通过（`index.js` + `client.js`）；`grep -c kanban-use`=15、`grep -c skill-version`=6（host 半区技能同步未被摇树）；`test-copy-consistency`、`test-client-preinstalled`、`test-control-plane`、`test-plugin-dsh-compat`（4 个预装包 / 警告 0）、`test-plugin-floor`、`test-shell-plugins` 全 PASS；完整 `npm test` 通过（见 PR 的 CI 与提交说明）。

## Alternatives considered

**等 0.2.18 发布后按 registry 同步** —— 拒绝：发布要用户 OTP，而壳的 0.29.9 发行链从提交就开始；等发布等于把 0.2.18 推到再下一个版本（0.2.17 刚经历过「发布后才发现壳内是旧版」的顺序问题）。补救措施是发布后立刻跑 `node scripts/sync-preinstalled-plugin.mjs dsh-kanban 0.2.18 --check`，期望**零 diff**；若不为零说明上传字节与本地 tarball 不同，必须按 registry 重跑同步并查原因。

**按插件仓库 HEAD 同步** —— 拒绝：基准是「发布产物」，仓库 HEAD 可能含未发布提交；待发布 tarball 恰好是 `npm publish` 会原样上传的那个产物，比 HEAD 更接近权威。

**把 tarball 全量拷入** —— 拒绝：破坏壳的精简约定（README.zh.md / CHANGELOG / CONTRIBUTING / `*.map` 不随包发），且会留下指向不随包文件的坏链；正是 `sync-preinstalled-plugin.mjs` 的 denylist 在维持这条约定。

**在同一个 PR 里手改壳版本 / CHANGELOG** —— 拒绝：版本与 CHANGELOG 由 release-please 单一来源生成，手改会和 manifest 冲突；本 PR 只带同步 + 本 note。

**以任务书里的 `2e1ea5b` 为基（不 fetch，直接开分支）** —— 拒绝：`3861754`（0.29.8 release 提交）已在其上，基于陈旧基开会给 PR 带来无意义的重基/冲突；统一到 fetch 后的 origin/main。

## Consequences

0.29.9 将随安装包带 dsh-kanban 0.2.18（含 K1/C1 修复），而 **npm 上的 latest 在 OTP 前仍是 0.2.17** —— 这是本仓库「壳可以先带未发布插件」的既有秩序，但意味着：发布前任何人看 registry 都会得出「壳超前」的结论，审计时要以本 note 与 PR 为准；发布后必须补跑 `--check` 零 diff 才能把「已验证 tarball」这条基准关掉。已安装桌面应用的 runtime 拷贝不受本次提交影响（走控制台「检查预装插件更新」的用户门控路径）。下一次 kanban 发版若新增 `files` 条目，仍需先跑 `--check` 演练确认零 diff。合并、tag、npm 发布均不在本提交范围内（Lead/用户执行）。
