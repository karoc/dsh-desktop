// Release 资产判据的**共享定义**（2026-12-02，tag-dispatch v2 / PR1）。
//
// 为什么单独抽出来：`tag-dispatch.yml` 与 `dsh-release-autopilot.mjs` 曾各写一套
// 「资产齐了没有」的判据，两边都踩过同一个坑（2026-12-01 审计）：
//   ① 只看 `assets.length >= 3` ⇒ 三个零字节/近名文件（`.deb.sig`、`.AppImage.zsync`、
//      `.exe.sha256`）也能让单条 Release 通过；
//   ② 只匹配宽泛后缀（`/\.deb/`）⇒ 签名/校验文件被当成安装包；
//   ③ 不校验 size/digest ⇒ 上传一半的资产算完整。
// 现在判据是**逐族**的：Windows NSIS `*_x64-setup.exe`、Linux `*_amd64.AppImage`、`*_amd64.deb`
// 各至少 1 个，`size > 0`，且 API 给了 `digest` 字段时它必须是非空字符串；不是「3 个任意匹配」。
//
// 工作流里的内联 Node 程序（`SCAN_NODE_BEGIN/END`）**不能** import 本文件：
// tag-dispatch 的 job 没有 actions/checkout（不能为了几个正则去 clone 仓库）。所以那边是
// 一份字面量副本，由 `scripts/test-tag-dispatch-scan.mjs` 用同一组 fixtures 做**行为矩阵对照**
// （两边结论必须逐条一致）；本文件是判据的规范定义与测试的 oracle。
//
// 写域说明（诚实记录）：`dsh-release-autopilot.mjs` 的 releaseAssets() 仍是它自己的一份等价实现，
// 本 PR 未改成 import（不在本任务写域内，避免与并发写者冲突）；迁移是后续独立改动。

/** 三类安装包：kind 用于日志/TSV，regex 必须锚定文件名结尾（近名文件一律不算）。 */
export const ASSET_FAMILIES = [
  { kind: 'exe', label: 'Windows NSIS', regex: /_x64-setup\.exe$/ },
  { kind: 'appimage', label: 'Linux AppImage', regex: /_amd64\.AppImage$/ },
  { kind: 'deb', label: 'Linux deb', regex: /_amd64\.deb$/ },
]

/** 单个资产是否满足某个族：文件名后缀 + size>0 + （字段存在时）digest 非空。 */
export function assetUsable(asset, family) {
  if (!asset || typeof asset.name !== 'string' || !family.regex.test(asset.name)) return false
  if (!(Number(asset.size) > 0)) return false
  // `digest` 是 GitHub 2025 年才补的字段：旧资产可能**没有这个键**（undefined）⇒ 不因此判不完整；
  // 但键存在却为空（'' / null）⇒ 视为坏资产（上传/元数据异常），不放过。
  if (Object.prototype.hasOwnProperty.call(asset, 'digest') && asset.digest !== undefined) {
    if (typeof asset.digest !== 'string' || asset.digest === '') return false
  }
  return true
}

/** 判定一个 Release 的资产是否齐全；missing 按 exe → appimage → deb 的稳定顺序给出缺失族。 */
export function classifyAssets(assets) {
  const list = Array.isArray(assets) ? assets : []
  const missing = ASSET_FAMILIES.filter((family) => !list.some((asset) => assetUsable(asset, family))).map((f) => f.kind)
  return { complete: missing.length === 0, missing }
}

/** 解析 `v<major>.<minor>.<patch>[-pre]`；不是这种形状（含 `untagged-*`）返回 null。 */
export function parseTagVersion(tag) {
  const m = /^v(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(tag))
  if (!m) return null
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] || '' }
}

/** 比较两个已解析版本：返回 -1/0/1；与工作流内联实现的规则逐条一致（测试做行为对照）。 */
export function compareTagVersions(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a.core[i] !== b.core[i]) return a.core[i] < b.core[i] ? -1 : 1
  }
  if (a.pre === b.pre) return 0
  if (a.pre === '') return 1
  if (b.pre === '') return -1
  return a.pre < b.pre ? -1 : 1
}

/** tag >= floor（floor 解析失败时返回 false；调用方负责把非法 floor 当成配置错误）。 */
export function tagAtLeast(tag, floor) {
  const v = parseTagVersion(tag)
  const f = parseTagVersion(floor)
  if (v === null || f === null) return false
  return compareTagVersions(v, f) >= 0
}

/**
 * 有界扫描的规范实现（工作流内联程序是它的镜像）：
 *   · draft / untagged / 非 v* ⇒ 跳过并计数；
 *   · 默认按 MIN_TAG 版本比较跳过旧 release（v0.1.0/v0.2.0 这类单资产历史版本）；
 *   · onlyTag 非空 ⇒ **只**精确匹配该 tag，并绕过 v* 与 MIN_TAG 过滤（E2E / 人工恢复）；
 *   · 同一 tag 出现多次 ⇒ 取第一条并计数；
 *   · 只输出资产不完整的 tag + 缺失族。
 * 返回 pending = [{ tag, missing: [kind...] }] 与聚合统计。
 */
export function scanReleases(releases, { minTag = 'v0.9.0', onlyTag = '' } = {}) {
  const stats = { total: 0, draft: 0, untagged: 0, nonVersion: 0, belowMin: 0, duplicates: 0, complete: 0, pending: 0 }
  const pending = []
  const seen = new Set()
  const floor = parseTagVersion(minTag)
  for (const rel of Array.isArray(releases) ? releases : []) {
    stats.total += 1
    const tag = typeof rel?.tag_name === 'string' ? rel.tag_name : ''
    if (rel?.draft === true) { stats.draft += 1; continue }
    if (tag === '' || tag.startsWith('untagged-')) { stats.untagged += 1; continue }
    if (onlyTag !== '') {
      if (tag !== onlyTag) continue
    } else {
      const v = parseTagVersion(tag)
      if (v === null) { stats.nonVersion += 1; continue }
      // floor 解析失败时两条实现都**不**按 below-min 跳过（由 workflow 侧校验保证 minTag 合法）。
      if (floor !== null && compareTagVersions(v, floor) < 0) { stats.belowMin += 1; continue }
    }
    if (seen.has(tag)) { stats.duplicates += 1; continue }
    seen.add(tag)
    const { missing } = classifyAssets(rel?.assets)
    if (missing.length === 0) { stats.complete += 1; continue }
    pending.push({ tag, missing })
    stats.pending += 1
  }
  return { pending, stats }
}

/** 把 pending 渲染成工作流读取的两列 TSV（tag \t missing,kinds）。 */
export function pendingToTsv(pending) {
  return pending.map((p) => `${p.tag}\t${p.missing.join(',')}`).join('\n') + (pending.length ? '\n' : '')
}
