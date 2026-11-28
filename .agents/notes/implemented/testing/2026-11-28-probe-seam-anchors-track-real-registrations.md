# Agent Note: probe-seam-anchors-track-real-registrations

Status: implemented

## Problem

dsh-compat-probe 把 `settings.plugins.tab`（官方插件页 tab）列为 inBaseline 硬红 seam。上游 0.2.3-alpha.2 退役了旧官方插件页，该字符串消失 ⇒ 探针 RED ⇒ dsh-adapt 第 6 步停 ⇒ autopilot 连续 204 轮（2026-11-18→28）适配不了 alpha.2，只能靠目标回退绕过；值班卡当时把它误判成「需要插件侧迁移」。

## Decision

探针的 seam 基线改为跟踪**预装 bundle 真实注册点**：`settings.plugins.tab` 换成 `plugins.bundle.config`（model-reasoning 0.3.0 / turn-navigator 0.5.0 实际注册的插件页配置段；0.2.2-rc.5 与 0.2.3-alpha.2 都在位）。其余五个锚点不变。负向对照（`test-automation-gates` 的 probe 组 + mutation 组）同步改名到新 seam：合成 runtime 缺 `plugins.bundle.config` 必须 exit 1 且红条目 id = `seam:plugins.bundle.config`，证明新判据会失败而不是永真。边界：探针只认**注册点字符串存在性**，不证明槽位语义兼容、不校验注册形状；旧 `settings.plugins.tab` 不再被跟踪（若未来有 bundle 重新依赖它，应作为新锚点显式加回）。
## Alternatives considered

**保持 settings.plugins.tab 并等插件迁移**：被否 —— 当前四个预装 bundle 没有任何一个引用它（全仓 grep 只命中探针/测试/文档），迁移早在 0.3.0 完成，继续等是假阻塞。 **把消失的 inBaseline seam 一律降成 yellow**：被否 —— 会放过真正的破坏性移除；判据应跟着真实依赖走，而不是降低严重度。 **改成从 plugins/preinstalled 的 bundle 自动扫描槽位名生成基线**：暂被否 —— 覆盖面更大但属于重设计，当前 30 分钟值班窗口内无法用正/负向对照充分验证。
## Consequences

恢复 alpha 通道适配路径：alpha.2 真实包内六个 seam 字符串全部存在（我已逐个在 npm tarball 里核验，含 dsh-client-ui-chat 的 conversation.chat.reasoning.body），探针在 0.2.2-rc.5 真实 runtime 上仍 GREEN（red 0/yellow 0/info 16）。代价：探针的硬编码列表又少了一个「官方页面结构」锚点，这类锚点退役必须人工判断是否仍被依赖；本次把判断依据写进了代码注释与看板卡。遗留：本沙箱内 pnpm store 在 /mnt/c 只读（EROFS/SQLITE_ERROR）⇒ 无法在本轮装出 alpha.2 真 runtime 跑完整 dsh-adapt，第 7 步的 34 套全量门禁仍未验（已知 test-autopilot-release-resume 60/4 风险另卡）。

