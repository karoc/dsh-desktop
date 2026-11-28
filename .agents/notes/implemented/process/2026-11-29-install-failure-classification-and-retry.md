# Agent Note: install-failure-classification-and-retry

Status: implemented

## Problem

alpha.3 的自动适配连续三次失败，日志只有 `install-status error: pnpm 退出码 1:`（无正文）；同一命令稍后手工安装成功。根因有两个：runChild 只把 stderr 最后一行放进错误串，而 pnpm 的 append-only reporter 把错误写在 stdout；installDshUpdate 对任何失败都切备用镜像，镜像对新发布版本必然 ERR_PNPM_NO_MATCHING_VERSION，于是本地资源类瞬时失败（ENOMEM/ENOSPC 一类）被放大成「两个源都装不上」。

## Decision

新增 scripts/lib/install-error.mjs（纯函数 classifyInstallError / errorText），把安装失败分成 local、version-missing、network、unknown 四类；installDshUpdate 与 ensurePnpm 都按类型重试，最多三次尝试：local 失败 2s 后重试同一 registry，不切镜像；network/卡死/超时仍切备用镜像；镜像报 version-missing 且主源此前失败时回主源再试一次；unknown 保持旧行为（切镜像）。runChild 的退出错误串优先取 stderr 最后非空行，回退 stdout 最后非空行（截断 300 字符），并把完整 stderr/stdout 继续挂在 error 上供分类使用。重试决策逐条打 `[install] ...` 日志。resources 副本由 sync-resources 的导入闭包自动带走，test-copy-consistency 保证两边一致。
## Alternatives considered

**只补日志、不改重试**：仍会让镜像缺版本把瞬时失败放大成三连败，autopilot 继续在 alpha 上卡三天。**对所有失败都重试同一 registry 再切镜像**：网络类失败（镜像可救）会多等一个 600s 超时，推迟降级。**按版本新鲜度跳过镜像**：需要额外查 publishTime，且无法区分「版本新」与「本地盘满」。
## Consequences

代价是每次 local 失败多一个 2s 等待与一次完整 pnpm 尝试（最坏 3 次安装、约 20 分钟），换来瞬时资源压力可自愈；unknown 类仍可能被镜像缺版本拖死，靠日志里的分类与 pnpm 正文定位。下一步（未做）：把 3 次尝试的总耗时纳入 autopilot 的 6h 预算，并在 escalate 记录里附上分类。

