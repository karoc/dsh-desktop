#!/usr/bin/env node
// 启动期「残留嵌套包」扫描的性能回归测试（2026-12-11 性能审计新增）。
//
// 为什么必须有：`findStaleNestedDshPackages()` 在**每次** manager 启动时同步执行，
// 是 dsh 被拉起之前的阻塞段。生产 runtime 里 @deepseek-ai 有 380 个包、嵌套副本 0 个；
// 旧实现先读每个父包的 package.json 再看有没有嵌套目录，Windows 实测 2.45 s（冷）/
// 0.48 s（热）/ 9.58 s（长时间空闲后首次，Defender 冷扫）——每次启动白付。
// 新实现先 existsSync(嵌套目录) 再读清单，同一棵树 0.06 s，结果集完全一致。
//
// 判据（用注入的计数 readFileSync 度量，不是计时——计时在 CI 上不稳定）：
//   ① 夹具里 stale 结果精确等于唯一那个版本不一致的嵌套副本；
//   ② 新顺序读取的 package.json 数量 = 5（只有真有嵌套目录的父包 + 其嵌套清单）；
//   ③ 旧顺序读取数量 = 26（负向对照：证明这个计数确实能区分两种顺序）；
//   ④ 两种顺序的 stale 结果逐条相同（重排不得改变语义）。
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SRC = join(ROOT, 'scripts', 'server-manager.mjs')

let failed = 0
const check = (name, ok, extra = '') => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok || !extra ? '' : '  ← ' + extra}`)
  if (!ok) failed++
}

/** 从 manager 源码里取出函数体：从 `function <name>(` 到下一个顶格 `}`。 */
function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`)
  if (start < 0) throw new Error(`function ${name} not found in ${SRC}`)
  const end = source.indexOf('\n}', start)
  if (end < 0) throw new Error(`function ${name} has no top-level closing brace`)
  return source.slice(start, end + 2)
}

function writePkg(pkgDir, version) {
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: 'x', version }))
}

function makeRuntime() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-stale-'))
  const scope = join(dir, 'node_modules', '@deepseek-ai')
  // a: 有嵌套副本且版本不一致 -> 唯一应命中的 stale
  writePkg(join(scope, 'a'), '1.0.0')
  writePkg(join(scope, 'a', 'node_modules', '@deepseek-ai', 'b'), '0.9.0')
  // c: 有嵌套副本且版本一致 -> 不命中
  writePkg(join(scope, 'c'), '2.0.0')
  writePkg(join(scope, 'c', 'node_modules', '@deepseek-ai', 'd'), '2.0.0')
  // e: 没有嵌套目录 -> 旧顺序会白读一次清单
  writePkg(join(scope, 'e'), '3.0.0')
  // f: 有嵌套目录但父包没有清单 -> 跳过（不得因为缺少父清单而误报）
  mkdirSync(join(scope, 'f'), { recursive: true })
  writePkg(join(scope, 'f', 'node_modules', '@deepseek-ai', 'g'), '0.1.0')
  // h: 有嵌套目录但嵌套清单缺失 -> 跳过
  writePkg(join(scope, 'h'), '1.0.0')
  mkdirSync(join(scope, 'h', 'node_modules', '@deepseek-ai', 'i'), { recursive: true })
  // p1..p20: 普通包（没有嵌套目录）——放大旧顺序的无效读取
  for (let i = 1; i <= 20; i++) writePkg(join(scope, `p${i}`), '4.0.0')
  return dir
}

/** 旧顺序（审计前）的实现：只用于负向对照，证明计数能区分两种顺序。 */
function oldOrderScan(joinFn, existsSyncFn, readdirSyncFn, readFileSyncFn) {
  return (runtimeDir) => {
    const scopeRoot = joinFn(runtimeDir, 'node_modules', '@deepseek-ai')
    if (!existsSyncFn(scopeRoot)) return []
    const stale = []
    for (const parent of readdirSyncFn(scopeRoot)) {
      const parentPkg = joinFn(scopeRoot, parent, 'package.json')
      if (!existsSyncFn(parentPkg)) continue
      let parentVersion = null
      try { parentVersion = JSON.parse(readFileSyncFn(parentPkg, 'utf8')).version ?? null } catch { continue }
      if (!parentVersion) continue
      const nestedRoot = joinFn(scopeRoot, parent, 'node_modules', '@deepseek-ai')
      if (!existsSyncFn(nestedRoot)) continue
      for (const nested of readdirSyncFn(nestedRoot)) {
        const dir = joinFn(nestedRoot, nested)
        const nestedPkg = joinFn(dir, 'package.json')
        if (!existsSyncFn(nestedPkg)) continue
        try {
          const nestedVersion = JSON.parse(readFileSyncFn(nestedPkg, 'utf8')).version ?? null
          if (nestedVersion && nestedVersion !== parentVersion) {
            stale.push({ dir, label: `${parent} -> ${nested}@${nestedVersion} (parent ${parentVersion})` })
          }
        } catch { /* unreadable manifest: not ours to judge */ }
      }
    }
    return stale
  }
}

const runtime = makeRuntime()
try {
  const source = readFileSync(SRC, 'utf8')
  const fnSource = extractFunction(source, 'findStaleNestedDshPackages')
  const encoded = fnSource
    .replace(/readFileSync/g, 'readFileSyncFn')
    .replace(/existsSync/g, 'existsSyncFn')
    .replace(/readdirSync/g, 'readdirSyncFn')
    .replace(/\bjoin\(/g, 'joinFn(')
  const factory = new Function(
    'joinFn', 'existsSyncFn', 'readdirSyncFn', 'readFileSyncFn',
    `${encoded}\nreturn findStaleNestedDshPackages`,
  )

  const count = { n: 0 }
  const countingRead = (...args) => { count.n += 1; return readFileSync(...args) }
  const staleNew = factory(join, existsSync, readdirSync, countingRead)(runtime)
  const newReads = count.n

  count.n = 0
  const staleOld = oldOrderScan(join, existsSync, readdirSync, countingRead)(runtime)
  const oldReads = count.n

  check('stale set is exactly the version-mismatched nested copy',
    JSON.stringify(staleNew.map((s) => s.label)) === JSON.stringify(['a -> b@0.9.0 (parent 1.0.0)']),
    JSON.stringify(staleNew.map((s) => s.label)))
  check('reordered scan reads only parents that have nested copies (5)', newReads === 5, `reads=${newReads}`)
  check('negative control: old order reads every parent manifest (26)', oldReads === 26, `reads=${oldReads}`)
  check('reorder does not change the result set', JSON.stringify(staleOld) === JSON.stringify(staleNew))
} finally {
  rmSync(runtime, { recursive: true, force: true })
}

if (failed) {
  console.error(`stale-nested scan: ${failed} check(s) FAILED`)
  process.exit(1)
}
console.log('stale-nested scan: all checks passed')