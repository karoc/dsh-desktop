#!/usr/bin/env node
// Structural tripwire for the independent plan audit: it cannot judge whether
// an audit is *good*, but it can make skipping a dimension, hiding an
// assumption, or approving a FAIL audit mechanically visible.
//
// Usage:
//   node scripts/check-plan-audit.mjs docs/audits/2026-12-03-plan.md
//   node scripts/check-plan-audit.mjs --self-test
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const SECTIONS = [
  '## 1. 需求可测性',
  '## 2. 代码事实',
  '## 3. 失败/并发/数据',
  '## 4. 安全/隐私',
  '## 5. 测试/负向对照',
  '## 6. 发布/可复现',
  '## 7. 团队/写域',
  '## 8. 时间/用户边界',
  '## 假设台账',
  '## 必须修复',
  '## 结论',
]

const MIN_BODY = 20

function fail(message) {
  throw new Error(message)
}

/** Parse the audit markdown into header + section bodies. */
function parse(text) {
  const lines = text.split(/\r?\n/)
  const header = {}
  for (const line of lines) {
    const m = /^(Status|Auditor|Date|Plan):\s*(.+)$/.exec(line.trim())
    if (m) header[m[1]] = m[2].trim()
  }
  const sections = new Map()
  let current
  let body = []
  for (const line of lines) {
    if (SECTIONS.includes(line.trim())) {
      if (current !== undefined) sections.set(current, body.join('\n').trim())
      current = line.trim()
      body = []
    } else if (current !== undefined) {
      body.push(line)
    }
  }
  if (current !== undefined) sections.set(current, body.join('\n').trim())
  return { header, sections }
}

/** Validate one audit document; throws with the first actionable failure. */
export function validate(text) {
  if (!/^# Plan Audit:\s*\S+/m.test(text)) fail('missing header: # Plan Audit: <name>')
  const { header, sections } = parse(text)
  for (const key of ['Status', 'Auditor', 'Date', 'Plan']) {
    if (!header[key]) fail(`missing metadata: ${key}: <value>`)
  }
  if (header.Status !== 'PASS' && header.Status !== 'FAIL') fail('Status must be PASS or FAIL')
  for (const section of SECTIONS) {
    const body = sections.get(section)
    if (body === undefined) fail(`missing required section: ${section}`)
    const min = section === '## 必须修复' ? 1 : section === '## 结论' ? 10 : MIN_BODY
    if (body.length < min) fail(`section is too empty to be an audit: ${section}`)
  }
  const ledger = sections.get('## 假设台账')
  const entries = ledger.split(/\r?\n/).filter(line => /^-\s*\[(已验证|假设|不可验证)/.test(line.trim()))
  if (entries.length === 0) fail('假设台账 needs at least one [已验证…] / [假设] / [不可验证] entry')
  for (const entry of entries) {
    if (!/影响[:：]/.test(entry) || !/处理[:：]/.test(entry)) {
      fail(`assumption entry must carry 影响: and 处理:: ${entry}`)
    }
  }
  const missing = entries.filter(entry => /^[-\s]*\[(假设|不可验证)/.test(entry) && !/处理[:：]\s*\S+/.test(entry))
  if (missing.length > 0) fail('every 假设/不可验证 entry needs a concrete 处理')
  const mustFix = sections.get('## 必须修复')
  if (header.Status === 'PASS' && !/^(无|none|None)$/m.test(mustFix.trim())) {
    fail('Status: PASS requires 必须修复 to be exactly 无/none; otherwise fix the plan or mark FAIL')
  }
  if (header.Status === 'FAIL' && entries.length === 0) fail('FAIL audit must record assumptions')
  const conclusion = sections.get('## 结论')
  if (!/(PASS|FAIL|通过|不通过)/.test(conclusion)) fail('结论 must state PASS/FAIL/通过/不通过')
  return { header, sections, entries }
}

function validFixture() {
  return [
    '# Plan Audit: fixture',
    'Status: PASS',
    'Auditor: verifier-agent',
    'Date: 2026-12-03',
    'Plan: docs/plans/fixture.md',
    '',
    ...SECTIONS.flatMap((section) => {
      if (section === '## 假设台账') return [section, '- [假设] WebView2 CDP 可用 → 影响: 无法自动验收壳内页面 → 处理: 先做 spike，失败则登记覆盖缺口']
      if (section === '## 必须修复') return [section, '无']
      if (section === '## 结论') return [section, '审计结论 PASS；无未处理 P0。']
      return [section, '已验证：读取仓库代码/日志并执行只读检查；未发现该维度的新 P0。']
    }),
    '',
  ].join('\n')
}

function selfTest() {
  const dir = mkdtempSync(join(tmpdir(), 'plan-audit-'))
  const file = join(dir, 'audit.md')
  const cases = []
  try {
    writeFileSync(file, validFixture())
    validate(readFileSync(file, 'utf8'))
    cases.push(['valid fixture passes', true])
    for (const section of SECTIONS) {
      writeFileSync(file, validFixture().replace(section, '## removed'))
      try { validate(readFileSync(file, 'utf8')); cases.push([`missing ${section} fails`, false]) }
      catch { cases.push([`missing ${section} fails`, true]) }
    }
    writeFileSync(file, validFixture().replace('Status: PASS', 'Status: FIXED'))
    try { validate(readFileSync(file, 'utf8')); cases.push(['invalid status fails', false]) } catch { cases.push(['invalid status fails', true]) }
    writeFileSync(file, validFixture().replace('## 必须修复\n无', '## 必须修复\n修复后再发布'))
    try { validate(readFileSync(file, 'utf8')); cases.push(['PASS with must-fix fails', false]) } catch { cases.push(['PASS with must-fix fails', true]) }
    writeFileSync(file, validFixture().replace('- [假设] WebView2 CDP 可用 → 影响: 无法自动验收壳内页面 → 处理: 先做 spike，失败则登记覆盖缺口', '- [假设] WebView2 CDP 可用'))
    try { validate(readFileSync(file, 'utf8')); cases.push(['assumption without treatment fails', false]) } catch { cases.push(['assumption without treatment fails', true]) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  const bad = cases.filter(([, ok]) => !ok)
  for (const [name, ok] of cases) console.log(`${ok ? '✅' : '❌'} ${name}`)
  console.log(`\n${cases.length - bad.length}/${cases.length} structural controls behaved as documented`)
  return bad.length === 0
}

const arg = process.argv[2]
if (arg === '--self-test') {
  process.exit(selfTest() ? 0 : 1)
} else if (arg === undefined || arg === '--help' || arg === '-h') {
  console.log('usage: node scripts/check-plan-audit.mjs <audit.md> | --self-test')
  process.exit(arg === undefined ? 1 : 0)
} else {
  try {
    const result = validate(readFileSync(arg, 'utf8'))
    console.log(`PASS plan audit: ${arg} (status=${result.header.Status}, assumptions=${result.entries.length})`)
  } catch (error) {
    console.error(`FAIL plan audit: ${error.message}`)
    process.exitCode = 1
  }
}