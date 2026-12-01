// Behavioral test for the bounded Release scan embedded in tag-dispatch.yml
// between // SCAN_NODE_BEGIN / // SCAN_NODE_END.
//
// 2026-12-02 (PR1): the scan used to be `per_page=20` + count-based asset checks
// (`assets.length >= 3`), which (a) aged out old releases, (b) accepted three
// zero-byte / near-name files (`.deb.sig`, `.AppImage.zsync`, `.exe.sha256`),
// and (c) re-dispatched builds for v0.1.0/v0.2.0 (single-asset historical
// releases) on every run. The new contract is pinned here:
//   · single page per_page=100, never --paginate;
//   · draft / untagged-* / non-v* filtered; MIN_TAG=v0.9.0 by version compare;
//   · per-family assets: exe + AppImage + deb, each >=1, size>0, digest (when
//     the field exists) non-empty;
//   · only_tag bypasses v*/MIN_TAG for manual recovery / E2E;
//   · duplicate tags: first wins and it warns.
//
// The workflow's inline program cannot import scripts/lib/release-assets.mjs
// (the dispatch job has no checkout), so the two implementations are compared
// on the SAME fixtures: pending list + counts must match exactly. That is the
// behavior matrix; no brittle regex-text equality is used.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { scanReleases } from './lib/release-assets.mjs'

const SRC = new URL('../.github/workflows/tag-dispatch.yml', import.meta.url)
const workflowText = readFileSync(SRC, 'utf8')
const begin = workflowText.indexOf('// SCAN_NODE_BEGIN')
const end = workflowText.indexOf('// SCAN_NODE_END')
assert.ok(begin > 0, 'workflow 必须包含 // SCAN_NODE_BEGIN 标记')
assert.ok(end > begin, 'workflow 必须包含 // SCAN_NODE_END 标记')
const scanProgram = workflowText.slice(workflowText.indexOf('\n', begin) + 1, end).replace(/\s+$/, '')
assert.ok(scanProgram.trim().length > 0, 'Node scan 程序不能为空')

// ── fixtures ────────────────────────────────────────────────────────────────
const mkAsset = (name, extra = {}) => ({ name, size: 1024, ...extra })
const three = (prefix = 'DSH.Smoothly.Desktop_1.0.0', extra = {}) => [
  mkAsset(`${prefix}_x64-setup.exe`, extra.exe),
  mkAsset(`${prefix}_amd64.AppImage`, extra.appimage),
  mkAsset(`${prefix}_amd64.deb`, extra.deb),
]
const release = (tag, assets, extra = {}) => ({ tag_name: tag, draft: false, assets, ...extra })
const pendingOf = (tag, missing) => ({ tag, missing })

const twoPages = Array.from({ length: 119 }, (_, i) => release(`v1.${i}.0`, three(`DSH.Smoothly.Desktop_1.${i}.0`)))
twoPages.push(release('v2.0.0', [mkAsset('DSH.Smoothly.Desktop_2.0.0_amd64.deb')]))

const cases = [
  {
    label: '三类齐全（digest 也给了）⇒ 不派发',
    releases: [release('v1.0.0', three('DSH_1.0.0', { exe: { digest: 'sha256:a' }, appimage: { digest: 'sha256:b' }, deb: { digest: 'sha256:c' } }))],
    expected: [],
  },
  {
    label: '3 个 AppImage（同族重复）⇒ 不完整（不是数 3 个）',
    releases: [release('v1.0.0', [mkAsset('a_amd64.AppImage'), mkAsset('b_amd64.AppImage'), mkAsset('c_amd64.AppImage')])],
    expected: [pendingOf('v1.0.0', ['exe', 'deb'])],
  },
  {
    label: '2 exe + 1 deb、缺 AppImage ⇒ 不完整',
    releases: [release('v1.0.0', [mkAsset('a_x64-setup.exe'), mkAsset('b_x64-setup.exe'), mkAsset('a_amd64.deb')])],
    expected: [pendingOf('v1.0.0', ['appimage'])],
  },
  {
    label: '0 字节 exe ⇒ 该族不算',
    releases: [release('v1.0.0', three('DSH_1.0.0', { exe: { size: 0 } }))],
    expected: [pendingOf('v1.0.0', ['exe'])],
  },
  {
    label: 'digest 字段存在但为空串 ⇒ 该资产不算',
    releases: [release('v1.0.0', three('DSH_1.0.0', { deb: { digest: '' } }))],
    expected: [pendingOf('v1.0.0', ['deb'])],
  },
  {
    label: 'digest 字段存在但为 null ⇒ 该资产不算（字段存在必须非空）',
    releases: [release('v1.0.0', three('DSH_1.0.0', { appimage: { digest: null } }))],
    expected: [pendingOf('v1.0.0', ['appimage'])],
  },
  {
    label: '近名文件（.deb.sig / .AppImage.zsync / .exe.sha256）不算资产',
    releases: [release('v1.0.0', [mkAsset('a_amd64.deb.sig'), mkAsset('a_amd64.AppImage.zsync'), mkAsset('a_x64-setup.exe.sha256')])],
    expected: [pendingOf('v1.0.0', ['exe', 'appimage', 'deb'])],
  },
  {
    label: '0 资产 ⇒ 三族全缺',
    releases: [release('v1.0.0', [])],
    expected: [pendingOf('v1.0.0', ['exe', 'appimage', 'deb'])],
  },
  {
    label: 'draft 跳过（不派发半成品 release）',
    releases: [release('v1.0.0', [], { draft: true })],
    expected: [],
    stats: { draft: 1 },
  },
  {
    label: 'untagged-* 跳过',
    releases: [release('untagged-abc123', [])],
    expected: [],
    stats: { untagged: 1 },
  },
  {
    label: '非 v* tag 默认跳过（v0.3 beta 时代的 e2e 等）',
    releases: [release('e2e-20261201', [mkAsset('a_amd64.deb')])],
    expected: [],
    stats: { nonVersion: 1 },
  },
  {
    label: 'MIN_TAG=v0.9.0：v0.1.0 / v0.2.0 单资产历史 release 跳过并计数',
    releases: [release('v0.1.0', [mkAsset('a_amd64.deb')]), release('v0.2.0', [mkAsset('b_amd64.deb')])],
    expected: [],
    stats: { belowMin: 2 },
  },
  {
    label: 'ONLY_TAG 例外：非 v* tag 只靠白名单命中（绕过 v*/MIN_TAG）',
    releases: [release('e2e-20261201', [mkAsset('a_amd64.deb')]), release('v1.0.0', [])],
    onlyTag: 'e2e-20261201',
    expected: [pendingOf('e2e-20261201', ['exe', 'appimage'])],
  },
  {
    label: 'ONLY_TAG 例外：低于 MIN_TAG 的 v tag 也能被强制处理',
    releases: [release('v0.2.0', [mkAsset('a_amd64.deb')])],
    onlyTag: 'v0.2.0',
    expected: [pendingOf('v0.2.0', ['exe', 'appimage'])],
  },
  {
    label: '重复 tag：取第一条并 warning',
    releases: [release('v1.0.0', [mkAsset('a_x64-setup.exe')]), release('v1.0.0', three())],
    expected: [pendingOf('v1.0.0', ['appimage', 'deb'])],
    stats: { duplicates: 1 },
    stderr: /同一 tag 出现多次/,
  },
  {
    label: '两页量级 fixture（120 条）：第 100 条之后的待处理项照样被解析',
    releases: twoPages,
    expected: [pendingOf('v2.0.0', ['exe', 'appimage'])],
    stats: { total: 120, complete: 119, pending: 1 },
  },
]

// ── runner ──────────────────────────────────────────────────────────────────
const parseTsv = (stdout) => stdout.split('\n').filter((l) => l.trim() !== '').map((line) => {
  const [tag, missing] = line.split('\t')
  return { tag, missing: missing.split(',') }
})
const parseStats = (stderr) => {
  const m = /\[scan\] releases=(\d+) draft=(\d+) untagged=(\d+) non-v=(\d+) below-min=(\d+) duplicates=(\d+) complete=(\d+) pending=(\d+)/.exec(stderr)
  assert.ok(m, `scan 必须打印一行统计（实际 stderr：${stderr.trim() || '(空)'}）`)
  return { total: Number(m[1]), draft: Number(m[2]), untagged: Number(m[3]), nonVersion: Number(m[4]), belowMin: Number(m[5]), duplicates: Number(m[6]), complete: Number(m[7]), pending: Number(m[8]) }
}
const runScan = (releases, { minTag = 'v0.9.0', onlyTag = '', programOverride = scanProgram } = {}) => {
  const input = releases.map((r) => JSON.stringify(r)).join('\n')
  const r = spawnSync(process.execPath, ['-e', programOverride], {
    input: input === '' ? '' : `${input}\n`,
    env: { ...process.env, MIN_TAG: minTag, ONLY_TAG: onlyTag },
    encoding: 'utf8',
  })
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', pending: parseTsv(r.stdout ?? '') }
}

// 单页命令的文本契约：per_page=100，且没有 --paginate（分页**没有**被验证，不能暗示已验证）。
assert.ok(workflowText.includes('releases?per_page=100'), '扫描命令必须带 per_page=100')
const codeText = workflowText.split('\n').filter((l) => !l.trimStart().startsWith('#')).join('\n')
assert.ok(!codeText.includes('--paginate'), '扫描命令不得带 --paginate')

for (const c of cases) {
  const inline = runScan(c.releases, c)
  assert.equal(inline.status, 0, `${c.label}：scan 必须 exit 0（stderr：${inline.stderr.trim()}）`)
  assert.deepEqual(inline.pending, c.expected, `${c.label}：pending 列表`)
  if (c.stats) {
    const stats = parseStats(inline.stderr)
    for (const [key, value] of Object.entries(c.stats)) assert.equal(stats[key], value, `${c.label}：${key}`)
  }
  if (c.stderr) assert.match(inline.stderr, c.stderr, `${c.label}：stderr 提示`)

  // 行为矩阵：工作流内联实现与 lib 的规范实现必须逐条同结论。
  const canonical = scanReleases(c.releases, { minTag: c.minTag ?? 'v0.9.0', onlyTag: c.onlyTag ?? '' })
  assert.deepEqual(inline.pending, canonical.pending, `${c.label}：内联 scan 与 lib/release-assets 结论不一致`)
  assert.deepEqual(parseStats(inline.stderr), canonical.stats, `${c.label}：内联 scan 与 lib/release-assets 统计不一致`)
}

// 坏 JSONL ⇒ 必须 exit 2（fail-loud，不许静默当成"没有待处理"）。
{
  const r = runScan([], { programOverride: scanProgram })
  assert.equal(r.status, 0, '空输入必须 exit 0')
  const bad = spawnSync(process.execPath, ['-e', scanProgram], {
    input: '{"tag_name":"v1.0.0","assets":[]}\nnot-json\n',
    env: { ...process.env, MIN_TAG: 'v0.9.0', ONLY_TAG: '' },
    encoding: 'utf8',
  })
  assert.equal(bad.status, 2, '无法解析的 JSONL 行必须 exit 2')
  assert.match(bad.stderr, /无法解析/, '必须说明是哪一行解析失败')
}

// ── 负向对照：把判据改坏 ⇒ 上面的 fixture 必须变红 ──────────────────────────
const findCase = (label) => {
  const c = cases.find((x) => x.label.includes(label))
  assert.ok(c, `找不到 fixture：${label}`)
  return c
}
const mutations = [
  {
    label: 'deb 族去掉结尾锚 $ ⇒ .deb.sig 被当成安装包',
    mutate: (p) => p.replace('/_amd64\\.deb$/', '/_amd64\\.deb/'),
    fixture: findCase('近名文件'),
  },
  {
    label: 'size>0 改成恒真 ⇒ 0 字节资产算完整',
    mutate: (p) => p.replace('Number(asset.size) > 0', 'true'),
    fixture: findCase('0 字节 exe'),
  },
  {
    label: 'digest 检查改成恒假（跳过）⇒ 空 digest 被放过',
    mutate: (p) => p.replace('if (Object.prototype.hasOwnProperty.call(asset, "digest") && asset.digest !== undefined) {', 'if (false) {'),
    fixture: findCase('digest 字段存在但为空串'),
  },
  {
    label: 'MIN_TAG 比较改成恒 false ⇒ v0.1.0/v0.2.0 不再跳过',
    mutate: (p) => p.replace('cmp(parse(tag), floor) < 0', 'false'),
    fixture: findCase('MIN_TAG=v0.9.0'),
  },
  {
    label: 'onlyTag 精确匹配改成前缀匹配 ⇒ 多处理了别的 tag',
    mutate: (p) => p.replace('if (tag !== onlyTag) continue', 'if (!tag.startsWith(onlyTag)) continue'),
    fixture: { ...findCase('非 v* tag 只靠白名单命中'), releases: [release('e2e-20261201', [mkAsset('a_amd64.deb')]), release('e2e-20261201-extra', [mkAsset('b_amd64.deb')])] },
  },
]
for (const m of mutations) {
  const mutated = m.mutate(scanProgram)
  assert.notEqual(mutated, scanProgram, `负向对照必须真的改动程序：${m.label}`)
  const r = runScan(m.fixture.releases, { minTag: m.fixture.minTag, onlyTag: m.fixture.onlyTag, programOverride: mutated })
  assert.equal(r.status, 0, `${m.label}：变异程序不应当直接崩（stderr：${r.stderr.trim()}）`)
  assert.notDeepEqual(r.pending, m.fixture.expected, `负向对照没有变红（判据不咬）：${m.label}`)
}

console.log('PASS: tag-dispatch 有界扫描（逐族资产 / draft / untagged / MIN_TAG / only_tag / 重复 / 两页量级 / 与 lib 行为矩阵 + 削弱对照）')
