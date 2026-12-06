// DSH Smoothly Desktop — 报告问题 / 支持诊断包（壳拥有的本地窗口）。
//
// 由壳菜单「报告问题…」打开（src-tauri/src/lib.rs 的 open_support_window）。
// 隐私边界（实现事实，契约测试 scripts/test-support-ui.mjs 断言）：
//   1. 打开即预览：调用 IPC `diagnostics_preview`（bundled Node 跑
//      resources/diagnostics/.../export-diagnostics.mjs --json，**不带 --consent**）；
//      预览不创建任何文件，也不读取日志内容。
//   2. 导出必须显式同意：只有勾选同意、且导出参数与本次预览完全一致时，才把
//      { consent: true } 发给 `diagnostics_export`；Rust 侧还会再拒绝 consent=false。
//   3. 本页没有任何网络 API（fetch/XHR/WebSocket/EventSource/sendBeacon），也没有
//      任何绝对 URL；应用没有上传端点。
//   4. 参数变化（例如切换「不包含日志」）会清空同意并要求重新预览。
//
// 测试钩子：__DSH_SUPPORT_TEST__ 命中时只暴露纯函数配置（vm 沙箱里跑），不碰 DOM/IPC。
(() => {
  'use strict';

  const TEST_HOOK = globalThis.__DSH_SUPPORT_TEST__;

  // 预览参数的稳定键：同意只对"同一份预览参数"有效。
  const OPTIONS_WITH_LOGS = "with-logs";
  const OPTIONS_NO_LOGS = "no-logs";

  function optionsKey(noLogs) {
    return noLogs === true ? OPTIONS_NO_LOGS : OPTIONS_WITH_LOGS;
  }

  /** IPC preview 请求：只传布尔；输出目录/文件名由 Rust 固定，页面无权指定路径。 */
  function previewRequest(noLogs) {
    return { noLogs: noLogs === true };
  }

  /**
   * 同意闸门的唯一决策点（纯函数）。返回 null = 不得调用导出命令。
   * - 只接受本次页面里显式勾选的布尔 true（不接受字符串/真值）；
   * - 预览参数必须与勾选时完全一致（改了选项就失效，必须重新看预览）；
   * - 返回的请求体只含 consent/noLogs，不含任何路径。
   */
  function exportRequest(input) {
    if (!input || input.consented !== true) return null;
    const key = optionsKey(input.noLogs === true);
    if (input.previewedKey !== key) return null;
    return { consent: true, noLogs: input.noLogs === true };
  }

  function formatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) return "";
    if (n < 1024) return Math.round(n) + " B";
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KiB";
    return (n / (1024 * 1024)).toFixed(1) + " MiB";
  }

  if (TEST_HOOK) {
    TEST_HOOK.config = { optionsKey, previewRequest, exportRequest, formatBytes };
    return;
  }

  const tauri = globalThis.__TAURI__;

  const els = {
    close: document.getElementById("close"),
    noLogs: document.getElementById("noLogs"),
    refresh: document.getElementById("refreshPreview"),
    previewStatus: document.getElementById("previewStatus"),
    previewMeta: document.getElementById("previewMeta"),
    sources: document.getElementById("sources"),
    entries: document.getElementById("entries"),
    previewWarningsWrap: document.getElementById("previewWarningsWrap"),
    previewWarnings: document.getElementById("previewWarnings"),
    previewExcludedWrap: document.getElementById("previewExcludedWrap"),
    previewExcluded: document.getElementById("previewExcluded"),
    limits: document.getElementById("limits"),
    previewError: document.getElementById("previewError"),
    consent: document.getElementById("consent"),
    exportBundle: document.getElementById("exportBundle"),
    exportStatus: document.getElementById("exportStatus"),
    result: document.getElementById("result"),
    resultPath: document.getElementById("resultPath"),
    resultMeta: document.getElementById("resultMeta"),
    resultSha: document.getElementById("resultSha"),
    openFolder: document.getElementById("openFolder"),
  };

  const state = {
    noLogs: false,
    previewedKey: null, // 当前成功预览对应的参数键；null = 没有可用的预览
    busy: false,
    previewSeq: 0,
  };

  function invoke(command, args) {
    if (!tauri || !tauri.core || typeof tauri.core.invoke !== "function") {
      return Promise.reject(new Error("壳 IPC 不可用"));
    }
    return tauri.core.invoke(command, args || {});
  }

  function setPreviewStatus(text, isError) {
    els.previewStatus.textContent = text;
    els.previewStatus.classList.toggle("error", isError === true);
  }

  function setExportStatus(text, isError) {
    els.exportStatus.textContent = text;
    els.exportStatus.classList.toggle("error", isError === true);
    els.exportStatus.classList.toggle("ok", isError === false && text !== "");
  }

  function clear(node) {
    node.textContent = "";
  }

  function listItem(text) {
    const li = document.createElement("li");
    li.textContent = String(text);
    return li;
  }

  function syncExportButton() {
    const previewed = state.previewedKey === optionsKey(state.noLogs);
    els.exportBundle.disabled = state.busy || !previewed || els.consent.checked !== true;
  }

  function setConsentEnabled(enabled) {
    els.consent.disabled = enabled !== true;
    if (enabled !== true) els.consent.checked = false;
    syncExportButton();
  }

  function renderPreview(preview) {
    const entries = Array.isArray(preview.entries) ? preview.entries : [];
    const runtime = preview.runtime || {};
    const resources = preview.resources || null;
    const tool = preview.tool || {};

    els.previewMeta.textContent = "工具 " + String(tool.name || "unknown")
      + " v" + String(tool.version || "?")
      + " ｜ profile " + String(preview.profile || "?")
      + " ｜ 条目 " + entries.length + " 个";

    const sourceParts = [];
    sourceParts.push("runtime: " + (runtime.present ? "存在" : "缺失"));
    if (resources) sourceParts.push("resources: " + (resources.present ? "存在" : "缺失"));
    els.sources.textContent = sourceParts.join(" ｜ ");

    clear(els.entries);
    for (const entry of entries) {
      const tr = document.createElement("tr");
      const name = document.createElement("td");
      name.className = "name";
      name.textContent = String(entry.name || "");
      const kind = document.createElement("td");
      kind.textContent = String(entry.kind || "");
      const size = document.createElement("td");
      size.className = "size";
      size.textContent = entry.estimatedBytes === undefined ? "—" : formatBytes(entry.estimatedBytes);
      const desc = document.createElement("td");
      desc.textContent = String(entry.description || "");
      tr.append(name, kind, size, desc);
      els.entries.appendChild(tr);
    }

    const warnings = Array.isArray(preview.warnings) ? preview.warnings : [];
    clear(els.previewWarnings);
    for (const warning of warnings) els.previewWarnings.appendChild(listItem(warning));
    els.previewWarningsWrap.hidden = warnings.length === 0;

    const excluded = Array.isArray(preview.excludedByDesign) ? preview.excludedByDesign : [];
    clear(els.previewExcluded);
    for (const item of excluded) els.previewExcluded.appendChild(listItem(item));
    els.previewExcludedWrap.hidden = excluded.length === 0;

    const limits = preview.limits || {};
    els.limits.textContent = "上限：日志尾部 " + String(limits.tailLines ?? "?") + " 行 / "
      + formatBytes(limits.maxLogBytes) + "；单行最多 " + String(limits.maxLineChars ?? "?") + " 字符。"
  }

  async function refreshPreview() {
    const seq = ++state.previewSeq;
    state.busy = true;
    state.previewedKey = null; // 任何重新预览/参数变化都必须重新同意
    setConsentEnabled(false);
    els.refresh.disabled = true;
    els.previewError.hidden = true;
    setPreviewStatus("正在生成预览（不会创建任何文件）…", false);
    try {
      const preview = await invoke("diagnostics_preview", previewRequest(state.noLogs));
      if (seq !== state.previewSeq) return;
      if (!preview || preview.preview !== true) throw new Error("预览结果格式异常");
      renderPreview(preview);
      state.previewedKey = optionsKey(state.noLogs);
      setConsentEnabled(true);
      setPreviewStatus("预览完成：未创建任何文件。核对清单后再决定是否同意生成。", false);
    } catch (error) {
      if (seq !== state.previewSeq) return;
      els.previewError.hidden = false;
      els.previewError.classList.add("error");
      els.previewError.textContent = "预览失败：" + String(error);
      setPreviewStatus("预览失败，导出不可用。", true);
    } finally {
      if (seq === state.previewSeq) {
        state.busy = false;
        els.refresh.disabled = false;
        syncExportButton();
      }
    }
  }

  function renderResult(result) {
    els.result.hidden = false;
    els.resultPath.textContent = String(result.file || "");
    const parts = [];
    if (typeof result.bytes === "number") parts.push("大小 " + formatBytes(result.bytes) + "（" + result.bytes + " 字节）");
    if (Array.isArray(result.entries)) parts.push("条目 " + result.entries.length + " 个");
    if (result.redaction && typeof result.redaction.total === "number") parts.push("脱敏 " + result.redaction.total + " 处");
    if (result.logTail) parts.push("日志尾部 " + String(result.logTail.linesIncluded) + " 行");
    else parts.push("不含日志");
    els.resultMeta.textContent = parts.join(" ｜ ");
    els.resultSha.textContent = String(result.sha256 || "");
  }

  async function runExport() {
    const request = exportRequest({
      consented: els.consent.checked === true,
      noLogs: state.noLogs,
      previewedKey: state.previewedKey,
    });
    if (!request) {
      setExportStatus("请先完成预览并勾选同意；修改选项后需要重新预览。", true);
      syncExportButton();
      return;
    }
    state.busy = true;
    syncExportButton();
    els.refresh.disabled = true;
    els.result.hidden = true;
    setExportStatus("正在本机生成诊断包…（不会上传）", false);
    try {
      const result = await invoke("diagnostics_export", request);
      renderResult(result || {});
      setExportStatus("已生成本地诊断包。应用没有上传任何内容；发送渠道由你选择。", false);
    } catch (error) {
      setExportStatus("生成失败：" + String(error), true);
    } finally {
      state.busy = false;
      state.previewedKey = null; // 每次生成都要重新预览并重新同意
      setConsentEnabled(false);
      els.refresh.disabled = false;
      syncExportButton();
    }
  }

  function closeWindow() {
    invoke("close_support").catch(() => { /* 关窗失败不影响页面状态 */ });
  }

  els.noLogs.addEventListener("change", () => {
    state.noLogs = els.noLogs.checked === true;
    void refreshPreview();
  });
  els.refresh.addEventListener("click", () => { void refreshPreview(); });
  els.consent.addEventListener("change", () => {
    setExportStatus("", false);
    syncExportButton();
  });
  els.exportBundle.addEventListener("click", () => { void runExport(); });
  els.close.addEventListener("click", closeWindow);
  els.openFolder.addEventListener("click", () => {
    invoke("open_support_bundles").catch((error) => {
      setExportStatus("打开目录失败：" + String(error), true);
    });
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !state.busy) {
      event.preventDefault();
      closeWindow();
    }
  });

  void refreshPreview();
})();
