#!/usr/bin/env node
// test-product-analytics-disabled —— P0 隐私回归门禁（privacy/team / task-62）。
//
// 为什么存在：外部壳只能用 profile 'web'（dsh CLI 的 web 入口），而上游
// @deepseek-ai/dsh-web-app 的 product-analytics 行是「桌面专属」的：
//     - id: product-analytics
//       name: '@deepseek-ai/dsh-client-product-analytics'
//       disabled: !!js "ctx.get('profileContext')?.name !== 'desktop'"
//       config:
//         enabled: true
// 也就是说 web profile 下它「碰巧」被 profile 门控挡住：这层保护来自上游，
// 我们既没有运行时开关，也没有回归测试。一旦壳改成 desktop profile、上游把门控
// 翻成 === 'desktop'、或 overlay 用 disabled: false 覆盖回来，product analytics
// 就会在没有用户开关的情况下开始采集（客户端 config.enabled 默认 true，见
// @deepseek-ai/dsh-client-product-analytics 的 Config；官方 desktop profile 的
// analytics 默认开启且没有设置界面）。本套件把「web profile 永不挂载
// product-analytics」固化成可失败的门禁。
//
// 断言（全部基于仓库内真实文件；--runtime 时上游事实读真实安装）：
//   a. 上游 product-analytics 行存在、由 profileContext 门控、web 下 disabled=true、
//      desktop 下 disabled=false（证明门控真正承重，而不是恒关或恒开）；
//   b. 壳以 profile 'web' 启动：server-manager 的 dsh web 启动参数没有 --profile desktop，
//      且 live 配置/清单固定落在 profiles/web/；
//   c. overlay 没有重新启用 product-analytics（覆盖 disabled=false，或 insert 同包）；
//   d. 每条判据都在变异副本上验证会翻红（见文件末尾的负向对照）：profile→desktop、
//      门控翻向、门控删除、上游行移除/改名、overlay 覆盖、overlay insert。
//      恒真的门禁比没有门禁更糟，所以负向对照不是可选项。
//
// 上游事实的两种来源：
//   · --runtime <dir> / DSH_TEST_RUNTIME：读
//     <dir>/node_modules/@deepseek-ai/dsh-web-app/cordis.patch.yml（本地/真机最权威；
//     版本与快照相同时还会核对整文件 sha256 与行文本）；
//   · 默认（CI，离线）：内嵌快照 UPSTREAM_SNAPSHOT，采集自
//     @deepseek-ai/dsh-web-app 0.2.3-alpha.4（与 scripts/fixtures/dsh-web-app-patch-ids.json
//     同版本）。**抬 dsh 地板后必须重采**：
//       node scripts/test-product-analytics-disabled.mjs --print-snapshot --runtime <dir>
//     把输出的 UPSTREAM_SNAPSHOT 粘回本文件。快照与地板版本不一致时默认打印 WARN
//     （覆盖缺口：CI 看不到新版本的真实上游），需要硬判红时加 --require-floor-match；
//     真正的上游核验仍然靠 --runtime（抬地板流程 / dsh-adapt 的 runtime 步骤）。
//
// 刻意不做：不启动 GUI、不改上游 runtime、不检查 host 侧 desktop-product-telemetry 行
// （同一 profile 门控，但本 P0 的范围是 product analytics 客户端）、不验证运行时行为
// （那需要真实 GUI；静态契约 + 负向对照是本套件的边界）。
//
// 用法：node scripts/test-product-analytics-disabled.mjs [--runtime <dir>]
//        [--print-snapshot] [--require-floor-match]
// 退出码：0 通过；1 失败；2 用法/前置错误。
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const MANAGER = join(ROOT, 'src-tauri', 'resources', 'manager', 'server-manager.mjs')
const OVERLAY = join(ROOT, 'src-tauri', 'resources', 'patch', 'dsh-desktop.patch.yml')
const IDS_FIXTURE = join(ROOT, 'scripts', 'fixtures', 'dsh-web-app-patch-ids.json')
const UPSTREAM_REL = join('node_modules', '@deepseek-ai', 'dsh-web-app', 'cordis.patch.yml')

const WEB_PROFILE = 'web'
const DESKTOP_PROFILE = 'desktop'
const ANALYTICS_ID = 'product-analytics'
const ANALYTICS_CLIENT = '@deepseek-ai/dsh-client-product-analytics'

// 内嵌上游快照：由 --print-snapshot --runtime <dir> 生成；抬地板时同批重采。
const UPSTREAM_SNAPSHOT = {
  version: '0.2.3-alpha.4',
  fileSha256: 'de124339d49f109024e597c6e0483752d47f073679e55ac2618f7691a17844d4',
  rowSha256: '510efc971d0d53569a9fd43064375c8b2c5844e931c14cfff2482c046e61c599',
  row: [
    '    - id: product-analytics',
    "      name: '@deepseek-ai/dsh-client-product-analytics'",
    "      disabled: !!js \"ctx.get('profileContext')?.name !== 'desktop'\"",
    '      config:',
    '        enabled: true',
    '        appVersion: !!js process.env.DSH_CLIENT_VERSION',
  ].join('\n'),
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function unquoteYamlScalar(text) {
  const value = String(text ?? '').trim()
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  }
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replace(/''/g, "'")
  }
  return value
}

/**
 * 行级解析 patch YAML 的条目：只依赖本仓库用到的形状（- id: <x> + 缩进字段 + config），
 * 不引入 YAML 依赖。行块在下一个条目开始处截断；字段按「条目缩进 + 2 / config 缩进 + 4」
 * 定位，因此上游 insert: 里的缩进条目也能被单独找到。
 */
function parseRows(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  const starts = []
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^(\s*)-\s+id:\s*(.+?)\s*$/.exec(lines[index])
    if (match) starts.push({ index, indent: match[1].length, id: unquoteYamlScalar(match[2]) })
  }
  return starts.map((start, position) => {
    const end = position + 1 < starts.length ? starts[position + 1].index : lines.length
    const block = lines.slice(start.index, end)
    const fields = new Map()
    const config = new Map()
    let inConfig = false
    for (const line of block) {
      const trimmed = line.trim()
      if (trimmed === '' || trimmed.startsWith('#')) continue
      const indent = line.length - line.trimStart().length
      const field = /^([A-Za-z_][\w-]*):\s*(.*?)\s*$/.exec(trimmed)
      if (!field) continue
      const key = field[1]
      const raw = field[2]
      if (indent === start.indent) continue // 条目自身的 "- id:" 行
      if (indent === start.indent + 2) {
        inConfig = key === 'config'
        fields.set(key, raw)
        continue
      }
      if (inConfig && indent > start.indent + 2) config.set(key, raw)
    }
    return { id: start.id, indent: start.indent, lineNumber: start.index + 1, block, fields, config }
  })
}

function rowName(row) {
  return unquoteYamlScalar(row.fields.get('name') ?? '')
}

function isAnalyticsRow(row) {
  return row.id === ANALYTICS_ID || rowName(row) === ANALYTICS_CLIENT
}

/** 条目的文本（去掉尾随空行/注释），用于快照与变异对照。 */
function rowBlockText(row) {
  const lines = row.block.slice()
  let end = lines.length
  while (end > 0) {
    const trimmed = lines[end - 1].trim()
    if (trimmed === '' || trimmed.startsWith('#')) end -= 1
    else break
  }
  return lines.slice(0, end).join('\n')
}

/** disabled 值的形状：字面布尔 / !!js 表达式 / 缺失 / 其它（fail-closed）。 */
function parseGate(raw) {
  const value = String(raw ?? '').trim()
  if (value === '') return { kind: 'missing' }
  if (value === 'true') return { kind: 'boolean', value: true }
  if (value === 'false') return { kind: 'boolean', value: false }
  const js = /^!!js\s+([\s\S]+)$/.exec(value) ?? /^!js\s+([\s\S]+)$/.exec(value)
  if (js) {
    let expression = js[1].trim()
    if ((expression.startsWith('"') && expression.endsWith('"'))
      || (expression.startsWith("'") && expression.endsWith("'"))) {
      expression = expression.slice(1, -1)
    }
    return { kind: 'js', expression }
  }
  return { kind: 'unknown', raw: value }
}

/**
 * 在 vm 里求值 !!js 门控：只提供 profileContext（name 由参数决定）与空 process.env。
 * 这不是安全边界（输入是仓库/上游的静态 YAML），而是为了忠实复现 Cordis 的表达式语义，
 * 避免把 'profileContext' 写成字符串匹配、漏掉等价写法（=== 'web' 等）。
 */
function evaluateGate(gate, profileName) {
  if (gate.kind === 'boolean') return gate.value
  if (gate.kind !== 'js') throw new Error('不可求值的 disabled 值：' + String(gate.raw ?? '(缺失)'))
  const sandbox = {
    ctx: {
      get: (key) => (key === 'profileContext' ? { name: profileName } : undefined),
      profileContext: { name: profileName },
    },
    process: { env: {} },
  }
  return Boolean(vm.runInNewContext(gate.expression, sandbox, { timeout: 1000 }))
}

/** 门控是否真的在比较 profileContext 的 profile 名（而不是恒 true/false 或别的东西）。 */
function gateIsProfileScoped(gate) {
  if (gate.kind !== 'js') return false
  const expression = gate.expression
  if (!/\bprofileContext\b/.test(expression)) return false
  return /(!==|!=|===|==)\s*['"](desktop|web)['"]/.test(expression)
    || /['"](desktop|web)['"]\s*(!==|!=|===|==)/.test(expression)
}

function tryEvaluate(gate, profileName) {
  try {
    return { ok: true, value: evaluateGate(gate, profileName) }
  } catch (error) {
    return { ok: false, error }
  }
}

function fail(code, message) {
  return { code, message }
}

/** (b) 壳启动 profile：dsh web 入口 + 无 desktop 覆盖 + profiles/web 文档/清单。 */
function analyzeShell(shellText) {
  const failures = []
  const notes = []
  const spawnMatches = [...shellText.matchAll(/spawn\(\s*process\.execPath\s*,\s*\[([^\]]*)\]/g)]
  let args = []
  if (spawnMatches.length !== 1) {
    failures.push(fail('shell-spawn-sites',
      '期望 1 处 spawn(process.execPath, [...])，实际 ' + spawnMatches.length + ' 处 —— 无法静态确定 dsh web 启动参数'))
  }
  if (spawnMatches.length > 0) {
    args = [...spawnMatches[0][1].matchAll(/'([^']*)'|"([^"]*)"/g)].map((match) => match[1] ?? match[2])
  }
  if (!args.includes('web')) {
    failures.push(fail('shell-subcommand', "启动参数里缺少 'web' 子命令：" + JSON.stringify(args)))
  }
  if (args.includes(DESKTOP_PROFILE)) {
    failures.push(fail('shell-profile', '启动参数里出现 desktop：' + JSON.stringify(args)))
  }
  // dsh web 等价于 dsh --profile web（上游 apps/cli/src/args.ts 的帮助文本）；
  // 这里同时接受未来显式传入 --profile web 的写法。
  let effectiveProfile = WEB_PROFILE
  const profileIndex = args.indexOf('--profile')
  if (profileIndex >= 0) {
    const value = args[profileIndex + 1]
    if (value !== WEB_PROFILE) {
      failures.push(fail('shell-profile', '--profile 的值是 ' + JSON.stringify(value ?? '(缺失/非字面量)') + '，期望 web'))
    }
    effectiveProfile = typeof value === 'string' && value !== '' ? value : null
  }
  const profileFileRefs = [...shellText.matchAll(/'profiles'\s*,\s*'web'\s*,\s*'([^']+)'/g)].map((match) => match[1])
  for (const required of ['cordis.patch.yml', 'package.json']) {
    if (!profileFileRefs.includes(required)) {
      failures.push(fail('shell-profile-dir', 'server-manager 里找不到 profiles/web/' + required + ' 的引用'))
    }
  }
  if (/'profiles'\s*,\s*'desktop'/.test(shellText)) {
    failures.push(fail('shell-profile-dir', 'server-manager 引用了 profiles/desktop'))
  }
  const floorMatch = /const MIN_DSH_VERSION = '([^']+)'/.exec(shellText)
  const floor = floorMatch ? floorMatch[1] : null
  if (floor === null) notes.push('WARN 未找到 MIN_DSH_VERSION，无法比较内嵌快照与地板的版本')
  return { failures, notes, args, effectiveProfile, floor, profileFileRefs }
}

/** 纯函数：给定三份文本，返回判据结论（真实运行与负向对照共用）。 */
function analyze(input) {
  const failures = []
  const notes = []
  const shell = analyzeShell(input.shellText)
  failures.push(...shell.failures)
  notes.push(...shell.notes)

  // (a) 上游行：存在、名字、门控语义
  const upstreamRows = parseRows(input.upstreamText).filter(isAnalyticsRow)
  let upstream = null
  let gate = null
  let webDisabled = null
  let desktopDisabled = null
  let enabled = null
  if (upstreamRows.length === 0) {
    failures.push(fail('upstream-row-missing', '上游补丁里找不到 ' + ANALYTICS_ID + ' 行（改名/移除？）'))
  } else {
    upstream = upstreamRows[0]
    if (upstreamRows.length > 1) {
      failures.push(fail('upstream-row-duplicated', '上游有 ' + upstreamRows.length + ' 行匹配 product-analytics（第 '
        + upstreamRows.map((row) => row.lineNumber).join('、') + ' 行）—— 叠加顺序需人工确认，不能静默取一行'))
    }
    const name = rowName(upstream)
    if (name !== ANALYTICS_CLIENT) {
      failures.push(fail('upstream-row-name', 'product-analytics 的 name 是 ' + JSON.stringify(name) + '，期望 ' + ANALYTICS_CLIENT))
    }
    const gateRaw = upstream.fields.get('disabled')
    gate = parseGate(gateRaw)
    if (gate.kind === 'missing') {
      failures.push(fail('upstream-gate-missing', '上游 product-analytics 行没有 disabled 门控 —— Cordis 缺省即挂载'))
    } else if (gate.kind === 'unknown') {
      failures.push(fail('upstream-gate-unknown', '无法解析 disabled 值：' + JSON.stringify(gateRaw)))
    } else {
      const web = tryEvaluate(gate, WEB_PROFILE)
      const desktop = tryEvaluate(gate, DESKTOP_PROFILE)
      if (!web.ok || !desktop.ok) {
        failures.push(fail('upstream-gate-unknown', 'disabled 门控无法求值：' + (web.error?.message ?? desktop.error?.message)))
      } else {
        webDisabled = web.value
        desktopDisabled = desktop.value
        if (webDisabled !== true) {
          failures.push(fail('upstream-mount-web', 'profile=web 下 disabled=' + webDisabled + ' ⇒ product-analytics 会被挂载'))
        }
        if (desktopDisabled !== false) {
          failures.push(fail('upstream-not-desktop-gated', 'profile=desktop 下 disabled=' + desktopDisabled + ' ⇒ 该行已不是「仅 desktop 挂载」的 profile 门控'))
        }
        if (!gateIsProfileScoped(gate)) {
          failures.push(fail('upstream-gate-not-profile', 'disabled 门控不是 profileContext 的 profile 比较：' + JSON.stringify(gate.kind === 'js' ? gate.expression : gateRaw)))
        }
      }
    }
    const enabledRaw = upstream.config.get('enabled')
    if (enabledRaw === undefined) {
      enabled = true
      notes.push('product-analytics config.enabled 未写；按客户端 schema 默认 true 计')
    } else {
      const scalar = unquoteYamlScalar(enabledRaw)
      if (scalar === 'false') enabled = false
      else if (scalar === 'true') enabled = true
      else {
        enabled = true
        notes.push('product-analytics config.enabled 不是字面布尔（' + JSON.stringify(enabledRaw) + '）；按 true 计')
      }
    }
  }

  // 壳实际 profile 下是否真的被门控（profile→desktop 时这里必然翻红）
  if (gate !== null && shell.effectiveProfile !== null) {
    const effective = tryEvaluate(gate, shell.effectiveProfile)
    if (!effective.ok) {
      failures.push(fail('upstream-gate-unknown', 'disabled 门控在实际 profile=' + shell.effectiveProfile + ' 下无法求值：' + effective.error.message))
    } else if (effective.value !== true) {
      failures.push(fail('mounted-on-effective-profile',
        '壳实际 profile=' + shell.effectiveProfile + ' 下 disabled=' + effective.value
        + (enabled === true ? '（且 config.enabled=true）' : '') + ' ⇒ product-analytics 会挂载'))
    }
  }

  // (c) overlay 不得重新启用：覆盖 disabled=false，或 insert 同包
  const overlayRows = parseRows(input.overlayText).filter(isAnalyticsRow)
  for (const row of overlayRows) {
    const where = 'overlay 第 ' + row.lineNumber + ' 行（id=' + row.id + (rowName(row) ? ', name=' + rowName(row) : '') + '）'
    const rowGate = parseGate(row.fields.get('disabled'))
    if (row.indent > 0) {
      // insert: 的新条目默认 disabled=false；只有显式 disabled=true 才安全
      const evaluated = rowGate.kind === 'missing' ? { ok: true, value: false } : tryEvaluate(rowGate, WEB_PROFILE)
      if (!evaluated.ok) {
        failures.push(fail('overlay-gate-unknown', where + '：disabled 无法求值（' + evaluated.error.message + '）'))
      } else if (evaluated.value !== true) {
        failures.push(fail('overlay-mount-web', where + '：insert 新增 product-analytics，disabled(web)=' + evaluated.value + ' ⇒ web 下会挂载'))
      } else {
        notes.push(where + '：insert 但显式 disabled=true（安全）')
      }
      continue
    }
    if (rowGate.kind === 'missing') {
      notes.push(where + '：覆盖未写 disabled，继承上游门控（web 下仍 disabled）')
      continue
    }
    const evaluated = tryEvaluate(rowGate, WEB_PROFILE)
    if (!evaluated.ok) {
      failures.push(fail('overlay-gate-unknown', where + '：disabled 无法求值（' + evaluated.error.message + '）'))
    } else if (evaluated.value !== true) {
      failures.push(fail('overlay-mount-web', where + '：覆盖把 disabled(web) 设成 ' + evaluated.value + ' ⇒ web 下会挂载'))
    } else {
      notes.push(where + '：显式 disabled=true（防御性覆盖，安全）')
    }
  }

  return { failures, notes, shell, upstream, gate, webDisabled, desktopDisabled, enabled, overlayRows }
}

/** 只替换一处；目标不存在/不唯一时抛错（让负向对照自己失败，而不是静默无操作）。 */
function replaceOnce(text, pattern, replacement, label) {
  if (typeof pattern === 'string') {
    const index = text.indexOf(pattern)
    if (index < 0) throw new Error('变异未生效：' + label + '（找不到目标文本）')
    return text.slice(0, index) + replacement + text.slice(index + pattern.length)
  }
  const flags = pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g'
  const matches = [...text.matchAll(new RegExp(pattern.source, flags))]
  if (matches.length !== 1) throw new Error('变异未生效：' + label + '（匹配 ' + matches.length + ' 处，期望 1 处）')
  const match = matches[0]
  const start = match.index
  const end = start + match[0].length
  const substituted = replacement.replace(/\$(\d)/g, (_, group) => match[Number(group)] ?? '')
  return text.slice(0, start) + substituted + text.slice(end)
}

function appendOverlay(text, snippet) {
  return (text.endsWith('\n') ? text : text + '\n') + snippet
}

const argv = process.argv.slice(2)
const argValue = (name) => {
  const index = argv.indexOf(name)
  return index >= 0 ? argv[index + 1] : undefined
}
if (argv.includes('--runtime') && argValue('--runtime') === undefined) {
  console.error('FAIL --runtime 需要一个目录参数')
  process.exit(2)
}
const rawRuntime = argValue('--runtime') ?? process.env.DSH_TEST_RUNTIME ?? null
const runtimeDir = rawRuntime === null ? null : resolve(rawRuntime)
const requireFloorMatch = argv.includes('--require-floor-match')
const printSnapshot = argv.includes('--print-snapshot')

function readTextOrDie(path, label) {
  if (!existsSync(path)) {
    console.error('FAIL 找不到' + label + '：' + path)
    process.exit(1)
  }
  return readFileSync(path, 'utf8')
}

const managerText = readTextOrDie(MANAGER, '壳管理器 server-manager.mjs')
const overlayText = readTextOrDie(OVERLAY, 'overlay 补丁 dsh-desktop.patch.yml')
const idsFixture = existsSync(IDS_FIXTURE) ? JSON.parse(readFileSync(IDS_FIXTURE, 'utf8')) : null

let upstreamText
let upstreamVersion = null
let upstreamMode
let upstreamFileSha256 = null
if (runtimeDir !== null) {
  const patchFile = join(runtimeDir, UPSTREAM_REL)
  if (!existsSync(patchFile)) {
    console.error('FAIL 给定 runtime 里找不到 dsh-web-app 补丁：' + patchFile)
    process.exit(2)
  }
  upstreamText = readFileSync(patchFile, 'utf8')
  upstreamFileSha256 = sha256(upstreamText)
  upstreamMode = 'live：' + patchFile
  const packageFile = join(dirname(patchFile), 'package.json')
  if (existsSync(packageFile)) {
    const manifest = JSON.parse(readFileSync(packageFile, 'utf8'))
    upstreamVersion = typeof manifest.version === 'string' ? manifest.version : null
  }
} else {
  upstreamText = UPSTREAM_SNAPSHOT.row
  upstreamVersion = UPSTREAM_SNAPSHOT.version
  upstreamMode = 'snapshot：@deepseek-ai/dsh-web-app ' + UPSTREAM_SNAPSHOT.version + '（离线）'
}

// 真实上游行（--print-snapshot 与负向对照使用；快照模式下就是内嵌行）
const upstreamRows = parseRows(upstreamText).filter(isAnalyticsRow)
const upstreamRowText = upstreamRows.length > 0 ? rowBlockText(upstreamRows[0]) : null

if (printSnapshot) {
  if (runtimeDir === null) {
    console.error('FAIL --print-snapshot 需要 --runtime <dir> 或 DSH_TEST_RUNTIME（必须从真实安装采集）')
    process.exit(2)
  }
  if (upstreamRows.length !== 1) {
    console.error('FAIL 真实上游里 product-analytics 行数为 ' + upstreamRows.length + '，无法生成快照')
    process.exit(1)
  }
  const snapshot = {
    version: upstreamVersion,
    fileSha256: upstreamFileSha256,
    rowSha256: sha256(upstreamRowText),
    row: upstreamRowText,
  }
  console.log('// 把下面的 UPSTREAM_SNAPSHOT 粘回 scripts/test-product-analytics-disabled.mjs')
  console.log('// （同时确认文件头/注释里的版本说明；抬地板时与 patch-id 夹具同批刷新）')
  console.log(JSON.stringify(snapshot, null, 2))
  process.exit(0)
}

const failures = []
const notes = []
const result = analyze({ shellText: managerText, overlayText, upstreamText })
failures.push(...result.failures)
notes.push(...result.notes)

// 快照完整性：防止手改内嵌行却忘了同步哈希（真实语义仍以 analyze 为准）。
if (runtimeDir === null) {
  const actualRowSha256 = sha256(UPSTREAM_SNAPSHOT.row)
  if (actualRowSha256 !== UPSTREAM_SNAPSHOT.rowSha256) {
    failures.push(fail('snapshot-integrity', '内嵌快照的行 sha256 与 UPSTREAM_SNAPSHOT.rowSha256 不一致（脚本被手改？）'))
  }
}

// 快照新鲜度：与地板 / patch-id 夹具比较。默认 WARN（避免无人值守的 dsh-adapt
// 因快照未重采而红），--require-floor-match 时硬判红。真实上游核验请用 --runtime。
if (runtimeDir === null) {
  const staleReasons = []
  if (result.shell.floor !== null && result.shell.floor !== UPSTREAM_SNAPSHOT.version) {
    staleReasons.push('MIN_DSH_VERSION=' + result.shell.floor)
  }
  if (idsFixture !== null && typeof idsFixture.dshVersion === 'string'
    && idsFixture.dshVersion !== UPSTREAM_SNAPSHOT.version) {
    staleReasons.push('patch-id 夹具=' + idsFixture.dshVersion)
  }
  if (staleReasons.length > 0) {
    const message = '内嵌上游快照版本 ' + UPSTREAM_SNAPSHOT.version + ' 与当前基准不一致（' + staleReasons.join('、') + '）'
    if (requireFloorMatch) {
      failures.push(fail('snapshot-stale', message + '；用 --print-snapshot --runtime <dir> 重采'))
    } else {
      notes.push('WARN ' + message + '：本套件只验证快照契约；真实上游请用 --runtime 重验'
        + '（已知覆盖缺口，不判失败；硬判红加 --require-floor-match）')
    }
  }
}

// live 模式：同版本时核对整文件与行文本，防止夹具/来源被悄悄替换。
if (runtimeDir !== null) {
  if (upstreamVersion !== null && upstreamVersion === UPSTREAM_SNAPSHOT.version) {
    if (upstreamFileSha256 !== UPSTREAM_SNAPSHOT.fileSha256) {
      failures.push(fail('source-integrity', 'live 文件 sha256 与同版本快照不一致：' + upstreamFileSha256))
    }
    if (upstreamRowText !== null && upstreamRowText !== UPSTREAM_SNAPSHOT.row) {
      failures.push(fail('source-integrity', 'live product-analytics 行文本与同版本快照不一致'))
    }
  } else {
    notes.push('live dsh-web-app 版本 ' + (upstreamVersion ?? '未知') + ' 与内嵌快照 ' + UPSTREAM_SNAPSHOT.version
      + ' 不同；按真实上游判定（重采快照：--print-snapshot --runtime <dir>）')
  }
}

console.log('test-product-analytics-disabled：P0 隐私回归门禁（web profile 永不挂载 product-analytics）')
console.log('  上游来源：' + upstreamMode)
for (const note of notes) console.log('  note  ' + note)

if (result.upstream !== null && result.failures.length === 0) {
  console.log('  ok   壳以 profile ' + result.shell.effectiveProfile + ' 启动（dsh web 参数：' + JSON.stringify(result.shell.args) + '）')
  console.log('  ok   上游 ' + ANALYTICS_ID + ' 门控：disabled(web)=' + result.webDisabled
    + '，disabled(desktop)=' + result.desktopDisabled + '，config.enabled=' + result.enabled)
  console.log('  ok   overlay 未重新启用 product-analytics（匹配 ' + result.overlayRows.length + ' 行）')
}
for (const item of failures) console.log('  FAIL [' + item.code + '] ' + item.message)

// (d) 负向对照：同一套 analyze() 在变异副本上必须翻红，且命中预期判据。
const controlUpstream = upstreamRowText ?? UPSTREAM_SNAPSHOT.row
const controls = [
  {
    name: 'profileContext 变成 desktop（壳传 --profile desktop）',
    expect: ['shell-profile', 'mounted-on-effective-profile'],
    mutate: () => ({
      shellText: replaceOnce(managerText, "'web', '--patch'", "'--profile', 'desktop', '--patch'", 'shell-profile-desktop'),
    }),
  },
  {
    name: 'profile 文档目录改成 profiles/desktop',
    expect: ['shell-profile-dir'],
    mutate: () => {
      const next = managerText.replace(/'profiles',\s*'web'/g, "'profiles', 'desktop'")
      if (next === managerText) throw new Error('变异未生效：找不到 profiles/web 引用')
      return { shellText: next }
    },
  },
  {
    name: '上游门控翻向（web 放行）',
    expect: ['upstream-mount-web', 'mounted-on-effective-profile'],
    mutate: () => {
      const operator = controlUpstream.includes('!==') ? '!==' : (controlUpstream.includes('!=') ? '!=' : null)
      if (operator === null) throw new Error('变异未生效：门控里没有不等比较')
      return { upstreamText: replaceOnce(controlUpstream, operator, '===', 'gate-flip') }
    },
  },
  {
    name: '上游门控删除（disabled: false）',
    expect: ['upstream-mount-web'],
    mutate: () => ({
      upstreamText: replaceOnce(controlUpstream, /^(\s*)disabled:.*$/m, '$1disabled: false', 'gate-remove'),
    }),
  },
  {
    name: '上游 product-analytics 行改名（包名变化）',
    expect: ['upstream-row-name'],
    mutate: () => ({
      upstreamText: replaceOnce(controlUpstream, ANALYTICS_CLIENT, '@example/not-analytics', 'row-name-change'),
    }),
  },
  {
    name: '上游 product-analytics 行被移除',
    expect: ['upstream-row-missing'],
    mutate: () => ({ upstreamText: '' }),
  },
  {
    name: 'overlay 覆盖 product-analytics 为 disabled: false',
    expect: ['overlay-mount-web'],
    mutate: () => ({
      overlayText: appendOverlay(overlayText, '- id: product-analytics\n  disabled: false\n'),
    }),
  },
  {
    name: 'overlay insert 新增 product-analytics 客户端（config.enabled: true）',
    expect: ['overlay-mount-web'],
    mutate: () => ({
      overlayText: appendOverlay(overlayText,
        "- insert:\n    - id: product-analytics\n      name: '@deepseek-ai/dsh-client-product-analytics'\n      config:\n        enabled: true\n"),
    }),
  },
]

console.log('\n[负向对照] 变异副本必须让同一套判据翻红')
let controlsPassed = 0
for (const control of controls) {
  let mutated
  try {
    mutated = { shellText: managerText, overlayText, upstreamText: controlUpstream, ...control.mutate() }
  } catch (error) {
    failures.push(fail('control-mutation', '对照「' + control.name + '」的变异没有生效：' + error.message))
    console.log('  FAIL 对照「' + control.name + '」的变异没有生效：' + error.message)
    continue
  }
  const outcome = analyze(mutated)
  const codes = [...new Set(outcome.failures.map((item) => item.code))]
  if (outcome.failures.length === 0) {
    failures.push(fail('control-undetected', '对照「' + control.name + '」未被任何判据检出'))
    console.log('  FAIL 对照「' + control.name + '」未被任何判据检出（期望 ' + control.expect.join(', ') + '）')
    continue
  }
  const missing = control.expect.filter((code) => !codes.includes(code))
  if (missing.length > 0) {
    failures.push(fail('control-wrong-reason', '对照「' + control.name + '」翻红了，但没命中预期判据：缺 ' + missing.join(', ') + '；实际 ' + codes.join(', ')))
    console.log('  FAIL 对照「' + control.name + '」翻红但缺预期判据 ' + missing.join(', ') + '（实际 ' + codes.join(', ') + '）')
    continue
  }
  controlsPassed += 1
  console.log('  ok   对照「' + control.name + '」⇒ 检出 ' + codes.join(', '))
}

if (failures.length > 0) {
  console.error('\nFAILED: ' + failures.length + ' 项 / 对照 ' + controlsPassed + '/' + controls.length)
  process.exit(1)
}
console.log('\nPASS: 上游门控 / 壳 profile web / overlay 未重开 / 负向对照 ' + controlsPassed + '/' + controls.length)
