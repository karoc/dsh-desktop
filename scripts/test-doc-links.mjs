#!/usr/bin/env node
// 文档门禁（2026-12-06 收窄）：内部 docs/（审计/计划/隐私/报告/archive/设计稿）与 .agents/、.dsh/
// 已不再随仓库分发（见 .gitignore），因此本门禁只校验**随仓库交付**的三份 Markdown：
//   README.md / CONTRIBUTING.md / CHANGELOG.md
//   ① 这三份文件必须存在；
//   ② 其中的**内部相对链接**必须可达（外部 http(s)/mailto/锚点 跳过；行内代码里的示例链接跳过，
//      否则文案里引用的示例会被误判为坏链）。
// 负向对照（必须红）：塞一条不存在的相对链接。
import { readFileSync, existsSync } from 'node:fs'
import { dirname, resolve, relative } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const SHIPPED = ['README.md', 'CONTRIBUTING.md', 'CHANGELOG.md'].map((p) => resolve(ROOT, p))

/** 去掉行内代码（`…`）与围栏代码块，避免把示例当链接。 */
function stripCode(text) {
  const noFence = text.replace(/```[\s\S]*?```/g, '')
  return noFence.replace(/`[^`\n]*`/g, '``')
}

const missingDocs = SHIPPED.filter((p) => !existsSync(p))
const linkProblems = []
for (const file of SHIPPED.filter((p) => existsSync(p))) {
  const text = stripCode(readFileSync(file, 'utf8'))
  for (const m of text.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const raw = m[1]
    if (/^(https?:|mailto:|#|tel:)/.test(raw)) continue
    const target = raw.split('#')[0]
    if (target === '') continue
    const abs = resolve(dirname(file), decodeURIComponent(target))
    if (!existsSync(abs)) linkProblems.push(`${relative(ROOT, file)} → ${raw}`)
  }
}

if (missingDocs.length || linkProblems.length) {
  if (missingDocs.length) { console.error('FAIL: 缺少随仓库交付的文档'); for (const d of missingDocs) console.error('   ' + relative(ROOT, d)) }
  if (linkProblems.length) { console.error(`FAIL: ${linkProblems.length} 条失效的内部链接`); for (const l of linkProblems) console.error('   ' + l) }
  process.exit(1)
}
console.log(`PASS: 文档门禁（${SHIPPED.length} 份交付文档的内部链接可达）`)
