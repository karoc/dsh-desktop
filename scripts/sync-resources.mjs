#!/usr/bin/env node
// Sync runtime resources into src-tauri/resources/ so tauri can bundle them:
//   scripts/server-manager.mjs        -> resources/manager/server-manager.mjs
//   src-tauri/resources/patch/*       -> already in place
//   plugins/dsh-client-notifications  -> resources/plugin/@dsh-desktop/client-notifications
//   plugins/preinstalled/<pkg>        -> resources/preinstalled/<pkg> (preinstalled bundles)
import { cpSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const res = join(root, 'src-tauri', 'resources')

mkdirSync(join(res, 'manager'), { recursive: true })
// manager 的**相对导入闭包**整体拷贝：以前这里硬编码两个文件名，新增 helper 模块
// 时源码侧全绿、打包版却在启动 1 秒内 ERR_MODULE_NOT_FOUND 退出（2026-09-25 dev
// 实机事故：upgrade-marker.mjs 没被带上）。改为从入口文件出发递归解析
// `from './x.mjs'`，这样任何新模块都自动随包。
const managerModules = new Set()
const collectManagerModules = (file) => {
  if (managerModules.has(file)) return
  managerModules.add(file)
  const text = readFileSync(join(root, 'scripts', file), 'utf8')
  // 覆盖四种写法（2026-09-27 评审）：from './x.mjs' / from "./x.mjs" /
    // import './x.mjs'（副作用导入）/ import('./x.mjs')（动态导入）—— 只匹配单引号 from 会漏拷。
    for (const m of text.matchAll(/(?:from\s*|import\s*\(?\s*)['"]\.\/([^'"]+\.mjs)['"]/g)) {
      collectManagerModules(m[1])
    }
}
collectManagerModules('server-manager.mjs')
for (const name of managerModules) {
  // 保留相对子目录（如 lib/watchdog-policy.mjs），manager 的 import 路径与源码一致。
  const dest = join(res, 'manager', name)
  mkdirSync(dirname(dest), { recursive: true })
  cpSync(join(root, 'scripts', name), dest, { force: true })
}
console.log(`manager modules synced: ${[...managerModules].sort().join(', ')}`)

// Desktop client plugins: plugins/<dir> -> resources/plugin/@dsh-desktop/<rel>
// where <rel> comes from the package's real name (source dirs are NOT the
// package name). `preinstalled` is not a plugin package and is skipped.
const pluginScopeDest = join(res, 'plugin', '@dsh-desktop')
mkdirSync(pluginScopeDest, { recursive: true })
for (const dir of readdirSync(join(root, 'plugins'))) {
  if (dir === 'preinstalled') continue
  const src = join(root, 'plugins', dir)
  if (!statSync(src).isDirectory()) continue
  const pkg = JSON.parse(readFileSync(join(src, 'package.json'), 'utf8'))
  const name = pkg.name || dir
  if (!name.startsWith('@dsh-desktop/')) {
    throw new Error(`plugin ${dir} declares unexpected package name ${name} (expected @dsh-desktop/*)`)
  }
  const rel = name.slice('@dsh-desktop/'.length)
  cpSync(src, join(pluginScopeDest, rel), { recursive: true, force: true })
}

// Preinstalled plugins: each directory under plugins/preinstalled is a
// self-contained dsh bundle copied into <runtime>/node_modules at launch.
// Version-locked with the shell release (see PLUGIN-CONSOLE-PLAN.md D3).
// The list below is the ship list — dir names, not package names (the bundle's
// own package.json decides where it lands in node_modules, so a scoped package
// like @karoc/dsh-smoothly-opencode-session keeps its unscoped dir here).
const preinstalledDest = join(res, 'preinstalled')
mkdirSync(preinstalledDest, { recursive: true })
for (const name of ['dsh-model-reasoning', 'dsh-kanban', 'dsh-turn-navigator', 'dsh-smoothly-opencode-session']) {
  cpSync(join(root, 'plugins', 'preinstalled', name), join(preinstalledDest, name), { recursive: true, force: true })
}

// Support diagnostics（P1 应用内支持）：bundled Node 跑的 CLI 必须随安装包分发。
// 目录形状有语义：CLI 从自身位置推导 REPO_ROOT = resolve(dirname(script), '..')，
// 所以脚本放在 resources/diagnostics/scripts/ 下、同目录再生成一份只含版本号的
// package.json ⇒ REPO_ROOT = resources/diagnostics，versions.json 的 shell.version
// 才不是 null（否则打包版诊断包会丢掉壳版本，支持侧无法归因）。
// 注意：这个 package.json 是构建产物（beforeBuildCommand 会重跑本脚本），提交副本
// 只影响本地 dev；脚本源码副本则必须与 scripts/export-diagnostics.mjs 字节一致，
// 由 scripts/test-support-ui.mjs 断言（未接入 npm test 前的漂移门禁）。
const diagnosticsSrc = join(root, 'scripts', 'export-diagnostics.mjs')
const diagnosticsDir = join(res, 'diagnostics')
const diagnosticsDest = join(diagnosticsDir, 'scripts', 'export-diagnostics.mjs')
mkdirSync(dirname(diagnosticsDest), { recursive: true })
cpSync(diagnosticsSrc, diagnosticsDest, { force: true })
const shellVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
writeFileSync(
  join(diagnosticsDir, 'package.json'),
  JSON.stringify({ name: 'dsh-desktop-diagnostics-resource', private: true, version: shellVersion }, null, 2) + '\n',
)
console.log('diagnostics synced: resources/diagnostics/scripts/export-diagnostics.mjs')

console.log('resources synced')