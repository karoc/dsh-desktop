#!/usr/bin/env node
// no-personal-paths 门禁（SEC-4）：随安装包分发的插件资源里，不得出现本机路径、个人账号名
// 或内部工作区名。
//
// 为什么需要这道门禁（2026-12-06 安全审计 SEC-4）：v0.32.1 的安装包里，随包 dsh-kanban 的
// README 带着作者本机 HOME 路径，kanban-use 技能示例还写着内部工作区名。它们不是凭据泄露，
// 但会把开发机的目录结构与内部工作区名发给每一个装壳的用户；而这属于「打包约定」而不是代码
// 行为 —— 没有任何既有测试会因为它多一行本机路径而变红。判据在这里固化成可失败的门禁。
//
// 扫描范围 = 随安装包分发的全部插件资源：
//   · plugins/              —— 预装 / 客户端插件的真源；
//   · src-tauri/resources/  —— tauri 实际打包的副本（sync-resources.mjs 从真源拷入）。
// 两个根都扫，是因为泄漏既可能来自真源，也可能来自「只改了副本、忘了真源」的旧副本。
// 逐文件按 UTF-8 解码后匹配（不做扩展名/二进制过滤：二进制里嵌 ASCII 明文同样会随包分发；
// 非 UTF-8 字节会变成替换字符，但本门禁的判据都是 ASCII 明文，不受影响；当前树没有大文件）。
//
// 判据分两半，缺一不可：
//   ① 真实树必须干净；
//   ② 负向对照：把每一条禁则注入临时夹具树 ⇒ 扫描器必须报红；正向对照：公开身份与占位符
//      （GitHub owner `karoc`、npm scope `@karoc/…`、版权行、`~/`、`C:\Users\<user>` 这类
//      占位用户名）必须**不**报红。只做 ① 的门禁无法证明自己会失败。
//
// 边界（为什么不直接禁裸词 `karoc`）：`karoc` 同时是公开的 GitHub 仓库 owner、npm scope
// （`@karoc/…`）与 LICENSE 里的版权人 —— 裸词禁掉会让 LICENSE / package.json 本身变成违规。
// 真正的泄漏形态是**本机路径组件**（`/home/<user>/…`、`C:\Users\<user>\…`、本地开发根
// `<盘>:\Dev\…`）与**已知内部标识**（内部工作区名、临时工作树前缀、个人账号名）。
// 已知内部标识只作为禁则出现在本门禁源码里（不随安装包分发），不会重新进入随包资源。
// 占位用户名（user / username / name / example / alice / bob / runner）显式放行：
// 它们是仓库既有夹具的约定用名，不是真实用户。
//
// 用法：node scripts/test-no-personal-paths.mjs   ⇒ 全绿 exit 0，任一失败 exit 1。
// 自检在每个进程内先跑（fixture 在系统临时目录，跑完即删），不写工作树。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCAN_ROOTS = ['plugins', 'src-tauri/resources']
// 防「空扫描通过」：两个根都在、文件数不低于下限，才算真的扫过。当前树 75 个文件。
const MIN_FILES = 50

// 占位用户名：仓库既有夹具/文档的约定用名（不是真实用户）。大小写不敏感。
const PLACEHOLDER_USERS = new Set(['user', 'username', 'name', 'you', 'yourname', 'example', 'alice', 'bob', 'runner'])

// 禁则。user 字段表示「捕获组里是用户名」，命中后要过占位符白名单。
const RULES = [
  {
    id: 'posix-home',
    label: 'POSIX HOME 路径（/home/<user>、/Users/<user>）',
    // 捕获组是路径组件里的用户名；任何非占位符真实用户名都算泄漏。
    rx: /\/(?:home|Users)\/([A-Za-z0-9._-]+)/g,
    user: 1,
  },
  {
    id: 'windows-home',
    label: 'Windows 用户目录（<盘>:\\Users\\<user>）',
    rx: /[A-Za-z]:[\\/]+Users[\\/]+([A-Za-z0-9._-]+)/g,
    user: 1,
  },
  {
    id: 'dev-root',
    label: '本地开发根（<盘>:\\Dev\\…）',
    rx: /[A-Za-z]:[\\/]+Dev(?=[\\/]|\b)/gi,
  },
  {
    id: 'personal-handle',
    label: '个人账号名（禁则）',
    rx: new RegExp(['qq', 'wto'].join(''), 'gi'),
  },
  {
    id: 'internal-workspace',
    label: '内部工作区 / 临时工作树名（禁则）',
    rx: new RegExp([['ji', 'uta'].join(''), 'dsh-wt-'].join('|'), 'gi'),
  },
  {
    id: 'workspace-label',
    label: '把本机工作区名当标签用（karoc→…）',
    // 裸 `karoc` 是公开身份，允许；带工作区箭头的是本机工作区名泄漏形态。
    rx: /\bkaroc\s*(?:→|->)/gi,
  },
]

/** 递归列出目录下的普通文件（跳过 node_modules / .git；它们不随安装包分发）。 */
function walkFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git') continue
    const full = join(dir, name)
    // Bundled third-party Node runtime: its binary contains arbitrary C strings
    // (including HOME-like test paths); it is not a project-authored asset.
    if (relative(ROOT, full).replaceAll('\\', '/').startsWith('src-tauri/resources/node')) continue
    if (statSync(full).isDirectory()) walkFiles(full, out)
    else out.push(full)
  }
  return out
}

/** 命中位置所在行（1 起）与截断后的行文本，用于可读报错。 */
function locationOf(text, index) {
  let line = 1
  for (let i = 0; i < index; i += 1) if (text.charCodeAt(i) === 10) line += 1
  const start = text.lastIndexOf('\n', index) + 1
  let end = text.indexOf('\n', index)
  if (end === -1) end = text.length
  const snippet = text.slice(start, end).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 160)
  return { line, snippet }
}

/** 在单段文本里跑全部禁则，返回 { ruleId, label, match, line, snippet } 列表。 */
function findViolations(text) {
  const hits = []
  for (const rule of RULES) {
    rule.rx.lastIndex = 0
    let match
    while ((match = rule.rx.exec(text)) !== null) {
      if (rule.user !== undefined && PLACEHOLDER_USERS.has(String(match[rule.user]).toLowerCase())) continue
      const { line, snippet } = locationOf(text, match.index)
      hits.push({ ruleId: rule.id, label: rule.label, match: match[0], line, snippet })
    }
  }
  return hits
}

/** 扫描若干目录：返回 violations（含相对仓库根的路径）与扫描文件数。 */
function scanDirs(dirs) {
  const violations = []
  let filesScanned = 0
  for (const dir of dirs) {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) {
      violations.push({ file: relative(ROOT, dir) || dir, line: 0, ruleId: 'scan-root-missing', label: '扫描根不存在', match: '', snippet: `expected a directory at ${dir}` })
      continue
    }
    for (const file of walkFiles(dir)) {
      filesScanned += 1
      const text = readFileSync(file).toString('utf8')
      for (const hit of findViolations(text)) violations.push({ file: relative(ROOT, file), ...hit })
    }
  }
  return { violations, filesScanned }
}

// ── 自检：正向对照（允许的公开坐标不得误报）+ 逐条负向对照（注入必红）────────────
const ALLOWED_FIXTURE = [
  '# public identity and placeholders must stay clean',
  '',
  'Copyright (c) 2026 karoc',
  '  "author": "karoc",',
  '  "url": "git+https://github.com/karoc/dsh-kanban.git",',
  'dsh plugin --profile web add github:karoc/dsh-kanban#<sha>',
  'dsh plugin --profile web add @karoc/dsh-smoothly-opencode-session',
  'dsh plugin --profile web add ~/dsh-kanban',
  'C:\\Users\\alice\\AppData\\Local\\Temp\\dsh.log',
  '/home/alice/.dsh/secret',
  '/home/runner/work/repo',
  'http://127.0.0.1:3080',
  '',
].join('\n')

const INJECTIONS = [
  { name: 'POSIX HOME 路径注入', file: 'docs/README.md', text: 'see /home/dshleak/dsh-kanban for details\n', expect: 'posix-home' },
  { name: 'macOS HOME 路径注入', file: 'skills/kanban-use/SKILL.md', text: 'open /Users/dshleak/Library/cache\n', expect: 'posix-home' },
  { name: 'Windows 用户目录注入', file: 'README.md', text: 'runtime=C:\\Users\\dshleak\\AppData\\Roaming\\dsh\n', expect: 'windows-home' },
  { name: '本地开发根注入', file: 'package.json', text: '{"cwd":"E:\\Dev\\sample-worktree"}\n', expect: 'dev-root' },
  { name: '个人账号名注入', file: 'lib/index.js', text: 'const contact = "'.concat(['qq', 'wto'].join(''), '"\n'), expect: 'personal-handle' },
  { name: '内部工作区名注入', file: 'skills/kanban-use/SKILL.md', text: '实测 '.concat(['ji', 'uta'].join(''), '→4、切回→4\n'), expect: 'internal-workspace' },
  { name: '内部工作树前缀注入', file: 'docs/notes.md', text: 'built in dsh-wt-sample\n', expect: 'internal-workspace' },
  { name: '工作区标签形态注入', file: 'lib/index.js', text: 'counts: karoc→隐藏\n', expect: 'workspace-label' },
  { name: '二进制文件里的明文注入（不得因扩展名/编码被跳过）', file: 'assets/logo.bin', text: '\u0000\u0000/home/dshleak/x\u0000\u0000', expect: 'posix-home' },
]

/** 跑自检，返回 [{ name, ok, detail }]；夹具全部建在系统临时目录、用完即删。 */
function runSelfTests() {
  const results = []
  const clean = scanDirsFromTexts([{ file: 'clean.md', text: ALLOWED_FIXTURE }])
  results.push({
    name: '正向对照：公开坐标与占位符不得误报',
    ok: clean.violations.length === 0,
    detail: clean.violations.length === 0 ? '0 violation' : `unexpected ${clean.violations.map((v) => `${v.ruleId}@${v.file}:${v.line}`).join(', ')}`,
  })
  for (const item of INJECTIONS) {
    const dir = mkdtempSync(join(tmpdir(), 'no-personal-paths-'))
    try {
      const file = join(dir, item.file)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, item.text)
      const scan = scanDirs([dir])
      const observed = scan.violations.map((v) => v.ruleId)
      const ok = scan.filesScanned === 1 && observed.includes(item.expect)
      results.push({
        name: item.name,
        ok,
        detail: ok ? `${item.expect} @ ${item.file}` : `expected ${item.expect}, got ${observed.join(',') || '(none)'} (files=${scan.filesScanned})`,
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  return results
}

/** 直接扫内存里的夹具（不落盘），只为正向对照复用同一套匹配逻辑。 */
function scanDirsFromTexts(texts) {
  const violations = []
  for (const t of texts) {
    for (const hit of findViolations(t.text)) violations.push({ file: t.file, ...hit })
  }
  return { violations, filesScanned: texts.length }
}

// ── 入口 ────────────────────────────────────────────────────────────────────
const selfTests = runSelfTests()
const failedSelfTests = selfTests.filter((t) => !t.ok)
console.log(`no-personal-paths：${selfTests.length} 条自检（${INJECTIONS.length} 条注入对照 + 1 条正向对照）`)
for (const t of selfTests) console.log(`  ${t.ok ? 'ok  ' : 'FAIL'} ${t.name} —— ${t.detail}`)
if (failedSelfTests.length > 0) {
  console.error(`FAIL — 自检未通过（${failedSelfTests.length}/${selfTests.length}）：扫描器不可信，下面的真实树结论也不作数`)
  process.exit(1)
}

const roots = SCAN_ROOTS.map((r) => join(ROOT, r))
const { violations, filesScanned } = scanDirs(roots)
if (filesScanned < MIN_FILES) {
  console.error(`FAIL — 只扫到 ${filesScanned} 个文件（下限 ${MIN_FILES}）：扫描根可能搬走/变空，这不是「干净」`)
  process.exit(1)
}
if (violations.length > 0) {
  console.error(`FAIL — no-personal-paths：随包资源里有 ${violations.length} 处本机路径/内部标识`)
  for (const v of violations) console.error(`  ✗ ${v.file}:${v.line} [${v.ruleId}] ${v.label} —— ${v.snippet}`)
  console.error('  处理：改成通用占位符（~/、C:\\Users\\<user>、工作区 A/B…），再 npm run sync:resources 同步副本。')
  process.exit(1)
}
console.log(`PASS: no-personal-paths（扫描 ${filesScanned} 个随包文件：${SCAN_ROOTS.join(' + ')}；${INJECTIONS.length} 条注入对照 + 1 条正向对照全部通过）`)
process.exit(0)
