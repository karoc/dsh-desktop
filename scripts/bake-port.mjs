// 桥端口"烘焙"到插件 client.js 的**可测**实现（2026-10-17 从 server-manager.mjs 抽出）。
//
// 为什么单独一个模块：`server-manager.mjs` 是脚本（顶层有副作用），测试不能 import 它；
// 而这段逻辑有真实的"写出坏文件 ⇒ 整段静默死亡"风险，必须有门禁（见 test-bake-bridge-port.mjs）。

import { Script } from 'node:vm'

/** 插件 client.js 里等待被替换的**带引号**占位符字面量。 */
export const PORT_PLACEHOLDER = "'__DSH_BRIDGE_PORT__'"

/**
 * 生成"烘焙后的源码"（纯函数，不碰磁盘）。
 *
 * 端口跨重启会变化，而已经烘焙过的文件里占位符已被替换成上一轮端口；因此先把任意
 * 已烘焙的 fallback `globalThis.__DSH_BRIDGE_PORT__ || '<旧端口>'` 归一化回占位符，
 * 再把**带引号的字面量** `'__DSH_BRIDGE_PORT__'` 替换成本轮端口。只替换带引号的
 * 字面量（或由 normalizeBakedBridgePort 产出占位符后再替换）：不带引号的
 * `globalThis.__DSH_BRIDGE_PORT__` 是读取路径，必须原样保留 —— 早先的替换把它改成
 * `globalThis.12345`，那是 SyntaxError，`<script src>` 整个文件失效、插件全灭
 * （与 0.18.0 顶栏事故同族：整段静默死亡）。
 *
 * 端口未变且 fallback 已是规范形态时返回原文、`changed=false`（不触发写盘）；
 * 没有任何占位符/fallback 的夹具也返回原文、`changed=false`。
 *
 * @param {string} raw 原始 client.js 内容
 * @param {string|number} port 桥端口
 * @returns {{source: string, changed: boolean}}
 */
export function bakeBridgePortSource(raw, port) {
  const normalized = normalizeBakedBridgePort(raw)
  const next = normalized.split(PORT_PLACEHOLDER).join(`'${port}'`)
  return { source: next, changed: next !== raw }
}

/**
 * 把已烘焙的端口归一化回占位符，供 `sameTree` 比较客户端插件。
 *
 * 端口每次启动都变，不能拿“当前端口”去归一化上一轮的副本；这里匹配真实
 * fallback 表达式 `globalThis.__DSH_BRIDGE_PORT__ || '<任意端口>'`，把任意端口
 * 归一化回占位符。两边都归一化后：只有端口变化 ⇒ 相等（跳过整树拷贝）；
 * 源码其他改动 ⇒ 仍不等（照旧拷贝）。
 *
 * @param {string} source 已烘焙或未烘焙的 client.js 内容
 * @returns {string} 端口被归一化回占位符的内容
 */
export function normalizeBakedBridgePort(source) {
  return source.replace(
    /globalThis\.__DSH_BRIDGE_PORT__\s*\|\|\s*'[^']*'/g,
    "globalThis.__DSH_BRIDGE_PORT__ || '__DSH_BRIDGE_PORT__'",
  )
}

/**
 * 判定一段源码是否为**合法脚本**（与浏览器 `<script src>` 同语义）。
 *
 * 用 `node:vm` 的 `Script` 编译：它按**脚本**解析，与浏览器一致。
 * 两个被否掉的替代品（都实测过）：
 *   - `new Function(src)` —— 函数体语义，会放过脚本里非法的顶层 `return` ⇒ 假通过；
 *   - `node --check` —— 对 `.js` 按 **CommonJS** 解析（顶层 `return` 合法）⇒ 同样假通过，
 *     且要落临时文件 + 起子进程。
 *
 * @param {string} source 待判定的源码
 * @returns {{ok: boolean, why: string}} 失败时 why 为可读原因（供日志检索）
 */
export function checkScriptSyntax(source) {
  try {
    new Script(source)
    return { ok: true, why: '' }
  } catch (e) {
    return { ok: false, why: String((e && e.message) || e) }
  }
}
