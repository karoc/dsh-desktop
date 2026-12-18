// DSH Smoothly Desktop — 壳顶栏（注入式覆盖标题栏 + 菜单栏）。
//
// 由 Rust 壳在每次页面加载时注入主窗口（include_str! 编译期内嵌 +
// on_page_load 里 w.eval()）：启动页（tauri://localhost，有 __TAURI__）
// 与远程 dsh 页（http://127.0.0.1:*，无 __TAURI__ —— 经环回桥通信）都生效。
// 注入前缀会写入 window.__DSH_BRIDGE_PORT__（环回桥端口）与
// window.__DSH_SHELL_VERSION__（壳版本）、window.__DSH_PRODUCT_NAME__、
// window.__DSH_BUILD_DATE__（构建日期）、window.__DSH_LOGO__（应用图标）。
//
// ── 壳菜单唯一定义点 ──────────────────────────────────────────────
// 以后加壳菜单 = 往 SHELL_MENUS 加条目 + ACTIONS 加一行映射。
// 条目形态：
//   { id, label, items: [...] }        下拉菜单（items 内支持
//                                      { id, label } / { type: 'sep' } /
//                                      { type: 'checkbox', id, label }）
//   { id, label, action: 'actionId' }  直开动作条目（无下拉）
//
// 三类动作的传输：
//   - 跨壳动作（开窗/服务/设置…）→ ACTIONS（ipc 命令 + 环回桥路径，双通道）；
//   - 壳内就地动作（插件管理/关于/检查更新 → Shell 内模态弹窗或页面内面板）
//     不进 ACTIONS，也不占桥 —— 界面零改动、无跨进程调用；
//   - 窗口控制 → ACTIONS 的 window_control 命令 / /window/* 桥端点。
//
// 测试钩子：脚本开头检测 __DSH_CHROME_TEST__（scripts/test-shell-chrome.mjs
// 在 vm 沙箱中提供），命中则只暴露配置、不渲染。
(() => {
  'use strict';

  // ⚠️ 必须定义在 TEST_HOOK 导出**之前**：chrome 在 TEST_HOOK 处提前 return，之后的 const 在测试沙箱里
  //    不会被初始化（2026-10-07 又把这条老坑踩了一次：ReferenceError: authProbeDelayFor is not defined）。
  // 错误横幅的轮询退避（2026-10-12，性能审计第二半）：`updateErrorBanner` 原来每 3 秒打一次环回桥请求
  // （`call('shell-status')`），进程活着就一直打（≈2.9 万次/天）。崩溃横幅的**及时性**是它存在的意义，
  // 所以口径取"首分钟维持 3 秒、之后退避到 15 秒"（最坏延迟 15 秒，成本降到 1/5）。
  const ERROR_BANNER_FAST_MS = 3000;
  const ERROR_BANNER_SLOW_MS = 15000;
  const ERROR_BANNER_FAST_TICKS = 20; // 20 × 3s ≈ 60s
  const errorBannerDelayFor = (ticks) => (ticks < ERROR_BANNER_FAST_TICKS ? ERROR_BANNER_FAST_MS : ERROR_BANNER_SLOW_MS);

  const AUTH_PROBE_FAST_MS = 5000;
  const AUTH_PROBE_SLOW_MS = 30000;
  const AUTH_PROBE_FAST_TICKS = 12; // 12 × 5s ≈ 60s
  const authProbeDelayFor = (ticks) => (ticks < AUTH_PROBE_FAST_TICKS ? AUTH_PROBE_FAST_MS : AUTH_PROBE_SLOW_MS);
  // ⚠️ 2026-10-15 修复：这段原被误插进 `misleadingAuthHint` 的函数体（打补丁时锚点命中函数内的同名常量），
  //    导致顶层调用 `scheduleAuthProbe()` 抛 `ReferenceError` ⇒ **整个 chrome 加载即中断**（顶栏/菜单全无、
  //    chrome 补挂的插件 UI 面也不出现）。教训与对策：新增 `scripts/test-chrome-real-init.mjs`（**不带 TEST_HOOK**、
  //    走真实初始化路径）—— 单测里 chrome 在 TEST_HOOK 处提前 return，真实路径从不执行，正是它漏掉这次回归的原因。
    // 2026-10-07 性能审计：原来用 setInterval(…, 5000) 一直扫 —— 没命中就**永不停止**地做整页
  // textContent 序列化（长会话下代价随内容增长）。改为**自调度 + 退避**：前 60 秒每 5 秒（覆盖最常见的
  // "启动后第一轮就失败"），之后每 30 秒（低频场景最多延迟 30 秒出提示，成本降 6 倍）。
  let authProbeTicks = 0;
  let authProbeTimer = null;
  function scheduleAuthProbe() {
    if (authShown || authDismissed) return;
    authProbeTimer = setTimeout(() => {
      authProbeTicks += 1;
      probeAuthMisreport();
      scheduleAuthProbe();
    }, authProbeDelayFor(authProbeTicks));
  }

  // ── 外链判定（A2，2026-10-23）：纯函数，必须定义在 TEST_HOOK 之前 ────────
  // 为什么需要：wry 在**没有** new-window handler 时对 NewWindowRequested 直接
  // deny ⇒ 页面里 window.open / target=_blank 的 http(s) 链接点了没有任何反应
  // （静默失效，用户连报错都看不到）。这里只做**判定**：真正的打开在 Rust
  // （validate_external_url → 系统浏览器），页面永远拿不到 shell 执行能力。
  // 口径（与 Rust 侧同一集合；门禁跨文件比对两边不许漂移）：
  //   · 只放行 http: / https:；
  //   · about:blank 原样交回原生 window.open（OAuth 类弹窗先开空窗再写 location；
  //     wry 无 handler 时本来就开不出窗口，放行不增加能力面）；
  //   · 其余 scheme（file: / javascript: / data: / ms-* / vbscript: …）一律拒绝并留痕；
  //   · 拒绝控制字符与空白（换行可把额外参数走私给系统处理程序）、userinfo、反斜杠。
  const EXTERNAL_URL_SCHEMES = ['http', 'https'];
  const EXTERNAL_URL_MAX = 2048;
  /**
   * 外链判定（纯函数；契约门禁断言它的**返回值**，而不是对源码做字符串匹配）。
   * @param {unknown} raw 页面交出的 URL 字符串
   * @returns {{ok: boolean, url?: string, reason: string, passThrough?: boolean}}
   *   ok=true 时 url 是**原样**的输入（不重新拼装）；passThrough=true 只用于 about:blank。
   */
  function externalUrlVerdict(raw) {
    if (typeof raw !== 'string') return { ok: false, reason: 'not-a-string' };
    const url = raw.trim();
    if (!url) return { ok: false, reason: 'empty' };
    if (url.length > EXTERNAL_URL_MAX) return { ok: false, reason: 'too-long' };
    if (/[\u0000-\u0020\u007f]/.test(url)) return { ok: false, reason: 'control-char' };
    const m = /^([a-z][a-z0-9+.-]*):/i.exec(url);
    if (!m) return { ok: false, reason: 'no-scheme' };
    const scheme = m[1].toLowerCase();
    if (scheme === 'about' && /^about:blank(#.*)?$/i.test(url)) {
      return { ok: false, passThrough: true, reason: 'about-blank' };
    }
    if (!EXTERNAL_URL_SCHEMES.includes(scheme)) return { ok: false, reason: `scheme ${scheme}:` };
    // 必须带 authority（`http://host`）：`https:///path` / `http:host` 这类形态各浏览器
    // 解释不一，直接拒绝比"猜它想开什么"安全（Rust 侧同一口径）。
    const rest = url.slice(m[0].length);
    if (!rest.startsWith('//')) return { ok: false, reason: 'no-authority' };
    const authority = rest.slice(2).split(/[/?#]/, 1)[0];
    if (!authority) return { ok: false, reason: 'empty-host' };
    if (authority.includes('@')) return { ok: false, reason: 'userinfo' };
    if (authority.includes('\\')) return { ok: false, reason: 'backslash' };
    return { ok: true, url, reason: 'ok' };
  }

  /**
   * 点击/中键激活的**意图判定**（纯函数；门禁断言它的返回值，而不是源码字符串）。
   *
   * 2026-10-25 回归修复：`auxclick` **只**认中键（button===1）。右键（button===2）
   * 同样会触发 auxclick，但那是页面/WebView 要弹自己的右键菜单的时刻 —— A2 绝不能
   * 在这里抢跑。旧实现只按 target=_blank / Ctrl-Cmd 判定，右键点在新窗口链接上就
   * "菜单还没出现，系统浏览器已经开了"。右键**一律不归这里**，也不监听 contextmenu。
   *
   * @param {'click'|'auxclick'} kind 事件类型
   * @param {{button?: number, ctrlKey?: boolean, metaKey?: boolean}} ev 事件对象
   * @param {unknown} hrefAttr a[href] 的原始属性
   * @param {unknown} targetAttr a[target] 的原始属性
   * @param {string} protocol 当前页协议（协议相对 //host 用；测试可显式传入）
   * @returns {{handle: boolean, href?: string, verdict?: {ok: boolean, url?: string, reason: string, passThrough?: boolean}}}
   */
  function linkActivationIntent(kind, ev, hrefAttr, targetAttr, protocol) {
    // 只处理这两类事件：未知类型（例如 contextmenu）绝不当作 click 处理。
    if (kind !== 'click' && kind !== 'auxclick') return { handle: false };
    const button = ev && typeof ev.button === 'number' ? ev.button : -1;
    // 关键口径：click 只认主键（0）；auxclick 只认中键（1）。右键（2）与其余键一律不处理。
    if (kind === 'auxclick' ? button !== 1 : button !== 0) return { handle: false };
    const target = String(targetAttr || '').toLowerCase();
    const wantsNewWindow =
      kind === 'auxclick' || !!(ev && (ev.ctrlKey || ev.metaKey)) || target === '_blank';
    if (!wantsNewWindow) return { handle: false };
    // 只认**显式** http(s)（或协议相对 //host）：相对路径是同源导航，不归这里管。
    const raw = String(hrefAttr || '').trim();
    if (!raw) return { handle: false };
    let href = null;
    if (raw.startsWith('//')) href = String(protocol || 'https:') + raw;
    else if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) href = raw;
    if (!href) return { handle: false };
    return { handle: true, href, verdict: externalUrlVerdict(href) };
  }

  // ── 插件失败探测：只看失败面（P3-1，2026-12-14，card-9e2253a5）─────────────
  // 旧实现每 2 秒对 document.body 做一次**整页**文本序列化（textContent 再 innerText），
  // 启动后 30 次；页面文本越多越贵，而失败面本身只有一小块。
  // 失败面的事实依据（dsh 源码，不是猜测）：fail-closed 失败页由 dsh 的 BootPage 渲染，
  // 根节点带 `data-dsh-boot`（`packages/client/web/src/boot-page.ts`；该属性自 dsh
  // 0.1.0-rc.8 起就存在，本壳最低支持的 dsh 0.3.0-rc.1 仍是同一形态）。插件名、
  // `web boot: … did not activate`、`pending (waiting for service: …)` 都是它的子节点文本。
  // 正常启动后这块没有失败报告 ⇒ "没有命中"与"页面正常"同义，所以在**不改变判定语义**
  // 的前提下，探测只读这条短选择器命中的子树。
  const PLUGIN_FAIL_RE = /Failed to load plugins|entry did not activate|pending \(waiting for service/;
  const PLUGIN_PROBE_SELECTOR = '[data-dsh-boot]'; // 只读失败面：不是 body / * / #root
  const PLUGIN_PROBE_MAX_ROOTS = 2;
  const PLUGIN_PROBE_MAX_LINES = 12;
  const PLUGIN_PROBE_MAX_CHARS = 2000;
  // 节奏**保持不变**（2026-10-04 口径：2 秒 × 最多 30 次 ≈ 启动后 60 秒内覆盖首轮失败）。
  const PLUGIN_PROBE_EVERY_MS = 2000;
  const PLUGIN_PROBE_MAX_TICKS = 30;

  /**
   * 有界收集失败面文本（纯 DOM 适配器；单测用假 document 直接调它）。
   * 只遍历 `PLUGIN_PROBE_SELECTOR` 命中的子树，按**文本节点**各收一行 ——
   * BootPage 的每块文本都是独立 div，逐节点取值等价于旧实现 innerText 的分行结果，
   * 但不需要 layout，也不会跨整页拼接。根数/行数/字符数都有上界 ⇒ 代价与页面文本量无关。
   * 永不抛：读不到只代表这一轮没命中，下一轮再试。
   * @param {{querySelectorAll?: (selector: string) => ArrayLike<any>}} doc
   * @returns {string[]} 候选行（无失败面 = 空数组）
   */
  function pluginProbeLines(doc) {
    const lines = [];
    try {
      const roots = doc && typeof doc.querySelectorAll === 'function'
        ? doc.querySelectorAll(PLUGIN_PROBE_SELECTOR)
        : [];
      const stack = [];
      for (let i = 0; i < roots.length && i < PLUGIN_PROBE_MAX_ROOTS; i += 1) stack.push(roots[i]);
      let budget = PLUGIN_PROBE_MAX_CHARS;
      while (stack.length && lines.length < PLUGIN_PROBE_MAX_LINES && budget > 0) {
        const node = stack.pop();
        if (!node) continue;
        if (node.nodeType === 3) {
          const text = String(node.textContent || '').replace(/\s+/g, ' ').trim();
          if (!text) continue;
          budget -= text.length;
          lines.push(text.slice(0, 400));
          continue;
        }
        const kids = node.childNodes || [];
        for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
      }
    } catch (_) { /* 探测只影响提示：读取失败不能成为新的死因（下一轮再试） */ }
    return lines;
  }

  /**
   * 纯判定：候选行 ⇒ 失败说明（'' = 未命中）。匹配语义与旧实现一致：
   * 三条标记任一出现即命中；说明从 `Failed to load plugins` 起最多 5 行、≤220 字符。
   * @param {string[]} lines pluginProbeLines() 的输出
   * @returns {string} 人类可读说明或空串
   */
  function pluginFailureFromLines(lines) {
    if (!Array.isArray(lines) || lines.length === 0) return '';
    if (!PLUGIN_FAIL_RE.test(lines.join('\n'))) return '';
    const start = lines.findIndex((line) => /Failed to load plugins/.test(line));
    const block = (start >= 0 ? lines.slice(start, start + 5) : lines.slice(0, 5)).join(' · ');
    return block.replace(/\s{2,}/g, ' ').slice(0, 220);
  }

  /** 有界探测入口：读失败面 + 判定。`doc` 可注入（单测传假 document）。 */
  function pluginFailureText(doc) {
    return pluginFailureFromLines(pluginProbeLines(doc || document));
  }

  const TEST_HOOK = globalThis.__DSH_CHROME_TEST__;

  // 应用名/图标/版本/构建日期随构建身份注入（dev 版 = "DSH Smoothly Desktop Dev"）。
  const PRODUCT_NAME = globalThis.__DSH_PRODUCT_NAME__ || 'DSH Smoothly Desktop';
  const SHELL_VERSION = globalThis.__DSH_SHELL_VERSION__ || '?';
  const BUILD_DATE = globalThis.__DSH_BUILD_DATE__ || '?';

  // 壳菜单栏高度（px）：顶栏浮层固定高度。远程页普通流内容由 html padding
  // 推挤让出；position:fixed 全屏浮层（插件 overlay）相对视口、不受 padding
  // 影响，须读取 --dsh-shell-menubar-h 自行让出顶部（见下方「自适应推挤」）。
  const SHELL_BAR_H = 36;
  // 客户端标题栏高度：官方 Electron 壳用 40（apps/desktop/src/windows-layout.ts），
  // 客户端的侧栏开关/圆角/全屏面板避让都按它算 —— caption 模式必须给同一个值。
  const WINDOWS_TITLEBAR_H = 40;

  /**
   * caption 模式（S8）的唯一决策点：**纯函数**，契约测试在 vm 里断言返回值
   * （而不是对源码做字符串匹配 —— 那种断言会随实现方式改变而失效）。
   * @param {boolean} captioned 是否启用官方顶栏契约
   * @returns {{paddingTop: number|null, cssVars: Record<string,string>,
   *            dataset: Record<string,string>, hostClass: string}}
   *   paddingTop=null 表示"由客户端自己预留标题栏"（我们不推挤，避免双重让位：
   *   实测 html padding 36 + 客户端 .frame padding 36 = 内容下移 72px）。
   */
  function computeCaptionPlan(captioned) {
    const cssVars = { '--dsh-shell-menubar-h': SHELL_BAR_H + 'px' };
    if (!captioned) return { paddingTop: SHELL_BAR_H, cssVars, dataset: {}, hostClass: '' };
    cssVars['--dsh-windows-titlebar-height'] = WINDOWS_TITLEBAR_H + 'px';
    return { paddingTop: null, cssVars, dataset: { windowsTitlebar: '' }, hostClass: 'caption' };
  }
  const TITLEBAR_CONTRACT = globalThis.__DSH_TITLEBAR_CONTRACT__ === true;

  const SHELL_MENUS = [
    {
      // 唯一菜单：顶栏左侧 icon 触发；首项显示应用名。
      id: 'app',
      items: [
        { id: 'brand', label: PRODUCT_NAME, type: 'brand' },
        { type: 'sep' },
        { id: 'proxy-settings', label: '代理设置…' },
        // 安全网：插件管理本身交给 dsh 的 Web 侧边栏 Plugins 页（0.1.6-alpha.2 起），
        // 但那个页面要 dsh 能起来才能用 —— 这一项是不依赖 dsh 的逃生口。
        { id: 'disable-plugins', label: '停用全部第三方插件…' },
        { id: 'check-update', label: '检查更新…' }, // 有更新时翻转为「有更新 vX」
        { id: 'dev-mode', label: '开发者模式', type: 'checkbox' },
        { id: 'gpu-accel', label: 'GPU 加速', type: 'checkbox' },
        // S8 实验项（默认关）：把顶栏交还给 Web 客户端布局。观感/遮挡只能在
        // Windows 实机上判定，所以放在菜单里可即时开关 + 刷新即可对比。
        { id: 'titlebar-contract', label: '顶栏契约（实验）', type: 'checkbox' },
        { type: 'sep' },
        { id: 'refresh', label: '刷新页面' },
        { id: 'restart', label: '重启服务' },
        { type: 'sep' },
        { id: 'open-data', label: '打开数据目录' },
        { id: 'legacy-cleanup', label: '旧版清理…' },
        { id: 'cache-cleanup', label: '清理缓存…' },
        // 支持入口（P1 应用内支持）：本地「报告问题」窗口 —— 预览诊断包 →
        // 显式同意 → 只在本机写 zip。窗口打开动作在 ACTIONS 里（双通道）。
        { id: 'support', label: '报告问题…' },
        { id: 'about', label: `关于 ${PRODUCT_NAME}` },
        { type: 'sep' },
        { id: 'quit', label: '退出' },
      ],
    },
  ];

  // ── 动作表：每个 id → 本地 IPC 命令 + 环回桥路径（双通道）─────────
  // ipc 命令必须在 lib.rs 的 invoke_handler 注册；bridge 路径必须在
  // handle_bridge_conn 有 match 分支（契约测试校验，勿漂移）。
  // 注：about / check-update / legacy-cleanup / cache-cleanup / disable-plugins 的
  // 交互都在壳内模态弹窗里完成，ACTIONS 只提供它们最终要调用的那个动作。
  const ACTIONS = {
    'proxy-settings': { ipc: 'open_settings', bridge: '/shell/open-settings' },
    // 报告问题：打开壳拥有的本地支持窗（远程 dsh 页经环回桥；窗口内的预览/导出
    // 只走本地 IPC —— 远程页没有导出通道路由，同意必须发生在本地窗口里）。
    support: { ipc: 'open_support', bridge: '/shell/open-support' },
    // 安全网：把 profile bundles 回退到 dsh 自带两层（确认弹窗后调用）。
    // confirm: 壳拥有确认窗（S4-1）——页面发起的危险动作必须在壳窗口里点确认。
    'disable-plugins': { ipc: 'disable_third_party_plugins', bridge: '/shell/disable-third-party-plugins', confirm: true },
    'check-update': { ipc: 'check_update', bridge: '/check-update' },
    // 壳自更新（A-1）：状态查询 + 触发检查。与 dsh 更新严格分开——壳更新只做
    // 只读展示，绝不触发下载/安装（一期的负向保证）。
    'shell-update': { ipc: 'get_shell_update_status', bridge: '/shell-update-status', method: 'GET' },
    'check-shell-update': { ipc: 'check_shell_update', bridge: '/check-shell-update' },
    'update-now': { ipc: 'update_now', bridge: '/update-dsh', confirm: true },
    'dev-mode': { ipc: 'toggle_dev_mode', bridge: '/shell/dev-mode-toggle', confirm: true },
    'gpu-accel': { ipc: 'toggle_gpu_accel', bridge: '/shell/gpu-accel-toggle', confirm: true },
    'titlebar-contract': { ipc: 'toggle_titlebar_contract', bridge: '/shell/titlebar-toggle', confirm: true },
    refresh: { ipc: 'refresh_page', bridge: '/refresh' },
    restart: { ipc: 'restart_server', bridge: '/restart', confirm: true },
    'open-data': { ipc: 'open_data_dir', bridge: '/shell/open-data-dir', confirm: true },
    // 缓存清理（A-3 L1）：清可重建缓存，弹窗确认后调用（结果如实展示，不假成功）。
    'cache-cleanup': { ipc: 'cleanup_caches', bridge: '/shell/cleanup-caches', confirm: true },
    // 服务异常退出后，条幅上的「打开证据目录」按钮（Rust 侧定位最近一次取证）。
    'open-evidence': { ipc: 'open_evidence_dir', bridge: '/shell/open-evidence' },
    'shell-status': { ipc: 'get_shell_status', bridge: '/shell/status', method: 'GET' },
    // 导航兜底终态（F1）：不重启服务，只清零自动重载计数/终态；下一 tick 兜底
    // 线程会立即重载一次。服务本身不可用时仍走「重启服务」。
    'nav-retry': { ipc: 'retry_nav_fallback', bridge: '/shell/nav-fallback-retry' },
    quit: { ipc: 'quit_app', bridge: '/shell/quit', confirm: true },
    // 窗口控制（本地页走 IPC 命令 window_control；远程页走桥端点）。
    minimize: { ipc: 'window_control', args: { action: 'minimize' }, bridge: '/window/minimize' },
    'toggle-maximize': { ipc: 'window_control', args: { action: 'toggle-maximize' }, bridge: '/window/toggle-maximize' },
    close: { ipc: 'window_control', args: { action: 'close' }, bridge: '/window/close' },
    drag: { ipc: 'window_control', args: { action: 'drag' }, bridge: '/window/drag' },
    'window-state': { ipc: 'window_control', args: { action: 'state' }, bridge: '/window/state', method: 'GET' },
    'shell-state': { ipc: 'get_shell_state', bridge: '/shell/state', method: 'GET' },
    'update-status': { ipc: 'get_update_status', bridge: '/update-status', method: 'GET' },
    // 外链交系统浏览器（A2）：页面只交出 URL 字符串，scheme 白名单与真正的打开
    // 都在 Rust（`validate_external_url` + ShellExecuteW/xdg-open）。不是危险动作
    // ⇒ 不经确认窗，但拒绝原因会落进会话日志。
    'open-url': { ipc: 'open_url', bridge: '/shell/open-url' },
  };

  if (TEST_HOOK) {
    // computeCaptionPlan 一并暴露：契约测试**断言它的返回值**（而不是对源码做
    // 字符串匹配）—— S8 的关键行为是"caption 模式不推挤 + 给客户端契约变量"。
    // externalUrlVerdict 同理：A2 的安全边界是"哪些 scheme 能出去"，断言返回值。
    TEST_HOOK.config = {
    authProbeDelayFor, errorBannerDelayFor, SHELL_MENUS, ACTIONS, computeCaptionPlan, WINDOWS_TITLEBAR_H, SHELL_BAR_H, misleadingAuthHint,
    externalUrlVerdict, EXTERNAL_URL_SCHEMES, EXTERNAL_URL_MAX, linkActivationIntent,
    pluginProbeLines, pluginFailureFromLines, pluginFailureText, PLUGIN_PROBE_SELECTOR, PLUGIN_FAIL_RE,
    PLUGIN_PROBE_MAX_ROOTS, PLUGIN_PROBE_MAX_LINES, PLUGIN_PROBE_MAX_CHARS,
    PLUGIN_PROBE_EVERY_MS, PLUGIN_PROBE_MAX_TICKS };
    return;
  }

  // 防重复注入（同一文档内 on_page_load 可能多次触发）。
  if (document.getElementById('dsh-shell-chrome')) return;

  // ── 注入口一次性上报（2026-10-16，事故后新增；纯诊断，永不抛）──────────
  // 为什么需要：0.18.0 里 chrome 顶层在**挂载之后**抛了 ReferenceError（鉴权探针的调度块
  // 被误插进 `misleadingAuthHint` 函数作用域），于是它**后面整段**（MutationObserver 自愈、
  // resize/focus 图标同步、菜单 Esc/外点关闭、启动状态查询）全部静默死亡 —— 壳侧 w.eval()
  // 只看到"派发成功"，日志里一个字都没有，所以"顶栏消失"既没有现场也无法归因（2026-10-15 事故）。
  // 现在把注入过程拆成可分辨的五个上报点（走环回桥 /log，落进 dsh-desktop-session.log）：
  //   inject  = eval 真的执行到了（含 readyState/body 时序）
  //   mounted = 宿主与顶栏在 DOM 里，带位置/可见性摘要 ⇒ 可区分"挂上了但不可见"
  //   ready   = 整段引导跑完（出现 ready = chrome 全须全尾活着）
  //   fatal   = 抛在哪一阶段（带错误名/消息/首行栈）⇒ 直接回答"停在哪一步"
  //   remount = SPA 重渲染清掉顶栏后自愈重挂（"曾经消失"的直接证据）
  // 有界（≤12 条/次注入）、端口缺失时静默放弃（e2e 桩页/单测无桥）。
  const CHROME_BOOT = 'b' + Math.random().toString(36).slice(2, 7);
  let chromeReports = 0;
  let bootStage = 'top';
  function chromeReport(stage, detail) {
    if (chromeReports++ >= 12) return;
    try {
      const port = globalThis.__DSH_BRIDGE_PORT__;
      if (!port) return;
      const p = fetch(`http://127.0.0.1:${port}/log`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-DSH-Shell': '1' },
        body: JSON.stringify({ tag: 'chrome', detail: `${stage} boot=${CHROME_BOOT}${detail ? ' ' + detail : ''}` }),
      });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (_) { /* 上报是诊断，绝不能成为新的死因 */ }
  }
  function chromeErrText(err) {
    try {
      const name = (err && err.name) || 'Error';
      const msg = (err && err.message) || String(err);
      const frame = err && err.stack ? String(err.stack).split('\n')[1] : '';
      return `${name}: ${msg}${frame ? ' @' + String(frame).trim() : ''}`;
    } catch (_) { return 'unprintable-error'; }
  }
  // 阶段包装：单个阶段抛异常不再让**其后全部**静默死亡（至少日志写明停在哪一步）。
  function boot(stage, fn) {
    bootStage = stage;
    try { fn(); bootStage = stage + ':ok'; return true }
    catch (err) { chromeReport('fatal', `stage=${stage} ${chromeErrText(err)}`); return false }
  }
  // 引导窗口内的兜底（顶层任意位置抛异常都会经过这里），ready 后摘掉。
  const chromeBootOnError = (ev) => {
    const err = (ev && ev.error) || null;
    chromeReport('fatal', `stage=${bootStage} uncaught ${chromeErrText(err || (ev && ev.message) || 'unknown')}`);
  };
  // fail-open-ok: 兜底监听装不上只损失"页内异常可见性"，绝不能反过来让 chrome 起不来
  try { window.addEventListener('error', chromeBootOnError); } catch (_) {}
  chromeReport('inject', `readyState=${document.readyState} body=${!!document.body}`);

  // ── 传输层：双通道 ────────────────────────────────────────────────
  // 仅本地启动页（tauri://）走 IPC；dsh 远程页（http://127.0.0.1:port）即使
  // 存在 __TAURI__（Tauri 对允许的远程 origin 也做全局注入）也强制走环回桥——
  // 远程页 capability（remote-notifications）未授予 invoke，走 IPC 会被静默
  // 拒绝 → 表现为"点击全部无反应"（2026-09-01 实机日志实证：场地 chrome-hit
  // 正常但桥 /window/* 无到达）。
  const isLocalPage = typeof location !== 'undefined' && location.protocol === 'tauri:';
  const hasTauri = isLocalPage && !!(globalThis.__TAURI__ && globalThis.__TAURI__.core && globalThis.__TAURI__.core.invoke);
  const BRIDGE_PORT = globalThis.__DSH_BRIDGE_PORT__ || 0;

  function invoke(ipc, args) {
    return globalThis.__TAURI__.core
      .invoke(ipc, args || {})
      .catch((err) => {
        console.error('[shell-chrome] invoke', ipc, err);
        return null;
      });
  }

  function bridge(path, method, args) {
    if (!BRIDGE_PORT) return Promise.resolve(null);
    const opts = { method: method || 'POST' };
    if (method !== 'GET') {
      // 桥的阶段 0 准入：非 GET/HEAD/OPTIONS 必须带该头（跨源简单请求无法携带
      // 自定义头 → 恶意网页即使猜到端口也会先触发预检，而预检不放行它）。
      opts.headers = { 'Content-Type': 'application/json', 'X-DSH-Shell': '1' };
      opts.body = JSON.stringify(args || {});
    }
    return fetch(`http://127.0.0.1:${BRIDGE_PORT}${path}`, opts)
      .then((r) => r.json().catch(() => ({})))
      .catch((err) => {
        console.error('[shell-chrome] bridge', path, err);
        return null;
      });
  }

  function call(actionId, args) {
    const a = ACTIONS[actionId];
    if (!a) return Promise.resolve(null);
    if (hasTauri) return invoke(a.ipc, a.args || args || {});
    return bridge(a.bridge, a.method, args).then((res) => {
      // 阶段 1（S4-1）：远程页的危险动作不在桥里执行 —— 桥登记一次性槽位并打开
      // 壳确认窗，这里立刻拿到 {pending:true}。必须给出可见反馈，否则用户会以为
      // "点了没反应"（2026-09-01 事故同形）。
      if (res && res.pending === true) {
        miniToast(res.duplicate ? '该操作已在确认窗中等待确认' : '已在壳内确认窗中等待确认…');
      }
      return res;
    });
  }

  function getShellState() {
    return call('shell-state');
  }

  function getUpdateStatus() {
    return call('update-status');
  }

  // ── A2：外链 / 新窗口交系统浏览器（2026-10-23，2026-10-25 右键回归修复）──────
  // 无 new-window handler 时 wry 对 NewWindowRequested 直接 deny ⇒ window.open /
  // target=_blank 的 http(s) 链接点了没反应。这里把它们导到系统浏览器：
  //   · window.open：http(s) → 桥；about:blank → 原样交回原生实现（OAuth 弹窗形态）；
  //     其余 scheme 拒绝并留痕（页面被注入时 `javascript:` 等不许被当成页面动作）；
  //   · 外链点击（target=_blank 左键 / 中键 / Ctrl-Cmd+点击）：**冒泡阶段**处理，且**不**
  //     抢先 preventDefault —— 延后一拍再看 `defaultPrevented`：页面自己接管了
  //     （dsh 的侧栏浏览器等）我们就不动，避免"系统浏览器 + 页面内面板"双开。
  //     wry 本来就把新窗口拒成空操作，所以不需要靠 preventDefault 阻止导航。
  //   · **右键不拦**：auxclick(button=2) 由 linkActivationIntent 直接忽略，也不监听
  //     contextmenu —— 页面/WebView 自己的右键菜单原样出现（含"复制链接"等菜单项）。
  //     右键同时会触发 auxclick，若把它当成"激活"就会在菜单弹出前抢先打开外链。
  //   · 同窗口内导航**不拦**（只处理"会开新窗口"的点击）：把同源/内网链接丢给系统
  //     浏览器会打开带 token 的 dsh 页面本身，收益为负。
  // 拒绝必须留痕（走 /log，tag=open-url），否则又是"静默失效"。
  boot('external-links', () => {
    const logReject = (reason, raw) => {
      const sample = (typeof raw === 'string' ? raw : String(raw)).slice(0, 160);
      bridge('/log', 'POST', { tag: 'open-url', detail: `rejected reason=${reason} url=${JSON.stringify(sample)}` });
    };
    const nativeOpen = typeof window.open === 'function' ? window.open : null;
    window.open = function (url, target, features) {
      const raw = url === undefined || url === null ? 'about:blank' : String(url);
      const verdict = externalUrlVerdict(raw);
      if (verdict.ok) { call('open-url', { url: verdict.url }); return null; }
      if (verdict.passThrough) {
        return nativeOpen ? nativeOpen.apply(window, [raw, target, features]) : null;
      }
      logReject(verdict.reason, raw);
      return null;
    };
    const onLinkActivation = (kind, e) => {
      const t = e.target;
      const a = t && typeof t.closest === 'function' ? t.closest('a[href]') : null;
      if (!a) return;
      const intent = linkActivationIntent(
        kind, e, a.getAttribute('href'), a.getAttribute('target'), location.protocol || 'https:'
      );
      if (!intent.handle) return;
      const { href, verdict } = intent;
      setTimeout(() => {
        if (e.defaultPrevented) return; // 页面自己处理了 → 不动
        if (verdict.ok) { call('open-url', { url: verdict.url }); return; }
        logReject(verdict.reason, href);
      }, 0);
    };
    // 右键不注册任何处理器：auxclick 的事件类型由 linkActivationIntent 把 button≠1 挡掉，
    // 且**不监听** contextmenu（监听/防默认都会抢页面自己的菜单）。
    window.addEventListener('click', (e) => onLinkActivation('click', e));
    window.addEventListener('auxclick', (e) => onLinkActivation('auxclick', e));
  });

  // ── 状态 ──────────────────────────────────────────────────────────
  let devMode = false;
  let updateInfo = { updateAvailable: false, latest: '', current: '', next: '', nextAvailable: false };
  // 壳自更新状态（A-1）：独立于 updateInfo（后者驱动菜单翻转与托盘点击行为）。
  let shellUpdateInfo = null;
  let maximized = false;
  let openMenuId = null;

  // ── DOM 构建（Shadow DOM 隔离，防 dsh 页面 CSS 互相污染）──────────
  const host = document.createElement('div');
  host.id = 'dsh-shell-chrome';
  const root = host.attachShadow({ mode: 'open' });

  const ICONS = {
    logo: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect width="16" height="16" rx="4" fill="#1f6feb"/><path d="M9.4 2.6 4.8 8.7h2.7L6.9 13.4l4.6-6.1H8.7l.7-4.7z" fill="#fff"/></svg>',
    minimize: '<svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><rect x="2" y="5.4" width="8" height="1.2" rx="0.6" fill="currentColor"/></svg>',
    maximize: '<svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><rect x="2" y="2.5" width="8" height="7" rx="1" fill="none" stroke="currentColor" stroke-width="1.2"/></svg>',
    restore: '<svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><rect x="3.5" y="2" width="6.5" height="6.5" rx="1" fill="none" stroke="currentColor" stroke-width="1.1"/><rect x="1.5" y="4" width="6.5" height="6.5" rx="1" fill="none" stroke="currentColor" stroke-width="1.1"/></svg>',
    close: '<svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" stroke-width="1.2"/></svg>',
    chevron: '<span class="chevron" aria-hidden="true"></span>',
  };

  // 真实应用图标（Rust 注入为 data URI；缺省回退闪电占位）。
  const LOGO = globalThis.__DSH_LOGO__ || ICONS.logo;

  // ── 样式：随系统配色（浅色默认 + prefers-color-scheme 深色覆盖）──
  // 下拉/弹窗参考当前主流桌面菜单模式（Windows 11 Flyout / macOS 菜单 /
  // VS Code 类现代化下拉）：统一行高（30px）、左列 18px 勾选/占位列、
  // 品牌头（名称 + 版本副行）、圆角卡片 + 阴影 + 毛玻璃、focus-visible 焦点环、
  // 全键盘导航（↑↓/Home/End/Enter/Esc）、prefers-reduced-motion 降级。
  const STYLE = `
    :host {
      all: initial;
      position: fixed;
      top: 0; left: 0; right: 0;
      height: 36px;
      z-index: 2147483647;
      font-family: system-ui, "Segoe UI", "Microsoft YaHei", sans-serif;
      /* 随系统配色：浅色默认 + @media 深色覆盖（与 styles.css 同色系）。
         显式设色/字号，避免继承页面（页面可能是深色主题、字号更大）。 */
      color-scheme: light dark;
      --dsh-fg: #1f2328;
      --dsh-muted: #59636e;
      --dsh-bar-bg: linear-gradient(180deg, rgba(255, 255, 255, 0.80), rgba(250, 250, 250, 0.68));
      --dsh-bar-border: rgba(0, 0, 0, 0.08);
      --dsh-bar-highlight: rgba(255, 255, 255, 0.9);
      --dsh-hover: rgba(0, 0, 0, 0.07);
      --dsh-hover-acc: rgba(31, 111, 235, 0.10);
      --dsh-sep: rgba(0, 0, 0, 0.12);
      --dsh-dd-bg: rgba(255, 255, 255, 0.92);
      --dsh-dd-border: rgba(0, 0, 0, 0.10);
      --dsh-dd-shadow: 0 12px 36px rgba(0, 0, 0, 0.16), 0 1px 2px rgba(0, 0, 0, 0.08);
      --dsh-check: #1f6feb;
      --dsh-close: rgba(224, 30, 55, 0.92);
      --dsh-err-bg: #fdeaea;
      --dsh-err-fg: #c62828;
      --dsh-err-border: rgba(198, 40, 40, 0.35);
      --dsh-err-hover: rgba(198, 40, 40, 0.08);
      color: var(--dsh-fg);
      font-size: 12px;
    }
    @media (prefers-color-scheme: dark) {
      :host {
        --dsh-fg: #e6edf3;
        --dsh-muted: #9198a1;
        --dsh-bar-bg: linear-gradient(180deg, rgba(22, 27, 34, 0.74), rgba(13, 17, 23, 0.62));
        --dsh-bar-border: rgba(255, 255, 255, 0.09);
        --dsh-bar-highlight: rgba(255, 255, 255, 0.06);
        --dsh-hover: rgba(255, 255, 255, 0.10);
        --dsh-hover-acc: rgba(88, 166, 255, 0.22);
        --dsh-sep: rgba(255, 255, 255, 0.14);
        --dsh-dd-bg: rgba(22, 27, 34, 0.94);
        --dsh-dd-border: rgba(255, 255, 255, 0.11);
        --dsh-dd-shadow: 0 12px 36px rgba(0, 0, 0, 0.5), 0 1px 2px rgba(0, 0, 0, 0.3);
        --dsh-check: #58a6ff;
        --dsh-close: rgba(232, 17, 35, 0.94);
        --dsh-err-bg: rgba(140, 30, 30, 0.32);
        --dsh-err-fg: #f2a6a6;
        --dsh-err-border: rgba(242, 166, 166, 0.40);
        --dsh-err-hover: rgba(242, 166, 166, 0.14);
      }
    }
    .bar {
      display: flex;
      align-items: center;
      height: 100%;
      /* 随系统配色的毛玻璃顶栏 */
      background: var(--dsh-bar-bg);
      backdrop-filter: blur(18px) saturate(1.4);
      -webkit-backdrop-filter: blur(18px) saturate(1.4);
      border-bottom: 1px solid var(--dsh-bar-border);
      box-shadow: inset 0 1px 0 var(--dsh-bar-highlight);
      color: var(--dsh-fg);
      font-size: 12px;
      user-select: none;
      -webkit-user-select: none;
      cursor: default;
      /* WebView2 原生窗口拖动；交互按钮 no-drag。mousedown 兜底同时保留
         （app-region 生效时 mousedown 不触发，两者天然互斥）。 */
      -webkit-app-region: drag;
    }
    /* ── caption 模式（Windows 顶栏契约，S8；默认关闭）───────────────────
       客户端自己画标题栏背景并预留高度，所以这里：不推挤（见 computeCaptionPlan）、
       整条 bar 不接收指针事件（否则会盖住客户端 fixed 在 left:12 的侧栏开关），
       只有我们的按钮/菜单/拖动区各自 pointer-events:auto。
       ⚠️ 必须加在 .bar 上而不是 :host 上：下拉/壳内模态/故障条幅/mini toast 都是
       shadow root 的直接子节点，:host 上置 none 会把它们一起点不动（真 Chromium
       实测：.dd 计算值 none、elementFromPoint 命中页面元素）。 */
    :host(.caption) { height: ${WINDOWS_TITLEBAR_H}px; }
    :host(.caption) .bar { background: transparent; pointer-events: none; }
    :host(.caption) .bar > * { pointer-events: auto; }
    :host(.caption) .menus { margin-left: var(--dsh-windows-menu-start, 48px); }
    :host(.caption) .dragger { pointer-events: auto; cursor: default; }
    :host(.caption) .spacer { align-self: stretch; }
    .menus { display: flex; align-items: stretch; height: 100%; }
    .menu-btn {
      display: flex; align-items: center; justify-content: center;
      width: 40px; margin: 0 2px;
      border: 0; background: transparent;
      border-radius: 6px;
      color: inherit;
      cursor: pointer;
      transition: background 0.12s ease;
      -webkit-app-region: no-drag;
    }
    .menu-btn:hover, .menu-btn.open { background: var(--dsh-hover); }
    .menu-btn .logo { display: flex; align-items: center; }
    .menu-btn .logo img {
      width: 20px; height: 20px;
      border-radius: 5px;
      display: block;
      user-select: none;
      -webkit-user-drag: none;
    }
    .menu-btn .chevron {
      width: 7px; height: 7px;
      border-left: 1.5px solid currentColor;
      border-bottom: 1.5px solid currentColor;
      transform: rotate(-45deg) translateY(-2px);
      opacity: 0.75;
    }
    .menu-btn.badge { position: relative; }
    .menu-btn.badge::after {
      content: ''; position: absolute; top: 5px; right: 3px;
      width: 7px; height: 7px; border-radius: 50%;
      background: #f0883e;
    }
    .spacer { flex: 1; }
    .controls { display: flex; align-items: stretch; height: 100%; }
    .ctl {
      width: 44px; height: 100%;
      display: flex; align-items: center; justify-content: center;
      border: 0; background: transparent;
      color: var(--dsh-fg); cursor: pointer;
      transition: background 0.12s ease;
      -webkit-app-region: no-drag;
    }
    .ctl:hover { background: var(--dsh-hover); }
    .ctl-close:hover { background: var(--dsh-close); color: #fff; }
    /* ── 下拉：现代桌面菜单模式 ─────────────────────────────── */
    .dropdown {
      position: fixed; top: 37px;
      min-width: 236px;
      /* 2026-10-16 修：原来是 min(72vh, 440px)，而菜单内容实测 **466px**（18 行：品牌头 +
         14 项 + 4 个分隔）⇒ **任何屏幕尺寸下都必然出滚动条**（0.18.0 里菜单根本打不开，所以
         这个上限一直没人看见；用户装上 0.18.1 后第一次真正看到菜单，报的就是"出现滚动条"）。
         改成"视口剩余高度"与 560px 取小：既装得下当前全部菜单项（466px + 余量），又保证浮层
         不越出窗口（top 37px + 8px 边距）。窗口真的很矮时（如 400px 高）仍会滚动 —— 那是对的。 */
      max-height: min(calc(100vh - 52px), 560px);
      overflow-y: auto;
      /* 随系统配色的毛玻璃浮层 */
      background: var(--dsh-dd-bg);
      backdrop-filter: blur(24px) saturate(1.4);
      -webkit-backdrop-filter: blur(24px) saturate(1.4);
      border: 1px solid var(--dsh-dd-border);
      border-radius: 14px; /* 下拉浮层 = 设计 token 的 lg（docs/2026-09-02-ui-design-tokens.md）；2026-10-16 由 12px 对齐 */
      box-shadow: var(--dsh-dd-shadow);
      padding: 6px;
      z-index: 2147483647;
      animation: dsh-dd-in 0.15s ease-out;
    }
    .dropdown[hidden] { display: none; }
    /* 真要滚动时（矮窗口）的滚动条：8px 圆角滑块（沿用设计 token 的 sm 圆角）+ 透明轨道，
       免得在毛玻璃浮层上压出一条系统样式的灰边。
       注意：**不能同时**写 scrollbar-width / scrollbar-color —— 新版 Chromium 一旦看到标准属性
       就忽略 ::-webkit-scrollbar，那条系统灰滚动条正是它造成的（原来那行 scrollbar-width: thin
       已按此删除）。WebView2 与 WebKitGTK 都认 webkit 伪元素，两端一致。 */
    .dropdown::-webkit-scrollbar { width: 8px; }
    .dropdown::-webkit-scrollbar-track { background: transparent; }
    .dropdown::-webkit-scrollbar-thumb {
      background: rgba(127, 127, 127, 0.45);
      border-radius: 8px;
    }
    .dropdown::-webkit-scrollbar-thumb:hover { background: rgba(127, 127, 127, 0.65); }
    @keyframes dsh-dd-in {
      from { opacity: 0; transform: translateY(-5px); }
      to { opacity: 1; transform: translateY(0); }
    }
    .dd-item {
      display: flex; align-items: center; gap: 10px;
      height: 30px; padding: 0 10px; border-radius: 8px;
      cursor: pointer; white-space: nowrap;
      transition: background 0.12s ease;
    }
    .dd-item:hover { background: var(--dsh-hover-acc); }
    .dd-item:focus-visible {
      outline: 2px solid var(--dsh-check);
      outline-offset: -2px;
    }
    /* 左列统一 18px 勾选/占位：checkbox 显示 ✓，普通项留空 —— 行首对齐一致 */
    .dd-check { width: 18px; flex: none; color: var(--dsh-check); text-align: center; }
    .dd-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
    .dd-sep { height: 1px; background: var(--dsh-sep); margin: 4px 8px; }
    /* 品牌头：应用名 + 版本副行（无图标，仅文字） */
    .dd-brand { padding: 7px 10px 6px; cursor: default; }
    .dd-brand-name { font-weight: 600; font-size: 12.5px; }
    /* ── 壳内模态弹窗（关于 / 检查更新） ─────────────────────── */
    .dialog-backdrop {
      position: fixed; inset: 0;
      z-index: 2147483600;
      background: rgba(0, 0, 0, 0.35);
      backdrop-filter: blur(3px);
      -webkit-backdrop-filter: blur(3px);
      display: flex; align-items: center; justify-content: center;
      padding: 24px;
      animation: dsh-fade 0.15s ease-out;
    }
    @keyframes dsh-fade { from { opacity: 0; } to { opacity: 1; } }
    .dialog-card {
      min-width: 300px;
      max-width: 400px;
      width: min(400px, 100%);
      background: var(--dsh-dd-bg); color: var(--dsh-fg);
      border: 1px solid var(--dsh-dd-border);
      border-radius: 14px;
      box-shadow: var(--dsh-dd-shadow);
      padding: 18px 20px 16px;
      animation: dsh-dd-in 0.18s ease-out;
    }
    .dialog-title { font-size: 14px; font-weight: 700; margin-bottom: 12px; }
    .dialog-body { font-size: 12.5px; }
    .dlg-row { display: flex; gap: 10px; padding: 4px 0; align-items: baseline; }
    .dlg-k { flex: none; width: 72px; color: var(--dsh-muted); }
    .dlg-v { flex: 1; min-width: 0; word-break: break-all; }
    .dlg-note { color: var(--dsh-muted); font-size: 11.5px; margin-top: 8px; line-height: 1.5; }
    /* 分区分隔线（检查更新弹窗里 dsh 本体 / 应用（壳）两段之间） */
    .dlg-sep { border-top: 1px solid var(--dsh-border); margin: 14px 0 10px; }
    .dlg-progress { display: flex; align-items: center; gap: 8px; color: var(--dsh-muted); font-size: 12.5px; padding: 6px 0; }
    .dsh-spin {
      flex: none; width: 12px; height: 12px;
      border: 2px solid currentColor; border-top-color: transparent;
      border-radius: 50%; animation: dsh-spin 0.8s linear infinite;
    }
    @keyframes dsh-spin { to { transform: rotate(360deg); } }
    .dialog-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 16px; }
    /* 统一按钮规格（全壳/设置窗/插件管理同款）：圆角 8、高约 32、主按钮纯色 accent */
    .dlg-btn {
      min-width: 72px; padding: 7px 16px; border-radius: 8px;
      border: 1px solid var(--dsh-dd-border);
      background: transparent; color: var(--dsh-fg);
      font-size: 13px; cursor: pointer;
      transition: background 0.12s ease;
    }
    .dlg-btn:hover { background: var(--dsh-hover); }
    .dlg-btn.primary { border-color: transparent; background: var(--dsh-check); color: #fff; }
    .dlg-btn.primary:hover { filter: brightness(1.08); }
    .dlg-btn.danger { border-color: transparent; background: var(--dsh-close); color: #fff; }
    .dlg-btn.danger:hover { filter: brightness(1.1); }
    .dlg-btn:disabled { opacity: 0.5; cursor: default; }
    .errbanner {
      position: fixed; top: 36px; left: 0; right: 0;
      display: flex; align-items: center; gap: 12px;
      background: var(--dsh-err-bg);
      border-bottom: 1px solid var(--dsh-err-border);
      color: var(--dsh-err-fg);
      font-size: 12px;
      padding: 7px 12px;
      z-index: 2147483646;
    }
    .errbanner[hidden] { display: none; }
    .errbanner .err-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .errbanner button {
      margin: 0; padding: 3px 10px; font-size: 12px;
      border: 1px solid var(--dsh-err-border); border-radius: 6px;
      background: transparent; color: var(--dsh-err-fg); cursor: pointer;
    }
    .errbanner button:hover { background: var(--dsh-err-hover); }
    .mini-toast {
      position: fixed; top: 46px; left: 50%;
      transform: translateX(-50%) translateY(-4px);
      background: var(--dsh-dd-bg); color: var(--dsh-fg);
      border: 1px solid var(--dsh-dd-border); border-radius: 8px;
      padding: 6px 14px; font-size: 12px;
      box-shadow: var(--dsh-dd-shadow);
      opacity: 0; pointer-events: none;
      transition: opacity 0.15s ease, transform 0.15s ease;
      z-index: 2147483646;
    }
    .mini-toast.show { opacity: 1; transform: translateX(-50%) translateY(0); }
    /* ── 全屏浮层自适应：菜单栏自动收起 ─────────────────────────
       插件全屏页（position:fixed 覆盖视口）打开时，菜单栏收进顶缘只留
       4px 悬停条；悬停展开、无操作自动收起（详见脚本「全屏浮层自适应」）。 */
    .bar { transition: transform 0.18s ease; }
    /* 注意：只用 :host(...) 函数式，不用 :host.cls 复合选择器 —— WebView2/
       Chromium 对复合式 :host.cls 匹配不可靠（实测不生效），函数式才稳定。 */
    :host(.fullscreen-hidden) { pointer-events: none; }
    :host(.fullscreen-hidden) .bar { transform: translateY(-100%); }
    /* 顶缘 4px 悬停条**常驻**（收起时是唤出把手，展开时顶部 4px 死区）。
       绝不能按状态切换它的 display/pointer-events —— 收起瞬间把手在静止鼠标
       下重新出现会触发合成 mouseenter，和 3s 自动收起形成无限 显示↔隐藏 循环
       （Chromium 实测）。 */
    .edge-strip {
      position: absolute; top: 0; left: 0; right: 0;
      height: 4px;
      pointer-events: auto;
      cursor: default;
    }
    :host(.fullscreen-hidden) .edge-strip:hover { background: rgba(127, 127, 127, 0.16); }
    @media (prefers-reduced-motion: reduce) {
      .dropdown, .dialog-backdrop, .dialog-card, .dsh-spin, .bar { animation: none; transition: none; }
    }
  `;

  const styleEl = document.createElement('style');
  styleEl.textContent = STYLE;

  const bar = document.createElement('div');
  bar.className = 'bar';
  const menusWrap = document.createElement('div');
  menusWrap.className = 'menus';
  // 这个元素同时是"撑开菜单与窗口三键之间的空间"和"caption 模式下的显式拖动区"。
  const spacer = document.createElement('div');
  spacer.className = 'spacer dragger';
  const controls = document.createElement('div');
  controls.className = 'controls';

  // 顶级菜单按钮：全部菜单收进左侧应用 icon（真实 logo），名字显示在下拉首项。
  const menuButtons = new Map(); // menuId -> button
  for (const entry of SHELL_MENUS) {
    const btn = document.createElement('button');
    btn.className = 'menu-btn';
    // 真实应用图标（data URI）；所有菜单经此 icon 展开。
    btn.innerHTML = `<span class="logo"><img src="${LOGO}" alt="" draggable="false"></span>`;
    btn.dataset.menu = entry.id;
    btn.setAttribute('aria-label', '菜单');
    btn.setAttribute('aria-haspopup', 'true');
    menusWrap.appendChild(btn);
    menuButtons.set(entry.id, btn);
  }

  // 窗口控制三键。
  const ctlDefs = [
    { action: 'minimize', label: '最小化', icon: ICONS.minimize },
    { action: 'toggle-maximize', label: '最大化', icon: ICONS.maximize },
    { action: 'close', label: '关闭', icon: ICONS.close, cls: 'ctl-close' },
  ];
  const maximizeBtn = { el: null };
  for (const def of ctlDefs) {
    const btn = document.createElement('button');
    btn.className = 'ctl' + (def.cls ? ' ' + def.cls : '');
    btn.innerHTML = def.icon;
    btn.setAttribute('aria-label', def.label);
    btn.dataset.action = def.action;
    controls.appendChild(btn);
    if (def.action === 'toggle-maximize') maximizeBtn.el = btn;
  }

  bar.append(menusWrap, spacer, controls);
  root.append(styleEl, bar);
  // 全屏浮层自适应用的顶缘 4px 悬停条（菜单栏收起时可见；脚本底部接逻辑）。
  const edgeStrip = document.createElement('div');
  edgeStrip.className = 'edge-strip';
  edgeStrip.setAttribute('aria-label', '显示菜单栏');
  root.appendChild(edgeStrip);
  // ⚠️ 2026-10-15：这里原来是**无守卫**的 `document.body.appendChild(host)` —— 只要 chrome 被 eval 时页面还没有
  // body（WebView2 在导航早期 eval / 空白文档上注入），这行就抛 `Cannot read properties of null` ⇒ **整个 chrome
  // 当场死亡**（顶栏与菜单全无）；而壳对 eval 的结果是 `let _ =` ⇒ 日志里一点痕迹都没有（静默失败）。
  // 改为"等 body 可用再挂载"（50ms 轮询、幂等），与文件底部已有的重连守卫配套：任何时序都不会再让它整段崩掉。
  // 挂载摘要：把"顶栏到底在不在 / 在哪 / 可不可见"变成日志里的一行（诊断用）。
  // logo 两项是 2026-10-16 加的：菜单触发器就是左上那个 logo 按钮，`src` 一旦退化成内置
  // SVG 兜底（ICONS.logo 是给 innerHTML 用的字符串，当 img src 无效）按钮就**看不见但仍在**
  // —— 用户报的"菜单点不开"最可能就长这样，所以把"注入变量在不在 + 图真解码了没"一起报出来。
  function logoDigest() {
    try {
      const raw = globalThis.__DSH_LOGO__;
      const im = root.querySelector('.menu-btn .logo img');
      if (!im) return `logoVar=${raw ? 'set' : 'UNSET'} logoSrc=noimg`;
      const s = String(im.getAttribute('src') || '');
      const r = im.getBoundingClientRect();
      return `logoVar=${raw ? 'set' : 'UNSET'}`
        + ` logoSrc=${s.startsWith('data:image/png') ? 'png' : s ? 'fallback' : 'empty'}`
        + ` logoPx=${im.naturalWidth} logoDone=${im.complete ? 1 : 0}`
        + ` logoBox=${Math.round(r.width)}x${Math.round(r.height)}`;
    } catch (err) { return `logoDigest-failed ${chromeErrText(err)}`; }
  }
  function mountDigest() {
    try {
      const bar = root.querySelector('.bar');
      const r = bar ? bar.getBoundingClientRect() : null;
      return `readyState=${document.readyState} body=${!!document.body}`
        + ` host=${!!document.getElementById('dsh-shell-chrome')}`
        + ` bar=${r ? Math.round(r.top) + 'px h' + Math.round(r.height) : 'none'}`
        + ` hidden=${host.classList.contains('fullscreen-hidden')}`
        + ` hostH=${Math.round(host.getBoundingClientRect().height)}`
        + ` btns=${root.querySelectorAll('button').length}`
        + ` ${logoDigest()}`;
    } catch (err) { return `digest-failed ${chromeErrText(err)}`; }
  }
  let mountReported = false;
  const mountChromeHost = () => {
    if (!document.body) { setTimeout(mountChromeHost, 50); return; }
    if (!document.body.contains(host)) document.body.appendChild(host);
    if (!mountReported) { mountReported = true; chromeReport('mounted', mountDigest()); }
  };
  boot('mount', mountChromeHost);

  // ── 自适应推挤（不产生滚动条）：dsh 远程页 html 顶部补 SHELL_BAR_H px
  // padding，border-box 下内容区减少同高、总高不变 → 内容下移不被顶栏遮挡、
  // 无额外滚动条。启动页（tauri://）居中布局无需推挤。
  // 另在 :root 注入 --dsh-shell-menubar-h 契约：position:fixed 全屏 overlay
  // （插件全屏页，如看板 .kb-overlay）相对视口定位、不受 html padding 影响，
  // 插件应 `padding-top: var(--dsh-shell-menubar-h, 0px)` 让出顶部——纯 dsh
  // （无壳）时变量不存在，回退 0、行为不变。
  let pushActive = false;
  const captionPlan = computeCaptionPlan(TITLEBAR_CONTRACT);
  if (typeof location !== 'undefined' && location.protocol !== 'tauri:') {
    // 2026-10-15：`documentElement` 在**最早期注入**时可能是 null（<html> 尚未创建）—— 原来直接写 `.style`
    // 会抛 `Cannot read properties of null`（实测 :613），整段 chrome 死亡（生产事故：顶栏与菜单消失）。
    // 第一道防线在壳侧（等 DOM 就绪再 eval），这里是第二道：全部空安全。
    const rootEl = document.documentElement;
    if (captionPlan.paddingTop !== null) {
      if (rootEl) rootEl.style.paddingTop = captionPlan.paddingTop + 'px';
      if (rootEl) rootEl.style.boxSizing = 'border-box';
      pushActive = true;
    }
    if (rootEl) for (const [k, v] of Object.entries(captionPlan.cssVars)) rootEl.style.setProperty(k, v);
    // 2026-10-16：这一行是 2026-10-15 那次"全部空安全"修复**漏掉的一行**（同级三行都加了
    // `if (rootEl)`，只有它没有）。`computeCaptionPlan(true)` 的 dataset 是**非空**的
    // （`{windowsTitlebar:''}`）⇒ 循环体必然执行 ⇒ 顶层契约开启 + `<html>` 尚未创建时抛
    // `TypeError: Cannot read properties of null (reading 'dataset')`，后果与 0.18.0 事故同签名：
    // 顶栏挂上（host=true）但只有 4 个按钮、自愈失效、契约四项全部静默降级。
    if (rootEl) for (const [k, v] of Object.entries(captionPlan.dataset)) rootEl.dataset[k] = v;
    if (captionPlan.hostClass) host.classList.add(captionPlan.hostClass);
    if (TITLEBAR_CONTRACT) {
      // 客户端在 render 时读 data-windows-titlebar 算列宽（AppFrame.tsx），而本
      // 脚本在 on_page_load 之后才注入 —— 已渲染的列宽不会自动重算，补一次
      // resize 事件触发它的布局监听（无副作用；最坏情况是一次空重排）。
      window.dispatchEvent(new Event('resize'));
    }
  }

  // ── 小工具 ─────────────────────────────────────────────────────
  function el(tag, text, cls) {
    const e = document.createElement(tag);
    if (text !== undefined && text !== null) e.textContent = text;
    if (cls) e.className = cls;
    return e;
  }

  // ── 下拉面板（每个含 items 的菜单一个）──────────────────────────
  const dropdowns = new Map(); // menuId -> element
  for (const entry of SHELL_MENUS) {
    if (!entry.items) continue;
    const dd = document.createElement('div');
    dd.className = 'dropdown';
    dd.dataset.for = entry.id;
    dd.setAttribute('role', 'menu');
    dd.hidden = true;
    for (const item of entry.items) {
      if (item.type === 'sep') {
        const sep = document.createElement('div');
        sep.className = 'dd-sep';
        sep.setAttribute('role', 'separator');
        dd.appendChild(sep);
        continue;
      }
      // 应用名展示项：下拉首行品牌头（名称 + 版本副行，无图标），不可点。
      if (item.type === 'brand') {
        const row = document.createElement('div');
        row.className = 'dd-brand';
        // 品牌头只显示应用名；版本号不在此重复（「关于」弹窗里有）。
        row.appendChild(el('div', item.label, 'dd-brand-name'));
        dd.appendChild(row);
        continue;
      }
      const row = document.createElement('div');
      row.className = 'dd-item';
      row.dataset.item = item.id;
      row.setAttribute('role', item.type === 'checkbox' ? 'menuitemcheckbox' : 'menuitem');
      row.tabIndex = -1; // 全键盘导航：↑↓ 移动焦点，Enter 激活
      // 左列统一占位（18px）：checkbox 显示 ✓，普通项留空——对齐一致
      const leader = document.createElement('span');
      leader.className = 'dd-check';
      leader.setAttribute('aria-hidden', 'true');
      if (item.type === 'checkbox') leader.dataset.check = item.id;
      row.appendChild(leader);
      row.appendChild(el('span', item.label, 'dd-label'));
      dd.appendChild(row);
    }
    root.appendChild(dd);
    dropdowns.set(entry.id, dd);
  }

  // ── 故障披露条幅：服务/启动异常时显示原因 + 重试/开日志（不再一片黑）──
  // 服务异常退出时由 Rust 侧写入 lastError（含退出码与证据目录），并附
  // lastManagerExit；条幅常驻到服务重新起来（新 URL 清空 lastError）。
  // **不自动重启**：重启只能由用户点按钮（决定 D1，保证每次复现都留证据）。
  const errBanner = document.createElement('div');
  errBanner.className = 'errbanner';
  errBanner.hidden = true;
  const errText = document.createElement('span');
  errText.className = 'err-text';
  // F1：导航兜底终态（连续自动重载仍无就绪信号）的专用出口。只在
  // shell-status.navFallback.terminal === true 时显示；不重启服务。
  const errNavRetryBtn = document.createElement('button');
  errNavRetryBtn.textContent = '重试加载';
  errNavRetryBtn.title = '重新尝试加载当前服务地址（不会重启服务）';
  errNavRetryBtn.hidden = true;
  const errRetryBtn = document.createElement('button');
  errRetryBtn.textContent = '重启服务';
  const errEvidenceBtn = document.createElement('button');
  errEvidenceBtn.textContent = '打开证据目录';
  errEvidenceBtn.hidden = true;
  const errDataBtn = document.createElement('button');
  errDataBtn.textContent = '打开数据目录';
  const errDismissBtn = document.createElement('button');
  errDismissBtn.textContent = '✕';
  errBanner.append(errText, errNavRetryBtn, errRetryBtn, errEvidenceBtn, errDataBtn, errDismissBtn);
  root.appendChild(errBanner);
  let errDismissed = false;
  function updateErrorBanner() {
    call('shell-status').then((r) => {
      if (!r) return;
      const hasErr = !!r.lastError;
      const exit = r.lastManagerExit || null;
      const evidenceDir = exit && exit.evidenceDir ? String(exit.evidenceDir) : '';
      const navTerminal = !!(r.navFallback && r.navFallback.terminal);
      const navAttempts = r.navFallback && Number.isFinite(r.navFallback.attempts)
        ? r.navFallback.attempts
        : 0;
      errNavRetryBtn.hidden = !navTerminal;
      errEvidenceBtn.hidden = !evidenceDir;
      // 导航兜底终态即使 lastError 被新一轮 server-url 清掉，也必须继续可见：
      // 否则用户会看到页面不再重载、却没有任何原因说明。
      const show = (hasErr || navTerminal) && !errDismissed;
      errBanner.hidden = !show;
      if (show) {
        const reason = hasErr
          ? r.lastError
          : `页面已停止自动重载：连续 ${navAttempts} 次后仍未收到页面就绪信号（可点「重试加载」）。`;
        errText.textContent = '⚠ ' + reason;
        errText.title = reason + (evidenceDir ? `\n证据目录：${evidenceDir}` : '');
      }
    });
  }
  errRetryBtn.addEventListener('click', () => call('restart'));
  errNavRetryBtn.addEventListener('click', () => call('nav-retry'));
  errEvidenceBtn.addEventListener('click', () => call('open-evidence'));
  errDataBtn.addEventListener('click', () => call('open-data'));
  errDismissBtn.addEventListener('click', () => { errDismissed = true; errBanner.hidden = true; });
  let errorBannerTicks = 0;
  let errorBannerTimer = null;
  function scheduleErrorBanner() {
    errorBannerTimer = setTimeout(() => {
      errorBannerTicks += 1;
      updateErrorBanner();
      scheduleErrorBanner();
    }, errorBannerDelayFor(errorBannerTicks));
  }
  scheduleErrorBanner();
  updateErrorBanner(); // 首屏立即查一次（启动即异常的最常见路径）

  // ── 插件加载失败条幅：fail-closed 自救（2026-10-04 生产事故）─────────────────
  // 第三方插件若停在"已从 dsh 移除的服务"上（典型 `settingsScope`，0.1.7 起移除），dsh 的插件
  // 加载是 **fail-closed**：整个界面只剩「Failed to load plugins / web boot: N entry did not
  // activate」，而启动页的自救只在**服务起不来**时出现 —— 用户只能自己去改 profile 的 bundles
  // 才救得回来（当天就是这么救的）。这里补上检测 + 一键自救：
  //   停用全部第三方插件（桥端点会先备份 profile manifest）→ 重启服务（只 reload 页面不够，
  //   运行中的 dsh 进程已经加载了那些插件）。
  // 探测是**有界**的：失败页在启动后几秒内出现，窗口内没命中就停止；读取面也缩到
  // `[data-dsh-boot]` 子树（见上方 pluginProbeLines），长会话下不再随页面文本变贵。
  const pluginBanner = document.createElement('div');
  pluginBanner.className = 'errbanner';
  pluginBanner.hidden = true;
  const pluginText = document.createElement('span');
  pluginText.className = 'err-text';
  const pluginFixBtn = document.createElement('button');
  pluginFixBtn.textContent = '停用第三方插件并重启';
  const pluginDismissBtn = document.createElement('button');
  pluginDismissBtn.textContent = '✕';
  pluginBanner.append(pluginText, pluginFixBtn, pluginDismissBtn);
  root.appendChild(pluginBanner);
  let pluginDismissed = false;
  let pluginProbeStopped = false;
  let pluginProbeTicks = 0;
  function probePluginFailure() {
    if (pluginProbeStopped || pluginDismissed) return;
    const detail = pluginFailureText();
    if (detail) {
      pluginText.textContent = '⚠ 有插件未能加载，界面因此不可用：' + detail;
      pluginText.title =
        detail +
        '\n\n这是插件加载 fail-closed 的结果：通常是某个第三方插件还在等 dsh 已移除的服务。' +
        '「停用第三方插件并重启」会先备份 profile 的 package.json，再重启 dsh 服务。';
      pluginBanner.hidden = false;
      pluginProbeStopped = true; // 失败态不会自愈：命中即停，避免持续扫描
      return;
    }
    if (++pluginProbeTicks >= PLUGIN_PROBE_MAX_TICKS) pluginProbeStopped = true;
  }
  pluginFixBtn.addEventListener('click', () => {
    pluginFixBtn.disabled = true;
    pluginFixBtn.textContent = '等待确认…';
    // 危险动作从远端页面调用时，桥**不直接执行**：登记一次性槽位并弹出壳确认窗
    // （HTTP 202 + {pending:true, nonce}）。确认后由壳执行「停用 + 重启」——
    // 所以这里既不能当成成功，也不能当成失败（2026-10-05 实测：第一版把 pending
    // 误判为失败，会显示"停用失败：未知原因"）。
    bridge('/shell/disable-third-party-plugins', 'POST').then((r) => {
      if (r && r.pending === true) {
        miniToast('请在壳确认窗中确认；确认后会停用第三方插件并自动重启服务');
        pluginFixBtn.textContent = '等待壳确认…';
        return null;
      }
      pluginFixBtn.disabled = false;
      pluginFixBtn.textContent = '停用第三方插件并重启';
      miniToast('停用失败：' + ((r && (r.error || r.message)) || '未知原因'));
      return null;
    });
  });
  pluginDismissBtn.addEventListener('click', () => { pluginDismissed = true; pluginBanner.hidden = true; });
  setInterval(probePluginFailure, PLUGIN_PROBE_EVERY_MS);
  probePluginFailure();

  // ── 鉴权类误报提示：上游把 403/5xx 归成 AUTH 时，GUI 只会说「API 密钥无效」（2026-10-05）──
  // 内部记录：docs/reports/2026-10-05-upstream-403-misclassified-as-auth.md —— 上游对 401/403 一律归
  // `AUTH`（`llm-pi-ai/src/stream.ts:43` 甚至是对错误文本正则），而 `AUTH` 不在可重试白名单里
  // （`llm-retry/src/index.ts:215`，默认 `['RATE_LIMIT','SERVER']`）⇒ 一次上游抖动被呈现成"密钥无效"。
  // 壳改不了分类（README 承诺 dsh 永远来自官方 npm 包、本地零改动），但能在**提示层面**补一句
  // **不武断**的说明 + 提供手动重试入口。
  // ⚠️ 边界（刻意）：壳**分不清**"真密钥错"与"上游抖动"（文案相同），所以措辞不得断言"不是密钥问题"，
  // 只能给出可能性；也**不自动重试**（会掩盖真实鉴权错误、放大请求量）——只帮用户点一下。
  // 2026-10-31 设备级实测修正：在 AUTH 失败态 dsh 0.2.1-rc.5 **不渲染任何重试控件**（只有
  // `Sixlwa_turnErrorCopy`），`findRetryControl()` 必然落空 ⇒ 文案不得承诺"可直接重试本轮"；
  // 改为指引"重新发送上一条消息"。按钮保留为 **best-effort**（别的 dsh 版本/错误态可能有重试入口），
  // 找不到时把指引说清楚，而不是让用户去点一个不存在的「重试」。
  /**
   * 页面文本里出现"鉴权失败"文案时返回一句**不武断**的补充提示；否则返回 ''。
   * 纯函数（无 DOM 依赖）——由 scripts/test-shell-chrome.mjs 用 vm 沙箱直接验证。
   * ⚠️ 正则以**函数内局部常量**声明，不用外层 `const`：chrome 对测试沙箱在第 130 行提前
   * `return`，外层 const 永远不会初始化，而函数声明会被提升 ⇒ 测试调用时命中 TDZ
   * （2026-10-05 实测踩到，报错 `Cannot access 'AUTH_MISREPORT_RE' before initialization`）。
   * @param {string} text 页面文本
   * @returns {string} 提示文案或空串
   */
  function misleadingAuthHint(text) {
  const AUTH_MISREPORT_RE = /API 密钥无效|Invalid API key/;
    if (typeof text !== 'string' || !AUTH_MISREPORT_RE.test(text)) return '';
    return '这也可能是上游瞬时故障（403/5xx 被误判为鉴权失败）；若密钥确实正确，可重新发送上一条消息。';
  }
  const authBanner = document.createElement('div');
  authBanner.className = 'errbanner';
  authBanner.hidden = true;
  const authText = document.createElement('span');
  authText.className = 'err-text';
  const authRetryBtn = document.createElement('button');
  authRetryBtn.textContent = '重试本轮';
  const authDismissBtn = document.createElement('button');
  authDismissBtn.textContent = '✕';
  authBanner.append(authText, authRetryBtn, authDismissBtn);
  root.appendChild(authBanner);
  let authDismissed = false;
  let authShown = false;
  /** 找应用自己的重试控件（我们不实现重试，只替用户点它）。 */
  function findRetryControl() {
    const rx = /^(重试|重试本轮|重新生成|Retry|Retry turn)$/i;
    return [...document.querySelectorAll('button,[role=button]')]
      .find((el) => rx.test((el.textContent || '').trim()));
  }
  function probeAuthMisreport() {
    if (authShown) return;
    const hint = misleadingAuthHint((document.body && document.body.textContent) || '');
    if (!hint) return;
    authShown = true;
    if (authProbeTimer !== null) { clearTimeout(authProbeTimer); authProbeTimer = null; }
    authText.textContent = 'ⓘ ' + hint;
    authText.title = 'DSH 把 401/403 一律归类为 AUTH，因此这句提示无法区分"密钥错误"与"上游瞬时故障"。';
    authBanner.hidden = authDismissed;
  }
  authRetryBtn.addEventListener('click', () => {
    const target = findRetryControl();
    if (target) { target.click(); miniToast('已替你点击「重试」'); return; }
    miniToast('未找到应用内重试入口：请重新发送上一条消息');
  });
  authDismissBtn.addEventListener('click', () => { authDismissed = true; authBanner.hidden = true; });
  // 失败轮次随时可能出现 ⇒ 用低频长跑探测（5s 一次；每次只做字符串包含判断，正常使用开销可忽略）。
  // 2026-10-16：这两行**就是 0.18.0 的死亡点**（顶层 scheduleAuthProbe 未定义 ⇒ 其后整段静默死亡）。
  // 现在各自走 boot()：抛了也只丢这一个阶段，且日志写明 stage。
  boot('auth-probe', scheduleAuthProbe);
  boot('auth-probe-now', probeAuthMisreport); // 首屏立即扫一次（启动即失败的最常见路径）

  // ── 菜单开关 ────────────────────────────────────────────────────
  function closeMenus() {
    openMenuId = null;
    for (const [id, dd] of dropdowns) {
      dd.hidden = true;
      const btn = menuButtons.get(id);
      if (btn) btn.classList.remove('open');
    }
  }

  function openMenu(menuId) {
    const btn = menuButtons.get(menuId);
    const dd = dropdowns.get(menuId);
    if (!btn || !dd) return;
    refreshUpdateInfo();
    closeMenus();
    openMenuId = menuId;
    btn.classList.add('open');
    btn.setAttribute('aria-expanded', 'true');
    dd.hidden = false;
    // 定位：左对齐按钮；右侧越界时右对齐（固定定位相对视口）。
    const left = btn.offsetLeft;
    dd.style.left = '';
    dd.style.right = '';
    if (left + dd.offsetWidth > window.innerWidth - 8) {
      dd.style.right = `${window.innerWidth - btn.offsetLeft - btn.offsetWidth - 4}px`;
    } else {
      dd.style.left = `${left}px`;
    }
  }

  function toggleMenu(menuId) {
    if (openMenuId === menuId) closeMenus();
    else openMenu(menuId);
  }

  // ── 菜单项动态渲染（更新/开发者模式）────────────────────────────
  function refreshUpdateInfo() {
    getUpdateStatus().then((r) => {
      if (!r) return;
      if (typeof r.updateAvailable === 'boolean') updateInfo = r;
      renderUpdateItem();
    });
    // 壳自更新状态（A-1）：只读镜像，不影响菜单翻转/托盘（那是 dsh 更新的语义）。
    call('shell-update').then((r) => {
      if (r && typeof r.hasUpdate === 'boolean') shellUpdateInfo = r;
    });
  }

  function renderUpdateItem() {
    const appBtn = menuButtons.get('app');
    if (!appBtn) return;
    appBtn.classList.toggle('badge', !!updateInfo.updateAvailable);
    const dd = dropdowns.get('app');
    if (!dd) return;
    const item = dd.querySelector('[data-item="check-update"]');
    if (!item) return;
    // 只更新标签文本，保留左侧 ✓/占位列（textContent 整体替换会清掉对齐列）。
    const label = item.querySelector('.dd-label');
    if (label) {
      label.textContent = updateInfo.updateAvailable
        ? `有更新 ${updateInfo.latest || '?'}`
        : '检查更新…';
    }
  }

  function setDevMode(on) {
    devMode = !!on;
    for (const el of root.querySelectorAll('[data-check="dev-mode"]')) {
      el.textContent = devMode ? '✓' : '';
    }
    const row = root.querySelector('[data-item="dev-mode"]');
    if (row) row.setAttribute('aria-checked', String(devMode));
  }

  // S8：顶栏契约默认关（与 dsh.json webview.titlebarContract 默认一致）。
  let titlebarContract = TITLEBAR_CONTRACT;
  function setTitlebarContract(on) {
    titlebarContract = !!on;
    for (const el of root.querySelectorAll('[data-check="titlebar-contract"]')) {
      el.textContent = titlebarContract ? '✓' : '';
    }
    const row = root.querySelector('[data-item="titlebar-contract"]');
    if (row) row.setAttribute('aria-checked', String(titlebarContract));
  }

  let gpuAccel = true; // 默认 GPU 开启（与 dsh.json webview.gpu 默认一致）
  function setGpuAccel(on) {
    gpuAccel = !!on;
    for (const el of root.querySelectorAll('[data-check="gpu-accel"]')) {
      el.textContent = gpuAccel ? '✓' : '';
    }
    const row = root.querySelector('[data-item="gpu-accel"]');
    if (row) row.setAttribute('aria-checked', String(gpuAccel));
  }

  function setMaximized(on) {
    maximized = !!on;
    if (!maximizeBtn.el) return;
    maximizeBtn.el.innerHTML = maximized ? ICONS.restore : ICONS.maximize;
    maximizeBtn.el.setAttribute('aria-label', maximized ? '还原' : '最大化');
  }

  // ── 壳内瞬时提示条（2.4s 自动消失；不依赖系统通知，任何页面都有可见反馈）──
  let miniEl = null;
  let miniTimer = null;
  function miniToast(text) {
    if (!miniEl) {
      miniEl = document.createElement('div');
      miniEl.id = 'dsh-mini-toast';
      root.appendChild(miniEl);
    }
    miniEl.textContent = text;
    miniEl.className = 'mini-toast show';
    clearTimeout(miniTimer);
    miniTimer = setTimeout(() => { miniEl.className = 'mini-toast'; }, 2400);
  }

  // ── 壳内模态弹窗（关于 / 检查更新）──────────────────────────────
  let dialog = null;
  function closeDialog() {
    if (dialog) {
      dialog.remove();
      dialog = null;
    }
  }

  function dlgRow(k, v) {
    const row = document.createElement('div');
    row.className = 'dlg-row';
    row.appendChild(el('span', k, 'dlg-k'));
    row.appendChild(el('span', v, 'dlg-v'));
    return row;
  }

  function mkDlgBtn(label, primary) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'dlg-btn' + (primary ? ' primary' : '');
    b.textContent = label;
    return b;
  }

  function openDialog(build) {
    closeDialog();
    const bd = document.createElement('div');
    bd.className = 'dialog-backdrop';
    const card = document.createElement('div');
    card.className = 'dialog-card';
    bd.appendChild(card);
    bd.addEventListener('mousedown', (e) => {
      if (e.target === bd) closeDialog();
    });
    root.appendChild(bd);
    dialog = bd;
    build(card, closeDialog);
  }

  // ── 全屏浮层自适应（壳侧通用，插件无需配合）────────────────────
  // 第三方插件全屏页（预装看板等）多为 position:fixed;inset:0 浮层：相对视口
  // 定位、不受 html padding 推挤，菜单栏若仍浮在其上会遮住顶部信息与右上角
  // 按钮。通用解法：周期性探测「覆盖视口 ≥90% 的 fixed 元素」，命中即把
  // 菜单栏收进顶缘（只留 4px 悬停条，悬停展开、无操作自动收起）；浮层关闭后
  // 自动恢复。任何插件的全屏页都生效，无需插件感知壳。非全屏的顶部悬浮条/
  // 浮层可用 --dsh-shell-menubar-h 变量显式适配（见「自适应推挤」）。
  const FULLSCREEN_PROBE_MS = 800;
  const FULLSCREEN_REVEAL_IDLE_MS = 3000;
  let fullscreenActive = false;
  let fullscreenHintShown = false;
  let revealIdleTimer = null;

  // 从命中点向上找 position:fixed 的覆盖容器（壳自身不计）。
  function findFullscreenCover(el) {
    let node = el;
    while (node && node !== document.documentElement) {
      if (node === host) return null;
      if (getComputedStyle(node).position === 'fixed') {
        const r = node.getBoundingClientRect();
        return (r.top <= 0.5 && r.left <= 0.5 &&
                r.width >= window.innerWidth - 60 &&
                r.height >= window.innerHeight - 60) ? node : null;
      }
      node = node.parentElement;
    }
    return null;
  }

  // 页面级模态（dsh Modal：role="dialog" + aria-modal="true"）不该让菜单栏让位：
  // 其对话框居中，遮罩虽然覆盖视口（实测 mask 自 top:0 起），但菜单栏并不会挡住
  // 任何内容——首次引导 API Key 弹窗就是这样，旧逻辑会让用户以为菜单栏消失了。
  // 插件全屏页（看板 .kb-overlay 等）没有该语义，仍按覆盖视口判定。
  function isModalCover(node) {
    return node.querySelector('[role="dialog"][aria-modal="true"]') !== null;
  }

  // 覆盖视口还不够：引导浮层（OnboardingSurface，role="presentation"）同样是
  // position:fixed;inset:0，但内容盒居中——dsh 引导遮罩更从 top:80px 起（其 CSS
  // 明确写着「keep the product top bar visible」），菜单栏不会挡住任何内容。
  // 判据：容器内是否存在越过菜单栏区域（top < 36px）的可见子盒；插件全屏页
  // 内容贴顶，因此仍按原行为让位。
  const MENUBAR_H = 36;
  function blocksMenubarBand(node) {
    for (const child of node.children) {
      const r = child.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && r.top < MENUBAR_H) return true;
    }
    return false;
  }

  // 菜单栏（36px）下方的采样点探测；壳内模态打开时 / 页面隐藏时不收起；
  // 页面模态与内容不进入菜单栏区域的浮层也不收起。
  function probeFullscreen() {
    if (dialog || document.hidden) return false;
    const y = 48;
    const xs = [Math.round(window.innerWidth / 2), Math.round(window.innerWidth * 0.8)];
    for (const x of xs) {
      const hit = document.elementFromPoint(x, y);
      const cover = hit ? findFullscreenCover(hit) : null;
      if (cover && !isModalCover(cover) && blocksMenubarBand(cover)) return true;
    }
    return false;
  }

  function scheduleRehide() {
    clearTimeout(revealIdleTimer);
    revealIdleTimer = setTimeout(() => {
      if (openMenuId || dialog) {
        scheduleRehide(); // 菜单/弹窗开着：继续等
      } else {
        // 直接收起（fullscreenActive 保持 true，不能再走 setFullscreenMode(true)
        // —— 它会因状态未变而短路，导致菜单栏一直盖在全屏页上）。
        host.classList.add('fullscreen-hidden');
      }
    }, FULLSCREEN_REVEAL_IDLE_MS);
  }

  function setFullscreenMode(active) {
    if (fullscreenActive === active) return;
    fullscreenActive = active;
    clearTimeout(revealIdleTimer);
    if (active) {
      closeMenus();
      host.classList.add('fullscreen-hidden');
      if (!fullscreenHintShown) {
        fullscreenHintShown = true;
        miniToast('全屏页已让位，悬停窗口顶缘可唤出菜单栏');
      }
    } else {
      host.classList.remove('fullscreen-hidden');
    }
  }

  // 顶缘 4px 悬停条：展开菜单栏（盖在浮层上），无操作自动收起。
  edgeStrip.addEventListener('mouseenter', () => {
    if (!fullscreenActive) return;
    host.classList.remove('fullscreen-hidden');
    scheduleRehide();
  });

  setInterval(() => setFullscreenMode(probeFullscreen()), FULLSCREEN_PROBE_MS);

  // 预装插件版本（/shell/state 的 preinstalled 映射，由 manager 写进 dsh.json）。
  // 关于弹窗里展示，便于用户对照 npm 上的最新版；界面**不提供升级**——预装包
  // 版本随壳发布（见 README「插件」节的能力边界）。
  let preinstalledVersions = null;
  function appendPreinstalledRows(body) {
    const entries = Object.entries(preinstalledVersions || {});
    if (entries.length === 0) return;
    body.appendChild(el('div', '预装插件（随壳发布，界面不提供升级）', 'dlg-note'));
    for (const [name, version] of entries) {
      body.appendChild(dlgRow(name, version ? String(version) : '（版本未知）'));
    }
  }

  // 「关于」弹窗：软件名称 / 版本 / 构建日期 / dsh 本体版本 / 预装插件 + 确定。
  // dsh 本体版本以 shell-state 的 dshVersion（直接读已安装 runtime）为准，
  // updateInfo.current（更新检查状态）仅兜底 —— 更新检查失败/进行中时不再显示 v—。
  function openAboutDialog() {
    const fmtDshVersion = (v) => (v ? `v${v}` : '—');
    let dshVersion = updateInfo.current || '';
    const dev = PRODUCT_NAME.indexOf('Dev') >= 0 ? '（开发版）' : '';
    openDialog((card, close) => {
      card.appendChild(el('div', `关于 ${PRODUCT_NAME}`, 'dialog-title'));
      const body = document.createElement('div');
      body.className = 'dialog-body';
      body.appendChild(dlgRow('软件名称', PRODUCT_NAME));
      body.appendChild(dlgRow('版本', `v${SHELL_VERSION}${dev}`));
      body.appendChild(dlgRow('构建日期', BUILD_DATE));
      const dshRow = dlgRow('dsh 本体', fmtDshVersion(dshVersion));
      body.appendChild(dshRow);
      appendPreinstalledRows(body);
      // 补拉一次（失败静默：只影响展示）。
      // 必须用 shell-state：它带 preinstalled / dshVersion 字段（/shell/status 的 JSON 没有，
      // 真机上用错端点会导致这几行完全不渲染）。
      call('shell-state').then((r) => {
        if (!r) return;
        if (typeof r.dshVersion === 'string' && r.dshVersion) {
          dshVersion = r.dshVersion;
          const cell = dshRow.querySelector('.dlg-v');
          if (cell) cell.textContent = fmtDshVersion(dshVersion);
        }
        if (r.preinstalled && typeof r.preinstalled === 'object' && preinstalledVersions === null) {
          preinstalledVersions = r.preinstalled;
          appendPreinstalledRows(body);
        }
      // fail-open-ok: 桥调用 fire-and-forget，失败无后续依赖（下一轮探测会重试）
      }).catch(() => {});
      body.appendChild(el('div', 'DeepSeek Harness 桌面壳 —— 自带 Node 运行时，自动检查 dsh 官方 npm 包更新，由你决定是否安装。', 'dlg-note'));
      card.appendChild(body);
      const actions = document.createElement('div');
      actions.className = 'dialog-actions';
      const ok = mkDlgBtn('确定');
      ok.addEventListener('click', close);
      actions.appendChild(ok);
      card.appendChild(actions);
    });
  }

  // 旧版接管双通道（本地页 IPC / 远程页桥）——壳内就地动作，不入 ACTIONS。
  function legacyCheck() {
    if (hasTauri) return invoke('check_legacy_install');
    return bridge('/shell/legacy', 'GET');
  }
  function legacyCleanup() {
    if (hasTauri) return invoke('cleanup_legacy_install');
    return bridge('/shell/legacy-cleanup', 'POST');
  }

  // 「旧版清理」弹窗：检测 0.3.x 残留（安装目录/运行中/快捷方式/空壳重建），
  // 说明备份位置，提供「清理旧版残留」+ 确定。
  // ⚠️ 绝不运行旧版卸载器（2026-09-09 事故）：它按 exe 名静默 kill，会杀掉同名
  // 的正式版（正式版壳自己也是 dsh-desktop.exe）。清理只做无副作用的部分：
  // 删除孤儿卸载器 + 指向旧版的快捷方式 + 空目录回收。
  // 数据的备份策略：迁移/清理前自动备份至 %LOCALAPPDATA%\dsh-backup\，
  // 本弹窗只展示备份根目录，不做任何数据目录操作。
  function openLegacyDialog() {
    legacyCheck().then((r) => {
      const info = r || {};
      openDialog((card, close) => {
        card.appendChild(el('div', '旧版清理（0.3.x 残留接管）', 'dialog-title'));
        const body = document.createElement('div');
        body.className = 'dialog-body';
        const legacyDir = info.legacyDir || null;
        const rows = document.createElement('div');
        if (!legacyDir && !info.dataRecreated) {
          rows.appendChild(dlgRow('检测结果', '未发现旧版安装残留'));
          rows.appendChild(el('div', '若之前误开过旧版，其重建的数据目录会在下次启动时被检测并提示。', 'dlg-note'));
        } else {
          rows.appendChild(dlgRow('旧版安装目录', legacyDir || '（未检出）'));
          if (legacyDir) {
            rows.appendChild(dlgRow('运行中', info.running ? '是 — 请先退出旧版再清理' : '否'));
          }
          if (info.dataRecreated) {
            rows.appendChild(dlgRow('旧数据目录重建', '是（旧版被启动过，已记录）'));
          }
          rows.appendChild(dlgRow('快捷方式', info.shortcuts && info.shortcuts.length ? `${info.shortcuts.length} 个待清理` : '无'));
          rows.appendChild(dlgRow('备份位置', info.backupRoot || '—'));
          rows.appendChild(el('div', '清理前会自动备份旧数据目录的关键数据到上述备份位置；数据永不删除。清理动作：删除旧版残留的孤儿卸载器 + 指向旧版的快捷方式（不再运行旧版卸载器——它会按程序名静默结束同名的正式版）。', 'dlg-note'));
        }
        body.appendChild(rows);
        card.appendChild(body);
        const actions = document.createElement('div');
        actions.className = 'dialog-actions';
        const btnClose = mkDlgBtn('确定');
        btnClose.addEventListener('click', close);
        actions.appendChild(btnClose);
        if (legacyDir && !info.running) {
          const btnClean = mkDlgBtn('清理旧版残留', true);
          btnClean.addEventListener('click', async () => {
            btnClean.disabled = true;
            btnClean.textContent = '清理中…';
            try {
              const res = await legacyCleanup();
              rows.replaceChildren();
              const appPresent = res && res.reason === 'legacy-app-present';
              rows.appendChild(dlgRow('清理结果', res && res.ok ? '完成' : (appPresent ? '未清理' : '未完成')));
              if (res) {
                if (appPresent) {
                  rows.appendChild(el('div', '旧版主程序仍在：其卸载器会按程序名静默结束同名的正式版进程，壳内不再代为执行。请在「设置 → 应用」中手动卸载 DSH Desktop。', 'dlg-note'));
                } else {
                  rows.appendChild(dlgRow('孤儿卸载器已删', String(res.removedUninstaller ?? false)));
                  rows.appendChild(dlgRow('旧目录已移除', String(res.removedDir ?? false)));
                  rows.appendChild(dlgRow('快捷方式已删', String(res.removedShortcuts ?? 0)));
                }
              }
              btnClean.hidden = true;
            } catch (err) {
              rows.appendChild(dlgRow('清理失败', String(err)));
              btnClean.disabled = false;
              btnClean.textContent = '清理旧版残留';
            }
          });
          actions.appendChild(btnClean);
        }
        card.appendChild(actions);
      });
    });
  }

  // 缓存清理（A-3 L1）：只清可重建的缓存。实测数据（正式版）：
  //   node_modules 257MB（可重建，删后首次启动需联网重装）
  //   .pnpm-store  620MB（保留：暖 store 重建约 6s）
  //   reports     1381MB（保留：崩溃/挂起取证，可能正是排障要的证据；仅清历史 dump）
  //   dsh-home      75MB（保留：会话/设置/凭据）
  // 弹窗必须如实列出"将删除/将保留"，并在删除前告知需联网，避免用户离线后起不来。
  function openCacheCleanupDialog() {
    openDialog((card, close) => {
      card.appendChild(el('div', '清理缓存', 'dialog-title'));
      const body = document.createElement('div');
      body.className = 'dialog-body';
      const rows = document.createElement('div');
      rows.appendChild(el('div', '将删除（可重建）：', 'dlg-note'));
      rows.appendChild(dlgRow('runtime/node_modules', '依赖树（约 250MB）— 下次启动自动重装'));
      rows.appendChild(dlgRow('历史挂起 dump', '仅保留最新 3 份'));
      rows.appendChild(el('div', '将保留：', 'dlg-note'));
      rows.appendChild(dlgRow('会话 / 设置 / 凭据', 'runtime/dsh-home'));
      rows.appendChild(dlgRow('依赖缓存 .pnpm-store', '保留以加速重建'));
      rows.appendChild(dlgRow('取证目录 reports', '保留最新证据（崩溃/挂起排障用）'));
      rows.appendChild(el('div', '注意：清理后首次启动需要联网重新安装依赖（离线时会启动失败，直到网络恢复）。', 'dlg-note'));
      body.appendChild(rows);
      card.appendChild(body);
      const actions = document.createElement('div');
      actions.className = 'dialog-actions';
      const btnClose = mkDlgBtn('取消');
      btnClose.addEventListener('click', close);
      const btnClean = mkDlgBtn('清理', true);
      actions.append(btnClose, btnClean);
      btnClean.addEventListener('click', async () => {
        btnClean.disabled = true;
        btnClean.textContent = '清理中…';
        try {
          const res = await call('cache-cleanup');
          rows.replaceChildren();
          if (!res) {
            rows.appendChild(el('div', '清理失败：壳未响应。', 'dlg-note'));
          } else {
            rows.appendChild(dlgRow('清理结果', res.ok ? '完成' : '部分完成'));
            rows.appendChild(dlgRow('历史 dump 已清', String(res.prunedDumps ?? 0) + ' 份'));
            rows.appendChild(dlgRow('node_modules 已删', String(res.removedNodeModules ?? false)));
            const blocked = Array.isArray(res.blocked) ? res.blocked : [];
            if (blocked.length) {
              rows.appendChild(dlgRow('被占用未删除', blocked.join('、')));
              rows.appendChild(el('div', '请关闭占用程序（或重启壳）后重试。', 'dlg-note'));
            }
            if (res.needsNetworkOnNextStart) {
              rows.appendChild(el('div', '下次启动需要联网重新安装依赖。', 'dlg-note'));
            }
          }
          btnClean.hidden = true;
        } catch (err) {
          rows.appendChild(dlgRow('清理失败', String(err)));
          btnClean.disabled = false;
          btnClean.textContent = '清理';
        }
      });
      card.appendChild(actions);
    });
  }

  // 「停用全部第三方插件」弹窗（安全网）：壳内已无插件管理 UI（插件管理交给
  // dsh 的 Web 侧边栏 Plugins 页），但 dsh 被某个插件搞到起不来时那个页面也打不开。
  // 这一项不依赖 dsh：备份 profile manifest → 把 bundles 回退到 dsh 自带两层。
  function openDisablePluginsDialog() {
    openDialog((card, close) => {
      card.appendChild(el('div', '停用全部第三方插件', 'dialog-title'));
      const body = document.createElement('div');
      body.className = 'dialog-body';
      const rows = document.createElement('div');
      rows.appendChild(el('div', '用途：dsh 因某个插件起不来（黑屏 / 一直转圈）时，把插件启用列表恢复成 dsh 自带的两层。', 'dlg-note'));
      rows.appendChild(el('div', '会做什么：', 'dlg-note'));
      rows.appendChild(dlgRow('保留', 'dsh 自带的 dsh-base / dsh-web-app'));
      rows.appendChild(dlgRow('停用', '其余全部 bundle（含随壳自带的预装插件）'));
      rows.appendChild(dlgRow('备份', '改动前先复制一份 profile package.json'));
      rows.appendChild(el('div', '插件文件不会被删除：停用只改启用列表，之后可在 dsh 的「插件」页重新启用。', 'dlg-note'));
      body.appendChild(rows);
      card.appendChild(body);
      const actions = document.createElement('div');
      actions.className = 'dialog-actions';
      const btnClose = mkDlgBtn('取消');
      btnClose.addEventListener('click', close);
      const btnGo = mkDlgBtn('停用', true);
      actions.append(btnClose, btnGo);
      btnGo.addEventListener('click', async () => {
        btnGo.disabled = true;
        btnGo.textContent = '处理中…';
        try {
          const res = await call('disable-plugins');
          rows.replaceChildren();
          if (!res || res.ok !== true) {
            rows.appendChild(el('div', '失败：' + ((res && res.error) || '壳未响应'), 'dlg-note'));
            btnGo.disabled = false;
            btnGo.textContent = '重试';
            return;
          }
          if (!res.changed) {
            rows.appendChild(el('div', '当前只有 dsh 自带的插件，无需改动。', 'dlg-note'));
          } else {
            rows.appendChild(dlgRow('已停用', String((res.removed || []).length) + ' 个'));
            const shipped = Array.isArray(res.shellShipped) ? res.shellShipped : [];
            const user = Array.isArray(res.userInstalled) ? res.userInstalled : [];
            if (shipped.length) rows.appendChild(dlgRow('随壳自带', shipped.join('、')));
            if (user.length) rows.appendChild(dlgRow('用户安装', user.join('、')));
            rows.appendChild(dlgRow('备份', String(res.backup || '')));
            rows.appendChild(el('div', '请「重启服务」使其生效；重启后在 dsh 的「插件」页可以重新启用。', 'dlg-note'));
          }
          btnGo.hidden = true;
          btnClose.textContent = '关闭';
        } catch (err) {
          rows.appendChild(el('div', '失败：' + String(err), 'dlg-note'));
          btnGo.disabled = false;
          btnGo.textContent = '重试';
        }
      });
      card.appendChild(actions);
    });
  }

  // 「检查更新」弹窗：展示当前/最新版本信息 + 确定 + 立即更新。
  // 无已知版本时先触发 /check-update 并轮询 /update-status（上限 15s）。
  // dsh ≥0.1.7-alpha.1 起会话按 v4 写入，旧读取器**拒绝**读新代文件；而迁移是
  // "旁挂新代文件"，所以回退旧版会看到升级前的旧快照 —— 不能以"还能打开"判定
  // 回滚成功。回滚 = 还原升级前的数据目录备份（README「升级与数据安全」）。
  const UPGRADE_ROLLBACK_WARNING =
    '⚠ 升级后无法回退读取新数据：dsh 0.1.7 起会话按 v4 写入，旧版读不到升级后的内容' +
    '（只会看到升级前的快照）。请先用「打开数据目录」备份，回滚时还原该备份 —— 不要以"还能打开"判定回滚成功。';

  function openCheckUpdateDialog() {
    const info = Object.assign({}, updateInfo);
    const startedAt = Date.now();
    let busy = !info.latest; // 尚无最新版本 → 需要先检查
    let timedOut = false;
    let updTimer = null;

    const bd = document.createElement('div');
    bd.className = 'dialog-backdrop';
    const card = document.createElement('div');
    card.className = 'dialog-card';
    const title = el('div', '检查更新（dsh 本体）', 'dialog-title');
    const body = document.createElement('div');
    body.className = 'dialog-body';
    const actions = document.createElement('div');
    actions.className = 'dialog-actions';
    const btnClose = mkDlgBtn('确定');
    const btnUpdate = mkDlgBtn('立即更新', true);
    btnUpdate.hidden = true;
    // 升级前先备份的入口：dsh ≥0.1.7 起会话格式 v4 单向（回退旧版读不到升级后的
    // 内容），所以「先打开数据目录备份」是升级动作的一部分，而不是附加说明。
    const btnData = mkDlgBtn('打开数据目录');
    // fail-open-ok: 打开数据目录失败由系统层面反馈，壳侧无需二次提示
    btnData.addEventListener('click', () => { call('open-data').catch(() => {}); });
    actions.append(btnClose, btnData, btnUpdate);
    card.append(title, body, actions);
    bd.appendChild(card);
    bd.addEventListener('mousedown', (e) => {
      if (e.target === bd) closeDialog();
    });
    root.appendChild(bd);
    dialog = bd;

    // 打开弹窗时触发一次壳更新检查（manager 侧有 6 小时缓存，不会打爆限流）。
    call('check-shell-update').then(() => {
      setTimeout(() => {
        call('shell-update').then((r) => {
          if (r && typeof r.hasUpdate === 'boolean') {
            shellUpdateInfo = r;
            if (dialog === bd) render();
          }
        });
      }, 1200);
    });

    function render() {
      body.textContent = '';
      // 更新失败（manager op-status error）：如实显示，避免"显示新版本=升级成功"错觉。
      const opErr = info.op && info.op.done && info.op.ok === false && info.op.error;
      if (opErr) {
        body.appendChild(el('div', `更新失败：${opErr}`, 'dlg-note'));
        body.appendChild(el('div', '可打开数据目录查看 manager.log 中的 update failed 详情后重试。', 'dlg-note'));
        btnUpdate.hidden = false;
        btnUpdate.disabled = false;
        btnUpdate.textContent = '重试更新';
        // dsh 分区失败不影响壳分区：两个更新通道互相独立，都要展示。
        renderShellSection();
        return;
      }
      if (busy) {
        const line = document.createElement('div');
        line.className = 'dlg-progress';
        line.appendChild(el('span', '', 'dsh-spin'));
        line.appendChild(document.createTextNode('正在检查 dsh 更新…'));
        body.appendChild(line);
        btnUpdate.hidden = true;
        // dsh 检查在飞（最长 15s）时也要看到壳分区——两个检查互不依赖。
        renderShellSection();
        return;
      }
      if (info.updateAvailable) {
        body.appendChild(dlgRow('当前版本', `v${info.current || '?'}`));
        body.appendChild(dlgRow('最新版本', `v${info.latest || '?'}`));
        body.appendChild(el('div', '发现 dsh 新版本，可点击「立即更新」升级到最新稳定版。', 'dlg-note'));
        body.appendChild(el('div', UPGRADE_ROLLBACK_WARNING, 'dlg-note'));
        btnUpdate.hidden = false;
        btnUpdate.disabled = false;
        btnUpdate.textContent = '立即更新';
        delete btnUpdate.dataset.version; // 稳定版更新不需要指定版本
      } else if (info.nextAvailable && info.next) {
        body.appendChild(dlgRow('当前版本', `v${info.current || '?'}`));
        body.appendChild(dlgRow('预发布', `v${info.next}（${info.nextTag || 'pre'} 通道，非正式版）`));
        body.appendChild(el('div', '最新稳定版无需更新；存在预发布通道版本，按需自选。', 'dlg-note'));
        body.appendChild(el('div', UPGRADE_ROLLBACK_WARNING, 'dlg-note'));
        btnUpdate.hidden = false;
        btnUpdate.disabled = false;
        btnUpdate.textContent = '立即更新';
        btnUpdate.dataset.version = info.next;
      } else if (timedOut) {
        body.appendChild(el('div', '检查超时，请稍后重试。', 'dlg-note'));
        btnUpdate.hidden = true;
        delete btnUpdate.dataset.version;
      } else {
        body.appendChild(el('div', `dsh 已是最新版本（当前 v${info.current || '?'}）。`, 'dlg-note'));
        btnUpdate.hidden = true;
        delete btnUpdate.dataset.version;
      }
      renderShellSection();
    }

    // 壳自更新分区（A-1 一期）：**只读展示**——不下载、不安装、不代为打开 URL。
    // 与 dsh 分区并列但完全独立（托盘/菜单的"有更新"翻转只反映 dsh 更新）。
    function renderShellSection() {
      const sep = document.createElement('div');
      sep.className = 'dlg-sep';
      body.appendChild(sep);
      body.appendChild(el('div', '应用（壳）', 'dlg-note'));
      const s = shellUpdateInfo;
      if (!s || s.dev) {
        body.appendChild(el('div', s && s.dev ? '开发版不检查壳更新。' : '尚未检查。', 'dlg-note'));
        return;
      }
      body.appendChild(dlgRow('当前版本', `v${s.current || '?'}`));
      if (s.error) {
        body.appendChild(el('div', `检查失败：${s.error}`, 'dlg-note'));
        return;
      }
      if (s.latest) body.appendChild(dlgRow('最新版本', `v${s.latest}`));
      if (s.hasUpdate) {
        body.appendChild(el('div', '有新的应用版本。请到发布页下载安装包（壳不会自动下载或安装）。', 'dlg-note'));
        // 只展示地址文本：不新增 open_url 能力（避免引入 ShellExecute 攻击面）。
        if (s.url) body.appendChild(dlgRow('发布页', s.url));
      } else {
        body.appendChild(el('div', '应用已是最新版本。', 'dlg-note'));
      }
    }

    function poll() {
      if (Date.now() - startedAt > 15000) {
        busy = false;
        timedOut = true;
        if (updTimer) clearInterval(updTimer);
        render();
        return;
      }
      getUpdateStatus().then((r) => {
        if (!r || typeof r.updateAvailable !== 'boolean') return;
        Object.assign(info, r);
        if (r.latest) {
          busy = false;
          if (updTimer) clearInterval(updTimer);
        }
        render();
      });
    }

    btnClose.addEventListener('click', closeDialog);
    btnUpdate.addEventListener('click', () => {
      // 重试前清掉上次的 op 失败标记（op-status 会随新结果回填）。
      if (info.op) info.op = {};
      btnUpdate.disabled = true;
      btnUpdate.textContent = '更新中…';
      body.textContent = '';
      const line = document.createElement('div');
      line.className = 'dlg-progress';
      line.appendChild(el('span', '', 'dsh-spin'));
      line.appendChild(document.createTextNode('正在更新并重启 dsh，完成后自动恢复…'));
      body.appendChild(line);
      // 远程页（桥）可携带目标版本（预发布）；本地启动页走 IPC 不传参。
      const payload = btnUpdate.dataset.version && !hasTauri ? { version: btnUpdate.dataset.version } : undefined;
      call('update-now', payload);
    });

    if (busy) {
      // 触发一次检测（无已知版本时），随后轮询更新状态。
      call('check-update');
      updTimer = setInterval(poll, 1500);
      poll();
    }
    render();
  }

  // ── 事件 ────────────────────────────────────────────────────────
  // window 级 CAPTURE 统一分发：不依赖 shadow 内单个元素监听（实机曾出现
  // "全部点击无反应"——具体绑定可能因注入/遮蔽失效）。capture 阶段最早收包，
  // composedPath 穿透 shadow 边界定位 data 命中元素；命中即 stopPropagation，
  // 未命中（页面自身点击）原样放行。
  window.addEventListener(
    'click',
    (e) => {
      const path = e.composedPath ? e.composedPath() : [];
      const hit = path.find((el) => el && el.dataset && (el.dataset.menu || el.dataset.item || el.dataset.action));
      if (!hit) return;
      e.preventDefault();
      e.stopPropagation();
      const d = hit.dataset;
      if (d.menu) {
        toggleMenu(d.menu);
        return;
      }
      if (d.item) {
        runMenuAction(d.item);
        closeMenus();
        return;
      }
      if (d.action) {
        runControlAction(d.action);
      }
    },
    true
  );

  function runMenuAction(id) {
    if (id === 'disable-plugins') {
      // 安全网：dsh 起不来时的自救（确认弹窗 + 备份 + 回退 bundles）。壳内就地动作。
      openDisablePluginsDialog();
      return;
    }
    if (id === 'check-update') {
      // 检查更新：壳内模态弹窗（信息 + 确定 + 立即更新），不再用瞬时提示。
      openCheckUpdateDialog();
    } else if (id === 'about') {
      // 关于：壳内模态弹窗（名称/版本/构建日期/dsh 版本 + 确定）。
      openAboutDialog();
    } else if (id === 'legacy-cleanup') {
      // 旧版清理：壳内模态弹窗（检测 + 备份说明 + 清理按钮）。壳内就地动作。
      openLegacyDialog();
    } else if (id === 'cache-cleanup') {
      // 缓存清理：壳内模态弹窗（列出将删除/将保留 + 二次确认）。动作走 ACTIONS。
      openCacheCleanupDialog();
    } else if (id === 'dev-mode') {
      call('dev-mode').then((r) => {
        if (r && typeof r.devMode === 'boolean') setDevMode(r.devMode);
      });
    } else if (id === 'gpu-accel') {
      call('gpu-accel').then((r) => {
        if (r && typeof r.gpu === 'boolean') setGpuAccel(r.gpu);
      });
    } else if (id === 'titlebar-contract') {
      call('titlebar-contract').then((r) => {
        if (r && typeof r.titlebarContract === 'boolean') {
          setTitlebarContract(r.titlebarContract);
          // 注入前缀只在页面加载时写入 —— 切换后必须刷新才能看到效果。
          miniToast('顶栏契约已' + (r.titlebarContract ? '开启' : '关闭') + '：刷新页面（Ctrl+R）生效');
        }
      });
    } else {
      call(id);
    }
  }

  function runControlAction(actionId) {
    if (actionId === 'toggle-maximize') {
      call('toggle-maximize').then((r) => {
        if (r && typeof r.maximized === 'boolean') setMaximized(r.maximized);
      });
    } else {
      call(actionId);
    }
  }

  // 拖动窗口：mousedown → 桥/IPC → start_dragging（Tauri 官方 drag-region
  // 同款机制；不使用 CSS app-region，避免 WebView2 中按钮点击被拖拽吞掉）。
  const onBarMouseDown = (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('button')) return;
    if (openMenuId) closeMenus();
    e.preventDefault();
    call('drag');
  };
  const onBarDblClick = (e) => {
    if (e.target.closest('button')) return;
    call('toggle-maximize').then((r) => {
      if (r && typeof r.maximized === 'boolean') setMaximized(r.maximized);
    });
  };
  // caption 模式下 .bar 整体 pointer-events:none（让出客户端的侧栏开关），
  // 所以拖动只能挂在显式的 .dragger 上；两种模式都保留双击最大化。
  if (TITLEBAR_CONTRACT) {
    spacer.addEventListener('mousedown', onBarMouseDown);
    spacer.addEventListener('dblclick', onBarDblClick);
  } else {
    bar.addEventListener('mousedown', onBarMouseDown);
    bar.addEventListener('dblclick', onBarDblClick);
  }

  // 最大化状态跟随真实窗口（Aero 拖拽/Win+↑ 等外部路径会漂移）。
  window.addEventListener('resize', () => {
    call('window-state').then((r) => {
      if (r && typeof r.maximized === 'boolean') setMaximized(r.maximized);
    });
  });
  window.addEventListener('focus', () => {
    call('window-state').then((r) => {
      if (r && typeof r.maximized === 'boolean') setMaximized(r.maximized);
    });
  });

  // 更新可用性轮询（与托盘同源逻辑）。
  const UPDATE_POLL_MS = 60 * 1000;
  setInterval(refreshUpdateInfo, UPDATE_POLL_MS);

  // 键盘：Esc 关闭弹窗/菜单；下拉展开时全键盘导航（↑↓/Home/End/Enter）——
  // 与 WinUI MenuFlyout / macOS 菜单一致的主流交互。
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (dialog) {
        closeDialog();
        return;
      }
      closeMenus();
      return;
    }
    if (!openMenuId) return;
    const dd = dropdowns.get(openMenuId);
    if (!dd) return;
    const items = Array.from(dd.querySelectorAll('[data-item]'));
    if (!items.length) return;
    let idx = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      idx = idx < 0 ? 0 : (idx + 1) % items.length;
      items[idx].focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      idx = idx < 0 ? items.length - 1 : (idx - 1 + items.length) % items.length;
      items[idx].focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      items[0].focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      items[items.length - 1].focus();
    } else if (e.key === 'Enter') {
      if (idx >= 0) {
        e.preventDefault();
        runMenuAction(items[idx].dataset.item);
        closeMenus();
      }
    }
  });
  // 点外部关闭（composedPath 穿透 shadow 边界）。
  document.addEventListener('mousedown', (e) => {
    if (!e.composedPath || !e.composedPath().includes(host)) closeMenus();
  });

  // 顶栏区域不出页面右键菜单。
  host.addEventListener('contextmenu', (e) => e.preventDefault());

  // ── 自愈：dsh SPA 重渲染 body 清掉顶栏后自动重挂（html padding 不受影响）─
  const observer = new MutationObserver(() => {
    if (!document.body.contains(host)) {
      closeMenus();
      document.body.appendChild(host);
      // 自愈真的发生了 ⇒ 上报（"顶栏曾经消失又回来"的唯一直接证据；有界，不会刷屏）。
      chromeReport('remount', 'host re-attached after body mutation ' + mountDigest());
    }
  });
  // 2026-10-15：早期注入时 body 可能还不存在 ⇒ observe(null) 会抛异常并让整段
  // chrome 死亡（与挂载守卫同一类问题）。等它可用再观察。
  const startObserve = () => {
    if (!document.body) { setTimeout(startObserve, 50); return; }
    observer.observe(document.body, { childList: true });
  };
  boot('observe', startObserve);

  // ── 启动状态 ────────────────────────────────────────────────────
  getShellState().then((r) => {
    if (!r) return;
    if (typeof r.devMode === 'boolean') setDevMode(r.devMode);
    if (typeof r.gpu === 'boolean') setGpuAccel(r.gpu);
    if (typeof r.titlebarContract === 'boolean') setTitlebarContract(r.titlebarContract);
    if (r.update && typeof r.update.updateAvailable === 'boolean') {
      updateInfo = r.update;
      renderUpdateItem();
    }
  });
  call('window-state').then((r) => {
    if (r && typeof r.maximized === 'boolean') setMaximized(r.maximized);
  });

  // 引导跑完：摘掉兜底捕获 + 上报终态摘要。日志里出现 `chrome ready`（且无 `chrome fatal`）
  // 就等于"整段 chrome 活着"；只出现 inject/mounted 而没有 ready ⇒ 中途死在某一步（见 fatal 行）。
  // fail-open-ok: 摘不掉监听最多多报几条**有界**日志（chromeReports 上限 12），不影响功能
  try { window.removeEventListener('error', chromeBootOnError); } catch (_) {}
  chromeReport('ready', mountDigest());
  // 迟到的同一条摘要（+3.5s）：`naturalWidth` 在 data URI 解码前恒为 0，只在 ready 时刻量
  // 分不清"图坏了"与"还没解码"。3.5 秒足够解码，届时 logoPx 仍为 0 才是真异常。
  // fail-open-ok: 纯诊断定时器，建不起来不影响任何功能
  try { setTimeout(() => chromeReport('digest-late', mountDigest()), 3500); } catch (_) { void 0; }
})();
