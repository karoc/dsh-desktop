// DSH Smoothly Desktop — preinstalled-plugins client plugin, browser half.
//
// The shell ships four dsh bundles (kanban / model-reasoning / turn-navigator /
// opencode-session) as *installation* content: ensurePreinstalled() copies them
// into <runtime>/node_modules and lists them in dsh.profile.bundles, but
// deliberately never writes them into the profile's `dependencies`.
//
// dsh 0.2.x's official Plugins page only lists bundles whose `installed`
// (profile dependency) / `official` / `error` flag is set, so those four were
// invisible there (the page is a client projection of pluginManager/listBundles).
// Rather than patching dsh or turning the preinstalled bundles into user-
// installable dependencies, this plugin registers one `plugins.item` card —
// the same slot the official 子智能体 / 网页搜索 / Agent 循环 / 终端 cards use —
// which lists them with version, description and where to configure them.
//
// Data: ctx.remote.pluginManager.listBundles() (official RPC) filtered to the
// four package names; versions/descriptions come from the live inventory, so
// they follow the shell's preinstalled sync automatically.
window.__ModuleLoader__.load({
  id: '@dsh-desktop/client-preinstalled',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const NS = 'desktop.preinstalled'

    const PKGS = [
      {
        name: 'dsh-kanban',
        title: '思磨力看板',
        desc: '看板：KANBAN.json 的卡片在 Web GUI 的「思磨力看板」页查看与维护。',
        hint: '侧栏 → 思磨力看板',
      },
      {
        name: 'dsh-model-reasoning',
        title: '思磨力提供方参数',
        desc: '第三方（pi-ai）provider 的推理等级、重试与退避、超时、传输方式、缓存与容量预算。',
        hint: '设置 → 思磨力提供方参数',
      },
      {
        name: 'dsh-turn-navigator',
        title: '思磨力轮次导航',
        desc: '会话右侧的全历史轮次导航轨：一览每轮、悬停预览、点击跳转。',
        hint: '会话内右侧轮次导航轨',
      },
      {
        name: '@karoc/dsh-smoothly-opencode-session',
        title: 'OpenCode 会话',
        desc: 'OpenCode 会话入口：在侧栏打开并管理 OpenCode 会话。',
        hint: '侧栏 → OpenCode 会话（如已启用）',
      },
    ]

    const zh = {
      title: '预装插件',
      summary: '随桌面壳预装的 4 个插件：思磨力看板、思磨力提供方参数、思磨力轮次导航、OpenCode 会话。',
      note: '这些插件随桌面壳一起安装与更新，不在「已安装插件」列表中显示（也不可单独卸载）。',
      hintPrefix: '入口：',
      version: '版本',
      loading: '正在读取版本…',
    }
    const en = {
      title: 'Preinstalled plugins',
      summary: 'The 4 plugins shipped with the desktop shell: Smoothly Kanban, provider parameters, turn navigator and OpenCode sessions.',
      note: 'These plugins are installed and updated with the desktop shell. They are not listed under Installed plugins and cannot be uninstalled individually.',
      hintPrefix: 'Where: ',
      version: 'version',
      loading: 'Reading versions…',
    }

    /** Resolve the remote service without a required inject (same policy as
     *  client-notifications: a missing service must not wedge dsh boot). */
    function remoteOf(ctx) {
      try {
        if (ctx && typeof ctx.get === 'function') {
          const v = ctx.get('remote')
          if (v !== undefined && v !== null) return v
        }
      } catch { /* lazy lookup must never throw into boot */ }
      try { return ctx ? ctx.remote : undefined } catch { return undefined }
    }

    function Card(props) {
      const t = props.t
      const [rows, setRows] = React.useState(null)
      React.useEffect(() => {
        let alive = true
        const load = props.listBundles
        if (typeof load !== 'function') return undefined
        Promise.resolve(load()).then((list) => {
          if (!alive || !Array.isArray(list)) return
          const by = new Map(list.map((p) => [p.name, p]))
          setRows(PKGS.map((p) => ({ ...p, version: by.get(p.name)?.version })))
        }).catch(() => {})
        return () => { alive = false }
      }, [])
      if (props.view === 'summary') return t('summary')
      const shown = rows ?? PKGS
      return h('div', { style: { display: 'grid', gap: 12 } },
        h('p', { style: { margin: 0, opacity: 0.72 } }, t('note')),
        shown.map((p) => h('section', {
          key: p.name,
          style: { border: '1px solid rgba(127,127,127,.28)', borderRadius: 10, padding: '10px 12px' },
        },
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' } },
            h('strong', null, p.title),
            h('code', { style: { opacity: 0.7 } }, p.name),
            p.version === undefined ? null : h('span', { style: { opacity: 0.7 } }, t('version') + ' ' + p.version),
          ),
          h('p', { style: { margin: '6px 0 0' } }, p.desc),
          h('p', { style: { margin: '4px 0 0', opacity: 0.72 } }, t('hintPrefix') + p.hint),
        )),
      )
    }

    return {
      name: 'desktop-preinstalled',
      inject: ['slots', 'locale', 'remote', 'remote.pluginManager'],
      apply(ctx) {
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'client-preinstalled: dictionaries')
        const listBundles = () => {
          try {
            const remote = remoteOf(ctx)
            const pm = remote && remote.pluginManager
            if (!pm || typeof pm.listBundles !== 'function') return Promise.resolve([])
            // Remote methods answer with a result envelope ({ ok, value }).
            return Promise.resolve(pm.listBundles())
              .then((result) => (result && result.ok && Array.isArray(result.value) ? result.value : []))
              .catch(() => [])
          } catch {
            return Promise.resolve([])
          }
        }
        ctx.effect(() => ctx.slots.inject('plugins.item', () => ctx.slots.register({
          name: 'plugins.item',
          id: 'desktop-preinstalled',
          order: 5,
          label: () => t('title'),
          locale: NS,
          inject: () => ({ listBundles }),
        }, Card)), 'client-preinstalled: plugins.item card')
      },
    }
  },
})