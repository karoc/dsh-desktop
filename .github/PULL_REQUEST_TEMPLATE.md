## 做了什么（What）

<!-- 本次 PR 的实际改动，面向 review 者与 changelog -->

## 为什么（Why）

<!-- 为什么现在做、解决了什么问题；被否决的替代方案一句话即可 -->

## 验证（Verification）

- [ ] `npm test` 全量通过（50 套）
- [ ] `node scripts/test-shell-chrome.mjs` 契约通过（改菜单/桥端点后必跑）
- [ ] `npm run test:public-repo` 通过（公开仓库内容边界）
- [ ] CI 快层绿：check（cargo check + fmt + clippy）+ test
- [ ] 涉及壳功能/发布链路：在本地开发工作树（路径自定）出过开发版或说明原因

## 相关 Skill / 备注

<!-- 如相关 issue 编号 / 设计说明 -->
