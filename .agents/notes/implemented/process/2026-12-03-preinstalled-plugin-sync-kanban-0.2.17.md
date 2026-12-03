# Agent Note: preinstalled-plugin-sync-kanban-0.2.17

Status: implemented

## Problem

dsh-kanban 0.2.17 已于 2026-12-03T10:22:01Z 发布到 npm（dist-tags.latest），但壳 `ea53dda`（0.29.5）的预装拷贝仍是 0.2.16。0.29.4/0.29.5 两个 tag 已提前自动发布（见看板卡 card-8eac0cf8），因此 0.29.6 是第一个必须带上 0.2.17 的发行版；壳的版本产生完全由 release-please 根据 conventional commit 生成，所以同步必须以 `fix(preinstalled):` 提交落地，才能且只能生成一次 0.29.6。

## Decision

按技能 `dsh-preinstalled-plugin-sync` 的既定基准（npm 已发布 latest 的官方 tarball）执行 `node scripts/sync-preinstalled-plugin.mjs dsh-kanban 0.2.17`，把源树 `plugins/preinstalled/dsh-kanban/` 与随包副本 `src-tauri/resources/preinstalled/dsh-kanban/` 同步到 0.2.17，并由脚本自动重跑 `scripts/sync-resources.mjs`。相对 0.2.16 实际变化只有 3 个文件（`package.json`、`lib/client.js`、`README.md`），`lib/index.js`、`cordis.patch.yml`、`LICENSE`、`skills/kanban-use/SKILL.md`、`scripts/install-skill.mjs` 与旧版逐字节一致 —— 即 0.2.17 是 client 半区 + 清单/文档的修复，host 半区与随包技能资产零变化。功能增量是看板详情/编辑与归档的可访问性修复：状态改列后详情弹窗不关闭（焦点回 Edit）、空归档只由一个 mounted live region 播报一次，并新增 `verify:edit-ui`（用一次性 fixture workspace，不写真实 KANBAN.json）。

验证（可复现坐标）：registry 元数据给出 0.2.17 的 `dist.shasum=36cad10018e30752b705771a48f50a0843a8414e`，下载的 tarball `sha1sum` 与之相同；对 tarball 逐文件 `cmp` 全部 IDENTICAL，README 与「上游原文删去含 README.zh.md 的整行及其后空行」逐字节相同（无坏链）；`audit-preinstalled.mjs` 报告四个预装包全部 up-to-date、dsh-kanban content 4/4；`test-copy-consistency` / `test-plugin-dsh-compat`（壳地板 0.2.3-alpha.3 vs 插件 peer `>=0.1.7-rc.1`）/ `test-manifest-consistency` / `test-cargo-lock-sync` 全 PASS；完整 `npm test` 退出码 0；`diff -r plugins/preinstalled src-tauri/resources/preinstalled` 输出 IDENTICAL。release-please manifest 保持 0.29.5 不动，版本号由 release-please 在 0.29.6 PR 中生成。

## Alternatives considered

**按插件仓库 HEAD 同步** —— 拒绝：基准规则是 npm 已发布 tarball，0.2.17 已发布且 tarball 与发布产物逐字节可比；HEAD 可能含未发布提交。**把 tarball 全量拷入** —— 拒绝：破坏壳的精简约定（README.zh.md/CHANGELOG/CONTRIBUTING/*.map/docs 不随包发），且会留下指向不随包文件的坏链。**手工改 0.29.x 版本文件或 CHANGELOG 强推版本** —— 拒绝：版本由 release-please 单一来源生成，手改会与 manifest 冲突；本次只需一个 release-please-visible 的 fix 提交。**等 0.29.6 版本 PR 里再同步** —— 拒绝：版本 PR 由 release-please 自动创建，人工插入同步步骤既不可控也会让 tag 树无法复现（计划 §12 的 `[假设-缺失]` 行正是这个坑）。

## Consequences

0.29.6 将随安装包带 dsh-kanban 0.2.17；已安装桌面应用的 runtime 拷贝不受本次提交影响（走控制台「检查预装插件更新」的用户门控路径）。本轮没有新增/删除随包资产，壳的 `files` 收集与 README 裁剪约定未变；下一次 kanban 发版若新增 `files` 条目，仍需先跑 `--check` 演练确认零 diff。发布 npm、合并 PR 与 0.29.6 tag 均不在本提交范围内（由 Lead/用户执行）。
