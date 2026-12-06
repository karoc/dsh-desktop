#!/usr/bin/env node
// 诊断包套件（scripts/test-export-diagnostics.mjs）：合成夹具 + 端到端 + 负向对照。
//
// 断言分四层，任何一层失效都必须变红：
//   1. 纯函数：脱敏/leak gate/zip/WebView2 解析（CLI 的 --self-test 也覆盖一遍）；
//   2. 端到端夹具：临时 runtime（含 token/cookie/Authorization/绝对路径/会话/settings 密文），
//      预览不落盘、--consent 才落盘、zip 里逐条扫描秘密标记必须缺席、权限 0600；
//   3. 负向对照：拆掉脱敏 ⇒ --self-test 必红；拆掉 consent ⇒ 无 --consent 也落盘（违例可观测）；
//      同时拆掉脱敏+leak gate ⇒ 落盘 zip 含秘密，独立扫描必须抓到；
//      往源码注入 fetch ⇒ 静态网络扫描必须抓到；
//   4. 契约：不改真实用户数据；所有临时目录在 finally 里删除。
//
// 运行：node scripts/test-export-diagnostics.mjs
// 说明：本套件不联网、不读真实 runtime（全部 --runtime-dir/--resource-dir 指向临时夹具）。

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import * as diag from './export-diagnostics.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const SCRIPT = join(ROOT, 'scripts', 'export-diagnostics.mjs')
const REPO_VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version

let passed = 0
let failed = 0

function ok(condition, name) {
  if (condition) {
    passed += 1
    process.stdout.write('  ok   ' + name + '\n')
  } else {
    failed += 1
    process.stderr.write('  FAIL ' + name + '\n')
  }
}

function section(name) {
  process.stdout.write('\n# ' + name + '\n')
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

// 独立 CRC32（不复用被测模块的实现，避免"自证"）。
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1)
    table[n] = c >>> 0
  }
  return table
})()
function crc32(buffer) {
  let crc = 0xFFFFFFFF
  for (let i = 0; i < buffer.length; i += 1) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xFF] ^ (crc >>> 8)
  return (crc ^ 0xFFFFFFFF) >>> 0
}

// 独立 ZIP reader：校验签名/大小/CRC，再解压出每个条目。
function parseZip(buffer) {
  let eocd = -1
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 22 - 65535); i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054B50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('zip: end-of-central-directory not found')
  const count = buffer.readUInt16LE(eocd + 10)
  let p = buffer.readUInt32LE(eocd + 16)
  const entries = new Map()
  for (let i = 0; i < count; i += 1) {
    if (buffer.readUInt32LE(p) !== 0x02014B50) throw new Error('zip: bad central directory signature')
    const method = buffer.readUInt16LE(p + 10)
    const crc = buffer.readUInt32LE(p + 16)
    const compressedSize = buffer.readUInt32LE(p + 20)
    const uncompressedSize = buffer.readUInt32LE(p + 24)
    const nameLength = buffer.readUInt16LE(p + 28)
    const extraLength = buffer.readUInt16LE(p + 30)
    const commentLength = buffer.readUInt16LE(p + 32)
    const localOffset = buffer.readUInt32LE(p + 42)
    const name = buffer.toString('utf8', p + 46, p + 46 + nameLength)
    if (buffer.readUInt32LE(localOffset) !== 0x04034B50) throw new Error('zip: bad local header for ' + name)
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const start = localOffset + 30 + localNameLength + localExtraLength
    const raw = buffer.subarray(start, start + compressedSize)
    const data = method === 8 ? inflateRawSync(raw) : raw
    if (data.length !== uncompressedSize) throw new Error('zip: size mismatch for ' + name)
    if (crc32(data) !== crc) throw new Error('zip: crc mismatch for ' + name)
    entries.set(name, data)
    p += 46 + nameLength + extraLength + commentLength
  }
  return entries
}

function zipText(entries) {
  const parts = []
  for (const [name, data] of entries) parts.push(name + '\n' + data.toString('utf8'))
  return parts.join('\n')
}

function fixtureEnv(fixture) {
  return {
    HOME: fixture.root,
    USERPROFILE: fixture.root,
    APPDATA: join(fixture.root, 'AppData', 'Roaming'),
    XDG_DATA_HOME: join(fixture.root, 'xdg'),
    DSH_DESKTOP_REGISTRY: '',
    DSH_DESKTOP_NO_UPDATE: '',
  }
}

function runCli(args, fixture, options = {}) {
  return spawnSync(process.execPath, [options.script ?? SCRIPT].concat(args), {
    cwd: options.cwd ?? ROOT,
    env: Object.assign({}, process.env, fixtureEnv(fixture), options.env ?? {}),
    encoding: 'utf8',
    timeout: 120000,
  })
}

const BASE_ARGS = (fixture) => ['--runtime-dir', fixture.runtime, '--resource-dir', fixture.resources, '--lines', '50']

function buildFixture() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-diag-fixture-'))
  const runtime = join(root, 'runtime')
  const resources = join(root, 'resources')
  const out = join(root, 'out')
  mkdirSync(runtime, { recursive: true })
  mkdirSync(join(runtime, 'reports'), { recursive: true })
  mkdirSync(join(runtime, 'dsh-home', 'profiles', 'web'), { recursive: true })
  mkdirSync(join(runtime, 'dsh-home', 'sessions'), { recursive: true })
  mkdirSync(join(runtime, 'node_modules', '@deepseek-ai', 'dsh', 'lib'), { recursive: true })
  mkdirSync(join(resources, 'manager'), { recursive: true })
  mkdirSync(join(resources, 'patch'), { recursive: true })
  mkdirSync(out, { recursive: true })

  const logLines = []
  for (let i = 1; i <= 255; i += 1) {
    logLines.push('2026-12-06T03:00:' + String(i % 60).padStart(2, '0') + 'Z info line ' + i + ' FIXTURE-OK')
  }
  logLines.push('2026-12-06T03:05:00Z dsh web: http://127.0.0.1:3080/?token=SECRET-TOKEN-abc123')
  logLines.push('2026-12-06T03:05:01Z Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.c2lnbmF0dXJl')
  logLines.push('2026-12-06T03:05:02Z Cookie: dsh-auth=COOKIE-SECRET; theme=dark')
  logLines.push('2026-12-06T03:05:03Z error: open C:\\Users\\alice\\AppData\\Local\\Temp\\dsh.log failed')
  logLines.push('2026-12-06T03:05:04Z error: open /home/alice/.dsh/secret failed')
  logLines.push('2026-12-06T03:05:05Z owner=alice request_id=fixture-1')
  logLines.push('2026-12-06T03:05:06Z upstream=internal-gateway.example user=PROXY-USER-SECRET connected')
  logLines.push('2026-12-06T03:05:07Z provider rejected contact=user@example.com')
  writeFileSync(join(runtime, 'manager.log'), logLines.join('\n') + '\n')
  writeFileSync(join(runtime, 'manager.log.1'), 'ROTATED-LOG-MARKER\n'.repeat(10))
  writeFileSync(join(runtime, 'proxy.json'), JSON.stringify({
    upstream: { enabled: true, protocol: 'socks5', host: 'internal-gateway.example', port: 1080, username: 'PROXY-USER-SECRET', password: 'PROXY-PASS-SECRET' },
    proxiedHosts: ['internal-gateway.example', 'api.deepseek.com'],
    knownHosts: ['internal-gateway.example'],
  }, null, 2) + '\n')
  writeFileSync(join(runtime, 'dsh.json'), JSON.stringify({
    devMode: false,
    preinstalledVersions: { 'dsh-kanban': '0.2.18' },
    quarantinedPatchPlugins: [{ name: 'bad-plugin', reason: 'floor below 0.1.6' }],
  }, null, 2) + '\n')
  writeFileSync(join(runtime, 'dsh-home', 'settings.yaml'), 'providers:\n  deepseek:\n    apiKey: SECRET-SETTINGS-API-KEY\n')
  writeFileSync(join(runtime, 'dsh-home', '.credentials.yaml'), 'password: SECRET-CREDENTIAL\n')
  writeFileSync(join(runtime, 'dsh-home', 'sessions', 'session-1.jsonl'), JSON.stringify({ role: 'user', content: 'PROMPT-MARKER-DO-NOT-INCLUDE' }) + '\n')
  writeFileSync(join(runtime, 'dsh-home', 'profiles', 'web', 'package.json'), JSON.stringify({
    name: 'dsh-profile-web',
    dependencies: {
      '@deepseek-ai/dsh-base': '0.2.3-alpha.4',
      'dsh-kanban': '0.2.18',
      '@karoc/dsh-smoothly-opencode-session': '0.2.1',
    },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-kanban'] } },
  }, null, 2) + '\n')
  writeFileSync(join(runtime, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.3-alpha.4' }) + '\n')
  writeFileSync(join(runtime, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), '// fixture entry\n')
  writeFileSync(join(runtime, 'reports', 'manager-report-1.json'), '{"reason":"DUMP-CONTENT-MARKER"}\n')
  writeFileSync(join(runtime, 'reports', 'dshweb-hang-1.dmp'), Buffer.alloc(4096, 7))
  writeFileSync(join(resources, 'manager', 'server-manager.mjs'), '// fixture manager\n')
  writeFileSync(join(resources, 'patch', 'dsh-desktop.patch.yml'), 'fixture: true\n')
  return { root, runtime, resources, out }
}

function mutateSource(fixture, name, replacements) {
  let source = readFileSync(SCRIPT, 'utf8')
  for (const pair of replacements) {
    const from = pair[0]
    const to = pair[1]
    const count = source.split(from).length - 1
    if (count !== 1) throw new Error('mutation anchor for ' + name + ' is not unique (' + count + '): ' + JSON.stringify(from.slice(0, 70)))
    source = source.replace(from, to)
  }
  const dir = join(fixture.root, 'mutants')
  mkdirSync(dir, { recursive: true })
  const target = join(dir, name + '.mjs')
  writeFileSync(target, source)
  return target
}

function unzipCheck(file) {
  const result = spawnSync('unzip', ['-t', file], { encoding: 'utf8', timeout: 30000 })
  if (result.error) return { skipped: true, reason: result.error.code || result.error.message }
  return { skipped: false, status: result.status, output: (result.stdout || '') + (result.stderr || '') }
}
let fixture = null
try {
  fixture = buildFixture()

  // ── 1. 预览（默认）不落盘、不读日志内容 ────────────────────────────────
  section('preview (default, no file)')
  const previewOut = join(fixture.out, 'preview-should-not-exist.zip')
  const preview = runCli(BASE_ARGS(fixture).concat(['--out', previewOut, '--json']), fixture)
  ok(preview.status === 0, 'preview exits 0')
  ok(!existsSync(previewOut), 'preview writes no file even when --out is given')
  let previewJson = null
  try { previewJson = JSON.parse(preview.stdout) } catch { previewJson = null }
  ok(Boolean(previewJson && previewJson.preview === true), 'preview JSON marks preview=true')
  ok(Boolean(previewJson && previewJson.consent === false), 'preview JSON marks consent=false')
  ok(Boolean(previewJson && previewJson.entries.some((entry) => entry.name === 'logs/manager-tail.log')), 'preview lists the manager log tail')
  ok(Boolean(previewJson && previewJson.limits.tailLines === 50), 'preview records the requested tail lines')
  ok(!String(preview.stdout).includes('SECRET-TOKEN'), 'preview does not read log contents (no token in stdout)')

  const humanPreview = runCli(BASE_ARGS(fixture).concat(['--out', previewOut]), fixture)
  ok(humanPreview.status === 0, 'human preview exits 0')
  ok(/PREVIEW/i.test(String(humanPreview.stdout)), 'human preview says PREVIEW')
  ok(/no file has been written/i.test(String(humanPreview.stdout)), 'human preview says no file was written')
  ok(String(humanPreview.stdout).includes('--consent'), 'human preview points at --consent')
  ok(!existsSync(previewOut), 'human preview leaves no file behind')

  const beforeDefault = readdirSync(fixture.root).sort().join(',')
  const defaultPreview = runCli(['--runtime-dir', fixture.runtime, '--resource-dir', fixture.resources], fixture, { cwd: fixture.root })
  ok(defaultPreview.status === 0, 'default preview with no --out exits 0')
  ok(readdirSync(fixture.root).sort().join(',') === beforeDefault, 'default preview creates no zip in the working directory')

  // ── 2. --consent 才写盘；zip 内容与脱敏 ────────────────────────────────
  section('consent-gated bundle')
  const bundlePath = join(fixture.out, 'bundle-a.zip')
  const built = runCli(BASE_ARGS(fixture).concat(['--consent', '--out', bundlePath, '--json']), fixture)
  ok(built.status === 0, '--consent run exits 0')
  ok(existsSync(bundlePath), '--consent creates the bundle')
  const bundleStat = statSync(bundlePath)
  if (process.platform !== 'win32') ok((bundleStat.mode & 0o777) === 0o600, 'bundle file mode is 0600')
  const bundleHash = sha256(readFileSync(bundlePath))
  let resultJson = null
  try { resultJson = JSON.parse(built.stdout) } catch { resultJson = null }
  ok(Boolean(resultJson && resultJson.consent === true), 'result JSON marks consent=true')
  ok(Boolean(resultJson && resultJson.sha256 === bundleHash), 'result JSON sha256 matches the file')
  ok(Boolean(resultJson && resultJson.bytes === bundleStat.size), 'result JSON size matches the file')

  const zip = parseZip(readFileSync(bundlePath))
  const expectedNames = ['README.txt', 'config-summary.json', 'logs/manager-tail.log', 'manifest.json', 'os.json', 'versions.json']
  ok(JSON.stringify([...zip.keys()].sort()) === JSON.stringify(expectedNames.slice().sort()), 'bundle has exactly the documented entries')

  const joined = zipText(zip)
  const forbidden = [
    'SECRET-TOKEN-abc123',
    'COOKIE-SECRET',
    'PROXY-USER-SECRET',
    'PROXY-PASS-SECRET',
    'SECRET-SETTINGS-API-KEY',
    'SECRET-CREDENTIAL',
    'PROMPT-MARKER-DO-NOT-INCLUDE',
    'DUMP-CONTENT-MARKER',
    'ROTATED-LOG-MARKER',
    'internal-gateway.example',
    'user@example.com',
    'C:\\Users\\alice',
    '/home/alice',
    fixture.root,
  ]
  for (const item of forbidden) ok(!joined.includes(item), 'bundle excludes ' + item)

  ok(joined.includes('token=[REDACTED]'), 'URL query credential is replaced')
  ok(joined.includes('Authorization: [REDACTED]'), 'authorization header is replaced')
  ok(joined.includes('Cookie: [REDACTED]'), 'cookie header is replaced')
  ok(joined.includes('%LOCALAPPDATA%'), 'windows local appdata path is tokenized')
  ok(joined.includes('$HOME'), 'posix home path is tokenized')
  ok(joined.includes('FIXTURE-OK'), 'normal log content is retained')

  // ── 3. manifest / versions / config-summary 字段 ───────────────────────
  section('manifest and summaries')
  const manifest = JSON.parse(zip.get('manifest.json').toString('utf8'))
  ok(manifest.consent === true, 'manifest records consent')
  ok(manifest.profile === 'web', 'manifest records the web profile')
  ok(manifest.entries.length === 5, 'manifest inventories every non-manifest entry')
  ok(manifest.entries.some((entry) => entry.name === 'logs/manager-tail.log'), 'manifest inventories the log tail')
  ok(manifest.redaction.total > 0, 'manifest records redaction totals')
  ok((manifest.redaction.rules['url-secret'] || 0) >= 1, 'redaction counted URL credentials')
  ok((manifest.redaction.rules['authorization-header'] || 0) >= 1, 'redaction counted authorization headers')
  ok((manifest.redaction.rules['cookie-header'] || 0) >= 1, 'redaction counted cookie headers')
  ok((manifest.redaction.rules['win-local-appdata'] || 0) >= 1, 'redaction counted windows appdata paths')
  ok((manifest.redaction.rules['posix-home'] || 0) >= 1, 'redaction counted posix home paths')
  ok((manifest.redaction.rules['proxy-host'] || 0) >= 1, 'redaction counted the configured proxy host')
  ok(manifest.logTail.linesIncluded === 50, 'log tail contains exactly the requested 50 lines')
  ok(manifest.logTail.requestedLines === 50, 'log tail records requestedLines')
  ok(manifest.excludedByDesign.length >= 5, 'manifest documents the exclusions')
  ok(!JSON.stringify(manifest).includes('SECRET'), 'manifest contains no fixture secret')
  ok(!JSON.stringify(manifest).includes(fixture.root), 'manifest contains no absolute fixture path')

  const config = JSON.parse(zip.get('config-summary.json').toString('utf8'))
  ok(config.proxy.enabled === true, 'proxy enabled flag summarized')
  ok(config.proxy.protocol === 'socks5', 'proxy protocol summarized')
  ok(config.proxy.hostConfigured === true, 'proxy host presence summarized without the host')
  ok(config.proxy.proxiedHostCount === 2, 'proxied host count summarized')
  ok(config.proxy.knownHostCount === 1, 'known host count summarized')
  ok(config.dshJson.preinstalledVersions['dsh-kanban'] === '0.2.18', 'preinstalled versions summarized')
  ok(config.dshJson.quarantinedPatchPlugins.includes('bad-plugin'), 'quarantined plugin names summarized')
  ok(!JSON.stringify(config).includes('floor below'), 'quarantine reason is not copied')
  ok(config.profileManifest.bundles.includes('dsh-kanban'), 'profile bundles summarized')
  ok(config.profileManifest.dependencies['@karoc/dsh-smoothly-opencode-session'] === '0.2.1', 'scoped package names stay readable (identifier redaction is log-only)')
  const settingsEntry = config.files.find((item) => item.path === 'runtime/dsh-home/settings.yaml')
  ok(Boolean(settingsEntry && settingsEntry.present === true && settingsEntry.bytes > 0), 'settings file presence/size recorded without content')
  const credentialsEntry = config.files.find((item) => item.path === 'runtime/dsh-home/.credentials.yaml')
  ok(Boolean(credentialsEntry && credentialsEntry.present === true), 'credentials file presence recorded without content')
  ok(config.files.some((item) => item.path === 'resources/manager/server-manager.mjs' && item.present === true), 'resource inventory is present')
  ok(config.reports.listed.some((item) => item.name === 'manager-report-1.json'), 'report file names are listed')
  ok(config.reports.listed.some((item) => item.name === 'dshweb-hang-1.dmp'), 'hang dump names are listed')
  ok(config.rotatedLogs.some((item) => item.name === 'manager.log.1'), 'rotated log names are listed')
  ok(config.registry.configured === false, 'custom registry not reported when unset')

  const versions = JSON.parse(zip.get('versions.json').toString('utf8'))
  ok(versions.shell.version === REPO_VERSION, 'shell version read from package.json')
  ok(versions.dsh.version === '0.2.3-alpha.4', 'dsh version read from the runtime')
  ok(versions.dsh.entryOk === true, 'dsh entry point presence recorded')
  ok(versions.node.version === process.version, 'node version recorded')
  ok(typeof versions.webview2.detected === 'boolean', 'WebView2 detection is present and explicit')
  ok(versions.tool.version === diag.TOOL_VERSION, 'tool version recorded')

  const osInfo = JSON.parse(zip.get('os.json').toString('utf8'))
  ok(osInfo.platform === process.platform, 'OS platform recorded')
  ok(osInfo.arch === process.arch, 'OS arch recorded')
  ok(!zipText(zip).includes(hostname()), 'host name absent from every entry')

  const unzipResult = unzipCheck(bundlePath)
  if (unzipResult.skipped) process.stdout.write('  skip unzip -t (unzip unavailable: ' + unzipResult.reason + '); own parser already verified CRC/sizes\n')
  else ok(unzipResult.status === 0, 'unzip -t accepts the bundle')

  // ── 4. 覆盖保护 / --no-logs / 参数契约 ─────────────────────────────────
  section('overwrite, --no-logs and argument contract')
  const overwrite = runCli(BASE_ARGS(fixture).concat(['--consent', '--out', bundlePath]), fixture)
  ok(overwrite.status === 2, 'overwrite attempt exits 2')
  ok(/refusing to overwrite/i.test(String(overwrite.stderr)), 'overwrite attempt explains the refusal')
  ok(sha256(readFileSync(bundlePath)) === bundleHash, 'existing bundle is left untouched')

  const noLogsPath = join(fixture.out, 'bundle-no-logs.zip')
  const noLogs = runCli(BASE_ARGS(fixture).concat(['--consent', '--no-logs', '--out', noLogsPath, '--json']), fixture)
  ok(noLogs.status === 0 && existsSync(noLogsPath), '--no-logs bundle is written')
  const noLogsZip = parseZip(readFileSync(noLogsPath))
  ok(!noLogsZip.has('logs/manager-tail.log'), '--no-logs omits the log entry')
  const noLogsManifest = JSON.parse(noLogsZip.get('manifest.json').toString('utf8'))
  ok(noLogsManifest.logTail === null, '--no-logs manifest says no log tail')
  ok(!zipText(noLogsZip).includes('FIXTURE-OK'), '--no-logs bundle contains no log lines')

  const clampArgs = ['--runtime-dir', fixture.runtime, '--resource-dir', fixture.resources, '--lines', '9999', '--json']
  const clamped = runCli(clampArgs, fixture)
  let clampedJson = null
  try { clampedJson = JSON.parse(clamped.stdout) } catch { clampedJson = null }
  ok(clamped.status === 0, 'out-of-range --lines is clamped, not rejected')
  ok(Boolean(clampedJson && clampedJson.limits.tailLines === 2000), '--lines clamps to 2000')
  ok(Boolean(clampedJson && clampedJson.warnings.some((warning) => /clamped/i.test(warning))), 'clamping is reported as a warning')
  ok(runCli(['--lines', '0'], fixture).status === 2, '--lines 0 is a usage error')
  ok(runCli(['--bogus'], fixture).status === 2, 'unknown option is a usage error')
  ok(runCli(['--out'], fixture).status === 2, '--out without a value is a usage error')
  const help = runCli(['--help'], fixture)
  ok(help.status === 0 && /Usage:/.test(String(help.stdout)), '--help prints usage and exits 0')
  const selfTest = runCli(['--self-test'], fixture)
  ok(selfTest.status === 0 && /PASS: diagnostics self-test/.test(String(selfTest.stdout)), '--self-test passes')

  const missingRuntime = runCli(['--runtime-dir', join(fixture.root, 'missing-runtime'), '--resource-dir', fixture.resources, '--json'], fixture)
  let missingJson = null
  try { missingJson = JSON.parse(missingRuntime.stdout) } catch { missingJson = null }
  ok(missingRuntime.status === 0, 'missing runtime still previews (diagnostic value)')
  ok(Boolean(missingJson && missingJson.runtime.present === false), 'missing runtime is stated explicitly')
  ok(Boolean(missingJson && missingJson.warnings.some((warning) => /runtime directory not found/.test(warning))), 'missing runtime warning is shown')
  ok(Boolean(missingJson && !missingJson.entries.some((entry) => entry.name === 'logs/manager-tail.log')), 'missing runtime omits the log entry')

  // ── 5. 负向对照（门禁必须可失败） ──────────────────────────────────────
  section('negative controls')
  const redactAnchor = "  const { text, counts } = applyRules(String(input ?? ''), options)"
  const redactBroken = "  const { text, counts } = { text: String(input ?? ''), counts: {} } // mutation-control: redaction disabled"

  try {
    const mutantA = mutateSource(fixture, 'no-redaction', [[redactAnchor, redactBroken]])
    const mutantSelfTest = runCli(['--self-test'], fixture, { script: mutantA })
    ok(mutantSelfTest.status !== 0, 'control: redaction removed => --self-test fails (exit ' + mutantSelfTest.status + ')')
    ok(/FAIL/.test(String(mutantSelfTest.stdout) + String(mutantSelfTest.stderr)), 'control: the failing self-test names a FAIL case')
  } catch (error) {
    ok(false, 'control (redaction) could not run: ' + error.message)
  }

  try {
    const mutantB = mutateSource(fixture, 'consent-bypass', [['  if (!args.consent) {', '  if (false) { // mutation-control: consent gate bypassed']])
    const pristineGateOut = join(fixture.out, 'consent-pristine.zip')
    const pristineGate = runCli(BASE_ARGS(fixture).concat(['--out', pristineGateOut]), fixture)
    ok(pristineGate.status === 0 && !existsSync(pristineGateOut), 'control: unmodified CLI writes nothing without --consent')
    const bypassOut = join(fixture.out, 'consent-bypass.zip')
    const bypass = runCli(BASE_ARGS(fixture).concat(['--out', bypassOut]), fixture, { script: mutantB })
    ok(bypass.status === 0, 'control: consent-removed mutant exits 0')
    ok(existsSync(bypassOut), 'control: consent gate broken => file written without --consent (violation observable)')
  } catch (error) {
    ok(false, 'control (consent) could not run: ' + error.message)
  }

  try {
    const mutantC = mutateSource(fixture, 'redaction-and-gate-broken', [
      [redactAnchor, redactBroken],
      ['export function findLeaks(text, options = {}) {', 'export function findLeaks(text, options = {}) {\n  return [] // mutation-control: leak gate disabled'],
    ])
    const leakingPath = join(fixture.out, 'leaking.zip')
    const leaking = runCli(BASE_ARGS(fixture).concat(['--consent', '--out', leakingPath]), fixture, { script: mutantC })
    ok(leaking.status === 0, 'control: with redaction and leak gate removed the mutant writes')
    ok(existsSync(leakingPath), 'control: mutant bundle exists')
    const leakingText = zipText(parseZip(readFileSync(leakingPath)))
    ok(leakingText.includes('SECRET-TOKEN-abc123'), 'control: independent scan finds the token when redaction is broken')
    ok(diag.findLeaks(leakingText).length > 0, 'control: independent leak scanner flags the broken bundle')
  } catch (error) {
    ok(false, 'control (redaction+gate) could not run: ' + error.message)
  }

  const cleanSource = readFileSync(SCRIPT, 'utf8')
  ok(diag.scanForNetworkApis(cleanSource).length === 0, 'control: shipped script has no network API')
  const injectedSource = 'const injected = ' + 'fetch' + '("https://example.invalid/nope")\n'
  ok(diag.scanForNetworkApis(injectedSource).includes('fetch'), 'control: network scanner detects an injected call')
} catch (error) {
  failed += 1
  process.stderr.write('FAIL (unexpected): ' + (error && error.stack ? error.stack : String(error)) + '\n')
} finally {
  if (fixture && fixture.root) rmSync(fixture.root, { recursive: true, force: true })
}

if (failed > 0) {
  process.stderr.write('FAILED: diagnostics export self-test (' + passed + ' passed, ' + failed + ' failed)\n')
  process.exitCode = 1
} else {
  process.stdout.write('PASS: diagnostics export self-test (' + passed + '/' + passed + ' assertions)\n')
  process.exitCode = 0
}
