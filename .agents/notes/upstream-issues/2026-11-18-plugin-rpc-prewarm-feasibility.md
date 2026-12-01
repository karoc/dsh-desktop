# Agent Note: plugin-rpc-prewarm-feasibility

Status: closed — **not implemented** (no manager/OS-cache prewarm, no shell-side measurement; upstream cache only)

## Problem

Could the manager prewarm the expensive dsh-web plugin metadata work over HTTP (with the launch token)
inside the startup grace, so the user's first Plugins-page open costs milliseconds instead of 2–22s?
The question matters because the true fix (server-side metadata cache) is upstream, and a shell-side
prewarm would be a cheap local workaround if it existed.

## Findings (dsh 0.2.2-rc.3 runtime on the user's machine + rc.3 source)

1. **The page does not use HTTP for the expensive reads.** On mount the plugin page fires three
   **Remote (WebSocket)** calls: `pluginInventory/list`, `pluginManager/listBundles`,
   `pluginManager/listPlugins` (client `manager-store.ts:1119`, `:1131-1132`). There is no HTTP
   equivalent for them.
2. **The only HTTP route that touches plugin metadata is** `GET /api/plugin-manager/detail-file`
   (plugin-manager registers it with `connection.fetch`; `serveDetailFile` → `listedBundle(name)` →
   `listBundles()` → the full `readBundles()` sweep). So one HTTP GET could warm **one of the three**
   sweeps; the other two stay WS-only. A bogus `document`/`path` still triggers the sweep before the
   image lookup fails.
3. **Auth is cookie-only.** `/api/*` routes and the `/api/remote.mux` upgrade authenticate through
   `connection.trust` → `authentication-token.authenticateApi`, which accepts **only** the signed,
   authority-bound `dsh-auth-<hash(host:port)>` cookie. A `?token=` query is **not** accepted on those
   paths; the launch token is exchanged only by `GET /?token=<launchToken>` (exact path `/`, exactly one
   token), which returns `Set-Cookie` for that authority (random port ⇒ per-restart cookie name). A
   manager-side caller would have to do that exchange first and carry the cookie itself (Node's `fetch`
   has no cookie jar), never logging it.
4. **WS mux shape:** `/api/remote.mux`; client sends `{"type":"open","streamId","endpoint","payload":{"args":{}}}`;
   server answers `item` / `end` / `error`; the server pings and terminates clients that miss
   heartbeats; after auth the peer is `owner`. Driving this from the manager is feasible but couples to
   the typert stream protocol and its version-specific frames.
5. **Idempotence:** all of the above are read-only (profile + package metadata; document/image streams).
   Repeating is safe. Caveat: `readBundleImage` for an *uninstalled* official bundle goes to the npm file
   CDNs (network, slow) — an installed bundle avoids that.
6. **Failure is ignorable:** yes — best-effort, inside the existing 30s startup mute; a failed prewarm must
   never block boot or surface as an error.
7. **The decisive limit — there is no host-side cache to warm.** `metaOf` → `readPluginMeta` re-reads
   and re-resolves everything on every call (the upstream issue draft documents this). A prewarm therefore
   does not shorten the page's own calls except through the **OS file cache**. Measured on the dev host:
   cold first open 5201–6680ms vs a full page reload + open right afterwards (same process, warm OS cache)
   2110–3124ms — i.e. roughly **half**, not milliseconds. HTTP-only prewarm warms even less (one sweep's
   files, bundle-level, not every Loader entry's locale dir).

## Verdict

- **HTTP prewarm: partially possible, low value.** One of three sweeps, requires the cookie exchange,
  and cannot approach ms-level. **Not recommended / not implemented.**
- **Full prewarm** would need either (a) an upstream server-side cache for `readPluginMeta` (the real fix)
  or (b) a manager WS client speaking the typert protocol (fragile, version-coupled, token handling risk).
- **Cheapest safe approximation** (also not implemented): warm the OS file cache by reading the same
  `locale/*.json` + `package.json` files at startup — no auth, no protocol, ~2–3s saved by the measured
  cold/warm gap, at the cost of ~2–4s of extra startup I/O. Only worth it if we accept startup cost.
- **Verdict could change** if a future dsh exposes an HTTP RPC for the list methods, or if upstream adds
  caching (then neither is needed).
- **2026-12-02 决策关闭（取代上面的“Windows 冷态定”表述）**：热态 click→ready 0.36s（本机
  harness）/ Windows 热态 2.1–3.1s（agent-perf-scope）；OS-cache 预暖的天花板就是热态，壳侧结构上
  无法达到“首开<2s”。唯一真正 <2s 的路线是上游 `readPluginMeta`/`dictionariesOf` 缓存。
  **不再要求 Windows 冷启动测量，不建壳内注入，不把 Playwright 当门禁**；
  `scripts/measure-plugin-first-open.mjs` 保留为工具，若上游缓存落地或出现新的 Windows 回归再用。

## Evidence

- Runtime route inventory: `grep -rn "fetch.register" …/node_modules/@deepseek-ai` (rc.3) — only
  `/api/plugin-manager/detail-file` and `/api/plugin-market/detail-file` are plugin-metadata routes.
- Auth: `packages/host/authentication-token/src/browser-auth.ts:367` (`authenticateApi` → cookie only),
  `:267-285` (token exchange mints the cookie), `src/index.ts:51-59` (only `pathname === '/'` with
  `token` is exchanged).
- Protocol: `packages/api/gateway/src/stream-protocol.ts:7` (`REMOTE_STREAM_MUX_PATH = '/api/remote.mux'`),
  `:237` (`open` frame); server frames in `stream-server.ts`.
- Cold/warm measurement and the upstream profile: see
  `.agents/notes/upstream-issues/2026-11-17-plugin-page-first-open-blocks-event-loop.md`.

## 2026-12-02 复测：统一口径 + 热态基线（harness）

测量工具落地为 `scripts/measure-plugin-first-open.mjs`（口径与用法见
[plugin-first-open-harness](../implemented/testing/2026-12-02-plugin-first-open-harness.md)）。口径从
「整页重载 + 打开」收敛为 **click→ready**：点 Plugins → 三个插件管理 RPC 全部有响应 → 2×rAF →
body 文本增长 ≥200 字符；同一窗口并行测服务端响应性（每 100ms `GET /` 的最大延迟）。

本机实测（dsh 0.2.3-alpha.3-841f76d，Linux/WSL2，headless Chrome 158，5 次，**热态**——dsh web 进程未
重启，OS page cache 已热）：

- click→ready：p50 360.1ms / best 346.3ms / worst 390.7ms（扣掉 Playwright 点击派发后 p50Net 289.6ms）；
- RPC 分项：`pluginInventory/list` 54–71ms，`listBundles` / `listPlugins` 191–225ms；
- 服务端峰值 127–171ms（空闲样本 3–5ms）；页面最大帧间隔 34–46ms；
- 5/5 run 成功；gate（热态 p50<1.5s 且 best<2s）通过。

**对上文的修正**：旧数「热态 2110–3124ms」是**整页重载 + 打开**，把页面加载算进了热态一侧（本机
nav→侧边栏另计 717–829ms）；只算点击这一下，热态是 0.36s。因此「冷态约为热态一半」只在「重载+打开」
口径下成立，不能推出「插件 sweep 在热态还要 2s」。本机冷态无法复测（重启服务被禁止），所以 OS 缓存
预暖的收益上限 = 冷态 click→ready 与 0.36s 之差；该冷态差值没有可信数据，但**已不再作为待办**——
预暖实验已于 2026-12-02 关闭，见上文“决策关闭”。
