#!/usr/bin/env node
// 应用内「报告问题」支持窗口的契约测试（P1 应用内支持）。
//
// 为什么需要：支持窗是"预览 → 显式同意 → 只写本地、永不上传"的用户边界；
// 这类边界最容易在后续改动里静默退化（按钮先可点、导出绕过同意、预览把日志读出来、
// 资源没随包分发）。本套件把以下契约变成可失败断言：
//   1. 页面与脚本：无网络 API、无绝对 URL、无 innerHTML、无 action= 表单；
//      HTML 的 id 与 JS 的 getElementById 一一对应；导出按钮初始 disabled。
//   2. 同意闸门（纯函数，vm 沙箱）：未勾选/非布尔/参数变更 ⇒ exportRequest 返回 null；
//      只有"本次勾选 + 同一份预览参数"才返回 { consent: true }，且不带任何路径。
//   3. 壳菜单/动作表：报告问题… 存在，ACTIONS.support = {ipc: open_support, bridge: /shell/open-support}；
//      lib.rs 有桥分支、IPC 注册与支持窗构建。
//   4. Rust 支持段：consent 门在调用 CLI 之前；页面不能传输出路径；输出固定在
//      <app data>/support-bundles；支持段无网络 API；远程页没有导出/预览路由。
//   5. 资源同步：resources/diagnostics 的脚本与源码字节一致；generated package.json
//      有版本号；sync-resources.mjs 与 tauri.conf.json 的打包 wiring 存在。
//   6. bundled CLI 集成：用 resources/diagnostics 下的真实脚本 + 临时 runtime
//      预览不落盘；--consent 生成 zip；日志条目先脱敏；versions.json 的 shell 版本
//      来自资源目录的 package.json（证明嵌套布局的版本传递）。
//
// 负向对照（每个 checker 都必须能变红）：同意闸门改坏、JS 注入 fetch、页面删除 id、
// 导出绕过 exportRequest、Rust consent 门改成 if false、Rust 注入网络 API、
// Rust 签名接受页面路径、sync-resources 漏掉拷贝、tauri bundle 清单漏项、
// 资源副本改一个字节 —— 全部必须被对应 checker 判为错误。
//
// 运行：node scripts/test-support-ui.mjs（不联网；不读真实用户数据；临时目录用后即删）
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { inflateRawSync } from "node:zlib";
import vm from "node:vm";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SUPPORT_HTML = join(ROOT, "src", "support.html");
const SUPPORT_JS = join(ROOT, "src", "support.js");
const CHROME_JS = join(ROOT, "src-tauri", "resources", "ui", "shell-chrome.js");
const LIB_RS = join(ROOT, "src-tauri", "src", "lib.rs");
const SYNC_MJS = join(ROOT, "scripts", "sync-resources.mjs");
const TAURI_CONF = join(ROOT, "src-tauri", "tauri.conf.json");
const DIAG_SRC = join(ROOT, "scripts", "export-diagnostics.mjs");
const DIAG_BUNDLED = join(ROOT, "src-tauri", "resources", "diagnostics", "scripts", "export-diagnostics.mjs");
const DIAG_PKG = join(ROOT, "src-tauri", "resources", "diagnostics", "package.json");
const REPO_VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;

let passed = 0;
let failed = 0;
function ok(condition, name) {
  if (condition) {
    passed += 1;
    process.stdout.write("  ok   " + name + "\n");
  } else {
    failed += 1;
    process.stderr.write("  FAIL " + name + "\n");
  }
}
function section(name) {
  process.stdout.write("\n# " + name + "\n");
}

// ── 源码扫描工具（注释先剥掉，避免注释里的词造成假红） ────────────────────
function stripJsComments(text) {
  return String(text)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}
function stripHtmlComments(text) {
  return String(text).replace(/<!--[\s\S]*?-->/g, "");
}

const NETWORK_PATTERNS = [
  ["fetch", /\bfetch\s*\(/],
  ["xhr", /\bXMLHttpRequest\b/],
  ["websocket", /\bWebSocket\b/],
  ["eventsource", /\bEventSource\b/],
  ["sendBeacon", /navigator\.sendBeacon/],
  ["remote-import", /import\s*\(\s*['"]https?:/],
  ["form-action", /<form[^>]*\baction\s*=/i],
  ["absolute-url", /\bhttps?:\/\/[^\s"'<>]+/i],
];
function scanNetwork(text) {
  return NETWORK_PATTERNS.filter(([, re]) => re.test(text)).map(([name]) => name);
}

// ── 1. 页面 + 脚本静态边界 ────────────────────────────────────────────────
function checkSupportHtml(html) {
  const errors = [];
  const code = stripHtmlComments(html);
  if (!/src="support\.js"/.test(code)) errors.push("support.html 未加载 support.js");
  for (const id of ["close", "noLogs", "refreshPreview", "consent", "exportBundle", "result", "openFolder"]) {
    if (!code.includes(`id="${id}"`)) errors.push(`support.html 缺少 id=${id}`);
  }
  if (!/<button id="exportBundle"[^>]*\bdisabled\b/.test(code)) errors.push("导出按钮初始必须 disabled");
  if (!/<input type="checkbox" id="consent"[^>]*\bdisabled\b/.test(code)) errors.push("同意勾选框初始必须 disabled");
  if (!/<input type="checkbox" id="noLogs"/.test(code)) errors.push("缺少不包含日志勾选框");
  if (!code.includes("不会上传")) errors.push("缺少用户可见的“不上传”说明");
  if (/<form\b/i.test(code)) errors.push("支持页不应有 form（没有提交目标）");
  if (/<\w+[^>]*\son[a-z]+\s*=/i.test(code)) errors.push("支持页不应有内联事件处理器");
  const net = scanNetwork(code);
  if (net.length) errors.push("support.html 含网络能力: " + net.join(","));
  return errors;
}

function checkSupportSource(source, html) {
  const errors = [];
  const code = stripJsComments(source);
  if (!code.includes('invoke("diagnostics_preview"')) errors.push("缺少 diagnostics_preview 调用");
  if (!code.includes('invoke("diagnostics_export"')) errors.push("缺少 diagnostics_export 调用");
  if (!code.includes('invoke("close_support"')) errors.push("缺少 close_support 调用");
  if (!code.includes('invoke("open_support_bundles"')) errors.push("缺少 open_support_bundles 调用");
  const requestAt = code.indexOf("const request = exportRequest({");
  const invokeAt = code.indexOf('invoke("diagnostics_export"');
  if (requestAt < 0) errors.push("导出未经过 exportRequest 同意闸门");
  if (invokeAt < 0) errors.push("找不到导出 IPC 调用");
  if (requestAt >= 0 && invokeAt >= 0 && requestAt > invokeAt) errors.push("exportRequest 必须在导出 IPC 之前");
  if (/innerHTML/.test(code)) errors.push("support.js 不得使用 innerHTML（预览数据只用 textContent）");
  const net = scanNetwork(code);
  if (net.length) errors.push("support.js 含网络能力: " + net.join(","));
  const ids = [...source.matchAll(/getElementById\("([^"]+)"\)/g)].map((m) => m[1]);
  for (const id of ids) {
    if (!html.includes(`id="${id}"`)) errors.push(`JS 引用的 id=${id} 在 HTML 中不存在`);
  }
  return errors;
}

// ── 2. 同意闸门纯函数（vm） ────────────────────────────────────────────────
function loadSupportConfig(source) {
  const sandbox = { console, __DSH_SUPPORT_TEST__: {} };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: "support.js" });
  const config = sandbox.__DSH_SUPPORT_TEST__.config;
  if (!config) throw new Error("support.js 未暴露 TEST_HOOK.config");
  return config;
}

function checkConsentGate(config) {
  const errors = [];
  const withLogs = "with-logs";
  const noLogs = "no-logs";
  // 调用一律包 try/catch：拆掉 null 判断的变体必须被判红，而不是把测试本身炸掉。
  const call = (input) => {
    try {
      return { threw: false, value: config.exportRequest(input) };
    } catch (error) {
      errors.push("exportRequest 抛异常: " + String(error && error.message ? error.message : error));
      return { threw: true, value: Symbol("threw") };
    }
  };
  const expectNull = (label, input) => {
    const result = call(input);
    if (!result.threw && result.value !== null) errors.push(label + " 必须为 null");
  };
  expectNull("exportRequest(null)", null);
  expectNull("exportRequest({})", {});
  expectNull("未勾选", { consented: false, noLogs: false, previewedKey: withLogs });
  expectNull("字符串不是显式同意", { consented: "yes", noLogs: false, previewedKey: withLogs });
  expectNull("数字不是显式同意", { consented: 1, noLogs: false, previewedKey: withLogs });
  expectNull("没有预览就不能导出", { consented: true, noLogs: false, previewedKey: null });
  expectNull("预览参数不一致", { consented: true, noLogs: false, previewedKey: noLogs });
  expectNull("切换日志选项后旧同意失效", { consented: true, noLogs: true, previewedKey: withLogs });
  const okWithLogs = call({ consented: true, noLogs: false, previewedKey: withLogs });
  const okNoLogs = call({ consented: true, noLogs: true, previewedKey: noLogs });
  // vm 沙箱里的对象原型与宿主不同 ⇒ 用 JSON 形状比较（正好也验证键集合）。
  if (!okWithLogs.threw && JSON.stringify(okWithLogs.value) !== JSON.stringify({ consent: true, noLogs: false })) {
    errors.push("同意后的请求体形状不对（with-logs）: " + JSON.stringify(okWithLogs.value));
  }
  if (!okNoLogs.threw && JSON.stringify(okNoLogs.value) !== JSON.stringify({ consent: true, noLogs: true })) {
    errors.push("同意后的请求体形状不对（no-logs）: " + JSON.stringify(okNoLogs.value));
  }
  for (const [label, request] of [["with-logs", okWithLogs], ["no-logs", okNoLogs]]) {
    if (request.threw || !request.value) continue;
    const keys = Object.keys(request.value).sort();
    if (keys.join(",") !== "consent,noLogs") errors.push(`请求体只能含 consent/noLogs（${label}: ${keys}）`);
  }
  try {
    if (JSON.stringify(config.previewRequest(false)) !== JSON.stringify({ noLogs: false })) errors.push("previewRequest(false) 形状不对");
    if (JSON.stringify(config.previewRequest(true)) !== JSON.stringify({ noLogs: true })) errors.push("previewRequest(true) 形状不对");
    if (JSON.stringify(config.previewRequest("x")) !== JSON.stringify({ noLogs: false })) errors.push("previewRequest 只接受布尔");
    if (config.optionsKey(false) !== withLogs) errors.push("optionsKey(false) 不对");
    if (config.optionsKey(true) !== noLogs) errors.push("optionsKey(true) 不对");
  } catch (error) {
    errors.push("previewRequest/optionsKey 抛异常: " + String(error));
  }
  return errors;
}

// ── 3. 壳菜单/动作表 ──────────────────────────────────────────────────────
function loadChromeConfig(source) {
  const sandbox = { console, __DSH_CHROME_TEST__: {} };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: "shell-chrome.js" });
  return sandbox.__DSH_CHROME_TEST__.config;
}
function checkMenuWiring(config) {
  const errors = [];
  const items = (config.SHELL_MENUS[0] && config.SHELL_MENUS[0].items) || [];
  const support = items.find((item) => item.id === "support");
  if (!support) errors.push("菜单缺少 support 条目");
  else if (!/报告问题/.test(String(support.label))) errors.push("support 条目标签不是 报告问题…");
  const action = config.ACTIONS.support;
  if (!action) errors.push("ACTIONS 缺少 support");
  else {
    if (action.ipc !== "open_support") errors.push("support.ipc 必须是 open_support");
    if (action.bridge !== "/shell/open-support") errors.push("support.bridge 必须是 /shell/open-support");
    if (action.confirm) errors.push("打开支持窗不是危险动作，不应经确认窗");
  }
  return errors;
}

// ── 4. Rust 支持段 ────────────────────────────────────────────────────────
function supportSection(libRs) {
  const begin = libRs.indexOf("// [support-diagnostics:begin]");
  const end = libRs.indexOf("// [support-diagnostics:end]");
  if (begin < 0 || end <= begin) return null;
  return libRs.slice(begin, end);
}
function checkRustSupport(sectionText, wholeLib) {
  const errors = [];
  if (!sectionText) return ["lib.rs 缺少 support-diagnostics 切片锚点"];
  for (const fn of ["fn open_support_window(", "fn run_diagnostics_cli(", "fn open_support(", "fn close_support(", "fn diagnostics_preview(", "fn diagnostics_export(", "fn open_support_bundles("]) {
    if (!sectionText.includes(fn)) errors.push("支持段缺少 " + fn);
  }
  if (!sectionText.includes('WebviewUrl::App("support.html"')) errors.push("支持窗未加载 support.html");
  for (const flag of ["--json", "--consent", "--runtime-dir", "--resource-dir", "--no-logs", "--out"]) {
    if (!sectionText.includes(`"${flag}"`)) errors.push("CLI 缺少参数 " + flag);
  }
  if (!sectionText.includes('SUPPORT_BUNDLE_DIR: &str = "support-bundles"')) errors.push("输出目录不是 support-bundles");
  if (!sectionText.includes("data.join(SUPPORT_BUNDLE_DIR)")) errors.push("输出目录未固定到 app data");
  // 页面不能指定输出路径：导出命令签名只接受 consent/no_logs。
  const sigStart = sectionText.indexOf("fn diagnostics_export(");
  const sigEnd = sectionText.indexOf(") -> Result<serde_json::Value, String> {", sigStart);
  if (sigStart < 0 || sigEnd < 0) errors.push("找不到导出命令签名");
  else {
    const signature = sectionText.slice(sigStart, sigEnd);
    if (!signature.includes("consent: bool")) errors.push("导出命令缺少 consent 参数");
    if (!signature.includes("no_logs: bool")) errors.push("导出命令缺少 no_logs 参数");
    if (/path|file|out_/i.test(signature)) errors.push("导出命令不得接受页面提供的路径参数");
  }
  // consent 门必须在调用 CLI 之前，且真的返回错误。
  const gateStart = sectionText.indexOf("// [support-consent-gate]");
  const gateEnd = sectionText.indexOf("// [/support-consent-gate]");
  const cliCall = sectionText.indexOf("run_diagnostics_cli(&app, no_logs, true)");
  if (gateStart < 0 || gateEnd <= gateStart) errors.push("缺少 consent 门锚点");
  else {
    const gate = sectionText.slice(gateStart, gateEnd);
    if (!gate.includes("if !consent")) errors.push("consent 门不是 if !consent");
    if (!gate.includes("return Err")) errors.push("consent 门没有返回错误");
    if (!(cliCall > gateEnd)) errors.push("consent 门必须在调用 CLI 之前");
  }
  // 打包后的 CLI 位于 resources/diagnostics/scripts/；漏掉 scripts 段会在真机 404。
  if (!sectionText.includes('join("diagnostics").join("scripts").join("export-diagnostics.mjs")')) {
    errors.push("diagnostics CLI 资源路径缺少 scripts/ 段");
  }
  // 支持段无网络 API（不上传）。
  const netPatterns = [/\bstd::net\b/, /\bTcpStream\b/, /\bUdpSocket\b/, /\breqwest\b/, /\bureq\b/, /\bhttps?:\/\//, /\bopen_external_url\b/, /\.connect\s*\(/];
  const net = netPatterns.filter((re) => re.test(sectionText));
  if (net.length) errors.push("支持段含网络能力: " + net.map(String).join(","));
  // 远程页不能导出/预览：桥只开 open-support。
  if (!wholeLib.includes('("POST", "/shell/open-support")')) errors.push("lib.rs 缺少 /shell/open-support 桥分支");
  if (wholeLib.includes('"/shell/diagnostics-export"')) errors.push("远程页不得有导出桥路由");
  if (wholeLib.includes('"/shell/diagnostics-preview"')) errors.push("远程页不得有预览桥路由");
  // IPC 注册：五个命令都在 generate_handler! 列表里。
  const handlerStart = wholeLib.indexOf(".invoke_handler(tauri::generate_handler![");
  const handlerEnd = wholeLib.indexOf("])", handlerStart);
  if (handlerStart < 0 || handlerEnd <= handlerStart) errors.push("找不到 invoke_handler 列表");
  else {
    const handler = wholeLib.slice(handlerStart, handlerEnd);
    for (const cmd of ["open_support", "close_support", "diagnostics_preview", "diagnostics_export", "open_support_bundles"]) {
      if (!new RegExp("\\b" + cmd + "\\s*,").test(handler)) errors.push("IPC 未注册 " + cmd);
    }
  }
  return errors;
}

// ── 5. 资源同步 ───────────────────────────────────────────────────────────
function checkSyncWiring(syncSrc, tauriConf) {
  const errors = [];
  if (!syncSrc.includes("export-diagnostics.mjs")) errors.push("sync-resources 未拷贝 export-diagnostics.mjs");
  if (!syncSrc.includes("join(res, 'diagnostics')")) errors.push("sync-resources 未使用 resources/diagnostics 目录");
  if (!syncSrc.includes("cpSync(diagnosticsSrc, diagnosticsDest")) errors.push("sync-resources 缺少 cpSync");
  if (!syncSrc.includes("writeFileSync(") || !syncSrc.includes("package.json")) errors.push("sync-resources 未生成 package.json");
  const resources = tauriConf.bundle && Array.isArray(tauriConf.bundle.resources) ? tauriConf.bundle.resources : [];
  if (!resources.includes("resources/diagnostics")) errors.push("tauri bundle.resources 未包含 resources/diagnostics");
  return errors;
}
function checkCopyConsistency(sourceBytes, copyBytes) {
  const errors = [];
  if (!copyBytes) errors.push("资源副本不存在");
  else if (!sourceBytes.equals(copyBytes)) errors.push("资源副本与 scripts/export-diagnostics.mjs 字节不一致（跑 npm run sync:resources）");
  return errors;
}

// ── 6. bundled CLI（临时目录，真实 spawn） ────────────────────────────────
function readZipEntries(buffer) {
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 22 - 65535); i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054B50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("zip: end-of-central-directory not found");
  const count = buffer.readUInt16LE(eocd + 10);
  let p = buffer.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let i = 0; i < count; i += 1) {
    if (buffer.readUInt32LE(p) !== 0x02014B50) throw new Error("zip: bad central directory signature");
    const method = buffer.readUInt16LE(p + 10);
    const compressedSize = buffer.readUInt32LE(p + 20);
    const size = buffer.readUInt32LE(p + 24);
    const nameLen = buffer.readUInt16LE(p + 28);
    const extraLen = buffer.readUInt16LE(p + 30);
    const commentLen = buffer.readUInt16LE(p + 32);
    const localOffset = buffer.readUInt32LE(p + 42);
    const name = buffer.toString("utf8", p + 46, p + 46 + nameLen);
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLen + localExtraLen;
    const payload = buffer.subarray(start, start + compressedSize);
    const data = method === 8 ? inflateRawSync(payload) : payload;
    if (data.length !== size) throw new Error("zip: size mismatch for " + name);
    entries.set(name, data.toString("utf8"));
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function runNode(args, options = {}) {
  const result = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 60000, ...options });
  return { status: result.status, stdout: result.stdout || "", stderr: result.stderr || "" };
}

// ── 主流程 ────────────────────────────────────────────────────────────────
const html = readFileSync(SUPPORT_HTML, "utf8");
const supportSrc = readFileSync(SUPPORT_JS, "utf8");
const chromeSrc = readFileSync(CHROME_JS, "utf8");
const libRs = readFileSync(LIB_RS, "utf8");
const syncSrc = readFileSync(SYNC_MJS, "utf8");
const tauriConf = JSON.parse(readFileSync(TAURI_CONF, "utf8"));
const diagSection = supportSection(libRs);
const supportConfig = loadSupportConfig(supportSrc);
const chromeConfig = loadChromeConfig(chromeSrc);
const diagPkg = JSON.parse(readFileSync(DIAG_PKG, "utf8"));

section("1. 页面与脚本静态边界");
const htmlErrors = checkSupportHtml(html);
ok(htmlErrors.length === 0, "support.html 无网络/表单/内联事件且 id/禁用态契约成立" + (htmlErrors.length ? ": " + htmlErrors.join("; ") : ""));
const srcErrors = checkSupportSource(supportSrc, html);
ok(srcErrors.length === 0, "support.js 仅本地 IPC，导出经过同意闸门" + (srcErrors.length ? ": " + srcErrors.join("; ") : ""));
const netMutant = supportSrc + "\nfetch('https://example.invalid/upload', { method: 'POST' });\n";
ok(scanNetwork(stripJsComments(netMutant)).length > 0, "负向对照：注入 fetch 必须被网络扫描抓到");
const htmlNetMutant = html.replace("</body>", '<script>fetch("https://example.invalid/x")</script></body>');
ok(htmlNetMutant !== html && checkSupportHtml(htmlNetMutant).length > 0, "负向对照：HTML 注入 fetch 必须被发现");
const htmlIdMutant = html.replace('id="exportBundle"', 'id="exportBundleRenamed"');
ok(htmlIdMutant !== html && checkSupportSource(supportSrc, htmlIdMutant).length > 0, "负向对照：删掉 JS 引用的 id 必须被发现");
const innerHtmlMutant = supportSrc.replace("function clear(node) {", "function clear(node) { node.innerHTML = \"\";");
ok(innerHtmlMutant !== supportSrc && checkSupportSource(innerHtmlMutant, html).length > 0, "负向对照：innerHTML 必须被发现");
const bypassMutant = supportSrc.replace("const request = exportRequest({", "const request = { consent: true, noLogs: state.noLogs, dropped: ({");
ok(bypassMutant !== supportSrc && checkSupportSource(bypassMutant, html).length > 0, "负向对照：导出绕过 exportRequest 必须被发现");

section("2. 同意闸门（纯函数）");
const gateErrors = checkConsentGate(supportConfig);
ok(gateErrors.length === 0, "未勾选/非布尔/参数变更 ⇒ 不导出；勾选且参数一致 ⇒ {consent:true}" + (gateErrors.length ? ": " + gateErrors.join("; ") : ""));
const gateMutant = supportSrc.replace("if (!input || input.consented !== true) return null;", "if (false) return null;");
ok(gateMutant !== supportSrc && checkConsentGate(loadSupportConfig(gateMutant)).length > 0, "负向对照：拆掉 consent 判断必须变红");
const previewMutant = supportSrc.replace("if (input.previewedKey !== key) return null;", "if (false) return null;");
ok(previewMutant !== supportSrc && checkConsentGate(loadSupportConfig(previewMutant)).length > 0, "负向对照：拆掉“预览参数一致”判断必须变红");

section("3. 壳菜单/动作表");
const menuErrors = checkMenuWiring(chromeConfig);
ok(menuErrors.length === 0, "报告问题… 菜单项与 ACTIONS.support 双通道路径正确" + (menuErrors.length ? ": " + menuErrors.join("; ") : ""));
const menuMutant = chromeSrc.replace("support: { ipc: 'open_support', bridge: '/shell/open-support' }", "support: { ipc: 'open_support' }");
ok(menuMutant !== chromeSrc && checkMenuWiring(loadChromeConfig(menuMutant)).length > 0, "负向对照：去掉 support 桥路径必须变红");

section("4. Rust 支持段（consent 门 / 固定输出目录 / 无网络 / 无远程导出）");
const rustErrors = checkRustSupport(diagSection, libRs);
ok(rustErrors.length === 0, "Rust 支持段契约成立" + (rustErrors.length ? ": " + rustErrors.join("; ") : ""));
const rustGateMutant = diagSection ? diagSection.replace("if !consent {", "if false {") : null;
ok(rustGateMutant !== null && rustGateMutant !== diagSection && checkRustSupport(rustGateMutant, libRs).length > 0, "负向对照：Rust consent 门改成 if false 必须变红");
const rustNetMutant = diagSection ? diagSection + "\nfn __mutant_probe() { let _ = std::net::TcpStream::connect(\"127.0.0.1:1\"); }\n" : null;
ok(rustNetMutant !== null && checkRustSupport(rustNetMutant, libRs).length > 0, "负向对照：Rust 注入网络 API 必须被发现");
const rustPathMutant = diagSection ? diagSection.replace('join("diagnostics").join("scripts").join("export-diagnostics.mjs")', 'join("diagnostics").join("export-diagnostics.mjs")') : null;
ok(rustPathMutant !== null && rustPathMutant !== diagSection && checkRustSupport(rustPathMutant, libRs).length > 0, "负向对照：漏掉 diagnostics CLI scripts/ 段必须变红");
const rustSigMutant = diagSection ? diagSection.replace("fn diagnostics_export(\n    app: AppHandle,", "fn diagnostics_export(\n    out_path: String,\n    app: AppHandle,") : null;
ok(rustSigMutant !== null && rustSigMutant !== diagSection && checkRustSupport(rustSigMutant, libRs).length > 0, "负向对照：导出命令接受页面路径必须被发现");

section("5. 资源同步与打包");
const syncErrors = checkSyncWiring(syncSrc, tauriConf);
ok(syncErrors.length === 0, "sync-resources 与 tauri bundle.resources 的 diagnostics wiring 存在" + (syncErrors.length ? ": " + syncErrors.join("; ") : ""));
const syncMutantSrc = syncSrc.replace("cpSync(diagnosticsSrc, diagnosticsDest, { force: true })", "// removed");
ok(syncMutantSrc !== syncSrc && checkSyncWiring(syncMutantSrc, tauriConf).length > 0, "负向对照：sync-resources 漏掉拷贝必须变红");
const confMutant = { ...tauriConf, bundle: { ...tauriConf.bundle, resources: (tauriConf.bundle.resources || []).filter((r) => r !== "resources/diagnostics") } };
ok(checkSyncWiring(syncSrc, confMutant).length > 0, "负向对照：tauri 打包清单漏项必须变红");
const diagSourceBytes = readFileSync(DIAG_SRC);
const diagCopyBytes = existsSync(DIAG_BUNDLED) ? readFileSync(DIAG_BUNDLED) : null;
const copyErrors = checkCopyConsistency(diagSourceBytes, diagCopyBytes);
ok(copyErrors.length === 0, "resources/diagnostics 脚本与 scripts/export-diagnostics.mjs 字节一致" + (copyErrors.length ? ": " + copyErrors.join("; ") : ""));
const mutatedCopy = Buffer.from(diagSourceBytes);
mutatedCopy[0] = mutatedCopy[0] === 0x2f ? 0x2e : 0x2f;
ok(checkCopyConsistency(diagSourceBytes, mutatedCopy).length > 0, "负向对照：资源副本改一个字节必须变红");
ok(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(String(diagPkg.version)), "resources/diagnostics/package.json 携带合法版本号（当前 " + diagPkg.version + "，repo " + REPO_VERSION + "）");
ok(diagPkg.version === REPO_VERSION, "resources/diagnostics/package.json 版本与 repo 一致（当前 " + diagPkg.version + "，repo " + REPO_VERSION + "）");

section("6. bundled CLI 集成（临时 runtime，不读真实数据）");
const tmp = mkdtempSync(join(tmpdir(), "support-ui-test-"));
try {
  const runtimeDir = join(tmp, "runtime");
  const resourceDir = join(tmp, "res");
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(resourceDir, { recursive: true });
  writeFileSync(join(runtimeDir, "manager.log"), "boot ok\nGET /?token=SECRET-TOKEN-XYZ\nAuthorization: Bearer SECRET-BEARER-123\n");
  const previewOut = join(tmp, "preview-would-be.zip");
  const preview = runNode([DIAG_BUNDLED, "--json", "--runtime-dir", runtimeDir, "--resource-dir", resourceDir, "--out", previewOut]);
  ok(preview.status === 0, "bundled 预览命令 exit 0" + (preview.status === 0 ? "" : ": " + preview.stderr.slice(0, 300)));
  let previewJson = null;
  try { previewJson = JSON.parse(preview.stdout); } catch { previewJson = null; }
  ok(previewJson && previewJson.preview === true && previewJson.consent === false, "预览 JSON 标记 preview:true / consent:false");
  ok(Array.isArray(previewJson && previewJson.entries) && previewJson.entries.some((e) => e.name === "manifest.json") && previewJson.entries.some((e) => e.name === "logs/manager-tail.log"), "预览列出 manifest 与日志条目");
  ok(!existsSync(previewOut), "预览即使传了 --out 也不创建文件");
  const exportOut = join(tmp, "bundle.zip");
  const exported = runNode([DIAG_BUNDLED, "--json", "--consent", "--out", exportOut, "--runtime-dir", runtimeDir, "--resource-dir", resourceDir]);
  ok(exported.status === 0, "bundled --consent 命令 exit 0" + (exported.status === 0 ? "" : ": " + exported.stderr.slice(0, 300)));
  let exportJson = null;
  try { exportJson = JSON.parse(exported.stdout); } catch { exportJson = null; }
  ok(exportJson && exportJson.consent === true && exportJson.preview === false, "导出 JSON 标记 consent:true / preview:false");
  ok(existsSync(exportOut) && statSync(exportOut).size > 0, "同意后确实写出本地 zip");
  ok(exportJson && exportJson.bytes === statSync(exportOut).size && /^[0-9a-f]{64}$/.test(String(exportJson.sha256)), "导出 JSON 的 bytes/sha256 与文件一致");
  const entries = readZipEntries(readFileSync(exportOut));
  ok(entries.has("logs/manager-tail.log") && !entries.get("logs/manager-tail.log").includes("SECRET-TOKEN-XYZ") && !entries.get("logs/manager-tail.log").includes("SECRET-BEARER-123"), "zip 内日志已脱敏（token/bearer 均缺席）");
  let versions = null;
  try { versions = JSON.parse(entries.get("versions.json")); } catch { versions = null; }
  ok(versions && versions.shell && versions.shell.version === diagPkg.version, "zip 内 versions.json 的 shell 版本来自 resources/diagnostics/package.json");
  ok(versions && versions.shell && versions.shell.version !== null, "zip 内 shell 版本不是 null（嵌套布局 + 生成 package.json 的收益）");
  const noLogsOut = join(tmp, "bundle-nologs.zip");
  const noLogsRun = runNode([DIAG_BUNDLED, "--json", "--consent", "--no-logs", "--out", noLogsOut, "--runtime-dir", runtimeDir, "--resource-dir", resourceDir]);
  ok(noLogsRun.status === 0 && existsSync(noLogsOut), "--no-logs 导出成功");
  const noLogsEntries = readZipEntries(readFileSync(noLogsOut));
  ok(!noLogsEntries.has("logs/manager-tail.log"), "--no-logs 时 zip 不含日志条目");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

section("结果");
process.stdout.write(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) {
  process.stderr.write("PASS 失败：支持窗契约未满足（见上方 FAIL）\n");
  process.exit(1);
}
process.stdout.write("PASS: support UI contract + negative controls + bundled CLI\n");
