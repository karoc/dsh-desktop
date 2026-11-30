// Node half: no-op. The browser half (client.js) registers the `plugins.item`
// card; the node entry only exists so the package is a valid cordis loader
// entry for the `dsh.client` roster row injected via --patch.
export const name = 'desktop-preinstalled'
export function apply() {}