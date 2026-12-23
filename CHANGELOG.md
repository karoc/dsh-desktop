# Changelog

> ## ⚠️ 安全修复提示：请尽快升级到包含该修复的新版本
>
> **0.7.0 及更早版本**的安装器存在缺陷：机器上残留 0.3.x 旧版卸载器
> （`%LOCALAPPDATA%\dsh Desktop\uninstall.exe`）时，安装/升级会去执行它，而该
> 卸载器会**按程序名**（`dsh-desktop.exe`）静默结束正在运行的正式版进程——
> 表现为"应用无故消失"（无提示、无报错、无崩溃记录），并可能中断正在进行的会话。
>
> - **触发条件**：存在该旧版残留卸载器时安装任意版本；**安装开发版**时会把正式版杀掉
>   （开发版与正式版 exe 名不同，本应并存）。
> - **修复内容**（本次 `fix(installer)`）：安装器不再无条件执行旧版卸载器——改用与
>   卸载器同源的按名检测（`FindProcessCurrentUser "dsh-desktop.exe"`），命中即绝不
>   执行；旧版主程序已不存在时直接删除孤儿卸载器（切断复发）；壳内「旧版清理」也不再
>   执行它。防回归断言与验证脚本随版本发布。
> - **升级建议**：**请升级到包含该修复的版本**（本条目下方的下一个发布版本）。
> - **临时规避**：安装前退出所有 DSH 实例，或手动删除
>   `%LOCALAPPDATA%\dsh Desktop\uninstall.exe`。
> - **注意**：已发布的历史安装包/卸载器（0.1.0–0.7.0，含 Release 资产）本身仍保留
>   按名结束进程的行为，**请勿手动运行旧的 `uninstall.exe` / 旧 setup**。
>
> 详情见 `.agents/notes/implemented/bug-fix/2026-09-08-legacy-uninstaller-name-kill.md`。

## [0.35.7](https://github.com/karoc/dsh-desktop/compare/v0.35.6...v0.35.7) (2026-12-22)


### Bug Fixes

* **dsh:** 适配上游 dsh 0.3.0-rc.4（地板 0.3.0-rc.2 → 0.3.0-rc.4） ([#44](https://github.com/karoc/dsh-desktop/issues/44)) ([4c1e47f](https://github.com/karoc/dsh-desktop/commit/4c1e47f0b8e61f961972fb11ecaa614bb34388bc)), closes [#41](https://github.com/karoc/dsh-desktop/issues/41) [#40](https://github.com/karoc/dsh-desktop/issues/40)
* **manager:** 重烘跨重启桥端口并隔离 profile 层壳插件遮蔽 ([#48](https://github.com/karoc/dsh-desktop/issues/48)) ([e7b16e6](https://github.com/karoc/dsh-desktop/commit/e7b16e6744e5fc42d14f1dafdd94d567affcc830))
* next-version baseline hardening (rehearse, diagnostics, manager guards) ([#45](https://github.com/karoc/dsh-desktop/issues/45)) ([4e6acac](https://github.com/karoc/dsh-desktop/commit/4e6acacb8c8f2ef4a9ee89865caf2e22b91b0a56))
* **release:** 发布 PR 增加 diagnostics 版本门禁并收口审计残差 ([#46](https://github.com/karoc/dsh-desktop/issues/46)) ([250f676](https://github.com/karoc/dsh-desktop/commit/250f676144951c09cb5175c4023c369b97595d29))
* **shell:** show installed dsh version in About even when update check fails ([#42](https://github.com/karoc/dsh-desktop/issues/42)) ([ca88c4c](https://github.com/karoc/dsh-desktop/commit/ca88c4c356fb6a6739e3e6df41ca612ec303694e))
* **shell:** 用窗口 nonce 绑定 /alive 就绪信号 ([#47](https://github.com/karoc/dsh-desktop/issues/47)) ([145da62](https://github.com/karoc/dsh-desktop/commit/145da627d2f796891c8b0bf05a4db6f712b73100))

## [0.35.6](https://github.com/karoc/dsh-desktop/compare/v0.35.5...v0.35.6) (2026-12-14)


### Bug Fixes

* **watchdog:** strip the launch token from the liveness probe ([#36](https://github.com/karoc/dsh-desktop/issues/36)) ([32fc48d](https://github.com/karoc/dsh-desktop/commit/32fc48d3da69bf9ac58f48e659b09169456e3b9c))

## [0.35.5](https://github.com/karoc/dsh-desktop/compare/v0.35.4...v0.35.5) (2026-12-14)


### Bug Fixes

* **nav:** do not treat a slow-but-alive dsh probe timeout as down ([#34](https://github.com/karoc/dsh-desktop/issues/34)) ([46a471d](https://github.com/karoc/dsh-desktop/commit/46a471d5bf50b4bd1995cf1d38ee160e7b2624d4))

## [0.35.4](https://github.com/karoc/dsh-desktop/compare/v0.35.3...v0.35.4) (2026-12-14)


### Bug Fixes

* **watchdog:** skip manager dump when dsh web is CPU-busy (full-memory dump retained for real deadlocks) ([#32](https://github.com/karoc/dsh-desktop/issues/32)) ([8d0bb89](https://github.com/karoc/dsh-desktop/commit/8d0bb89f706701a60ce39ec6eb53332bee369389))

## [0.35.3](https://github.com/karoc/dsh-desktop/compare/v0.35.2...v0.35.3) (2026-12-14)


### Bug Fixes

* **dsh:** 适配上游 dsh 0.3.0-rc.2（autopilot） ([#30](https://github.com/karoc/dsh-desktop/issues/30)) ([63cf2ae](https://github.com/karoc/dsh-desktop/commit/63cf2aeb15f950fe6632a607d443410f592a000f))

## [0.35.2](https://github.com/karoc/dsh-desktop/compare/v0.35.1...v0.35.2) (2026-12-13)


### Bug Fixes

* **watchdog:** 启动宽限内的 CPU-busy ceiling 放宽到 180s（相位感知） ([#27](https://github.com/karoc/dsh-desktop/issues/27)) ([8580e66](https://github.com/karoc/dsh-desktop/commit/8580e6620c19ed47db7723e5145b41b07e10ba65))

## [0.35.1](https://github.com/karoc/dsh-desktop/compare/v0.35.0...v0.35.1) (2026-12-13)


### Performance Improvements

* **shell:** bound the plugin-failure probe to dsh's boot failure surface (P3-1) ([#23](https://github.com/karoc/dsh-desktop/issues/23)) ([3d3b5ed](https://github.com/karoc/dsh-desktop/commit/3d3b5ed5174ded125efb527ed82c3df53111567b))

## [0.35.0](https://github.com/karoc/dsh-desktop/compare/v0.34.7...v0.35.0) (2026-12-13)


### Features

* **shell:** bound manager/session log growth and prune node crash reports ([#22](https://github.com/karoc/dsh-desktop/issues/22)) ([0bd5769](https://github.com/karoc/dsh-desktop/commit/0bd5769613a911cb0b20689e800743f3efdc433f))

## [0.34.7](https://github.com/karoc/dsh-desktop/compare/v0.34.6...v0.34.7) (2026-12-13)


### Bug Fixes

* **nav:** bounded recovery from Chrome error page / launcher dead-end ([#21](https://github.com/karoc/dsh-desktop/issues/21)) ([2593958](https://github.com/karoc/dsh-desktop/commit/2593958d1356c6ad0c9ce6b5a7a407c8c7d8da2b))

## [0.34.6](https://github.com/karoc/dsh-desktop/compare/v0.34.5...v0.34.6) (2026-12-13)


### Bug Fixes

* **shell:** bound cross-URL hang dumps with a per-process budget ([#19](https://github.com/karoc/dsh-desktop/issues/19)) ([06698c1](https://github.com/karoc/dsh-desktop/commit/06698c18f1f9151c92ff36a7429b3abab41835cb))

## [0.34.5](https://github.com/karoc/dsh-desktop/compare/v0.34.4...v0.34.5) (2026-12-13)


### Bug Fixes

* **manager:** bound consecutive watchdog restarts and keep only the first dump ([#17](https://github.com/karoc/dsh-desktop/issues/17)) ([c17e9f9](https://github.com/karoc/dsh-desktop/commit/c17e9f9cf44d7309ca9ce294f309816840473d23))

## [0.34.4](https://github.com/karoc/dsh-desktop/compare/v0.34.3...v0.34.4) (2026-12-13)


### Performance Improvements

* **manager:** cheap gate before stale-nested manifest reads ([#14](https://github.com/karoc/dsh-desktop/issues/14)) ([74867c1](https://github.com/karoc/dsh-desktop/commit/74867c1b932bc6d28a488fb636a37d1feb29be54))
* **manager:** startup phase timings + stop recopying client plugins ([#15](https://github.com/karoc/dsh-desktop/issues/15)) ([86b878e](https://github.com/karoc/dsh-desktop/commit/86b878ecd0f78f66f5b7e6d9b8a0af9743d7298a))

## [0.34.3](https://github.com/karoc/dsh-desktop/compare/v0.34.2...v0.34.3) (2026-12-13)


### Performance Improvements

* **shell:** skip startup orphan scan after a clean quit ([#9](https://github.com/karoc/dsh-desktop/issues/9)) ([b51ac0e](https://github.com/karoc/dsh-desktop/commit/b51ac0edc20471978d0ac35b8c26d6a1394b0aaa))

## [0.34.2](https://github.com/karoc/dsh-desktop/compare/v0.34.1...v0.34.2) (2026-12-12)


### Bug Fixes

* **dsh:** 适配上游 dsh 0.3.0-rc.1（autopilot） ([#11](https://github.com/karoc/dsh-desktop/issues/11)) ([eab54a9](https://github.com/karoc/dsh-desktop/commit/eab54a963c94249ffe4db1a37226242175f4bfa3))

## [0.34.1](https://github.com/karoc/dsh-desktop/compare/v0.34.0...v0.34.1) (2026-12-11)


### Bug Fixes

* **dsh:** 适配上游 dsh 0.3.0-alpha.1（autopilot） ([#7](https://github.com/karoc/dsh-desktop/issues/7)) ([a67cfa5](https://github.com/karoc/dsh-desktop/commit/a67cfa570460b1c2f339c33bcfd2abaccfc20f78))

## [0.34.0](https://github.com/karoc/dsh-desktop/compare/v0.33.1...v0.34.0) (2026-12-09)


### Features

* **node:** bump bundled runtime to 24.24.0 ([a7dcd8b](https://github.com/karoc/dsh-desktop/commit/a7dcd8b6d42b8688c6e695a3e7a92c2d91abbf6e))

## [0.33.1](https://github.com/karoc/dsh-desktop/compare/v0.33.0...v0.33.1) (2026-12-06)


### Bug Fixes

* **security:** sanitize bundled kanban skill and gate personal paths ([5bd0e9b](https://github.com/karoc/dsh-desktop/commit/5bd0e9b6cb09f0f23cd5b63aa48c3311d4c51409))

## [0.33.0](https://github.com/karoc/dsh-desktop/compare/v0.32.1...v0.33.0) (2026-12-06)


### ⚠ BREAKING CHANGES

* **dsh:** 升级到 dsh 0.1.6-alpha.2，插件管理改由 dsh 内置（移除壳内自建管理） ([#50](https://github.com/karoc/dsh-desktop/issues/50))

### Features

* **automation:** dsh 升级自动化 P0+P1+P2（探针/探测/补派发/dsh:adapt/SLA 报表/预装同步，零 secret） ([#177](https://github.com/karoc/dsh-desktop/issues/177)) ([b9fb223](https://github.com/karoc/dsh-desktop/commit/b9fb2239d4d50d5313202db059722366c2866184))
* **automation:** dsh-rehearse --scenario bump（抬地板全链路可重放） ([#187](https://github.com/karoc/dsh-desktop/issues/187)) ([cd34cf1](https://github.com/karoc/dsh-desktop/commit/cd34cf1b717d3a0c70e1a7d563fc1aba2ab0ca70))
* **automation:** dsh-watch 在适配完成后自动关闭跟踪/SLA 单（A12） ([#241](https://github.com/karoc/dsh-desktop/issues/241)) ([6c9980d](https://github.com/karoc/dsh-desktop/commit/6c9980db3254f16a883418cfd90a199fc4641506))
* **automation:** dump 三维保留(A9) + 运维契约(A11) + schedule 口径(A7) ([#226](https://github.com/karoc/dsh-desktop/issues/226)) ([c8850c0](https://github.com/karoc/dsh-desktop/commit/c8850c0665c950fe9a4d8a8de32a5938d3d73718))
* **automation:** PAT 过期元数据与五级提醒（A4）([#228](https://github.com/karoc/dsh-desktop/issues/228)) ([3645672](https://github.com/karoc/dsh-desktop/commit/36456726d417fcb363f71b6c9a062c04136b8f59))
* **automation:** release-hold 标签作为「停摆版本 PR」的批次刹车 ([#243](https://github.com/karoc/dsh-desktop/issues/243)) ([d9d96f6](https://github.com/karoc/dsh-desktop/commit/d9d96f6ab8df089f958357fe39c6d69ee314cb47))
* **automation:** SLA 报表拆成检测/适配两段延迟 + 当前状态 ([#192](https://github.com/karoc/dsh-desktop/issues/192)) ([100ab48](https://github.com/karoc/dsh-desktop/commit/100ab484fa0be9c637a35ef7e7599750d0904a84))
* **automation:** SLA 未达标自动开 blocker issue（§6 从承诺变机制） ([#183](https://github.com/karoc/dsh-desktop/issues/183)) ([bc250e0](https://github.com/karoc/dsh-desktop/commit/bc250e05c64a4e59a2e4aa033fa647bce6fed4f8))
* **automation:** 三态退避状态机 + 日志与产物保留 ([#223](https://github.com/karoc/dsh-desktop/issues/223)) ([d41aa6a](https://github.com/karoc/dsh-desktop/commit/d41aa6ad4a6351b5f4155794b603a82c74f15335))
* **automation:** 全自动发版流水线 autopilot + 告警可达性 ([#188](https://github.com/karoc/dsh-desktop/issues/188)) ([b1cd918](https://github.com/karoc/dsh-desktop/commit/b1cd918c80f3748b89a278f62ac031e7644b4621))
* **automation:** 凭据能力探测（c ([#222](https://github.com/karoc/dsh-desktop/issues/222)) ([1ae31cc](https://github.com/karoc/dsh-desktop/commit/1ae31cc038b670bbb650b63f9390ecdf677c71ff))
* **automation:** 工作树漂移守卫 + logrotate 安装守卫 + 备份保留失败路径修复 + 测试环境影响加固 ([#249](https://github.com/karoc/dsh-desktop/issues/249)) ([c1b97d1](https://github.com/karoc/dsh-desktop/commit/c1b97d1b18e1c831e935b4758f48d0418b2d7401))
* **automation:** 无新版轮次也收尾停摆的 release-please 版本 PR ([#240](https://github.com/karoc/dsh-desktop/issues/240)) ([c300d11](https://github.com/karoc/dsh-desktop/commit/c300d11b3f5e12d5a7fd3befed23e5a8d341ace7))
* **automation:** 第二轮修复 + 104 条门禁自证 + 发版日重放（审计闭环） ([#186](https://github.com/karoc/dsh-desktop/issues/186)) ([ba58e60](https://github.com/karoc/dsh-desktop/commit/ba58e604c2b83fabf0aa183228dbf1554a408f04))
* **automation:** 自动适配的 AI 值班——脚本修不了时把现场交给 agent ([#312](https://github.com/karoc/dsh-desktop/issues/312)) ([332cd7f](https://github.com/karoc/dsh-desktop/commit/332cd7f9880d7a217ebc7f0fa1a76449c00dd539))
* **ci:** 把「打包布局完整性」提为阻断式门禁（linux 作业） ([#67](https://github.com/karoc/dsh-desktop/issues/67)) ([90b11ff](https://github.com/karoc/dsh-desktop/commit/90b11ffe22f01377c314b5a7b99e0e66259b0edd))
* **ci:** 新增 Rust 覆盖率基线作业（只报告，不设阈值） ([#151](https://github.com/karoc/dsh-desktop/issues/151)) ([010df35](https://github.com/karoc/dsh-desktop/commit/010df35f15de12538256706c847b44c96c36ca21))
* **console:** pre-release (next tag) update option in the plugin console — 0.3.5 ([e545d9e](https://github.com/karoc/dsh-desktop/commit/e545d9e50e80c075f72c5aa9872e358803e44b48))
* **coverage:** 零依赖覆盖率基线 76.0% + 自检作为第 19 套进门禁 ([#137](https://github.com/karoc/dsh-desktop/issues/137)) ([7467029](https://github.com/karoc/dsh-desktop/commit/7467029f879446c4c3c71a829919734bb22be42c))
* **dsh:** 升级到 dsh 0.1.6-alpha.2，插件管理改由 dsh 内置（移除壳内自建管理） ([#50](https://github.com/karoc/dsh-desktop/issues/50)) ([c89a675](https://github.com/karoc/dsh-desktop/commit/c89a675310363020035601d7250814d869866f98))
* **dsh:** 地板抬到 0.2.1-alpha.2（先 dev 验证，未发布） ([#142](https://github.com/karoc/dsh-desktop/issues/142)) ([94a9860](https://github.com/karoc/dsh-desktop/commit/94a9860a7254a4b369020d44a7a3c72015fa60b5))
* **dsh:** 地板抬到 0.2.1-alpha.3（先 dev 验证） ([#155](https://github.com/karoc/dsh-desktop/issues/155)) ([3ae9cb6](https://github.com/karoc/dsh-desktop/commit/3ae9cb637fe47f93f21acf05acb26af7b1f9487f))
* **dsh:** 地板抬到 0.2.1-rc.2（清 alpha.4/alpha.5/rc.1/rc.2 积压） ([#175](https://github.com/karoc/dsh-desktop/issues/175)) ([b04762f](https://github.com/karoc/dsh-desktop/commit/b04762ff7adcde383238388a5480b273628c0540))
* **gate:** 新增"静默失效审计"门禁（npm test 第 18 套）——把审计变成可重复的规则 ([#117](https://github.com/karoc/dsh-desktop/issues/117)) ([6428d34](https://github.com/karoc/dsh-desktop/commit/6428d34f159d359cce0fbd946543488d6baca867))
* **guard:** 重写外部守护（G2）—— 新身份 / 去 comsvcs / 500ms 采样抓凶手 / 默认只检测 ([2cf1159](https://github.com/karoc/dsh-desktop/commit/2cf11597894824f14064d34f2037e0104eacfbba))
* **ident:** 标识统一 dsh.smoothly.desktop + 启动时旧数据自动迁移 ([#12](https://github.com/karoc/dsh-desktop/issues/12)) ([2a749be](https://github.com/karoc/dsh-desktop/commit/2a749bec8210c40c754ee6240afbcd815e0249a4))
* **launcher:** 5-row direct-replace marquee with accelerating glow sweep ([0668df4](https://github.com/karoc/dsh-desktop/commit/0668df4f19f19d48458c21faa75e6f887c54408e))
* **launcher:** glow sweep also runs on daily startup (not just installs) ([8e266d7](https://github.com/karoc/dsh-desktop/commit/8e266d7a7b5081dab9341e834f7b5bea7af5ec50))
* **launcher:** 启动页日志 5→9 行 + 最终亮灯前停顿 1.7s ([13aab2a](https://github.com/karoc/dsh-desktop/commit/13aab2adffdf40bf76d98ecff99a86c84438e462))
* **launcher:** 失败态新增「打开插件管理」按钮（A-4 分期1） ([b006a32](https://github.com/karoc/dsh-desktop/commit/b006a32bfd0c84738b4c5c81ce45c40c0d6289cf))
* **manager:** dsh web 崩溃取证与自愈（watchdog + node report + 守护脚本） ([9d7e1e2](https://github.com/karoc/dsh-desktop/commit/9d7e1e269f9d9b21421705592532918a5c98f849))
* **manager:** 地板抬到 0.2.0-rc.1 + 壳自有插件迁移清理（plugin-console） ([#63](https://github.com/karoc/dsh-desktop/issues/63)) ([7549483](https://github.com/karoc/dsh-desktop/commit/754948373adb30e68bc5e9d92462ecbeb43c9488))
* **manager:** 地板抬到 0.2.0-rc.2（npm latest 已从 rc.1 毕业）+ fixture 标签刷新 ([#83](https://github.com/karoc/dsh-desktop/issues/83)) ([3b86f2d](https://github.com/karoc/dsh-desktop/commit/3b86f2da6d7dec59384afad57697d7b0b90ce95f))
* **manager:** 预发布通道携带 dist-tag 名（alpha/next 显示明确） ([af9f238](https://github.com/karoc/dsh-desktop/commit/af9f238473d69642d839f1b01bb4a1a46fe28340))
* **nsis:** 卸载时告知数据被保留（A-3 L0） ([988f3f7](https://github.com/karoc/dsh-desktop/commit/988f3f73e51f5671acd029b63f7f29b74dac1e5e))
* **plugins:** 在官方插件页显示壳预装插件（plugins.item 卡片） ([#322](https://github.com/karoc/dsh-desktop/issues/322)) ([32db927](https://github.com/karoc/dsh-desktop/commit/32db927fcb77c44e77f06af73fc7ffba68aa59f3))
* **plugins:** 插件管理改壳内独立窗口——dsh 崩溃时也能管理插件 ([#19](https://github.com/karoc/dsh-desktop/issues/19)) ([39c61fc](https://github.com/karoc/dsh-desktop/commit/39c61fc41b66315dff1b0af6130a820766875a79))
* **plugins:** 预装 @karoc/dsh-smoothly-opencode-session 0.1.0（首个 scoped 预装包） ([#37](https://github.com/karoc/dsh-desktop/issues/37)) ([d14d0ff](https://github.com/karoc/dsh-desktop/commit/d14d0ff87e8fa681ab73c370fa22ab25fc323932))
* preinstall dsh-kanban bundle alongside dsh-model-reasoning ([76aebe8](https://github.com/karoc/dsh-desktop/commit/76aebe8e2092b2a60940caa0507c67852e09472a))
* preinstall dsh-turn-navigator bundle alongside dsh-kanban and dsh-model-reasoning ([7c72d0b](https://github.com/karoc/dsh-desktop/commit/7c72d0b480159f555f7d7a36ef7981b3990c1974))
* **privacy:** guard analytics, redact tokens, add consent diagnostics ([ae447bb](https://github.com/karoc/dsh-desktop/commit/ae447bb35528553f293984322a6431d567b26e18))
* **privacy:** in-app support diagnostics + historical token migration ([94da37f](https://github.com/karoc/dsh-desktop/commit/94da37fa0fb9c4dff0e14408a9fce42b9327fa8c))
* **proxy:** friendly provider names + same-host merge; settings entry via console panel (drop menu bar) ([c7ab306](https://github.com/karoc/dsh-desktop/commit/c7ab3066f2b355741bb6644fa9449c67144f69f4))
* **proxy:** upstream protocol support (http/https/socks5) + connection test command ([fd78b6d](https://github.com/karoc/dsh-desktop/commit/fd78b6dc8f210145580ab3008ffdb018b163037a))
* **rehearse:** --scenario upgrade（旧�� ([#218](https://github.com/karoc/dsh-desktop/issues/218)) ([69970fb](https://github.com/karoc/dsh-desktop/commit/69970fbdc2ee55a4c608e69e6198ab04b570d887))
* **release:** 安装包名与 Release 正文都标出「随包 dsh 地板 + 代际」 ([#304](https://github.com/karoc/dsh-desktop/issues/304)) ([3f05216](https://github.com/karoc/dsh-desktop/commit/3f052164427b3f877faf27c0ca3675929185181b))
* **settings:** provider-name fallback, host search, protocol select, test-connection button + polish ([997fb96](https://github.com/karoc/dsh-desktop/commit/997fb961474e46be9bd851256e2a2d10a7a61538))
* **settings:** show provider name next to host in the proxy checkbox list ([e904c43](https://github.com/karoc/dsh-desktop/commit/e904c439aceb8ca405ffa77ae1ec74a7890135a5))
* shell built-in forward proxy as the single egress for all dsh traffic ([1ea94ed](https://github.com/karoc/dsh-desktop/commit/1ea94ed09dcfdaaa83e3d8456797ab53504cf0d7))
* **shell:** 0.1.7 加固 + 预装插件适配（含运行时地板守卫） ([#55](https://github.com/karoc/dsh-desktop/issues/55)) ([cddf808](https://github.com/karoc/dsh-desktop/commit/cddf808d1858178830950dddcc36c87208281d41))
* **shell:** GPU 加速开关收进壳——托盘菜单可切换，替代全局 --disable-gpu ([00d7ff9](https://github.com/karoc/dsh-desktop/commit/00d7ff96c07be5c3c2db9eb5820bbe0ec129ee31))
* **shell:** GPU 开关暴露 toggle_gpu_accel command（与 toggle_dev_mode 同模式，供 IPC/桥复用） ([5729460](https://github.com/karoc/dsh-desktop/commit/5729460d39ac1bedc519a1fd46d42336a6b98cd2))
* **shell:** manager 崩溃后有界自动恢复（取证先于重启，10 分钟内第二次停手） ([#284](https://github.com/karoc/dsh-desktop/issues/284)) ([f222cc1](https://github.com/karoc/dsh-desktop/commit/f222cc179d3f2c6d67f41cb0daf53dc72ce83eb6))
* **shell:** manager 退出检测与取证（try_wait + 证据目录，不自动重启） ([39719c7](https://github.com/karoc/dsh-desktop/commit/39719c7814a1d409eb9f57ee17745235a84e5443))
* **shell:** R3 dev-only 桥不可用测试钩子 + release 产物门禁 ([478f506](https://github.com/karoc/dsh-desktop/commit/478f5066046eb7513a5282ed3a49e08d10b20839))
* **shell:** S4b Job 完成端口逐进程通知 + G1 登录启动项安装器 ([1adff54](https://github.com/karoc/dsh-desktop/commit/1adff549c8dc8b4d5c7559ad17c633d8236c2297))
* **shell:** 上游 403 误判 AUTH 时的界面提示 + 手动重试入口 ([#102](https://github.com/karoc/dsh-desktop/issues/102)) ([82795ad](https://github.com/karoc/dsh-desktop/commit/82795ad4074db60cab4253f135195780eb23af8f))
* **shell:** 去掉插件悬浮按钮（改全局接口）+ 启动页改回黑底 ([#15](https://github.com/karoc/dsh-desktop/issues/15)) ([5b5ac78](https://github.com/karoc/dsh-desktop/commit/5b5ac78b739fec9e0677ed884f2bec72773dbd4a))
* **shell:** 启动清理本身份残留 node 树（孤儿防驻留） ([4de9617](https://github.com/karoc/dsh-desktop/commit/4de961737b483a239c2b55f477ef45b94047097b))
* **shell:** 壳自更新检查一期（A-1）——只报告，不下载不安装 ([f8d402f](https://github.com/karoc/dsh-desktop/commit/f8d402f4d939470f30c4fefe83ac07ed191f28e8))
* **shell:** 壳菜单栏加「GPU 加速」勾选项——与托盘开关同一 impl，双通道（IPC+桥） ([2d1fa79](https://github.com/karoc/dsh-desktop/commit/2d1fa798effcaf1823bb70b2bf8d11f2ad797bbf))
* **shell:** 壳顶栏/壳菜单栏/开发版身份隔离 + 流程规范化（CI 分层/发布自动化） ([#1](https://github.com/karoc/dsh-desktop/issues/1)) ([a3e442d](https://github.com/karoc/dsh-desktop/commit/a3e442dcbfd8e81accbc54bf1411a4d66cebaeb7))
* **shell:** 恢复页面内文件拖放 + 外 ([#197](https://github.com/karoc/dsh-desktop/issues/197)) ([a87e3bb](https://github.com/karoc/dsh-desktop/commit/a87e3bb90d581068f033f1cd8013f75275a885f8))
* **shell:** 托盘显示会话聚合状态（运行中 / 待你处理 / 已完成未查看） ([#255](https://github.com/karoc/dsh-desktop/issues/255)) ([6d0ac02](https://github.com/karoc/dsh-desktop/commit/6d0ac027da299c9284c1b01b893f4a73083e138c))
* **shell:** 挂起 dump（S3）+ Job Object（S4a）+ manager watchdog 去 comsvcs ([4ebbc1a](https://github.com/karoc/dsh-desktop/commit/4ebbc1a2cff60021dd1a8e369f7b054274f070a6))
* **shell:** 插件加载失败时的一键自救条幅（fail-closed 不再只能手改 profile） ([#87](https://github.com/karoc/dsh-desktop/issues/87)) ([93b347b](https://github.com/karoc/dsh-desktop/commit/93b347bf89db4a4df9c4849d7f7d3e56eda28b3d))
* **shell:** 插件管理挪入壳菜单栏 + 故障信息披露（不再一片黑） ([#13](https://github.com/karoc/dsh-desktop/issues/13)) ([ecc1725](https://github.com/karoc/dsh-desktop/commit/ecc1725dff10497627f768dac09aac5685b02140))
* **shell:** 旧版接管——迁移前备份 + 安装器静默卸载 + 启动页/菜单/设置三入口清理 ([fc01c41](https://github.com/karoc/dsh-desktop/commit/fc01c41ec68d12630451265f68348225927aa71c))
* **shell:** 清理缓存菜单项（A-3 L1）——只清可重建缓存，保留会话与证据 ([97f3c6f](https://github.com/karoc/dsh-desktop/commit/97f3c6f07127889689b26eff4070b71d965403f9))
* **theme:** 取消固定白色主题，改为跟随系统配色 ([#16](https://github.com/karoc/dsh-desktop/issues/16)) ([e33b368](https://github.com/karoc/dsh-desktop/commit/e33b3684e5be665096ad830122f6136ec98b8df2))


### Bug Fixes

* **automation:** 「已发布」只认 Release 正文里的 npm latest（next 记录不算证据） ([#301](https://github.com/karoc/dsh-desktop/issues/301)) ([f6f2de0](https://github.com/karoc/dsh-desktop/commit/f6f2de0fbbe0a3ea3e49b9148de9ad39f6763b92))
* **automation:** autopilot 加 flock 单实例 + 失败诊断不再截断 ([#266](https://github.com/karoc/dsh-desktop/issues/266)) ([13159aa](https://github.com/karoc/dsh-desktop/commit/13159aaec792e579188cfbe6228fb168aebd3319))
* **automation:** dsh-adapt/rehearse 门禁前先 sync Cargo.lock（与 CI 同序）([#195](https://github.com/karoc/dsh-desktop/issues/195)) ([573a90b](https://github.com/karoc/dsh-desktop/commit/573a90ba40413f7af047bbf90a151330654c8f88))
* **automation:** dsh-watch 确定性去重 ([#220](https://github.com/karoc/dsh-desktop/issues/220)) ([67ad12e](https://github.com/karoc/dsh-desktop/commit/67ad12e5f27f1452f5cbc78021abf7e4f6653bae))
* **automation:** dsh:adapt --canary 默认日志路径在 WSL 下塌陷 ([#184](https://github.com/karoc/dsh-desktop/issues/184)) ([1fca5a2](https://github.com/karoc/dsh-desktop/commit/1fca5a2fae0b91d579a65ac76dff5c032e3ebc1a))
* **automation:** GH_BIN 缺省解析�� ([#227](https://github.com/karoc/dsh-desktop/issues/227)) ([371005a](https://github.com/karoc/dsh-desktop/commit/371005aef475c9c7be77c18c3c803431ab8ce7fe))
* **automation:** rehearse 探针在 target≠地板 时按演练假设判定 ([#238](https://github.com/karoc/dsh-desktop/issues/238)) ([b9e08ca](https://github.com/karoc/dsh-desktop/commit/b9e08ca8dc817e65b53a540591fe5ede6f8267a7))
* **automation:** SLA 待适配判据改用语义化版本 + dsh-adapt 改写边界 + test-proxy 环境隔离 ([#247](https://github.com/karoc/dsh-desktop/issues/247)) ([774f784](https://github.com/karoc/dsh-desktop/commit/774f7846599e162844d5ffe857e46244c478a1c7))
* **automation:** SLA 报表 issue upsert 在 runner 上失败（/dev/stdin） ([#180](https://github.com/karoc/dsh-desktop/issues/180)) ([fc5f2e2](https://github.com/karoc/dsh-desktop/commit/fc5f2e28e605d2d298aae06533cc926eccd525b4))
* **automation:** 审计定性的 12 项缺陷 + 文档同步 ([#185](https://github.com/karoc/dsh-desktop/issues/185)) ([1fa08b8](https://github.com/karoc/dsh-desktop/commit/1fa08b850673b860b19b9b2fe58092258060de1c))
* **automation:** 拆开 SLA 红绿语义 + 探测逻辑提取成可演练脚本 ([#182](https://github.com/karoc/dsh-desktop/issues/182)) ([a474980](https://github.com/karoc/dsh-desktop/commit/a47498088ffb7e8f7dd3398664608ec562557975))
* **automation:** 探针 seam 锚点改为插件页真实注册点（plugins.bundle.config） ([#314](https://github.com/karoc/dsh-desktop/issues/314)) ([76540c0](https://github.com/karoc/dsh-desktop/commit/76540c0fa68bb35afd06a22c56b67f54d43a606d))
* **automation:** 目标逐级回退——不可适配的最高版本不再堵死整条链 ([#309](https://github.com/karoc/dsh-desktop/issues/309)) ([ac6c26b](https://github.com/karoc/dsh-desktop/commit/ac6c26b9fe50e972cb027ecf6314376f0e9057d4))
* **bridge:** 请求体加上限（Content-Length 声明直分内存 ⇒ 本地 DoS） ([#134](https://github.com/karoc/dsh-desktop/issues/134)) ([7897119](https://github.com/karoc/dsh-desktop/commit/789711948748ebe0eae6eb4168fefe7c14e73e0d))
* **build:** dsh_web_pid_for_url 在 Linux 侧 url 未使用（CI 红）—— 解析保留到公共路径 ([bbaa120](https://github.com/karoc/dsh-desktop/commit/bbaa120c4c40d4b95d0c004ccc56d0b9952be911))
* **build:** GENERIC_WRITE 在 Win32::Foundation（windows 0.61） ([d4d4e98](https://github.com/karoc/dsh-desktop/commit/d4d4e98ce7abac519ba3376d0c71d71577adcd80))
* **build:** JOBOBJECT_ASSOCIATE_COMPLETION_PORT.CompletionKey 是 *mut c_void ([9e79e07](https://github.com/karoc/dsh-desktop/commit/9e79e073cfedea71271cf685bdf9c9aafaddd9e7))
* **build:** windows crate feature 补齐（Security/Kernel/Memory）+ OpenProcess 传 bool ([028e70c](https://github.com/karoc/dsh-desktop/commit/028e70cddd83d8455dfe29c1fc2ce379f2afe943))
* **build:** 不能对 MutexGuard 临时值整体赋值（E0070）—— 先绑定再解引用 ([ba71736](https://github.com/karoc/dsh-desktop/commit/ba7173638115d80da2289b2d7741ea355543a3b8))
* **build:** 消除 Linux 侧 dead_code（CI 红）—— job_object 整模块 cfg(windows)、SERVICE_JOB 同、web_dump 的 port 移入 windows 块 ([7e14d06](https://github.com/karoc/dsh-desktop/commit/7e14d06d62aea5195262557c35f2784e74c6b934))
* **chrome:** 修复加载即中断的根因 + 补真实初始化自检（+ 再修 Cargo.lock 漂移） ([#159](https://github.com/karoc/dsh-desktop/issues/159)) ([49bc117](https://github.com/karoc/dsh-desktop/commit/49bc1171ec940c00e397387243be69e3db56e383))
* **chrome:** 修掉注入即死的四个缺陷 + 壳侧等 DOM 就绪 + 注入失败入日志 ([#161](https://github.com/karoc/dsh-desktop/issues/161)) ([3b16ab1](https://github.com/karoc/dsh-desktop/commit/3b16ab1d90b435e32bceadc0d6f54316df0c2315))
* **chrome:** 检查更新弹窗在 dsh 检查中/失败态也展示壳分区（A-1 收尾） ([46b798c](https://github.com/karoc/dsh-desktop/commit/46b798ca679505db8116068fb0d7e7341bd318fe))
* **chrome:** 注入自证 + 同类第二处致命语句 + 发布阻断修复（顶栏消失事故收尾） ([#163](https://github.com/karoc/dsh-desktop/issues/163)) ([04fbb2d](https://github.com/karoc/dsh-desktop/commit/04fbb2d70bc85eefb6899cd3a30881a3a5b655f5))
* **ci:** Cargo.lock 同步步骤也覆盖 release-please 分支（发布 PR 从此能过"两项检查全绿"） ([#144](https://github.com/karoc/dsh-desktop/issues/144)) ([cf7095b](https://github.com/karoc/dsh-desktop/commit/cf7095b2baeed517223e98b6f391d591dacbd52b))
* **ci:** linux-smoke 定位真实 app 二进制（此前一直在跑 node 工具链 shim） ([#66](https://github.com/karoc/dsh-desktop/issues/66)) ([7d18da0](https://github.com/karoc/dsh-desktop/commit/7d18da047ec60f8f7803fc432debcadef6a08663))
* **ci:** linux-smoke 有界等待并去� ([#191](https://github.com/karoc/dsh-desktop/issues/191)) ([c863ca2](https://github.com/karoc/dsh-desktop/commit/c863ca2a94de93f63fdb397acee517564a4ffa20))
* **ci:** Windows 单测步骤前先物化 resources（修我引入的 job 失败） ([2d9e209](https://github.com/karoc/dsh-desktop/commit/2d9e20975d7ff3fbc22948aa047ff9e95d31ad0f))
* **ci:** Windows 构建解压 Node 改用 bsdtar（PS 7.5 的 Expand-Archive -Force 三参重载不存在） ([#310](https://github.com/karoc/dsh-desktop/issues/310)) ([4b70e97](https://github.com/karoc/dsh-desktop/commit/4b70e973c72de6b0175c5eb6dbe9d912b550e724))
* **ci:** 打包布局门禁的预装插件断言改为按包名匹配（修假红） ([#68](https://github.com/karoc/dsh-desktop/issues/68)) ([f4b0f19](https://github.com/karoc/dsh-desktop/commit/f4b0f19b89a7f9cdade184964089f0f16d3adce9))
* **ci:** 文档同步门禁给 checkout 加 fetch-depth: 0（修掉"取不到变更即静默放行"的假阴性） ([#149](https://github.com/karoc/dsh-desktop/issues/149)) ([a74d839](https://github.com/karoc/dsh-desktop/commit/a74d839150e8174b76c803579ec80bc91c4052ba))
* **ci:** 板卡专属快速路径首版失效（PR 浅克隆拿不到 base 对象）⇒ 改用事件 base SHA ([#121](https://github.com/karoc/dsh-desktop/issues/121)) ([a339a3e](https://github.com/karoc/dsh-desktop/commit/a339a3e572b2f9d5c6510d639b9b30126d913977))
* **ci:** 板卡判定改为不联网的 HEAD^1 diff ([#124](https://github.com/karoc/dsh-desktop/issues/124)) ([dfc2f51](https://github.com/karoc/dsh-desktop/commit/dfc2f519ead1b354e1236b215bab5347187593f8))
* **ci:** 移除文档同步假阴性门禁 + 快速路径四次实测结案 ([#126](https://github.com/karoc/dsh-desktop/issues/126)) ([c0d06b9](https://github.com/karoc/dsh-desktop/commit/c0d06b91fbf5477ebf0ef6c0c3b3b6afecf0ab04))
* **clippy:** CompletionKey 用 null_mut（manual_dangling_ptr） ([9848ab9](https://github.com/karoc/dsh-desktop/commit/9848ab99f0f21df46fe1e7252ef2ce8cf7d39ac6))
* **data-safety:** 两处"备份失败被吞、销毁照做"改为 fail-closed ([#112](https://github.com/karoc/dsh-desktop/issues/112)) ([e41a378](https://github.com/karoc/dsh-desktop/commit/e41a378ad1511b081d2117a518f49b12e131165f))
* **dev-build:** dev 版独立 exe 名 + BRIDGE_PORT 字符串注入 + 顶栏通透化 + 品牌统一 ([#6](https://github.com/karoc/dsh-desktop/issues/6)) ([1c86e74](https://github.com/karoc/dsh-desktop/commit/1c86e74c1bce462575c4d733903fcc3b1e1ea241))
* **devtools:** enable tauri devtools feature so open_devtools compiles in release builds ([b76175e](https://github.com/karoc/dsh-desktop/commit/b76175e249284995ed59d82e06f89bf22d547188))
* **diagnose:** keep script ASCII-only so Windows PowerShell 5.1 parses it ([63c2673](https://github.com/karoc/dsh-desktop/commit/63c2673165a117d29896eb62330e2449978f86fc))
* **doctor:** last-ok 只在全流程成功后写（失败运行不得伪造心跳）([#231](https://github.com/karoc/dsh-desktop/issues/231)) ([78ce9d2](https://github.com/karoc/dsh-desktop/commit/78ce9d2184ae1e9a14102d7293fafde7fd92680d))
* **doctor:** 评论探测改用 REST 数字 id，修复二次运行 PATCH 404 ([#229](https://github.com/karoc/dsh-desktop/issues/229)) ([e4dcc6f](https://github.com/karoc/dsh-desktop/commit/e4dcc6ffd58ed1dbbaa2aba2e857a6409689dfe9))
* **dsh:** 同步预装插件 kanban 0.2.15 / model-reasoning 0.3.1 ([#320](https://github.com/karoc/dsh-desktop/issues/320)) ([b1eb7d8](https://github.com/karoc/dsh-desktop/commit/b1eb7d84253483371d77feb079b0d476baf83e61))
* **dsh:** 适配上游 dsh 0.2.1-rc.5（地板 0.2.1-rc.2 → 0.2.1-rc.5） ([#237](https://github.com/karoc/dsh-desktop/issues/237)) ([44d9b0b](https://github.com/karoc/dsh-desktop/commit/44d9b0bc94c3d4045a542ad0ac508ea91847c3d6))
* **dsh:** 适配上游 dsh 0.2.2-rc.1（autopilot） ([#263](https://github.com/karoc/dsh-desktop/issues/263)) ([08b1476](https://github.com/karoc/dsh-desktop/commit/08b14764ddacc665af8063774f8def1bf209ab17))
* **dsh:** 适配上游 dsh 0.2.2-rc.5（地板 0.2.2-rc.1 → 0.2.2-rc.5） ([#308](https://github.com/karoc/dsh-desktop/issues/308)) ([519a8c1](https://github.com/karoc/dsh-desktop/commit/519a8c17a8d079c64a0cb41f334c792bb98cbbd7))
* **dsh:** 适配上游 dsh 0.2.3-alpha.3（autopilot） ([#334](https://github.com/karoc/dsh-desktop/issues/334)) ([7526cd4](https://github.com/karoc/dsh-desktop/commit/7526cd4c6ee3494cb674053df2a59bbe1e701eb3))
* **dsh:** 适配上游 dsh 0.2.3-alpha.4（autopilot） ([#371](https://github.com/karoc/dsh-desktop/issues/371)) ([1d22194](https://github.com/karoc/dsh-desktop/commit/1d221947a1069ab054a010c20ed7b06fc9f27d4d))
* **forensics:** watchdog dump 后再探一�� ([#198](https://github.com/karoc/dsh-desktop/issues/198)) ([d0f8f2d](https://github.com/karoc/dsh-desktop/commit/d0f8f2dc1bdd534173e8faddb80531d405e2e777))
* **gates:** test-proxy-e2e 不再继承宿主的（小写）代理变量 ([#262](https://github.com/karoc/dsh-desktop/issues/262)) ([3b7fe0c](https://github.com/karoc/dsh-desktop/commit/3b7fe0c15a7c5768ff9f46a7cc46f10451194488))
* **gates:** 适配期门禁不再依赖仓库地板（0.2.2-rc.1 每轮被判 2/33 的根因） ([#260](https://github.com/karoc/dsh-desktop/issues/260)) ([17658d9](https://github.com/karoc/dsh-desktop/commit/17658d9d9aa88bf30a5da9bc09d49b59c91cf190))
* **gate:** 静默失效审计补上壳注入脚本（原来只扫 manager） ([#135](https://github.com/karoc/dsh-desktop/issues/135)) ([c3869f6](https://github.com/karoc/dsh-desktop/commit/c3869f6ed8466c4279eb13ae66e0e1e0715aa5fe))
* **guard:** 401 被当成挂起 + conhost 噪音淹没日志 ([4752cc3](https://github.com/karoc/dsh-desktop/commit/4752cc3f0f1310e65e3f66119ac291cf643d493c))
* **guard:** suspect 窗口 UTC/local 混用导致全部命中 + 去掉 conhost 噪音 ([cde5268](https://github.com/karoc/dsh-desktop/commit/cde5268401b548035c509b434356a46db3fb3f34))
* **guard:** 恢复 -WaitForAppSec（登录时 guard 不再自尽）+ 取证 Note 与转录解码器 ([#34](https://github.com/karoc/dsh-desktop/issues/34)) ([b29c195](https://github.com/karoc/dsh-desktop/commit/b29c195934c28b1e40fef6eb65c5ac7dd78f7d63))
* **guard:** 排除自身与父进程作为 suspect（否则证据被自己的命令行淹没） ([92ef77f](https://github.com/karoc/dsh-desktop/commit/92ef77f23115f1e2276a034f18136972d26f44b4))
* **hang:** 回执必须等 dump 真正写完（实测 manager 提前重启 → 现场归零） ([0b000dc](https://github.com/karoc/dsh-desktop/commit/0b000dcb61655dc5221fc53af80de3ce35209595))
* **install:** auto-repair a half-extracted dsh (package.json without lib/bin.js) — 0.3.2 ([f38a1f2](https://github.com/karoc/dsh-desktop/commit/f38a1f226cf11301e9f394e849af5fcef8aefeef))
* **install:** cold install no longer hangs on a stalled npm fetch — 0.3.1 ([3724431](https://github.com/karoc/dsh-desktop/commit/37244316cfc234a8df980d8c924a3c20918511c2))
* **installer:** 升级时清理遗留的随包插件目录（NSIS PREINSTALL 钩子） ([#85](https://github.com/karoc/dsh-desktop/issues/85)) ([359a20a](https://github.com/karoc/dsh-desktop/commit/359a20a6c84fa7c1d6df64f533a0749c11c0073f))
* **installer:** 旧版卸载器按同名 exe 静默杀进程 —— 装 dev 版误杀正式版 ([fbcbe0c](https://github.com/karoc/dsh-desktop/commit/fbcbe0ce6d46e03bb8536a9a495bb73ab81ba0da))
* **install:** hoisted pnpm layout so preinstalled plugins resolve dsh internals — 0.3.4 ([35de418](https://github.com/karoc/dsh-desktop/commit/35de418442114e131538c0c2c3bc48ca06020bf6))
* **install:** install dsh via pnpm — npm's resolver hangs on the [@deepseek-ai](https://github.com/deepseek-ai) monorepo tree — 0.3.3 ([a7d537c](https://github.com/karoc/dsh-desktop/commit/a7d537ce7888efa5e94fc7116af3d333e93e3a7d))
* **launcher:** 故障回退后主动查壳状态，不再停在「正在启动」假象 ([f568200](https://github.com/karoc/dsh-desktop/commit/f568200af18983ab132cca56de15c3ea4e7c6017))
* **launcher:** 顶点后新日志不得重启扫动，保持最终亮灯停顿精确 1.7s ([1972df0](https://github.com/karoc/dsh-desktop/commit/1972df0f493cc2246f56def79d4f8a45b087ff44))
* **launch:** pass --no-open to dsh web so the shell's webview doesn't also open the default browser — 0.3.6 ([dd8a3e5](https://github.com/karoc/dsh-desktop/commit/dd8a3e534b1ccf3a6efc6d90f13b327c5705ed43))
* main 的 Cargo.lock 漂移 + 错误横幅轮询退避（性能卡第二半） ([#146](https://github.com/karoc/dsh-desktop/issues/146)) ([0fed199](https://github.com/karoc/dsh-desktop/commit/0fed19921d24a696c64bce7813884c576e0edf30))
* **manager:** dsh 升级修复三连——迁移后 pnpm store 失配 / 预发布通道只认 next / UI 假成功 ([edb0f20](https://github.com/karoc/dsh-desktop/commit/edb0f20b13f1473e06ce6872d4f5d10bc982a1b9))
* **manager:** watchdog CPU-aware 有界耐心，忙卡顿 &gt;15s 不再 dump+重启 ([#290](https://github.com/karoc/dsh-desktop/issues/290)) ([c81a6c8](https://github.com/karoc/dsh-desktop/commit/c81a6c886b4ac7d631d6b767dc99cd71f8776e1f))
* **manager:** watchdog 容忍有界同步卡顿，插件页首开不再 dump+重启 ([#282](https://github.com/karoc/dsh-desktop/issues/282)) ([666eb85](https://github.com/karoc/dsh-desktop/commit/666eb858d58f2830b5e00772408547bb798ec86b))
* **manager:** 升级后校验恢复 profile bundles——升级不丢用户已启用的插件 ([c7057ab](https://github.com/karoc/dsh-desktop/commit/c7057ab20b623e9e6322ac7f22bd3e56cc240dfb))
* **manager:** 固定 pnpm 11.24.0（pnpm 12.x 在 node 24.18 启动崩溃，cold-install smoke 踩到；不固定会导致用户机器升级/装插件被上游新版本带崩） ([83a980b](https://github.com/karoc/dsh-desktop/commit/83a980b1e4af0fb6994682c2d0b57612299b9599))
* **manager:** 安装失败按类型重试，报错带出 pnpm 真实输出 ([#317](https://github.com/karoc/dsh-desktop/issues/317)) ([41509a1](https://github.com/karoc/dsh-desktop/commit/41509a1a37f7042ec03104be8546975a7a3dbc0b))
* **manager:** 就地改写插件源码前先自证合法 + 启动页 id 静态门禁 + 壳引导桩进 CI ([#171](https://github.com/karoc/dsh-desktop/issues/171)) ([681046a](https://github.com/karoc/dsh-desktop/commit/681046a56c1a6e774ddb9f70b22c6bb239a54b4b))
* **manager:** 把 --patch 注入的插件纳入 dsh 地板守卫（白屏防线补洞） ([#286](https://github.com/karoc/dsh-desktop/issues/286)) ([0cc79a0](https://github.com/karoc/dsh-desktop/commit/0cc79a063da2c7f02fa56565a5205fcb5dd2a41b))
* **manager:** 插件备份只挪不删（审计发现的数据丢失面） ([#129](https://github.com/karoc/dsh-desktop/issues/129)) ([0d27f3e](https://github.com/karoc/dsh-desktop/commit/0d27f3e09e827f504b06684dc3d803f164c45499))
* **manager:** 真源同步——scripts/server-manager.mjs 落后导致 0.5.0/0.6.0 打包旧 manager ([fb0c5a8](https://github.com/karoc/dsh-desktop/commit/fb0c5a8d6d9d41789623b777818bae85ba436778))
* **manager:** 适配 dsh 0.1.2-rc.1——patch 空格路径截断 + 带 token URL 的 watchdog 误判 ([8633758](https://github.com/karoc/dsh-desktop/commit/86337588b7629f912767e57af043f952166d2897))
* **notifications:** 去掉 required inject（白屏单点）+ 真实 peer 地板（P1-4） ([#279](https://github.com/karoc/dsh-desktop/issues/279)) ([eb90ca9](https://github.com/karoc/dsh-desktop/commit/eb90ca944a882beefc263fff735be2df6d9cd9b2))
* **notifications:** 结束原因不可达 ⇒ 中性文案；托盘 ○ 语义；pendingInteraction 对象（P1-2/P1-3/P2-4） ([#281](https://github.com/karoc/dsh-desktop/issues/281)) ([4ad5abe](https://github.com/karoc/dsh-desktop/commit/4ad5abef62f3e7ce81e8cc389bfa1b657e0e716a))
* **notifications:** 适配 dsh 0.2.3 独立 uiSession.sessionStatus 服务 ([#343](https://github.com/karoc/dsh-desktop/issues/343)) ([c3ec8c5](https://github.com/karoc/dsh-desktop/commit/c3ec8c53f070a3452a44b2cf75700211ea6d5eef))
* **notify:** classify turn/end reason — errors toast 出错 not 完成, 3-min error-retry cooldown ([2819bdd](https://github.com/karoc/dsh-desktop/commit/2819bdddf78f4fac925a582d366e84624a94bae6))
* **notify:** dedupe double toast pops in client.js scan ([93ccbea](https://github.com/karoc/dsh-desktop/commit/93ccbea215d7cb48aae62bedaa9295936dd0b6f8))
* **nsis:** 卸载提示避开自动更新与静默模式（A-3 L0 收尾）+ harness 补两场景 ([11f0951](https://github.com/karoc/dsh-desktop/commit/11f09518c9165d5606374622a32b29d6c970a308))
* **nsis:** 旧版正在运行时不再删除其快捷方式（A-2a）+ 分支实测 harness ([2357f0e](https://github.com/karoc/dsh-desktop/commit/2357f0e8e8a37710502f9917959c07782c8d7431))
* **path:** 三处路径判定改为组件级比较 + 去 \\?\\ 前缀（A-2b） ([9b25a11](https://github.com/karoc/dsh-desktop/commit/9b25a117c0c193f2780f0bcaa62a80b00cd92bff))
* **plugin-console:** 桥端口改为惰性读取（原顶层常量导致窗口空白） ([f35e54c](https://github.com/karoc/dsh-desktop/commit/f35e54c5b3f1d1ab893891486c2b4dbe1d81483b))
* **preinstalled:** sync dsh-kanban 0.2.16 ([09ccfdc](https://github.com/karoc/dsh-desktop/commit/09ccfdce14af43a8d84d9587e37e9447412aef6c))
* **preinstalled:** sync dsh-kanban 0.2.17 ([eda9308](https://github.com/karoc/dsh-desktop/commit/eda9308da83febb25eab104aa05df709db2358ef))
* **preinstalled:** sync dsh-kanban 0.2.18 ([150f283](https://github.com/karoc/dsh-desktop/commit/150f28388ddbae7157b6b1d9d936c9f163643f33))
* **preinstalled:** 随包 dsh-kanban 0.2.14（修 dsh 0.2.x 看板路由 400 空体）+ 预装版本追平 ([#288](https://github.com/karoc/dsh-desktop/issues/288)) ([1497981](https://github.com/karoc/dsh-desktop/commit/1497981d923a1022640d4eb2ad3952624dfed323))
* **proxy:** provider displayName extraction is order-independent ([4a0239e](https://github.com/karoc/dsh-desktop/commit/4a0239eaead8c053521fabb06fd2ae72ec70c5f2))
* **proxy:** strip trailing commas from provider baseURL so proxying actually matches ([b59e5ec](https://github.com/karoc/dsh-desktop/commit/b59e5ecf910692dd6caa763373de6c45d3905dfc))
* **proxy:** 客户端在 CONNECT 握手窗口 RST 不再打死 manager（socket 层 error 隔离） ([#276](https://github.com/karoc/dsh-desktop/issues/276)) ([3933873](https://github.com/karoc/dsh-desktop/commit/3933873cf5c143ca7417363bd4b997b13dbf22a1))
* **release:** Cargo.lock 同步到 0.15.0 + 让 release-please 以后自动更新它 ([#89](https://github.com/karoc/dsh-desktop/issues/89)) ([537a530](https://github.com/karoc/dsh-desktop/commit/537a53054f35afdf24652907378362afbb286c1c))
* **release:** make chore commits visible in release PRs — plugin syncs were silently dropped ([6dfa8c6](https://github.com/karoc/dsh-desktop/commit/6dfa8c6ad6276ae7539e42b11cbd6bdae41618b9))
* **release:** release-please 17.x toml extra-file 改用 jsonpath 字段 ([#2](https://github.com/karoc/dsh-desktop/issues/2)) ([54f6976](https://github.com/karoc/dsh-desktop/commit/54f6976ca07014e8c189988baaa0f45f62d27315))
* **release:** 原始树门禁 + release PR 同 run 同步 Cargo.lock（0.29.4 W2） ([#350](https://github.com/karoc/dsh-desktop/issues/350)) ([61f9ecb](https://github.com/karoc/dsh-desktop/commit/61f9ecb4599c942a89172d553ac5fc5a4b694da2))
* **release:** 提交 Cargo.lock 修复 + 把 tag-only 同步步骤移到 npm test 之前 ([#104](https://github.com/karoc/dsh-desktop/issues/104)) ([f95415b](https://github.com/karoc/dsh-desktop/commit/f95415bee91cf30acdbe505d4932836c01ab5838))
* **release:** 清扫 draft 步骤改用 REST 列表（修 v0.9.0 的 release job 红灯） ([#31](https://github.com/karoc/dsh-desktop/issues/31)) ([682a94a](https://github.com/karoc/dsh-desktop/commit/682a94a20226d716474d54ea3420acdcb0e27393))
* **release:** 移除失效的 Cargo.lock extra-files 条目，并把锁文件同步写成发布必做步骤 ([#64](https://github.com/karoc/dsh-desktop/issues/64)) ([f2d0970](https://github.com/karoc/dsh-desktop/commit/f2d097065bbb4105f373a9b22d8fba92a4c671cb))
* **release:** 让 Cargo.lock 漂移真正断根（同步脚本 + tag-only CI 归一化） ([#106](https://github.com/karoc/dsh-desktop/issues/106)) ([f8fe77a](https://github.com/karoc/dsh-desktop/commit/f8fe77afa9428cbdf9b1d35d61de11ad8a94ddd0))
* **scripts:** verify-hang-dump -Action check 只看本次挂起日志（修既有假绿） ([#296](https://github.com/karoc/dsh-desktop/issues/296)) ([2a2112f](https://github.com/karoc/dsh-desktop/commit/2a2112f70384048c8b3358932eeb64af02e7559e))
* **scripts:** 修 fetch 代理盲点三处（release-body / fetch-node / audit 目录缺失）+ 清理过时文档 ([#52](https://github.com/karoc/dsh-desktop/issues/52)) ([fd52b5c](https://github.com/karoc/dsh-desktop/commit/fd52b5c110b75bd257ae993d5de1b1f8cf69c0b6))
* **shell-chrome:** 页面模态不让位菜单栏（按 role=dialog+aria-modal 语义判别） ([5a0439e](https://github.com/karoc/dsh-desktop/commit/5a0439e74006545ee6c362551a0129da8ac502b1))
* **shell-chrome:** 页面级模态遮罩不再收起菜单栏（只有真正压住菜单栏区域的浮层才让位） ([fe26d6d](https://github.com/karoc/dsh-desktop/commit/fe26d6d4ab0b290e51612b961cbe0b83e644e77d))
* **shell:** clippy 门禁——powershell_lines 非 Windows 分支 unused var + needless_borrow ([2b4871b](https://github.com/karoc/dsh-desktop/commit/2b4871b1be38c8af991547146bf3e5d88cb87c8a))
* **shell:** dump 保留按内嵌时间戳排序（pid 在前导致新 dump 被当最旧删掉） ([#298](https://github.com/karoc/dsh-desktop/issues/298)) ([2ae77ee](https://github.com/karoc/dsh-desktop/commit/2ae77eefb1de20d7d26e5657b559ffcdb8d6934a))
* **shell:** dump 前 CPU-aware 判忙闲（忙卡顿不抓 dump，真挂起仍 dump） ([#294](https://github.com/karoc/dsh-desktop/issues/294)) ([35090f5](https://github.com/karoc/dsh-desktop/commit/35090f541fd3393b36dd6f6b9c38465528af2cc0))
* **shell:** EOF 但进程仍存活时不占用上报槽位 + 实机验证脚本 + 单测补 node report 拷贝 ([c91aebb](https://github.com/karoc/dsh-desktop/commit/c91aebb6d116631106ff498105fc6ab0eb8ba9e3))
* **shell:** generate_context 显式类型标注 Context&lt;Wry&gt;（E0283） ([49e5174](https://github.com/karoc/dsh-desktop/commit/49e5174f249df0d133db1a0a10f29225ceda46b1))
* **shell:** hang dump 保留份数 3 -&gt; 2（单份实测 663MB，用户决定收紧） ([#291](https://github.com/karoc/dsh-desktop/issues/291)) ([0492bd7](https://github.com/karoc/dsh-desktop/commit/0492bd788821a06e27981483a2ce477157149a9e))
* **shell:** launcher 导航兜底——修复重开壳黑屏（WebView2 冷启动 navigate 竞态） ([f925df5](https://github.com/karoc/dsh-desktop/commit/f925df53355b59d8eb9bd86425c917ed2c08a23c))
* **shell:** Windows 本地页是 http://tauri.localhost，不是 tauri:// —— 回退导航仍不生效 ([b708348](https://github.com/karoc/dsh-desktop/commit/b708348695e20e4d8f0b3bbe49fc4bd3ce045ade))
* **shell:** 下拉菜单上限容得下全部条目（旧值 440px ⇒ 任何屏幕上都有滚动条） ([#167](https://github.com/karoc/dsh-desktop/issues/167)) ([60db9a5](https://github.com/karoc/dsh-desktop/commit/60db9a50a87759f6aed5656eed599407271fc60d))
* **shell:** 修 URL 索要线程的借用错误（E0716，临时 State drop） ([7c212dc](https://github.com/karoc/dsh-desktop/commit/7c212dc100858bfb44bd8cbe678b39f149c1cb28))
* **shell:** 修正旧版接管单测断言（白名单只认 dsh Desktop，dev 目录不被作为识别对象） ([da7a4db](https://github.com/karoc/dsh-desktop/commit/da7a4db5afbf253a4ae7a491f1333687ff901c24))
* **shell:** 全屏浮层自动让位——菜单栏收起只留 4px 悬停条，插件零改动 ([9f30c53](https://github.com/karoc/dsh-desktop/commit/9f30c53dab1fdc0238b77de07cd159d854aecaca))
* **shell:** 取证取 manager 已有的 report.*.json + 修 main 上 clippy doc 缩进门禁 ([7093008](https://github.com/karoc/dsh-desktop/commit/7093008a91382bbbfd6a95986793ba7b77f933fa))
* **shell:** 右键不再被抢去开浏览器（只处理中键与 _blank 左键）([#233](https://github.com/karoc/dsh-desktop/issues/233)) ([bd7663b](https://github.com/karoc/dsh-desktop/commit/bd7663b7c2f17a67c6df0c2c1803da377f9c8fae))
* **shell:** 启动闪命令窗口——powershell.exe/taskkill 补 CREATE_NO_WINDOW ([4925def](https://github.com/karoc/dsh-desktop/commit/4925defa8f3cc09661985a914e4930e07e1d9390))
* **shell:** 启动页前黑屏——孤儿清理移出 setup 主线程 + WMI 过滤下推 + 迁移备份条件收紧 ([599b5fa](https://github.com/karoc/dsh-desktop/commit/599b5fa85f72b7b36560f833ae14c6a453879d2f))
* **shell:** 处置 PR [#55](https://github.com/karoc/dsh-desktop/issues/55) 评审的 8 项发现 + release-please 的 Cargo.lock ([ee43f58](https://github.com/karoc/dsh-desktop/commit/ee43f5834211b3109d51768358332a679d41debd))
* **shell:** 处置 PR [#55](https://github.com/karoc/dsh-desktop/issues/55) 评审的 8 项发现 + release-please 的 Cargo.lock ([#58](https://github.com/karoc/dsh-desktop/issues/58)) ([2dd2e5c](https://github.com/karoc/dsh-desktop/commit/2dd2e5ccf593629f9feac1c8f8fd7e29965ad4ef))
* **shell:** 字号 12px + 无滚动条推挤 + 拖动回 app-region + 点击诊断 ([#10](https://github.com/karoc/dsh-desktop/issues/10)) ([aabd408](https://github.com/karoc/dsh-desktop/commit/aabd408c1e11578b6df7a3f123112bfc91061320))
* **shell:** 孤儿清理精确匹配加固——正则边界防误杀（runtime-backup 等） ([61dc24f](https://github.com/karoc/dsh-desktop/commit/61dc24f7267db904aa3324d64566e5b930d3d43c))
* **shell:** 导航兜底以 /alive（client-ready）为页面可用信号 ([c040cdb](https://github.com/karoc/dsh-desktop/commit/c040cdb3cc9c99e49c1ad2e16351233a5e313a86))
* **shell:** 导航兜底以 on_page_load 为准——修复 navigate 空转导致的首启黑屏 ([f6761b2](https://github.com/karoc/dsh-desktop/commit/f6761b2cb3f3aeeb6ea9b5961d533e2c8cc6a27e))
* **shell:** 导航兜底在有界次数后进入终态（F1） ([2033144](https://github.com/karoc/dsh-desktop/commit/203314481531e03ad9e9ea56fc12fe96f316649b))
* **shell:** 导航兜底改有界退避——任何启动失败不再变成 3s 无限重载（P2a） ([#44](https://github.com/karoc/dsh-desktop/issues/44)) ([b3bf81f](https://github.com/karoc/dsh-desktop/commit/b3bf81fc84adbf074101cb3a1c63a76539517ed1))
* **shell:** 导航守卫加退避去重，止住 live 端口不可达时的重载风暴 ([#169](https://github.com/karoc/dsh-desktop/issues/169)) ([3800f99](https://github.com/karoc/dsh-desktop/commit/3800f9988b50c5cf650d8158a4ca458d986b186c))
* **shell:** 插件管理只换入口——撤回自研窗口，改为就地触发原插件控制台 ([#14](https://github.com/karoc/dsh-desktop/issues/14)) ([1270875](https://github.com/karoc/dsh-desktop/commit/1270875e0197e3c4327fc000d8b1e7f110d010bc))
* **shell:** 故障回退导航不再落到 about:blank 黑屏（实机验证发现） ([784c4ac](https://github.com/karoc/dsh-desktop/commit/784c4acb44c3a7c5aafdf8ae27e1cb72180bb6bd))
* **shell:** 桥不可用（BRIDGE_PORT=0）时以原生托盘恢复导航兜底终态 ([361d195](https://github.com/karoc/dsh-desktop/commit/361d195367844a84d5e049753b27db39f001492f))
* **shell:** 点击交互改为 window capture 统一分发 + 窗口状态记忆 ([#8](https://github.com/karoc/dsh-desktop/issues/8)) ([d4b1553](https://github.com/karoc/dsh-desktop/commit/d4b1553e500af39cba0db0a77f0cb33b544c4253))
* **shell:** 白色主题（#FAFAFA 定为主题色）+ 页面推挤防遮挡 ([#9](https://github.com/karoc/dsh-desktop/issues/9)) ([c92f8ef](https://github.com/karoc/dsh-desktop/commit/c92f8ef132922b528fcac953a2590e8fcc3d4c8c))
* **shell:** 移除 URL 索要线程内重复的 Write import（clippy unused） ([789c874](https://github.com/karoc/dsh-desktop/commit/789c87445fc0cee6b9807e1cd68730b6dff0109f))
* **shell:** 菜单重构 + 真实 logo + app-region 拖动 + 显式浅色文字 ([#7](https://github.com/karoc/dsh-desktop/issues/7)) ([e6c394c](https://github.com/karoc/dsh-desktop/commit/e6c394c433bd74e3833f51d9f1df767766f67c90))
* **shell:** 远程页强制走桥（修复 capability 拒 invoke 致点击全无反应） ([#11](https://github.com/karoc/dsh-desktop/issues/11)) ([5e18d6e](https://github.com/karoc/dsh-desktop/commit/5e18d6e64d020b458c31ab7eb717ee67aea49edc))
* **shell:** 鉴权误报提示不再承诺「可直接重试本轮」（AUTH 态 dsh 无重试控件） ([#253](https://github.com/karoc/dsh-desktop/issues/253)) ([2921e1b](https://github.com/karoc/dsh-desktop/commit/2921e1bcca86f173bbd5c45fb436efc56ba2a201))
* **shell:** 首启 URL 索要——根治重开壳黑屏（URL 事件丢失链） ([266aa0c](https://github.com/karoc/dsh-desktop/commit/266aa0c699c7f034efc0d2125b33e692fdcc3ade))
* **sla-report:** 壳地板真源统一到 origin/main（抽出 scripts/lib/floor-source.mjs） ([#273](https://github.com/karoc/dsh-desktop/issues/273)) ([67780b9](https://github.com/karoc/dsh-desktop/commit/67780b9aeb8f5db499e70b3b38482a0dccd5bdfe))
* **sla:** 检测延迟改用与 dsh-watc ([#224](https://github.com/karoc/dsh-desktop/issues/224)) ([2e5754f](https://github.com/karoc/dsh-desktop/commit/2e5754fcd5dda17293f72b02c3721ae2ff9ab76f))
* **test:** normalize CRLF in bridge-hook mutation fixtures ([3acab05](https://github.com/karoc/dsh-desktop/commit/3acab055d452085cb8f169b02d22538de6141051))
* **test:** Windows 路径语义测试加 cfg(windows)——修 main 上 check job 红灯 ([519cc01](https://github.com/karoc/dsh-desktop/commit/519cc01b9d8305b5eaa47e0dd176b5b9109e0b20))
* **test:** 门禁可信度对照在脏树上改为**显式跳过**（原来判失败 ⇒ 开发时 npm test 必然红） ([#140](https://github.com/karoc/dsh-desktop/issues/140)) ([363e6d6](https://github.com/karoc/dsh-desktop/commit/363e6d639cab0f55affd3a5d01d12851be73d211))
* **tooling:** patch 目标门禁口径统一（runtime 模式走 --dump-config）+ 0.2.0-rc.1 回归记录 ([#60](https://github.com/karoc/dsh-desktop/issues/60)) ([2b32469](https://github.com/karoc/dsh-desktop/commit/2b32469d9ca3218a8a514d17a2180c944ca2eb38))
* **ui:** 去红闪/更新与关于可见反馈/菜单对齐/下拉去图标/两窗口统一居中 ([#17](https://github.com/karoc/dsh-desktop/issues/17)) ([d0c2de8](https://github.com/karoc/dsh-desktop/commit/d0c2de815b595c356580b3d8eccece43307541e5))
* **ui:** 检查更新/关于改壳内弹窗；插件管理撤回自研窗口（原控制台就地触发）；下拉对齐+现代化；设置窗口居中修复 ([#18](https://github.com/karoc/dsh-desktop/issues/18)) ([7e9a5b8](https://github.com/karoc/dsh-desktop/commit/7e9a5b8228d72762c1bd1a0b44f372614df9587b))
* **ui:** 检查更新弹窗标明检查对象为 dsh；下拉品牌头去掉版本号 ([#20](https://github.com/karoc/dsh-desktop/issues/20)) ([ab36d79](https://github.com/karoc/dsh-desktop/commit/ab36d7947a3813de946506f24633cc666d6e1b73))
* **update:** only suggest an update when latest is strictly newer than current — 0.3.7 ([179ba1b](https://github.com/karoc/dsh-desktop/commit/179ba1bfecd8e8719a4306d055d5cc25a7ab8911))
* **verify:** PowerShell 5.1 CimInstance 标量没有 .Count —— 调用点统一 @() 包裹 ([aa16daa](https://github.com/karoc/dsh-desktop/commit/aa16daa0b5e18ee9f0e5416d34f29f499c9a59af))
* **verify:** summary.json/orphans.txt 显式按 UTF-8 读（PS 5.1 -Raw 按 ANSI 解码会破坏中文） ([8df5933](https://github.com/karoc/dsh-desktop/commit/8df5933fe4e5747b78c4c0e894066b211bb0e85f))
* **verify:** verify-hang-dump.ps1 保持纯 ASCII（em dash 用 [regex]::Unescape 构造） ([9022251](https://github.com/karoc/dsh-desktop/commit/90222512a01878e20f2b2155da0e6f04b6839f9e))
* **watch:** 地板真源改为 origin/main（修复已关闭跟踪单被反复更新） ([#267](https://github.com/karoc/dsh-desktop/issues/267)) ([a28c64d](https://github.com/karoc/dsh-desktop/commit/a28c64de8f68df142b7864dddd6654afc498ba59))
* **webview-debug:** open secondary windows under CDP ([7e5cff6](https://github.com/karoc/dsh-desktop/commit/7e5cff620fb152a52fde17bd39d6b10c02ce5839))
* **webview:** implement the stale-port navigation guard with runtime-safe APIs ([f2f1468](https://github.com/karoc/dsh-desktop/commit/f2f1468787e2dafff1f0cfc37ef0d130b850d3e5))


### Performance Improvements

* **shell:** 鉴权探针改为自调度 + 退避（永不停止的整页扫描） ([#132](https://github.com/karoc/dsh-desktop/issues/132)) ([08a5cb6](https://github.com/karoc/dsh-desktop/commit/08a5cb6dbddcdb9f9f3a5b19eeea070b24d07f77))


### Reverts

* **shell:** 撤回被我误直推到 main 的评审修复批次，改走 PR ([#57](https://github.com/karoc/dsh-desktop/issues/57)) ([d7aae66](https://github.com/karoc/dsh-desktop/commit/d7aae662e1ce719f3684e5fc33c39f242ecc21dc))


### Chores

* **bridge:** drop /settings/open-proxy endpoint (console entry removed) ([1926c61](https://github.com/karoc/dsh-desktop/commit/1926c614ff5c56c645ac0276af6fbb96cbcd6035))
* **console:** remove the 代理设置 action button (settings live in the shell window + tray) ([92bbfa4](https://github.com/karoc/dsh-desktop/commit/92bbfa4fe30167d06315d72c2820312c3f1f7401))
* **dev:** compile-time webview-debug CDP port + release rejection gate ([3ef3808](https://github.com/karoc/dsh-desktop/commit/3ef38082e53bb0052e05326d8728305eb97143f2))
* **dsh:** patch 契约夹具按 0.2.1-alpha.2 实测重新采集（185 个 id）+ dev 验证结论入卡 ([#143](https://github.com/karoc/dsh-desktop/issues/143)) ([9a73f93](https://github.com/karoc/dsh-desktop/commit/9a73f93da77ca4925e8b499e7521b3f895917b98))
* **dsh:** patch 契约夹具按 0.2.1-alpha.3 实机重采（188 个 id）+ 适配记录落卡 ([#156](https://github.com/karoc/dsh-desktop/issues/156)) ([1a24148](https://github.com/karoc/dsh-desktop/commit/1a2414825fb5b97229788b782b7fe54ee8159a36))
* **main:** release 0.10.0 ([#38](https://github.com/karoc/dsh-desktop/issues/38)) ([2e7fe7b](https://github.com/karoc/dsh-desktop/commit/2e7fe7b05783e915405e8951a60860b1bee248fb))
* **main:** release 0.10.1 ([#40](https://github.com/karoc/dsh-desktop/issues/40)) ([7ab2e0d](https://github.com/karoc/dsh-desktop/commit/7ab2e0de30d0f8c7574c5bb26d199722e9076eb1))
* **main:** release 0.11.0 ([#48](https://github.com/karoc/dsh-desktop/issues/48)) ([cfecfb6](https://github.com/karoc/dsh-desktop/commit/cfecfb6e4378ed95b9a3407fc90292bf89c4750f))
* **main:** release 0.12.0 ([#54](https://github.com/karoc/dsh-desktop/issues/54)) ([46c5545](https://github.com/karoc/dsh-desktop/commit/46c55450f43361252fc12a5daca5ffa2740a948f))
* **main:** release 0.13.0 ([#56](https://github.com/karoc/dsh-desktop/issues/56)) ([b8f75ae](https://github.com/karoc/dsh-desktop/commit/b8f75ae4f9ac320acbcff58410dfc93be3de9d9f))
* **main:** release 0.14.0 ([#65](https://github.com/karoc/dsh-desktop/issues/65)) ([7fed46b](https://github.com/karoc/dsh-desktop/commit/7fed46b0eba6af56a2ec9193d14a057680f36084))
* **main:** release 0.15.0 ([#84](https://github.com/karoc/dsh-desktop/issues/84)) ([afab850](https://github.com/karoc/dsh-desktop/commit/afab8502bde97ccdfaa487efab21252cc2256863))
* **main:** release 0.16.0 ([#90](https://github.com/karoc/dsh-desktop/issues/90)) ([c176763](https://github.com/karoc/dsh-desktop/commit/c1767632035b64f6f77a0247079153ca32cb3375))
* **main:** release 0.17.0 ([#105](https://github.com/karoc/dsh-desktop/issues/105)) ([587a287](https://github.com/karoc/dsh-desktop/commit/587a287d9bd3021169792fa1ae57fa5113080626))
* **main:** release 0.18.0 ([#147](https://github.com/karoc/dsh-desktop/issues/147)) ([a1b27f0](https://github.com/karoc/dsh-desktop/commit/a1b27f0decbbbeb537d7d55b489edfd3d9e3f485))
* **main:** release 0.18.1 ([#160](https://github.com/karoc/dsh-desktop/issues/160)) ([cb3b8e7](https://github.com/karoc/dsh-desktop/commit/cb3b8e7c2c7a093b04c8bdaaec29b5860da8e20d))
* **main:** release 0.18.2 ([#168](https://github.com/karoc/dsh-desktop/issues/168)) ([f637317](https://github.com/karoc/dsh-desktop/commit/f637317b62ae4f0127f277e2c950ae29bcbabf48))
* **main:** release 0.18.3 ([#170](https://github.com/karoc/dsh-desktop/issues/170)) ([958fe16](https://github.com/karoc/dsh-desktop/commit/958fe16f20f6e1232ddd5e82f01901e1c29e079b))
* **main:** release 0.18.4 ([#172](https://github.com/karoc/dsh-desktop/issues/172)) ([0a98b34](https://github.com/karoc/dsh-desktop/commit/0a98b3404a392712729558e752764bd1a4babbff))
* **main:** release 0.19.0 ([#176](https://github.com/karoc/dsh-desktop/issues/176)) ([05d2b1d](https://github.com/karoc/dsh-desktop/commit/05d2b1d16a8231ae254028809e37e6a68985a89c))
* **main:** release 0.20.0 ([#178](https://github.com/karoc/dsh-desktop/issues/178)) ([942f505](https://github.com/karoc/dsh-desktop/commit/942f505d2c1406c2874029ec677437042cc20f69))
* **main:** release 0.21.0 ([#189](https://github.com/karoc/dsh-desktop/issues/189)) ([fc79241](https://github.com/karoc/dsh-desktop/commit/fc79241f392cb92d9df3eac5d0d893e3cf996e45))
* **main:** release 0.21.1 ([#234](https://github.com/karoc/dsh-desktop/issues/234)) ([bbd157e](https://github.com/karoc/dsh-desktop/commit/bbd157e2df1998dad773c19e4436fa55b71fd128))
* **main:** release 0.22.0 ([#242](https://github.com/karoc/dsh-desktop/issues/242)) ([33abc69](https://github.com/karoc/dsh-desktop/commit/33abc699cf4b3818e5e0044dc75a25dc5cc2afa4))
* **main:** release 0.23.0 ([#244](https://github.com/karoc/dsh-desktop/issues/244)) ([57bbe81](https://github.com/karoc/dsh-desktop/commit/57bbe811f5e2b3bafabb8b430063ce09cb916a19))
* **main:** release 0.23.1 ([#248](https://github.com/karoc/dsh-desktop/issues/248)) ([da2a43a](https://github.com/karoc/dsh-desktop/commit/da2a43a2f2f2c8496be2adc773c3399df91c1fbb))
* **main:** release 0.24.0 ([#250](https://github.com/karoc/dsh-desktop/issues/250)) ([63e751d](https://github.com/karoc/dsh-desktop/commit/63e751d44cbb18fd798cf5c983dbe2aba45872d5))
* **main:** release 0.24.1 ([#254](https://github.com/karoc/dsh-desktop/issues/254)) ([8bada5b](https://github.com/karoc/dsh-desktop/commit/8bada5b63567f32a82aff7755e200b3413098aa1))
* **main:** release 0.24.2 ([#261](https://github.com/karoc/dsh-desktop/issues/261)) ([45c4b95](https://github.com/karoc/dsh-desktop/commit/45c4b95ee4d26a8e695dfae73a8801e83350cc74))
* **main:** release 0.24.3 ([#268](https://github.com/karoc/dsh-desktop/issues/268)) ([db3e16b](https://github.com/karoc/dsh-desktop/commit/db3e16b3a34998faa8364d8c31407fe03bfc2d00))
* **main:** release 0.24.4 ([#274](https://github.com/karoc/dsh-desktop/issues/274)) ([9e4b638](https://github.com/karoc/dsh-desktop/commit/9e4b638028572e4d0354feb404c01a347ba1a924))
* **main:** release 0.24.5 ([#277](https://github.com/karoc/dsh-desktop/issues/277)) ([a21c1e3](https://github.com/karoc/dsh-desktop/commit/a21c1e3693a64a47e6c4f89ac2bcbb87b544318f))
* **main:** release 0.25.0 ([#278](https://github.com/karoc/dsh-desktop/issues/278)) ([74c8769](https://github.com/karoc/dsh-desktop/commit/74c876924143588e3b60641881ca8805d5592b89))
* **main:** release 0.25.1 ([#280](https://github.com/karoc/dsh-desktop/issues/280)) ([af0ea4b](https://github.com/karoc/dsh-desktop/commit/af0ea4b0b2d5b60deaa4aa678aa8b4633f3e0cb2))
* **main:** release 0.25.2 ([#283](https://github.com/karoc/dsh-desktop/issues/283)) ([6512d2f](https://github.com/karoc/dsh-desktop/commit/6512d2fd81adc46be0e3c80747794f1ce2b7df42))
* **main:** release 0.26.0 ([#285](https://github.com/karoc/dsh-desktop/issues/285)) ([4e03228](https://github.com/karoc/dsh-desktop/commit/4e03228cb04b6d7ffde31b734bbea577bf52f6fc))
* **main:** release 0.26.1 ([#287](https://github.com/karoc/dsh-desktop/issues/287)) ([0ee9bec](https://github.com/karoc/dsh-desktop/commit/0ee9bec4dda9d11697c9d92a5fce2403e38d5855))
* **main:** release 0.26.2 ([#289](https://github.com/karoc/dsh-desktop/issues/289)) ([22b0377](https://github.com/karoc/dsh-desktop/commit/22b03775aa98f74f4de7d07f09863b51031721c5))
* **main:** release 0.26.3 ([#293](https://github.com/karoc/dsh-desktop/issues/293)) ([f5878eb](https://github.com/karoc/dsh-desktop/commit/f5878eb0ba0cd9b96383f7551503d998405ce464))
* **main:** release 0.26.4 ([#295](https://github.com/karoc/dsh-desktop/issues/295)) ([a7bb394](https://github.com/karoc/dsh-desktop/commit/a7bb3944987bf08ddfeb5cb88ed51106a47cd260))
* **main:** release 0.26.5 ([#297](https://github.com/karoc/dsh-desktop/issues/297)) ([c8a3c90](https://github.com/karoc/dsh-desktop/commit/c8a3c9048abd12f2b2443c74492bdd68349f24e5))
* **main:** release 0.26.6 ([#299](https://github.com/karoc/dsh-desktop/issues/299)) ([a7f670a](https://github.com/karoc/dsh-desktop/commit/a7f670af4fcbb9bbba5091b7263149017bb53f7e))
* **main:** release 0.27.0 ([#302](https://github.com/karoc/dsh-desktop/issues/302)) ([5b0b336](https://github.com/karoc/dsh-desktop/commit/5b0b336151ae2608b565fc603384427704df54ff))
* **main:** release 0.27.1 ([#311](https://github.com/karoc/dsh-desktop/issues/311)) ([9fe4930](https://github.com/karoc/dsh-desktop/commit/9fe4930bda944d0e207fbaee7d77f6996f1c6648))
* **main:** release 0.28.0 ([#313](https://github.com/karoc/dsh-desktop/issues/313)) ([b90ba8b](https://github.com/karoc/dsh-desktop/commit/b90ba8be5ad9e9f75dc890af1561d6623b5a1599))
* **main:** release 0.28.1 ([#316](https://github.com/karoc/dsh-desktop/issues/316)) ([f9d37e6](https://github.com/karoc/dsh-desktop/commit/f9d37e6cbbfa89fd209d35b9abf2142a11590226))
* **main:** release 0.28.2 ([#319](https://github.com/karoc/dsh-desktop/issues/319)) ([8db0596](https://github.com/karoc/dsh-desktop/commit/8db059621515ff43369354348ec97dde5cc12548))
* **main:** release 0.28.3 ([#321](https://github.com/karoc/dsh-desktop/issues/321)) ([7c9c4f3](https://github.com/karoc/dsh-desktop/commit/7c9c4f3d4011078bf4017cf4a9ea7ebaf47ec278))
* **main:** release 0.29.0 ([#323](https://github.com/karoc/dsh-desktop/issues/323)) ([e58556a](https://github.com/karoc/dsh-desktop/commit/e58556a59c81c9cc650914c768df7f84ef0fcc02))
* **main:** release 0.29.1 ([#335](https://github.com/karoc/dsh-desktop/issues/335)) ([dfa1900](https://github.com/karoc/dsh-desktop/commit/dfa1900202961a253e5dbfdf44bc3ee719e6e3c6))
* **main:** release 0.29.2 ([#344](https://github.com/karoc/dsh-desktop/issues/344)) ([f4c018c](https://github.com/karoc/dsh-desktop/commit/f4c018c0728d0cf35539a983e0d9d1677b9699ca))
* **main:** release 0.29.3 ([#346](https://github.com/karoc/dsh-desktop/issues/346)) ([0981a8c](https://github.com/karoc/dsh-desktop/commit/0981a8cd94afbfaeb63b4f5ac869b68d3977dcb6))
* **main:** release 0.29.4 ([#352](https://github.com/karoc/dsh-desktop/issues/352)) ([cc86d46](https://github.com/karoc/dsh-desktop/commit/cc86d463519933e58141755b187a8db9db5e983c))
* **main:** release 0.29.5 ([#353](https://github.com/karoc/dsh-desktop/issues/353)) ([2b012cc](https://github.com/karoc/dsh-desktop/commit/2b012ccda1b649cce15f23d1f7b136b2199f74cc))
* **main:** release 0.29.6 ([53475aa](https://github.com/karoc/dsh-desktop/commit/53475aae1dd58c081611e52fe90e1cd1989f6ccd))
* **main:** release 0.29.7 ([#361](https://github.com/karoc/dsh-desktop/issues/361)) ([2bcbccb](https://github.com/karoc/dsh-desktop/commit/2bcbccb9dae3e09a758d78fe9c4d138942096b65))
* **main:** release 0.29.8 ([#363](https://github.com/karoc/dsh-desktop/issues/363)) ([043d552](https://github.com/karoc/dsh-desktop/commit/043d5529e544b7b50317d18f519e0dec92ca1945))
* **main:** release 0.29.9 ([51e9d09](https://github.com/karoc/dsh-desktop/commit/51e9d09ffc413d21d567180419ea908068a4486e))
* **main:** release 0.30.0 ([a3c3bb5](https://github.com/karoc/dsh-desktop/commit/a3c3bb5e952de8b9d50631d2d6ec5fe9b0f988b5))
* **main:** release 0.30.1 ([#372](https://github.com/karoc/dsh-desktop/issues/372)) ([aff1889](https://github.com/karoc/dsh-desktop/commit/aff1889c3bfa5d58bc730f9e54ff0d7f931cbd8d))
* **main:** release 0.30.2 ([38f0b2f](https://github.com/karoc/dsh-desktop/commit/38f0b2f2f83af9d8158917a8589937f86da0dfff))
* **main:** release 0.31.0 ([27d9924](https://github.com/karoc/dsh-desktop/commit/27d9924757517a68ea25ef33508e6e3bf4a70d27))
* **main:** release 0.32.0 ([4722e6f](https://github.com/karoc/dsh-desktop/commit/4722e6f9606c894f5026e5f65039968360a00def))
* **main:** release 0.32.1 ([98c41b1](https://github.com/karoc/dsh-desktop/commit/98c41b1281e7c70f1f521981915e07c36da61bf3))
* **main:** release 0.4.0 ([fd24c33](https://github.com/karoc/dsh-desktop/commit/fd24c3335f13967048125de305d209e81b70d205))
* **main:** release 0.5.0 ([f5b6344](https://github.com/karoc/dsh-desktop/commit/f5b63442c92c8edbbb0c8edbf91df8ce88056f01))
* **main:** release 0.6.0 ([842ac4e](https://github.com/karoc/dsh-desktop/commit/842ac4e8c0c7ee8fdc3cc386d7ac17b05f0af991))
* **main:** release 0.6.1 ([d944128](https://github.com/karoc/dsh-desktop/commit/d944128ccce7dca291285b38fddc0103bbe78641))
* **main:** release 0.6.2 ([462d190](https://github.com/karoc/dsh-desktop/commit/462d1909867a8b7d69cd6ad385bec06c101612da))
* **main:** release 0.6.3 ([5072373](https://github.com/karoc/dsh-desktop/commit/50723735574e966404524ceb329932903a38b71a))
* **main:** release 0.7.0 ([77b277a](https://github.com/karoc/dsh-desktop/commit/77b277a70e765226b3d3a8d7af3012b405f7e185))
* **main:** release 0.8.0 ([f5e1ec6](https://github.com/karoc/dsh-desktop/commit/f5e1ec68a9390f682eaa4e23fa87fc5c4de7caa1))
* **main:** release 0.9.0 ([#30](https://github.com/karoc/dsh-desktop/issues/30)) ([131ef96](https://github.com/karoc/dsh-desktop/commit/131ef96a7df576fee0677e9daadc3d32087db16a))
* **main:** release 0.9.1 ([#32](https://github.com/karoc/dsh-desktop/issues/32)) ([6ab9f58](https://github.com/karoc/dsh-desktop/commit/6ab9f58ea0b229a4ecf2616129017b6d53a12b62))
* **plugins:** sync preinstalled bundles to latest — kanban 0.2.5, model-reasoning 0.2.4, turn-navigator 0.4.3 ([6162591](https://github.com/karoc/dsh-desktop/commit/6162591bed1e027632cc0198814efc2d3b7515f0))
* **plugins:** sync preinstalled bundles to latest — kanban 0.2.8, smoothly-opencode-session 0.2.0 ([c7156ce](https://github.com/karoc/dsh-desktop/commit/c7156cefae16cda134ebd024786d6df58edc2072))
* **plugins:** sync preinstalled bundles to latest — model-reasoning 0.2.1, kanban 0.2.1 (+ kanban skill assets) ([b3b1d4e](https://github.com/karoc/dsh-desktop/commit/b3b1d4ed0c8b931df413f6e600f6ffbce801bc99))
* **plugins:** sync preinstalled dsh-kanban bundle to repo HEAD 0.1.2 ([529cde0](https://github.com/karoc/dsh-desktop/commit/529cde08460c0fbfc3ff006288ef83b758182e69))
* **plugins:** sync preinstalled dsh-model-reasoning bundle to 0.1.4 ([703913e](https://github.com/karoc/dsh-desktop/commit/703913e4b6239b3db537fb49b3d8f52bc8b60dac))
* **plugins:** 预装 dsh-turn-navigator 同步到 0.4.4 + 修审计脚本在代理网络上的假通过 ([#51](https://github.com/karoc/dsh-desktop/issues/51)) ([f775821](https://github.com/karoc/dsh-desktop/commit/f7758218c2e08f29725aab35ecce5260c4b3ba2c))
* **plugins:** 预装 dsh-turn-navigator 同步到 0.4.8（回复预览 + a11y 一致性） ([#70](https://github.com/karoc/dsh-desktop/issues/70)) ([80accd4](https://github.com/karoc/dsh-desktop/commit/80accd4f81537c30ef8f4dd607192860c8233896))
* **process:** 加 pre-commit 钩子禁止在 main 上提交（第二次误直推后的机制修复） ([#74](https://github.com/karoc/dsh-desktop/issues/74)) ([33cd277](https://github.com/karoc/dsh-desktop/commit/33cd277500ac18e83408e370c1543f90f39d9377))
* **release:** bump to 0.3.10 — notification error-classification fix ([d87480e](https://github.com/karoc/dsh-desktop/commit/d87480e095f424f4bbdd945b32e53cdeace71d34))
* **release:** bump to 0.3.8 — notification double-toast fix ([bf994a7](https://github.com/karoc/dsh-desktop/commit/bf994a79e0126530d11a6e187b1f28005dddb242))
* **release:** bump to 0.3.9 — preinstalled plugins to latest ([015a165](https://github.com/karoc/dsh-desktop/commit/015a165240f833dd0e43af8550257db6613098cd))
* **release:** bump version to 0.3.0 ([8459472](https://github.com/karoc/dsh-desktop/commit/84594721f3fefb27e4d6af056e571b8d8acdd388))
* **security:** remove internal records and local paths from public tree ([e6dc10f](https://github.com/karoc/dsh-desktop/commit/e6dc10fe475aaeb3784f46c1e5b4434146a22bc3))
* **skill:** distill preinstalled-plugin-sync workflow into a reusable skill + audit script ([d04b05c](https://github.com/karoc/dsh-desktop/commit/d04b05c3181281d39ce1af320cead6888a8e7285))
* 退役两个不可运行的旧版钩子验证脚本（场景已迁进 Rust 单测） ([#114](https://github.com/karoc/dsh-desktop/issues/114)) ([9f9c40e](https://github.com/karoc/dsh-desktop/commit/9f9c40ecf7ed901bd4f1088e4b0bbb4132d5358b))

## [0.32.1](https://github.com/karoc/dsh-desktop/compare/v0.32.0...v0.32.1) (2026-12-06)


### Bug Fixes

* **webview-debug:** open secondary windows under CDP ([aeb1ae3](https://github.com/karoc/dsh-desktop/commit/aeb1ae3d0162299872d431de6e2a597b69cbf79a))

## [0.32.0](https://github.com/karoc/dsh-desktop/compare/v0.31.0...v0.32.0) (2026-12-06)


### Features

* **privacy:** in-app support diagnostics + historical token migration ([7c08598](https://github.com/karoc/dsh-desktop/commit/7c085984c690eb3a4b5377cf24dbb78627018da6))

## [0.31.0](https://github.com/karoc/dsh-desktop/compare/v0.30.2...v0.31.0) (2026-12-06)


### Features

* **privacy:** guard analytics, redact tokens, add consent diagnostics ([1ab41a8](https://github.com/karoc/dsh-desktop/commit/1ab41a8bf7e18915bb9e2b1192ab02ef6ae09840))

## [0.30.2](https://github.com/karoc/dsh-desktop/compare/v0.30.1...v0.30.2) (2026-12-05)


### Bug Fixes

* **test:** normalize CRLF in bridge-hook mutation fixtures ([9f0f04a](https://github.com/karoc/dsh-desktop/commit/9f0f04aebcf5e17eb082fd85db7b904828ebe777))

## [0.30.1](https://github.com/karoc/dsh-desktop/compare/v0.30.0...v0.30.1) (2026-12-05)


### Bug Fixes

* **dsh:** 适配上游 dsh 0.2.3-alpha.4（autopilot） ([#371](https://github.com/karoc/dsh-desktop/issues/371)) ([80ff3ea](https://github.com/karoc/dsh-desktop/commit/80ff3ea8fab9c3dcb64b2327686151b84b1b6bd7))

## [0.30.0](https://github.com/karoc/dsh-desktop/compare/v0.29.9...v0.30.0) (2026-12-05)


### Features

* **shell:** R3 dev-only 桥不可用测试钩子 + release 产物门禁 ([b0feaaa](https://github.com/karoc/dsh-desktop/commit/b0feaaaec0822f5de2f66416d45cf03fbb7930b5))

## [0.29.9](https://github.com/karoc/dsh-desktop/compare/v0.29.8...v0.29.9) (2026-12-05)


### Bug Fixes

* **preinstalled:** sync dsh-kanban 0.2.18 ([745e537](https://github.com/karoc/dsh-desktop/commit/745e537f49605fe1569f36fd2bb60402a20cae2d))

## [0.29.8](https://github.com/karoc/dsh-desktop/compare/v0.29.7...v0.29.8) (2026-12-04)


### Bug Fixes

* **shell:** 桥不可用（BRIDGE_PORT=0）时以原生托盘恢复导航兜底终态 ([2e1ea5b](https://github.com/karoc/dsh-desktop/commit/2e1ea5bf7c96fddfc7738d71cb4c1370120a4c7a))

## [0.29.7](https://github.com/karoc/dsh-desktop/compare/v0.29.6...v0.29.7) (2026-12-04)


### Bug Fixes

* **shell:** 导航兜底在有界次数后进入终态（F1） ([221793d](https://github.com/karoc/dsh-desktop/commit/221793d4273b1b2ccf2acdd934d86a5d90fdb81a))

## [0.29.6](https://github.com/karoc/dsh-desktop/compare/v0.29.5...v0.29.6) (2026-12-03)


### Bug Fixes

* **preinstalled:** sync dsh-kanban 0.2.17 ([ee108c3](https://github.com/karoc/dsh-desktop/commit/ee108c3cbc9b923df0edd08703f8702c2dafb1a3))

## [0.29.5](https://github.com/karoc/dsh-desktop/compare/v0.29.4...v0.29.5) (2026-12-02)


### Chores

* **dev:** compile-time webview-debug CDP port + release rejection gate ([1013a27](https://github.com/karoc/dsh-desktop/commit/1013a2739752b476b8c2733d7e5058d63ba76e3d))

## [0.29.4](https://github.com/karoc/dsh-desktop/compare/v0.29.3...v0.29.4) (2026-12-02)


### Bug Fixes

* **release:** 原始树门禁 + release PR 同 run 同步 Cargo.lock（0.29.4 W2） ([#350](https://github.com/karoc/dsh-desktop/issues/350)) ([a0d7342](https://github.com/karoc/dsh-desktop/commit/a0d7342a15dbcd92ef436dc3210a1d48edfad473))

## [0.29.3](https://github.com/karoc/dsh-desktop/compare/v0.29.2...v0.29.3) (2026-12-02)


### Bug Fixes

* **preinstalled:** sync dsh-kanban 0.2.16 ([2ec3399](https://github.com/karoc/dsh-desktop/commit/2ec3399328c9dce161aecbf255e6eb76b1db9a12))

## [0.29.2](https://github.com/karoc/dsh-desktop/compare/v0.29.1...v0.29.2) (2026-12-02)


### Bug Fixes

* **notifications:** 适配 dsh 0.2.3 独立 uiSession.sessionStatus 服务 ([#343](https://github.com/karoc/dsh-desktop/issues/343)) ([f3e1957](https://github.com/karoc/dsh-desktop/commit/f3e1957021cf78d2fd97179c797665d8b1004e31))

## [0.29.1](https://github.com/karoc/dsh-desktop/compare/v0.29.0...v0.29.1) (2026-12-01)


### Bug Fixes

* **dsh:** 适配上游 dsh 0.2.3-alpha.3（autopilot） ([#334](https://github.com/karoc/dsh-desktop/issues/334)) ([4ae8076](https://github.com/karoc/dsh-desktop/commit/4ae80765f856eb00819e79be361f7d6b926a8efc))

## [0.29.0](https://github.com/karoc/dsh-desktop/compare/v0.28.3...v0.29.0) (2026-11-30)


### Features

* **plugins:** 在官方插件页显示壳预装插件（plugins.item 卡片） ([#322](https://github.com/karoc/dsh-desktop/issues/322)) ([8396054](https://github.com/karoc/dsh-desktop/commit/83960540526afa69f47739cdf3461a28555a69ca))

## [0.28.3](https://github.com/karoc/dsh-desktop/compare/v0.28.2...v0.28.3) (2026-11-29)


### Bug Fixes

* **dsh:** 同步预装插件 kanban 0.2.15 / model-reasoning 0.3.1 ([#320](https://github.com/karoc/dsh-desktop/issues/320)) ([a113282](https://github.com/karoc/dsh-desktop/commit/a113282bc15c930b7929557b1c097982a085b0da))

## [0.28.2](https://github.com/karoc/dsh-desktop/compare/v0.28.1...v0.28.2) (2026-11-28)


### Bug Fixes

* **manager:** 安装失败按类型重试，报错带出 pnpm 真实输出 ([#317](https://github.com/karoc/dsh-desktop/issues/317)) ([4e8484a](https://github.com/karoc/dsh-desktop/commit/4e8484a0d1c02806d77cc8987f1eb28b9cc75910))

## [0.28.1](https://github.com/karoc/dsh-desktop/compare/v0.28.0...v0.28.1) (2026-11-28)


### Bug Fixes

* **automation:** 探针 seam 锚点改为插件页真实注册点（plugins.bundle.config） ([#314](https://github.com/karoc/dsh-desktop/issues/314)) ([20a6cac](https://github.com/karoc/dsh-desktop/commit/20a6cacb9b95077b514862429d0366441791b01a))

## [0.28.0](https://github.com/karoc/dsh-desktop/compare/v0.27.1...v0.28.0) (2026-11-28)


### Features

* **automation:** 自动适配的 AI 值班——脚本修不了时把现场交给 agent ([#312](https://github.com/karoc/dsh-desktop/issues/312)) ([5048d6e](https://github.com/karoc/dsh-desktop/commit/5048d6e8f98f28ec95a352e2aea105cf01e16a5b))

## [0.27.1](https://github.com/karoc/dsh-desktop/compare/v0.27.0...v0.27.1) (2026-11-28)


### Bug Fixes

* **ci:** Windows 构建解压 Node 改用 bsdtar（PS 7.5 的 Expand-Archive -Force 三参重载不存在） ([#310](https://github.com/karoc/dsh-desktop/issues/310)) ([c64d842](https://github.com/karoc/dsh-desktop/commit/c64d8429899dc4675b4e1f1935ac3e1ddf158559))

## [0.27.0](https://github.com/karoc/dsh-desktop/compare/v0.26.6...v0.27.0) (2026-11-28)


### Features

* **release:** 安装包名与 Release 正文都标出「随包 dsh 地板 + 代际」 ([#304](https://github.com/karoc/dsh-desktop/issues/304)) ([c04869b](https://github.com/karoc/dsh-desktop/commit/c04869bfbc38f6aea9316690e0055a85475214e1))


### Bug Fixes

* **automation:** 「已发布」只认 Release 正文里的 npm latest（next 记录不算证据） ([#301](https://github.com/karoc/dsh-desktop/issues/301)) ([822f9ae](https://github.com/karoc/dsh-desktop/commit/822f9aec523a3f341d2b2e36019fcaa03b788d07))
* **automation:** 目标逐级回退——不可适配的最高版本不再堵死整条链 ([#309](https://github.com/karoc/dsh-desktop/issues/309)) ([be10a6b](https://github.com/karoc/dsh-desktop/commit/be10a6b8a42df435890f38ee2efc10feb41e6921))
* **dsh:** 适配上游 dsh 0.2.2-rc.5（地板 0.2.2-rc.1 → 0.2.2-rc.5） ([#308](https://github.com/karoc/dsh-desktop/issues/308)) ([be4f4a0](https://github.com/karoc/dsh-desktop/commit/be4f4a06c368bc98b94179d4bad92b9a33d06a86))

## [0.26.6](https://github.com/karoc/dsh-desktop/compare/v0.26.5...v0.26.6) (2026-11-17)


### Bug Fixes

* **shell:** dump 保留按内嵌时间戳排序（pid 在前导致新 dump 被当最旧删掉） ([#298](https://github.com/karoc/dsh-desktop/issues/298)) ([c77a247](https://github.com/karoc/dsh-desktop/commit/c77a247ca55605903bc5cfb70a42cd1fa74d4564))

## [0.26.5](https://github.com/karoc/dsh-desktop/compare/v0.26.4...v0.26.5) (2026-11-17)


### Bug Fixes

* **scripts:** verify-hang-dump -Action check 只看本次挂起日志（修既有假绿） ([#296](https://github.com/karoc/dsh-desktop/issues/296)) ([8430c95](https://github.com/karoc/dsh-desktop/commit/8430c95f069b0db7fe73391a923dd4ce4b7935a8))

## [0.26.4](https://github.com/karoc/dsh-desktop/compare/v0.26.3...v0.26.4) (2026-11-17)


### Bug Fixes

* **shell:** dump 前 CPU-aware 判忙闲（忙卡顿不抓 dump，真挂起仍 dump） ([#294](https://github.com/karoc/dsh-desktop/issues/294)) ([5bf38be](https://github.com/karoc/dsh-desktop/commit/5bf38be7799533dbb687ecac41567614432da82c))

## [0.26.3](https://github.com/karoc/dsh-desktop/compare/v0.26.2...v0.26.3) (2026-11-17)


### Bug Fixes

* **manager:** watchdog CPU-aware 有界耐心，忙卡顿 &gt;15s 不再 dump+重启 ([#290](https://github.com/karoc/dsh-desktop/issues/290)) ([cc2bb86](https://github.com/karoc/dsh-desktop/commit/cc2bb86ef1d0ae66e4e9f8c4832439c4aae37749))
* **shell:** hang dump 保留份数 3 -&gt; 2（单份实测 663MB，用户决定收紧） ([#291](https://github.com/karoc/dsh-desktop/issues/291)) ([4719491](https://github.com/karoc/dsh-desktop/commit/47194916e4187c9e85f7f65ffcc81091787f8c9b))

## [0.26.2](https://github.com/karoc/dsh-desktop/compare/v0.26.1...v0.26.2) (2026-11-17)


### Bug Fixes

* **preinstalled:** 随包 dsh-kanban 0.2.14（修 dsh 0.2.x 看板路由 400 空体）+ 预装版本追平 ([#288](https://github.com/karoc/dsh-desktop/issues/288)) ([04fc452](https://github.com/karoc/dsh-desktop/commit/04fc452c34ed42c08fa5df2d36ec3403e2c61bcc))

## [0.26.1](https://github.com/karoc/dsh-desktop/compare/v0.26.0...v0.26.1) (2026-11-17)


### Bug Fixes

* **manager:** 把 --patch 注入的插件纳入 dsh 地板守卫（白屏防线补洞） ([#286](https://github.com/karoc/dsh-desktop/issues/286)) ([5ad7b4e](https://github.com/karoc/dsh-desktop/commit/5ad7b4ea17656fbdc12b67b02bbc73fcb5dbc575))

## [0.26.0](https://github.com/karoc/dsh-desktop/compare/v0.25.2...v0.26.0) (2026-11-17)


### Features

* **shell:** manager 崩溃后有界自动恢复（取证先于重启，10 分钟内第二次停手） ([#284](https://github.com/karoc/dsh-desktop/issues/284)) ([ee37210](https://github.com/karoc/dsh-desktop/commit/ee37210ba49e2c99eeefd7a1ef67342bd906ed17))


### Bug Fixes

* **manager:** watchdog 容忍有界同步卡顿，插件页首开不再 dump+重启 ([#282](https://github.com/karoc/dsh-desktop/issues/282)) ([1c2d8a6](https://github.com/karoc/dsh-desktop/commit/1c2d8a67931475ee4fb61c0c5da8a903c3eea06f))

## [0.25.2](https://github.com/karoc/dsh-desktop/compare/v0.25.1...v0.25.2) (2026-11-17)


### Bug Fixes

* **notifications:** 结束原因不可达 ⇒ 中性文案；托盘 ○ 语义；pendingInteraction 对象（P1-2/P1-3/P2-4） ([#281](https://github.com/karoc/dsh-desktop/issues/281)) ([6fbd368](https://github.com/karoc/dsh-desktop/commit/6fbd368d7927089bf01b5296cc85f7ae7b4e0d2e))

## [0.25.1](https://github.com/karoc/dsh-desktop/compare/v0.25.0...v0.25.1) (2026-11-16)


### Bug Fixes

* **notifications:** 去掉 required inject（白屏单点）+ 真实 peer 地板（P1-4） ([#279](https://github.com/karoc/dsh-desktop/issues/279)) ([da0fab1](https://github.com/karoc/dsh-desktop/commit/da0fab19e765a80b841cd9291becc1bd10ba3ae4))

## [0.25.0](https://github.com/karoc/dsh-desktop/compare/v0.24.5...v0.25.0) (2026-11-16)


### Features

* **shell:** 托盘显示会话聚合状态（运行中 / 待你处理 / 已完成未查看） ([#255](https://github.com/karoc/dsh-desktop/issues/255)) ([c5f122a](https://github.com/karoc/dsh-desktop/commit/c5f122af5e7cccc808e53e4702c413c766e1ada7))

## [0.24.5](https://github.com/karoc/dsh-desktop/compare/v0.24.4...v0.24.5) (2026-11-16)


### Bug Fixes

* **proxy:** 客户端在 CONNECT 握手窗口 RST 不再打死 manager（socket 层 error 隔离） ([#276](https://github.com/karoc/dsh-desktop/issues/276)) ([05e6849](https://github.com/karoc/dsh-desktop/commit/05e6849c944c3ddc6d4067a9fe66055757e07053))

## [0.24.4](https://github.com/karoc/dsh-desktop/compare/v0.24.3...v0.24.4) (2026-11-16)


### Bug Fixes

* **sla-report:** 壳地板真源统一到 origin/main（抽出 scripts/lib/floor-source.mjs） ([#273](https://github.com/karoc/dsh-desktop/issues/273)) ([458d1bc](https://github.com/karoc/dsh-desktop/commit/458d1bc8741186aec5b6c3d44c6525534b17bb94))

## [0.24.3](https://github.com/karoc/dsh-desktop/compare/v0.24.2...v0.24.3) (2026-11-16)


### Bug Fixes

* **automation:** autopilot 加 flock 单实例 + 失败诊断不再截断 ([#266](https://github.com/karoc/dsh-desktop/issues/266)) ([2c69a08](https://github.com/karoc/dsh-desktop/commit/2c69a08aae45c402267b3aee83b2f69a18a6466f))
* **watch:** 地板真源改为 origin/main（修复已关闭跟踪单被反复更新） ([#267](https://github.com/karoc/dsh-desktop/issues/267)) ([ee8ff7c](https://github.com/karoc/dsh-desktop/commit/ee8ff7ceb48cd93f28dc3d05f097af5de9726a9b))

## [0.24.2](https://github.com/karoc/dsh-desktop/compare/v0.24.1...v0.24.2) (2026-11-16)


### Bug Fixes

* **dsh:** 适配上游 dsh 0.2.2-rc.1（autopilot） ([#263](https://github.com/karoc/dsh-desktop/issues/263)) ([ba2cd86](https://github.com/karoc/dsh-desktop/commit/ba2cd86b0ab70a3255f6a852df6e92c4259aafae))
* **gates:** test-proxy-e2e 不再继承宿主的（小写）代理变量 ([#262](https://github.com/karoc/dsh-desktop/issues/262)) ([4afd4da](https://github.com/karoc/dsh-desktop/commit/4afd4dabd6334e1daf17a9f4efd1db9725dd0aec))
* **gates:** 适配期门禁不再依赖仓库地板（0.2.2-rc.1 每轮被判 2/33 的根因） ([#260](https://github.com/karoc/dsh-desktop/issues/260)) ([0fe2cd7](https://github.com/karoc/dsh-desktop/commit/0fe2cd7a67a24014059ea776d25763796af06863))

## [0.24.1](https://github.com/karoc/dsh-desktop/compare/v0.24.0...v0.24.1) (2026-10-31)


### Bug Fixes

* **shell:** 鉴权误报提示不再承诺「可直接重试本轮」（AUTH 态 dsh 无重试控件） ([#253](https://github.com/karoc/dsh-desktop/issues/253)) ([a7c1ef1](https://github.com/karoc/dsh-desktop/commit/a7c1ef1d4a2c0b7772ba775add19243d947a5c8e))

## [0.24.0](https://github.com/karoc/dsh-desktop/compare/v0.23.1...v0.24.0) (2026-10-31)


### Features

* **automation:** 工作树漂移守卫 + logrotate 安装守卫 + 备份保留失败路径修复 + 测试环境影响加固 ([#249](https://github.com/karoc/dsh-desktop/issues/249)) ([6a3daa7](https://github.com/karoc/dsh-desktop/commit/6a3daa78eafe20bbd4cc2c42e21b5783e270f98d))

## [0.23.1](https://github.com/karoc/dsh-desktop/compare/v0.23.0...v0.23.1) (2026-10-30)


### Bug Fixes

* **automation:** SLA 待适配判据改用语义化版本 + dsh-adapt 改写边界 + test-proxy 环境隔离 ([#247](https://github.com/karoc/dsh-desktop/issues/247)) ([cd5767d](https://github.com/karoc/dsh-desktop/commit/cd5767d68475635f3f027011d3c87326e056b02c))

## [0.23.0](https://github.com/karoc/dsh-desktop/compare/v0.22.0...v0.23.0) (2026-10-30)


### Features

* **automation:** release-hold 标签作为「停摆版本 PR」的批次刹车 ([#243](https://github.com/karoc/dsh-desktop/issues/243)) ([3946ac3](https://github.com/karoc/dsh-desktop/commit/3946ac3ecae87c434f6803866aa894567413eb61))

## [0.22.0](https://github.com/karoc/dsh-desktop/compare/v0.21.1...v0.22.0) (2026-10-30)


### Features

* **automation:** dsh-watch 在适配完成后自动关闭跟踪/SLA 单（A12） ([#241](https://github.com/karoc/dsh-desktop/issues/241)) ([0e41166](https://github.com/karoc/dsh-desktop/commit/0e411663f7ce49d0fbabf7b1585257b49f8c410a))
* **automation:** 无新版轮次也收尾停摆的 release-please 版本 PR ([#240](https://github.com/karoc/dsh-desktop/issues/240)) ([d5c66cd](https://github.com/karoc/dsh-desktop/commit/d5c66cdd07cc16350f43e7e3dfb6fb9dc05fedc2))

## [0.21.1](https://github.com/karoc/dsh-desktop/compare/v0.21.0...v0.21.1) (2026-10-29)


### Bug Fixes

* **automation:** rehearse 探针在 target≠地板 时按演练假设判定 ([#238](https://github.com/karoc/dsh-desktop/issues/238)) ([cf48173](https://github.com/karoc/dsh-desktop/commit/cf48173d8cf56e87091fd0ca5d7769e8e27dde4a))
* **dsh:** 适配上游 dsh 0.2.1-rc.5（地板 0.2.1-rc.2 → 0.2.1-rc.5） ([#237](https://github.com/karoc/dsh-desktop/issues/237)) ([f9fe8a3](https://github.com/karoc/dsh-desktop/commit/f9fe8a32a901cb3515bcea513d7fbad4ccf80d2a))
* **shell:** 右键不再被抢去开浏览器（只处理中键与 _blank 左键）([#233](https://github.com/karoc/dsh-desktop/issues/233)) ([01ef402](https://github.com/karoc/dsh-desktop/commit/01ef4029b94665af7d2e96883e9be0c74d4fc7c3))

## [0.21.0](https://github.com/karoc/dsh-desktop/compare/v0.20.0...v0.21.0) (2026-10-24)


### Features

* **automation:** dump 三维保留(A9) + 运维契约(A11) + schedule 口径(A7) ([#226](https://github.com/karoc/dsh-desktop/issues/226)) ([0b435f3](https://github.com/karoc/dsh-desktop/commit/0b435f38ce5560981d7115a9b1e32f7273dbc46e))
* **automation:** PAT 过期元数据与五级提醒（A4）([#228](https://github.com/karoc/dsh-desktop/issues/228)) ([db71e9d](https://github.com/karoc/dsh-desktop/commit/db71e9d2dfa930b9eb9c7f1bed033120c5a472be))
* **automation:** SLA 报表拆成检测/适配两段延迟 + 当前状态 ([#192](https://github.com/karoc/dsh-desktop/issues/192)) ([ef20752](https://github.com/karoc/dsh-desktop/commit/ef2075279e6d0b208c8d15855e2a2509c62c2803))
* **automation:** 三态退避状态机 + 日志与产物保留 ([#223](https://github.com/karoc/dsh-desktop/issues/223)) ([53eec52](https://github.com/karoc/dsh-desktop/commit/53eec525f5e1f6edfcdac08d9d163d498c5a0972))
* **automation:** 全自动发版流水线 autopilot + 告警可达性 ([#188](https://github.com/karoc/dsh-desktop/issues/188)) ([f7d1873](https://github.com/karoc/dsh-desktop/commit/f7d1873ea44b6bb5e681cc13be789daee3a94c11))
* **automation:** 凭据能力探测（c ([#222](https://github.com/karoc/dsh-desktop/issues/222)) ([a3b1f2e](https://github.com/karoc/dsh-desktop/commit/a3b1f2e5b8ae1059daac01f937808e8f360ff7f2))
* **rehearse:** --scenario upgrade（旧�� ([#218](https://github.com/karoc/dsh-desktop/issues/218)) ([85e304b](https://github.com/karoc/dsh-desktop/commit/85e304b1d613f5d09a69e04606a43acc22d68ec4))
* **shell:** 恢复页面内文件拖放 + 外 ([#197](https://github.com/karoc/dsh-desktop/issues/197)) ([8933a56](https://github.com/karoc/dsh-desktop/commit/8933a56bc743efb88e99b0da68e53486e3e2b667))


### Bug Fixes

* **automation:** dsh-adapt/rehearse 门禁前先 sync Cargo.lock（与 CI 同序）([#195](https://github.com/karoc/dsh-desktop/issues/195)) ([4196247](https://github.com/karoc/dsh-desktop/commit/41962478741143540c308f85204537abd2e69162))
* **automation:** dsh-watch 确定性去重 ([#220](https://github.com/karoc/dsh-desktop/issues/220)) ([5fcfbf1](https://github.com/karoc/dsh-desktop/commit/5fcfbf14611e8c0fd8766a402e20891f35d80f49))
* **automation:** GH_BIN 缺省解析�� ([#227](https://github.com/karoc/dsh-desktop/issues/227)) ([8a40254](https://github.com/karoc/dsh-desktop/commit/8a40254b0f72e20f31d6f35a069122ee8f72ef28))
* **ci:** linux-smoke 有界等待并去� ([#191](https://github.com/karoc/dsh-desktop/issues/191)) ([a116a63](https://github.com/karoc/dsh-desktop/commit/a116a63192dc9b7194dd9e5880c13094a8c5918c))
* **doctor:** last-ok 只在全流程成功后写（失败运行不得伪造心跳）([#231](https://github.com/karoc/dsh-desktop/issues/231)) ([e44c501](https://github.com/karoc/dsh-desktop/commit/e44c501bd695fb4dba3ad0fa89b17577633adca9))
* **doctor:** 评论探测改用 REST 数字 id，修复二次运行 PATCH 404 ([#229](https://github.com/karoc/dsh-desktop/issues/229)) ([9cdbd17](https://github.com/karoc/dsh-desktop/commit/9cdbd174cf0eb84156facef5c8ddf113868e91cc))
* **forensics:** watchdog dump 后再探一�� ([#198](https://github.com/karoc/dsh-desktop/issues/198)) ([9e8f0d1](https://github.com/karoc/dsh-desktop/commit/9e8f0d11f53192f6f5ab8147d205c89f6ff200db))
* **sla:** 检测延迟改用与 dsh-watc ([#224](https://github.com/karoc/dsh-desktop/issues/224)) ([fe28aab](https://github.com/karoc/dsh-desktop/commit/fe28aab69acb9c7a1bfabe2921d07f5878fdc5f0))

## [0.20.0](https://github.com/karoc/dsh-desktop/compare/v0.19.0...v0.20.0) (2026-10-19)


### Features

* **automation:** dsh 升级自动化 P0+P1+P2（探针/探测/补派发/dsh:adapt/SLA 报表/预装同步，零 secret） ([#177](https://github.com/karoc/dsh-desktop/issues/177)) ([8391938](https://github.com/karoc/dsh-desktop/commit/839193863d75c9d71dc178626594207b10e2c37b))
* **automation:** dsh-rehearse --scenario bump（抬地板全链路可重放） ([#187](https://github.com/karoc/dsh-desktop/issues/187)) ([ddc1406](https://github.com/karoc/dsh-desktop/commit/ddc140649d484969f35a72333f96f2da2f09d493))
* **automation:** SLA 未达标自动开 blocker issue（§6 从承诺变机制） ([#183](https://github.com/karoc/dsh-desktop/issues/183)) ([5082c44](https://github.com/karoc/dsh-desktop/commit/5082c448550a7afd36d17f6cdc5caf41b17dee27))
* **automation:** 第二轮修复 + 104 条门禁自证 + 发版日重放（审计闭环） ([#186](https://github.com/karoc/dsh-desktop/issues/186)) ([a4a70fa](https://github.com/karoc/dsh-desktop/commit/a4a70face7d7d58f3afe3f00fd89e9fdf5320e30))


### Bug Fixes

* **automation:** dsh:adapt --canary 默认日志路径在 WSL 下塌陷 ([#184](https://github.com/karoc/dsh-desktop/issues/184)) ([926fb6b](https://github.com/karoc/dsh-desktop/commit/926fb6b7b85ca9b23ed7993d7ecd085e143d4f31))
* **automation:** SLA 报表 issue upsert 在 runner 上失败（/dev/stdin） ([#180](https://github.com/karoc/dsh-desktop/issues/180)) ([33a5268](https://github.com/karoc/dsh-desktop/commit/33a52687168cb3300b5da666c6311a8b68160c7a))
* **automation:** 审计定性的 12 项缺陷 + 文档同步 ([#185](https://github.com/karoc/dsh-desktop/issues/185)) ([5f15ae3](https://github.com/karoc/dsh-desktop/commit/5f15ae3dcb7356be5068a8f92d4a23e86cf9ef57))
* **automation:** 拆开 SLA 红绿语义 + 探测逻辑提取成可演练脚本 ([#182](https://github.com/karoc/dsh-desktop/issues/182)) ([532372e](https://github.com/karoc/dsh-desktop/commit/532372eb779960bdeab728969a3bd15716209f3b))

## [0.19.0](https://github.com/karoc/dsh-desktop/compare/v0.18.4...v0.19.0) (2026-10-17)


### Features

* **dsh:** 地板抬到 0.2.1-rc.2（清 alpha.4/alpha.5/rc.1/rc.2 积压） ([#175](https://github.com/karoc/dsh-desktop/issues/175)) ([e3851ae](https://github.com/karoc/dsh-desktop/commit/e3851ae14119a3e8093ff3d240d42da3883ffa0b))

## [0.18.4](https://github.com/karoc/dsh-desktop/compare/v0.18.3...v0.18.4) (2026-10-16)


### Bug Fixes

* **manager:** 就地改写插件源码前先自证合法 + 启动页 id 静态门禁 + 壳引导桩进 CI ([#171](https://github.com/karoc/dsh-desktop/issues/171)) ([5024823](https://github.com/karoc/dsh-desktop/commit/5024823d862a9d8e966a051f4df52ed2b509d937))

## [0.18.3](https://github.com/karoc/dsh-desktop/compare/v0.18.2...v0.18.3) (2026-10-16)


### Bug Fixes

* **shell:** 导航守卫加退避去重，止住 live 端口不可达时的重载风暴 ([#169](https://github.com/karoc/dsh-desktop/issues/169)) ([3125b6e](https://github.com/karoc/dsh-desktop/commit/3125b6efbdb850a1fba6bd4da23a454144c7fab2))

## [0.18.2](https://github.com/karoc/dsh-desktop/compare/v0.18.1...v0.18.2) (2026-10-16)


### Bug Fixes

* **shell:** 下拉菜单上限容得下全部条目（旧值 440px ⇒ 任何屏幕上都有滚动条） ([#167](https://github.com/karoc/dsh-desktop/issues/167)) ([cce3e10](https://github.com/karoc/dsh-desktop/commit/cce3e10156b18026af0fff1814b0b4066950db84))

## [0.18.1](https://github.com/karoc/dsh-desktop/compare/v0.18.0...v0.18.1) (2026-10-15)


### Bug Fixes

* **chrome:** 修复加载即中断的根因 + 补真实初始化自检（+ 再修 Cargo.lock 漂移） ([#159](https://github.com/karoc/dsh-desktop/issues/159)) ([3e96e2d](https://github.com/karoc/dsh-desktop/commit/3e96e2d44e062edbeac180f9f4aa6f88aa2b2f1c))
* **chrome:** 修掉注入即死的四个缺陷 + 壳侧等 DOM 就绪 + 注入失败入日志 ([#161](https://github.com/karoc/dsh-desktop/issues/161)) ([c6b5a9b](https://github.com/karoc/dsh-desktop/commit/c6b5a9ba30b3098485371d0e89ccc04e4c4943b9))
* **chrome:** 注入自证 + 同类第二处致命语句 + 发布阻断修复（顶栏消失事故收尾） ([#163](https://github.com/karoc/dsh-desktop/issues/163)) ([e8f2071](https://github.com/karoc/dsh-desktop/commit/e8f207167758c65b387f9224fe8a1601955ab70c))

## [0.18.0](https://github.com/karoc/dsh-desktop/compare/v0.17.0...v0.18.0) (2026-10-15)


### Features

* **ci:** 新增 Rust 覆盖率基线作业（只报告，不设阈值） ([#151](https://github.com/karoc/dsh-desktop/issues/151)) ([b0238c8](https://github.com/karoc/dsh-desktop/commit/b0238c88eadfc468963c265f7550b33420deea28))
* **dsh:** 地板抬到 0.2.1-alpha.3（先 dev 验证） ([#155](https://github.com/karoc/dsh-desktop/issues/155)) ([e5d797c](https://github.com/karoc/dsh-desktop/commit/e5d797c4542e8f795335c30482610f82f58a26d9))


### Bug Fixes

* **ci:** 文档同步门禁给 checkout 加 fetch-depth: 0（修掉"取不到变更即静默放行"的假阴性） ([#149](https://github.com/karoc/dsh-desktop/issues/149)) ([726b45b](https://github.com/karoc/dsh-desktop/commit/726b45b8511b97ed250f096d4762fc5713fa0672))
* main 的 Cargo.lock 漂移 + 错误横幅轮询退避（性能卡第二半） ([#146](https://github.com/karoc/dsh-desktop/issues/146)) ([e30cec0](https://github.com/karoc/dsh-desktop/commit/e30cec0151914d399325d76a6abe95a686f623b9))


### Chores

* **dsh:** patch 契约夹具按 0.2.1-alpha.3 实机重采（188 个 id）+ 适配记录落卡 ([#156](https://github.com/karoc/dsh-desktop/issues/156)) ([b6333f9](https://github.com/karoc/dsh-desktop/commit/b6333f9b83e807132a7761f7a21d4b5c73cb03e8))

## [0.17.0](https://github.com/karoc/dsh-desktop/compare/v0.16.0...v0.17.0) (2026-10-10)


### Features

* **coverage:** 零依赖覆盖率基线 76.0% + 自检作为第 19 套进门禁 ([#137](https://github.com/karoc/dsh-desktop/issues/137)) ([886d71f](https://github.com/karoc/dsh-desktop/commit/886d71f5d872aa1277486989a43d07afcc94e5dd))
* **dsh:** 地板抬到 0.2.1-alpha.2（先 dev 验证，未发布） ([#142](https://github.com/karoc/dsh-desktop/issues/142)) ([9548e0c](https://github.com/karoc/dsh-desktop/commit/9548e0c56829630f5df49148e2608b37fe51e3b7))
* **gate:** 新增"静默失效审计"门禁（npm test 第 18 套）——把审计变成可重复的规则 ([#117](https://github.com/karoc/dsh-desktop/issues/117)) ([48dc7fd](https://github.com/karoc/dsh-desktop/commit/48dc7fdb698fd238214c6417b1e439921f4e0632))


### Bug Fixes

* **bridge:** 请求体加上限（Content-Length 声明直分内存 ⇒ 本地 DoS） ([#134](https://github.com/karoc/dsh-desktop/issues/134)) ([7aa9d8f](https://github.com/karoc/dsh-desktop/commit/7aa9d8fe1c0bdce940643c694355b18c5e3f7723))
* **ci:** Cargo.lock 同步步骤也覆盖 release-please 分支（发布 PR 从此能过"两项检查全绿"） ([#144](https://github.com/karoc/dsh-desktop/issues/144)) ([92d6517](https://github.com/karoc/dsh-desktop/commit/92d65172e9c2fe8d2a7393d31f671e2f503a73a1))
* **ci:** 板卡专属快速路径首版失效（PR 浅克隆拿不到 base 对象）⇒ 改用事件 base SHA ([#121](https://github.com/karoc/dsh-desktop/issues/121)) ([afe83b5](https://github.com/karoc/dsh-desktop/commit/afe83b57df6c754953a80f2f29495598a46562fe))
* **ci:** 板卡判定改为不联网的 HEAD^1 diff ([#124](https://github.com/karoc/dsh-desktop/issues/124)) ([43d1e06](https://github.com/karoc/dsh-desktop/commit/43d1e068d89df36365adff858d1ab2bcc035db0b))
* **ci:** 移除文档同步假阴性门禁 + 快速路径四次实测结案 ([#126](https://github.com/karoc/dsh-desktop/issues/126)) ([86f3632](https://github.com/karoc/dsh-desktop/commit/86f3632014391b3cd8eda6aec99a29cf713903ae))
* **data-safety:** 两处"备份失败被吞、销毁照做"改为 fail-closed ([#112](https://github.com/karoc/dsh-desktop/issues/112)) ([05ac75c](https://github.com/karoc/dsh-desktop/commit/05ac75c33daa58fa158742f0fe8266be847993ea))
* **gate:** 静默失效审计补上壳注入脚本（原来只扫 manager） ([#135](https://github.com/karoc/dsh-desktop/issues/135)) ([4aa0ca6](https://github.com/karoc/dsh-desktop/commit/4aa0ca6944b8987ea1d37665ebc4f214589407a7))
* **manager:** 插件备份只挪不删（审计发现的数据丢失面） ([#129](https://github.com/karoc/dsh-desktop/issues/129)) ([190feb2](https://github.com/karoc/dsh-desktop/commit/190feb277dcaa93a238afb5578184e93d7451eec))
* **release:** 让 Cargo.lock 漂移真正断根（同步脚本 + tag-only CI 归一化） ([#106](https://github.com/karoc/dsh-desktop/issues/106)) ([39b0401](https://github.com/karoc/dsh-desktop/commit/39b04010258c7bd0f79760925afdd12fc9823684))
* **test:** 门禁可信度对照在脏树上改为**显式跳过**（原来判失败 ⇒ 开发时 npm test 必然红） ([#140](https://github.com/karoc/dsh-desktop/issues/140)) ([e76b9ae](https://github.com/karoc/dsh-desktop/commit/e76b9ae9ae3b7c9bd1af69785401dde4fc003714))


### Performance Improvements

* **shell:** 鉴权探针改为自调度 + 退避（永不停止的整页扫描） ([#132](https://github.com/karoc/dsh-desktop/issues/132)) ([9055621](https://github.com/karoc/dsh-desktop/commit/90556212bba9b67cf3a55ce0a0f722495f0713cd))


### Reverts

* **ci:** 撤回对 CI 文件的两次文本手术（本地 YAML 判不出被拒的 workflow） ([#128](https://github.com/karoc/dsh-desktop/issues/128)) ([5f3cdd7](https://github.com/karoc/dsh-desktop/commit/5f3cdd7a2e4d9e71f1418ef15e9c98001f2a0f03))


### Chores

* **dsh:** patch 契约夹具按 0.2.1-alpha.2 实测重新采集（185 个 id）+ dev 验证结论入卡 ([#143](https://github.com/karoc/dsh-desktop/issues/143)) ([8241367](https://github.com/karoc/dsh-desktop/commit/8241367d3b5dcfdad824f7f8743c226498777bf0))
* 退役两个不可运行的旧版钩子验证脚本（场景已迁进 Rust 单测） ([#114](https://github.com/karoc/dsh-desktop/issues/114)) ([9385f63](https://github.com/karoc/dsh-desktop/commit/9385f63d256ecb3c5573e5475a2f0d7d7e92cf39))

## [0.16.0](https://github.com/karoc/dsh-desktop/compare/v0.15.0...v0.16.0) (2026-10-05)


### Features

* **shell:** 上游 403 误判 AUTH 时的界面提示 + 手动重试入口 ([#102](https://github.com/karoc/dsh-desktop/issues/102)) ([c6c84a7](https://github.com/karoc/dsh-desktop/commit/c6c84a7fd079ac31a814752a4e58150ee94fd9d0))


### Bug Fixes

* **report:** 更正上游报告里的虚拟化结论，并补上"空闲每秒重排"的最可能来源坐标 ([#97](https://github.com/karoc/dsh-desktop/issues/97)) ([2585393](https://github.com/karoc/dsh-desktop/commit/258539353c0d64d8175ec35aee29af33c0909712))

## [0.15.0](https://github.com/karoc/dsh-desktop/compare/v0.14.0...v0.15.0) (2026-10-05)


### Features

* **manager:** 地板抬到 0.2.0-rc.2（npm latest 已从 rc.1 毕业）+ fixture 标签刷新 ([#83](https://github.com/karoc/dsh-desktop/issues/83)) ([3121bed](https://github.com/karoc/dsh-desktop/commit/3121bed5556ad1a1525de917a3d97901f8a372b3))
* **shell:** 插件加载失败时的一键自救条幅（fail-closed 不再只能手改 profile） ([#87](https://github.com/karoc/dsh-desktop/issues/87)) ([923aac0](https://github.com/karoc/dsh-desktop/commit/923aac007955860aa3105b9b6178c5ba8dffd3aa))


### Bug Fixes

* **installer:** 升级时清理遗留的随包插件目录（NSIS PREINSTALL 钩子） ([#85](https://github.com/karoc/dsh-desktop/issues/85)) ([928dc2b](https://github.com/karoc/dsh-desktop/commit/928dc2b9de6764aff45f126f4ee337d2f8919368))


### Chores

* **board:** 结案「安装 v0.14.0」、登记「插件 pending 时自救不触发」（缺陷 b） ([#86](https://github.com/karoc/dsh-desktop/issues/86)) ([e36f3bc](https://github.com/karoc/dsh-desktop/commit/e36f3bc2327e57afebb986180990cc0db9b01cef))

## [0.14.0](https://github.com/karoc/dsh-desktop/compare/v0.13.0...v0.14.0) (2026-10-04)


### Features

* **ci:** 把「打包布局完整性」提为阻断式门禁（linux 作业） ([#67](https://github.com/karoc/dsh-desktop/issues/67)) ([4b76826](https://github.com/karoc/dsh-desktop/commit/4b7682675625fc7df9c0706160cc26399228cb6f))


### Bug Fixes

* **ci:** linux-smoke 定位真实 app 二进制（此前一直在跑 node 工具链 shim） ([#66](https://github.com/karoc/dsh-desktop/issues/66)) ([3e3d81c](https://github.com/karoc/dsh-desktop/commit/3e3d81c082d21d2a8c7ce05e71594ff047801b8c))
* **ci:** 打包布局门禁的预装插件断言改为按包名匹配（修假红） ([#68](https://github.com/karoc/dsh-desktop/issues/68)) ([b103764](https://github.com/karoc/dsh-desktop/commit/b1037646ca4f1101a70fff15850a05957289a0a9))
* **release:** 移除失效的 Cargo.lock extra-files 条目，并把锁文件同步写成发布必做步骤 ([#64](https://github.com/karoc/dsh-desktop/issues/64)) ([2886e3b](https://github.com/karoc/dsh-desktop/commit/2886e3b24f259d2ca906a6cde9f9f72c679ddefb))


### Reverts

* 撤回误直推 main 的技能文档提交 fca88e9（改走 PR） ([#72](https://github.com/karoc/dsh-desktop/issues/72)) ([ab8af08](https://github.com/karoc/dsh-desktop/commit/ab8af089a5f969f3291766eb060b2506f7bb91bf))


### Chores

* **plugins:** 预装 dsh-turn-navigator 同步到 0.4.8（回复预览 + a11y 一致性） ([#70](https://github.com/karoc/dsh-desktop/issues/70)) ([edd1ce5](https://github.com/karoc/dsh-desktop/commit/edd1ce5b9ea04304965dd824897ade30d0bc805b))
* **process:** 加 pre-commit 钩子禁止在 main 上提交（第二次误直推后的机制修复） ([#74](https://github.com/karoc/dsh-desktop/issues/74)) ([689099d](https://github.com/karoc/dsh-desktop/commit/689099da23b20b5e2d1c6a583d34d9dc234ae49c))

## [0.13.0](https://github.com/karoc/dsh-desktop/compare/v0.12.0...v0.13.0) (2026-09-28)


### Features

* **manager:** 地板抬到 0.2.0-rc.1 + 壳自有插件迁移清理（plugin-console） ([#63](https://github.com/karoc/dsh-desktop/issues/63)) ([fc89ab5](https://github.com/karoc/dsh-desktop/commit/fc89ab5bfe04a0a732ead10e4d16ec4327758838))


### Bug Fixes

* **shell:** 处置 PR [#55](https://github.com/karoc/dsh-desktop/issues/55) 评审的 8 项发现 + release-please 的 Cargo.lock ([16c8b93](https://github.com/karoc/dsh-desktop/commit/16c8b93d7152bd98c34a4578c0887a39950ed114))
* **shell:** 处置 PR [#55](https://github.com/karoc/dsh-desktop/issues/55) 评审的 8 项发现 + release-please 的 Cargo.lock ([#58](https://github.com/karoc/dsh-desktop/issues/58)) ([cdf6a2b](https://github.com/karoc/dsh-desktop/commit/cdf6a2bb0d16e9bd452a99918af86d3a9f837c38))
* **tooling:** patch 目标门禁口径统一（runtime 模式走 --dump-config）+ 0.2.0-rc.1 回归记录 ([#60](https://github.com/karoc/dsh-desktop/issues/60)) ([99942fd](https://github.com/karoc/dsh-desktop/commit/99942fd2e0629aff31abbc840a6147b5b2635865))


### Reverts

* **shell:** 撤回被我误直推到 main 的评审修复批次，改走 PR ([#57](https://github.com/karoc/dsh-desktop/issues/57)) ([36e3b4f](https://github.com/karoc/dsh-desktop/commit/36e3b4f9bf97b77b2e44cafae90aa34e3d3a7251))

## [0.12.0](https://github.com/karoc/dsh-desktop/compare/v0.11.0...v0.12.0) (2026-09-26)


### Features

* **shell:** 0.1.7 加固 + 预装插件适配（含运行时地板守卫） ([#55](https://github.com/karoc/dsh-desktop/issues/55)) ([84269d9](https://github.com/karoc/dsh-desktop/commit/84269d9de37104ed84fa9f32fceb8fe78938a3bf))


### Chores

* **board:** v0.11.0 发布结案 + 待用户安装卡 ([4b05664](https://github.com/karoc/dsh-desktop/commit/4b056644289930a6121402d2f40627f9a62b69ce))

## [0.11.0](https://github.com/karoc/dsh-desktop/compare/v0.10.1...v0.11.0) (2026-09-22)


### ⚠ BREAKING CHANGES

* **dsh:** 升级到 dsh 0.1.6-alpha.2，插件管理改由 dsh 内置（移除壳内自建管理） ([#50](https://github.com/karoc/dsh-desktop/issues/50))

### Features

* **dsh:** 升级到 dsh 0.1.6-alpha.2，插件管理改由 dsh 内置（移除壳内自建管理） ([#50](https://github.com/karoc/dsh-desktop/issues/50)) ([f360083](https://github.com/karoc/dsh-desktop/commit/f360083b78e45cb4d962182ec067236807626c37))


### Bug Fixes

* **scripts:** 修 fetch 代理盲点三处（release-body / fetch-node / audit 目录缺失）+ 清理过时文档 ([#52](https://github.com/karoc/dsh-desktop/issues/52)) ([37adb51](https://github.com/karoc/dsh-desktop/commit/37adb514be5c90ed7d53381523b41eaf56fc492b))


### Chores

* **board:** 0.10.1 发版收口（决策卡结案 + 验收卡改为 v0.10.1） ([#47](https://github.com/karoc/dsh-desktop/issues/47)) ([17a207e](https://github.com/karoc/dsh-desktop/commit/17a207eb3fe7b4111ca801f1132a44ab5bc265b6))
* **board:** v0.10.1 实机验收自测完成 ([#49](https://github.com/karoc/dsh-desktop/issues/49)) ([d6fea67](https://github.com/karoc/dsh-desktop/commit/d6fea67faec47bce1ef63f581624babf98325df6))
* **board:** 发布卡进行中（PR [#50](https://github.com/karoc/dsh-desktop/issues/50) 已合并 + 宿主本地出包） ([232e4b9](https://github.com/karoc/dsh-desktop/commit/232e4b96a03dff2833c04fded6af45c97a50a2ce))
* **board:** 收口本次三处传输修复 + 适配卡结案（含另一条会话的两张跟进卡） ([4c48cce](https://github.com/karoc/dsh-desktop/commit/4c48ccea8f5313b7353273f4d59a774f9ab6c42a))
* **plugins:** sync preinstalled bundles to latest — kanban 0.2.8, smoothly-opencode-session 0.2.0 ([a76d325](https://github.com/karoc/dsh-desktop/commit/a76d3250849b72f58af9332947ab8779674856a6))
* **plugins:** 预装 dsh-turn-navigator 同步到 0.4.4 + 修审计脚本在代理网络上的假通过 ([#51](https://github.com/karoc/dsh-desktop/issues/51)) ([f1457b2](https://github.com/karoc/dsh-desktop/commit/f1457b2d3073ad5431adf21ca50ad09f54804a8d))

## [0.10.1](https://github.com/karoc/dsh-desktop/compare/v0.10.0...v0.10.1) (2026-09-20)


### Bug Fixes

* **webview2:** 清理陈旧 dsh-auth cookie（P0）+ 抬高 dsh web 头上限（P1）——修复「启动不起来」（431） ([#43](https://github.com/karoc/dsh-desktop/issues/43)) ([cbd094d](https://github.com/karoc/dsh-desktop/commit/cbd094da99483f085a3a3c642ceb69eac71cf4d2))
  * 手动补录：该提交正文含 `sha256(host:port)` 一类写法，release-please 的 conventional-commit 解析器报 `unexpected token '('` 并**静默丢弃**整条提交（版本号提升不受影响）。复盘与硬约束见 `.agents/notes/implemented/bug-fix/2026-09-20-webview2-cookie-431-prune.md`。
* **shell:** 导航兜底改有界退避——任何启动失败不再变成 3s 无限重载（P2a） ([#44](https://github.com/karoc/dsh-desktop/issues/44)) ([9dc167d](https://github.com/karoc/dsh-desktop/commit/9dc167d498766e0c870e487e8aecdc0de03cd035))


### Chores

* **board:** 补一张决策卡（chore 提交触发 release-please 版本 PR） ([#41](https://github.com/karoc/dsh-desktop/issues/41)) ([6a51453](https://github.com/karoc/dsh-desktop/commit/6a51453f0119cf88235b467e3de0c8591c65112f))
* **board:** 预装 OCS 0.1.0 + 发布 v0.10.0 两卡收口 ([#39](https://github.com/karoc/dsh-desktop/issues/39)) ([72dd6e7](https://github.com/karoc/dsh-desktop/commit/72dd6e7ab27ec6080bc1ce8637beb180e0f0011b))

## [0.10.0](https://github.com/karoc/dsh-desktop/compare/v0.9.1...v0.10.0) (2026-09-19)


### Features

* **plugins:** 预装 @karoc/dsh-smoothly-opencode-session 0.1.0（首个 scoped 预装包） ([#37](https://github.com/karoc/dsh-desktop/issues/37)) ([7283837](https://github.com/karoc/dsh-desktop/commit/72838376cdca23268a588cc27bf2fea222c2dba8))

## [0.9.1](https://github.com/karoc/dsh-desktop/compare/v0.9.0...v0.9.1) (2026-09-19)


### Bug Fixes

* **guard:** 恢复 -WaitForAppSec（登录时 guard 不再自尽）+ 取证 Note 与转录解码器 ([#34](https://github.com/karoc/dsh-desktop/issues/34)) ([e1f6172](https://github.com/karoc/dsh-desktop/commit/e1f6172c18176d94e2f72f5f727be9c26dbf3616))
* **release:** 清扫 draft 步骤改用 REST 列表（修 v0.9.0 的 release job 红灯） ([#31](https://github.com/karoc/dsh-desktop/issues/31)) ([c49c910](https://github.com/karoc/dsh-desktop/commit/c49c9103eb8edddfd94356533b21b5ecad0a3ed1))

## [0.9.0](https://github.com/karoc/dsh-desktop/compare/v0.8.0...v0.9.0) (2026-09-18)


### Features

* **launcher:** 启动页日志 5→9 行 + 最终亮灯前停顿 1.7s ([4fcb2b1](https://github.com/karoc/dsh-desktop/commit/4fcb2b130442daea2f8baf59d4490705d26e7248))
* **launcher:** 失败态新增「打开插件管理」按钮（A-4 分期1） ([1148f9b](https://github.com/karoc/dsh-desktop/commit/1148f9b1c22c181698a18a104c2e66d0ad4c48e6))
* **nsis:** 卸载时告知数据被保留（A-3 L0） ([3232efd](https://github.com/karoc/dsh-desktop/commit/3232efd6a98dbbaef59d5798e0d0aa7e54a366a5))
* **shell:** 壳自更新检查一期（A-1）——只报告，不下载不安装 ([811e98d](https://github.com/karoc/dsh-desktop/commit/811e98d75c0b7a104b1bbcf7a0ab154e8454b887))
* **shell:** 清理缓存菜单项（A-3 L1）——只清可重建缓存，保留会话与证据 ([89893f9](https://github.com/karoc/dsh-desktop/commit/89893f919d3065c58ac9cb4205d6aa6fcd1df855))


### Bug Fixes

* **chrome:** 检查更新弹窗在 dsh 检查中/失败态也展示壳分区（A-1 收尾） ([4c66cf7](https://github.com/karoc/dsh-desktop/commit/4c66cf74049783c84c1d52c18d7ae0434a9cbea7))
* **ci:** Windows 单测步骤前先物化 resources（修我引入的 job 失败） ([76d157b](https://github.com/karoc/dsh-desktop/commit/76d157b27d412e9c9061d50f94083fdf7cf4c8ea))
* **launcher:** 顶点后新日志不得重启扫动，保持最终亮灯停顿精确 1.7s ([386b877](https://github.com/karoc/dsh-desktop/commit/386b877a96ced21c83e379a622d2ccba0bb5df19))
* **nsis:** 卸载提示避开自动更新与静默模式（A-3 L0 收尾）+ harness 补两场景 ([bea8b9b](https://github.com/karoc/dsh-desktop/commit/bea8b9bef55ab00dd4c83a9b85dd046ae8b62083))
* **nsis:** 旧版正在运行时不再删除其快捷方式（A-2a）+ 分支实测 harness ([ca45ab6](https://github.com/karoc/dsh-desktop/commit/ca45ab6901a5030e40912a18c98d19dc5cc89b8b))
* **path:** 三处路径判定改为组件级比较 + 去 \\?\\ 前缀（A-2b） ([d5b1f0b](https://github.com/karoc/dsh-desktop/commit/d5b1f0bacebbbfad2ee378131f584557c4277b4b))
* **plugin-console:** 桥端口改为惰性读取（原顶层常量导致窗口空白） ([6e73150](https://github.com/karoc/dsh-desktop/commit/6e731503e166fd7a99bc70910fd1454bf7c29d30))
* **shell-chrome:** 页面模态不让位菜单栏（按 role=dialog+aria-modal 语义判别） ([445c82b](https://github.com/karoc/dsh-desktop/commit/445c82b41b7e2bc0ea21c2f676a2f74a78507b12))
* **shell-chrome:** 页面级模态遮罩不再收起菜单栏（只有真正压住菜单栏区域的浮层才让位） ([f6d8043](https://github.com/karoc/dsh-desktop/commit/f6d804327587afb3f143888afcd5c6f5f5975535))
* **test:** Windows 路径语义测试加 cfg(windows)——修 main 上 check job 红灯 ([b797926](https://github.com/karoc/dsh-desktop/commit/b797926fb2af9dfc88c5946fc78ad5f7d5ca8eb0))

## [0.8.0](https://github.com/karoc/dsh-desktop/compare/v0.7.0...v0.8.0) (2026-09-12)


### Features

* **guard:** 重写外部守护（G2）—— 新身份 / 去 comsvcs / 500ms 采样抓凶手 / 默认只检测 ([4de27c1](https://github.com/karoc/dsh-desktop/commit/4de27c1ada46c512012202076cb28bb3c0f8301b))
* **shell:** manager 退出检测与取证（try_wait + 证据目录，不自动重启） ([028b77a](https://github.com/karoc/dsh-desktop/commit/028b77aed3fdde91f49138a325d9153ef3b96a6d))
* **shell:** S4b Job 完成端口逐进程通知 + G1 登录启动项安装器 ([be197d4](https://github.com/karoc/dsh-desktop/commit/be197d463e502660a88482318e6896760d15f345))
* **shell:** 挂起 dump（S3）+ Job Object（S4a）+ manager watchdog 去 comsvcs ([ade59f7](https://github.com/karoc/dsh-desktop/commit/ade59f7f92df4e469ea411ee8da44b3dbc0a60e6))


### Bug Fixes

* **build:** dsh_web_pid_for_url 在 Linux 侧 url 未使用（CI 红）—— 解析保留到公共路径 ([3fb4b0a](https://github.com/karoc/dsh-desktop/commit/3fb4b0a1efecef49089326572170a4b7db916281))
* **build:** GENERIC_WRITE 在 Win32::Foundation（windows 0.61） ([857f497](https://github.com/karoc/dsh-desktop/commit/857f497aaf9c9b2d29252fbb1c12e1bfb2da2a1f))
* **build:** JOBOBJECT_ASSOCIATE_COMPLETION_PORT.CompletionKey 是 *mut c_void ([9bee4da](https://github.com/karoc/dsh-desktop/commit/9bee4da7e8977f2552c953c70eacb36862839b73))
* **build:** windows crate feature 补齐（Security/Kernel/Memory）+ OpenProcess 传 bool ([ff61e21](https://github.com/karoc/dsh-desktop/commit/ff61e2103154f28bd680e06b5f9671510cfec7b7))
* **build:** 不能对 MutexGuard 临时值整体赋值（E0070）—— 先绑定再解引用 ([130abd7](https://github.com/karoc/dsh-desktop/commit/130abd716b6c2cc3ecc68fba4521b498b7423118))
* **build:** 消除 Linux 侧 dead_code（CI 红）—— job_object 整模块 cfg(windows)、SERVICE_JOB 同、web_dump 的 port 移入 windows 块 ([37759b8](https://github.com/karoc/dsh-desktop/commit/37759b86478b0959bdc22f2e380ad26c61582665))
* **clippy:** CompletionKey 用 null_mut（manual_dangling_ptr） ([a543015](https://github.com/karoc/dsh-desktop/commit/a543015ec94306c1da45e5875d3b8689b7e00fa4))
* **guard:** 401 被当成挂起 + conhost 噪音淹没日志 ([4a6dd48](https://github.com/karoc/dsh-desktop/commit/4a6dd482d779f0aec990039ff7dbfd430758ed23))
* **guard:** suspect 窗口 UTC/local 混用导致全部命中 + 去掉 conhost 噪音 ([9557bce](https://github.com/karoc/dsh-desktop/commit/9557bce1d82126ba265245d121d951334a852cc8))
* **guard:** 排除自身与父进程作为 suspect（否则证据被自己的命令行淹没） ([f722288](https://github.com/karoc/dsh-desktop/commit/f7222885d5e5c303785d61e8a155e37671ce9bbb))
* **hang:** 回执必须等 dump 真正写完（实测 manager 提前重启 → 现场归零） ([64210df](https://github.com/karoc/dsh-desktop/commit/64210dff5ec6914a5460fe4894d534f736b83de1))
* **installer:** 旧版卸载器按同名 exe 静默杀进程 —— 装 dev 版误杀正式版 ([a8297ac](https://github.com/karoc/dsh-desktop/commit/a8297aca47611c8a04ac8ee4233c2a3995040c50))
* **launcher:** 故障回退后主动查壳状态，不再停在「正在启动」假象 ([a35c3b8](https://github.com/karoc/dsh-desktop/commit/a35c3b8f59abeeaced97e2f398f056508876510b))
* **shell:** EOF 但进程仍存活时不占用上报槽位 + 实机验证脚本 + 单测补 node report 拷贝 ([460bdd8](https://github.com/karoc/dsh-desktop/commit/460bdd8b0a69ff26e3de2587f54f6ee497fb2447))
* **shell:** Windows 本地页是 http://tauri.localhost，不是 tauri:// —— 回退导航仍不生效 ([03592c0](https://github.com/karoc/dsh-desktop/commit/03592c070fadb1cc1ce3a285de9aae1afced840e))
* **shell:** 全屏浮层自动让位——菜单栏收起只留 4px 悬停条，插件零改动 ([56708b8](https://github.com/karoc/dsh-desktop/commit/56708b8f908102c4da7b6425a5c1db0544169b0f))
* **shell:** 取证取 manager 已有的 report.*.json + 修 main 上 clippy doc 缩进门禁 ([d76e3c3](https://github.com/karoc/dsh-desktop/commit/d76e3c393ccdc989853436f5a1ab823e253da056))
* **shell:** 故障回退导航不再落到 about:blank 黑屏（实机验证发现） ([728143a](https://github.com/karoc/dsh-desktop/commit/728143a37ccb8168d1dfb4d2b303d581af04b0aa))
* **verify:** PowerShell 5.1 CimInstance 标量没有 .Count —— 调用点统一 @() 包裹 ([cf6f6fa](https://github.com/karoc/dsh-desktop/commit/cf6f6fa1b20956634b63473a45e33e8be4cf6e59))
* **verify:** summary.json/orphans.txt 显式按 UTF-8 读（PS 5.1 -Raw 按 ANSI 解码会破坏中文） ([16c1e04](https://github.com/karoc/dsh-desktop/commit/16c1e04d4d034860b6dd7310ea5bad31cc15c4a9))
* **verify:** verify-hang-dump.ps1 保持纯 ASCII（em dash 用 [regex]::Unescape 构造） ([6d01fe3](https://github.com/karoc/dsh-desktop/commit/6d01fe3740795a5ffd9d5e970cfecf0e3f7db18b))


### Chores

* **board:** 卡 2 done（附三字段）、卡 1 改为 S3/S4/G/Sysmon 续做 ([b99fdc8](https://github.com/karoc/dsh-desktop/commit/b99fdc8617e7c3227f7a0635719e6243d9fae8a7))
* **board:** 四张待办卡补齐调研结论与决策（D1-D6） ([c03324b](https://github.com/karoc/dsh-desktop/commit/c03324b60ef3dbfe69cb3b37e023f246997de354))
* **board:** 新版本发布计划三卡（dsh 更新/预装插件核查/发布） ([4ddcaa0](https://github.com/karoc/dsh-desktop/commit/4ddcaa0b9d2ff0b8037b9bbda204ac0be1014e65))

## [0.7.0](https://github.com/karoc/dsh-desktop/compare/v0.6.3...v0.7.0) (2026-09-07)


### Features

* **shell:** GPU 加速开关收进壳——托盘菜单可切换，替代全局 --disable-gpu ([8fe9cbd](https://github.com/karoc/dsh-desktop/commit/8fe9cbd977292803fab457311d9df59b9b0f1212))
* **shell:** GPU 开关暴露 toggle_gpu_accel command（与 toggle_dev_mode 同模式，供 IPC/桥复用） ([46d09e7](https://github.com/karoc/dsh-desktop/commit/46d09e7a4211ea86d845f641a3a7189377068ae0))
* **shell:** 启动清理本身份残留 node 树（孤儿防驻留） ([d848a3b](https://github.com/karoc/dsh-desktop/commit/d848a3bb8ca9cc9fd022b71e13ce48b197cdc085))
* **shell:** 壳菜单栏加「GPU 加速」勾选项——与托盘开关同一 impl，双通道（IPC+桥） ([379635e](https://github.com/karoc/dsh-desktop/commit/379635eeadbfc5388d6d25c4342ef0f2d20c585b))


### Bug Fixes

* **manager:** 升级后校验恢复 profile bundles——升级不丢用户已启用的插件 ([cdd8a15](https://github.com/karoc/dsh-desktop/commit/cdd8a15a5206d57f529d4e33542d8e4da5eb5717))
* **shell:** generate_context 显式类型标注 Context&lt;Wry&gt;（E0283） ([3e5554f](https://github.com/karoc/dsh-desktop/commit/3e5554fa81ef70ecd0a6786f5b0f4fd9000255bc))
* **shell:** 启动闪命令窗口——powershell.exe/taskkill 补 CREATE_NO_WINDOW ([2617804](https://github.com/karoc/dsh-desktop/commit/2617804bd0dd57218166d62d69de041b0c54310d))
* **shell:** 启动页前黑屏——孤儿清理移出 setup 主线程 + WMI 过滤下推 + 迁移备份条件收紧 ([e3c9336](https://github.com/karoc/dsh-desktop/commit/e3c9336b6c4a8a1000a083158c8ea166dcbbc0ee))
* **shell:** 孤儿清理精确匹配加固——正则边界防误杀（runtime-backup 等） ([2a96fa6](https://github.com/karoc/dsh-desktop/commit/2a96fa64b38f2e0fdd01b0db553c9b0b901f2251))
* **shell:** 导航兜底以 /alive（client-ready）为页面可用信号 ([6570e0d](https://github.com/karoc/dsh-desktop/commit/6570e0d3c46345082b8546b5c455bd4d6c1cadb8))
* **shell:** 导航兜底以 on_page_load 为准——修复 navigate 空转导致的首启黑屏 ([6d37632](https://github.com/karoc/dsh-desktop/commit/6d37632dab13326393a2c55deebc9e515b1adf7a))

## [0.6.3](https://github.com/karoc/dsh-desktop/compare/v0.6.2...v0.6.3) (2026-09-06)


### Bug Fixes

* **release:** make chore commits visible in release PRs — plugin syncs were silently dropped ([159d5ca](https://github.com/karoc/dsh-desktop/commit/159d5ca14d7a3aae26b614165041eec2dd829b71))


### Chores

* **plugins:** sync preinstalled bundles to latest — kanban 0.2.5, model-reasoning 0.2.4, turn-navigator 0.4.3 ([918673b](https://github.com/karoc/dsh-desktop/commit/918673b066e1aba58894d58ccd2f1be1cd6cb54f))

## [0.6.2](https://github.com/karoc/dsh-desktop/compare/v0.6.1...v0.6.2) (2026-09-06)


### Bug Fixes

* **shell:** 首启 URL 索要——根治重开壳黑屏（URL 事件丢失链） ([711cefb](https://github.com/karoc/dsh-desktop/commit/711cefb269daefff78a353e85ab90ad7b9f1b70a))

## [0.6.1](https://github.com/karoc/dsh-desktop/compare/v0.6.0...v0.6.1) (2026-09-05)


### Bug Fixes

* **manager:** 真源同步——scripts/server-manager.mjs 落后导致 0.5.0/0.6.0 打包旧 manager ([dbcaea6](https://github.com/karoc/dsh-desktop/commit/dbcaea6c5121bb2492b86114741be9fb6422f236))

## [0.6.0](https://github.com/karoc/dsh-desktop/compare/v0.5.0...v0.6.0) (2026-09-05)


### Features

* **manager:** 预发布通道携带 dist-tag 名（alpha/next 显示明确） ([c1e5aaf](https://github.com/karoc/dsh-desktop/commit/c1e5aaf8915de97f6531f00bc7b0698caaec3b58))


### Bug Fixes

* **manager:** dsh 升级修复三连——迁移后 pnpm store 失配 / 预发布通道只认 next / UI 假成功 ([3440e5d](https://github.com/karoc/dsh-desktop/commit/3440e5d1d3e291603155bddf8493580de7e36ab8))
* **manager:** 适配 dsh 0.1.2-rc.1——patch 空格路径截断 + 带 token URL 的 watchdog 误判 ([6876b01](https://github.com/karoc/dsh-desktop/commit/6876b01fe44a8e0897ca0150b430389c66dedf0c))
* **shell:** launcher 导航兜底——修复重开壳黑屏（WebView2 冷启动 navigate 竞态） ([996d777](https://github.com/karoc/dsh-desktop/commit/996d777ff17aae965eb9d554e0da50197af60055))

## [0.5.0](https://github.com/karoc/dsh-desktop/compare/v0.4.0...v0.5.0) (2026-09-02)


### Features

* **plugins:** 插件管理改壳内独立窗口——dsh 崩溃时也能管理插件 ([#19](https://github.com/karoc/dsh-desktop/issues/19)) ([b96420e](https://github.com/karoc/dsh-desktop/commit/b96420efc80095b16a90763648ac98f6d0e48741))
* **shell:** 旧版接管——迁移前备份 + 安装器静默卸载 + 启动页/菜单/设置三入口清理 ([58611bf](https://github.com/karoc/dsh-desktop/commit/58611bf12a0ec2c019484bde113fa929f8363d6d))


### Bug Fixes

* **shell:** clippy 门禁——powershell_lines 非 Windows 分支 unused var + needless_borrow ([5afc697](https://github.com/karoc/dsh-desktop/commit/5afc697da04c31cff2e827163e7c15c5f86ad819))
* **shell:** 修正旧版接管单测断言（白名单只认 dsh Desktop，dev 目录不被作为识别对象） ([8a7a63b](https://github.com/karoc/dsh-desktop/commit/8a7a63bbe1ddc34f5e9420f0101e130fa62a424f))
* **ui:** 检查更新弹窗标明检查对象为 dsh；下拉品牌头去掉版本号 ([#20](https://github.com/karoc/dsh-desktop/issues/20)) ([8b86378](https://github.com/karoc/dsh-desktop/commit/8b863782d64e08d5427ebfeba79cdd7a0f74ee54))

## [0.4.0](https://github.com/karoc/dsh-desktop/compare/v0.3.10...v0.4.0) (2026-09-01)


### Features

* **ident:** 标识统一 dsh.smoothly.desktop + 启动时旧数据自动迁移 ([#12](https://github.com/karoc/dsh-desktop/issues/12)) ([eef8e32](https://github.com/karoc/dsh-desktop/commit/eef8e329f89d196a7aaea0a29501a2185d1cc098))
* **manager:** dsh web 崩溃取证与自愈（watchdog + node report + 守护脚本） ([93fc961](https://github.com/karoc/dsh-desktop/commit/93fc961796adf3a8cea45253ad67bd9d2af2d05c))
* **shell:** 去掉插件悬浮按钮（改全局接口）+ 启动页改回黑底 ([#15](https://github.com/karoc/dsh-desktop/issues/15)) ([375712d](https://github.com/karoc/dsh-desktop/commit/375712d0f2fad518ab6da6b416020465e5c7260a))
* **shell:** 壳顶栏/壳菜单栏/开发版身份隔离 + 流程规范化（CI 分层/发布自动化） ([#1](https://github.com/karoc/dsh-desktop/issues/1)) ([ee61ae4](https://github.com/karoc/dsh-desktop/commit/ee61ae4b19a6959f3c7cf2b6bfb402b8a68fe7e0))
* **shell:** 插件管理挪入壳菜单栏 + 故障信息披露（不再一片黑） ([#13](https://github.com/karoc/dsh-desktop/issues/13)) ([6ac76f3](https://github.com/karoc/dsh-desktop/commit/6ac76f33857c4376a8ed162ab05f6b08eb39576f))
* **theme:** 取消固定白色主题，改为跟随系统配色 ([#16](https://github.com/karoc/dsh-desktop/issues/16)) ([0c13638](https://github.com/karoc/dsh-desktop/commit/0c13638e3d913cc70e7081a348d2112babe1cc07))


### Bug Fixes

* **dev-build:** dev 版独立 exe 名 + BRIDGE_PORT 字符串注入 + 顶栏通透化 + 品牌统一 ([#6](https://github.com/karoc/dsh-desktop/issues/6)) ([2288785](https://github.com/karoc/dsh-desktop/commit/2288785e47e66847cc9c68c3034364aa219d0fda))
* **release:** release-please 17.x toml extra-file 改用 jsonpath 字段 ([#2](https://github.com/karoc/dsh-desktop/issues/2)) ([5bccac5](https://github.com/karoc/dsh-desktop/commit/5bccac5edbaecdc3b5c4f32c81cb8911f518961c))
* **shell:** 字号 12px + 无滚动条推挤 + 拖动回 app-region + 点击诊断 ([#10](https://github.com/karoc/dsh-desktop/issues/10)) ([3f2d315](https://github.com/karoc/dsh-desktop/commit/3f2d31547724fe86b03106fd47d16014e5551bed))
* **shell:** 插件管理只换入口——撤回自研窗口，改为就地触发原插件控制台 ([#14](https://github.com/karoc/dsh-desktop/issues/14)) ([94cf89f](https://github.com/karoc/dsh-desktop/commit/94cf89f30b883d2f6b9542c7f0884f88b8a73510))
* **shell:** 点击交互改为 window capture 统一分发 + 窗口状态记忆 ([#8](https://github.com/karoc/dsh-desktop/issues/8)) ([48762d3](https://github.com/karoc/dsh-desktop/commit/48762d346b0107f276d68db6c522f219abc75d8d))
* **shell:** 白色主题（#FAFAFA 定为主题色）+ 页面推挤防遮挡 ([#9](https://github.com/karoc/dsh-desktop/issues/9)) ([98ef75d](https://github.com/karoc/dsh-desktop/commit/98ef75dd150b94ac45da10eb1ea831aff39c0631))
* **shell:** 菜单重构 + 真实 logo + app-region 拖动 + 显式浅色文字 ([#7](https://github.com/karoc/dsh-desktop/issues/7)) ([6e4cea3](https://github.com/karoc/dsh-desktop/commit/6e4cea38185c929110523be46e147c1c862886ee))
* **shell:** 远程页强制走桥（修复 capability 拒 invoke 致点击全无反应） ([#11](https://github.com/karoc/dsh-desktop/issues/11)) ([ae8b935](https://github.com/karoc/dsh-desktop/commit/ae8b9350b16e1a982fd2af51a2240d3a27ed3c2c))
* **ui:** 去红闪/更新与关于可见反馈/菜单对齐/下拉去图标/两窗口统一居中 ([#17](https://github.com/karoc/dsh-desktop/issues/17)) ([57cf67a](https://github.com/karoc/dsh-desktop/commit/57cf67a506e0c7558953b692aef81e47259505e7))
* **ui:** 检查更新/关于改壳内弹窗；插件管理撤回自研窗口（原控制台就地触发）；下拉对齐+现代化；设置窗口居中修复 ([#18](https://github.com/karoc/dsh-desktop/issues/18)) ([1288f71](https://github.com/karoc/dsh-desktop/commit/1288f712714fc967f0ebd918858d736cb46480be))
