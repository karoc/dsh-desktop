# Agent Note: preinstalled-plugin-visibility-via-settings-section

Status: implemented

## Problem

壳把四个预装插件放在 installation（runtime/node_modules），刻意不写 profile dependencies（防止 `dsh plugin` reconcile 自动启停）。dsh 0.2.x 的 Plugins 页只列 installed/official 的包，于是这四个包在壳里没有任何条目——model-reasoning 0.3.0 把配置页迁到 `plugins.bundle.config`（只能从该包的详情页挂载）后，「思磨力提供方参数」在正式版壳里彻底不可达。真机复核（0.2.2-rc.5 壳 runtime，等 25s）：插件页只有 ARRP 一项。

## Decision

分两层修。近期（插件侧，已发版待发布）：dsh-model-reasoning 0.3.1 在保留 `plugins.bundle.config` 的同时，用同一组件与同一 inject 注册 `settings.section`（id `dsh-model-reasoning`，order 30，label 取 locale `nav`）。`ui-settings-general` 的 nav 行直接来自 `ctx.slots.entries('settings.section')`，不按插件清单过滤，所以设置页一定有入口；`hooks.modelReasoning` → `useModelReasoning` 是 ui-slots 的通用绑定，与 dsh-proxy 的 settings.section 同一套。长期（上游）：给插件页的 listed 条件补 `|| pkg.listedByDefault === true`，让预装包用 manifest 字段自行声明「默认列出」；补丁在 `.tmp-investigate/2026-11-29-listedbydefault.patch`，`git apply --check` 已通过（未提交上游）。壳侧不写 profile dependencies。
## Alternatives considered

**给预装包写 profile 依赖（link:）**：能让插件页列出并恢复详情页，但 `installed=true && shipped=false` 会让它们变成可卸载/可更新条目，破坏「随壳锁定」；更新还会被 installation-anchor 的加载路径绕过（页面显示更新成功但运行的是壳内副本），比隐藏更糟。**把 ARRP 之类第三方包塞进 official 目录**：official 来自上游常量表，壳无法声明。**只在壳里注入一个客户端插件复刻配置页**：重复实现表单与保存路径，且与插件自身 UI 漂移。
## Consequences

已列出该包的部署（WSL GUI、npm/profile 安装）会看到两个入口：设置分区 + 插件页详情；等上游修复进入稳定版后可删掉设置分区（单行），在那之前两个入口都保留。上游补丁不改核心 bundle 行为（它们不带 listedByDefault），但需要上游发布后壳地板才可能抬升；Track D 未在本轮验证（需要上游 CI），仅 `git apply --check`。

