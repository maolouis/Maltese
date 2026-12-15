// 独立插件窗口的失效与停用状态纯转换（供 PluginWindow 与单测共用）。

export type PluginWindowPayload = {
  id: string;
  name: string;
  builtin: boolean;
  ui: string | null;
  section?: string | null;
};

export function isPluginBlockedInWindow(
  plugin: Pick<PluginWindowPayload, "id" | "builtin"> | null,
  disabledIds: readonly string[],
): boolean {
  if (!plugin || plugin.builtin) return false;
  return disabledIds.includes(plugin.id);
}

export function applyPluginRemovedToWindow(
  current: PluginWindowPayload | null,
  removedId: string | null | undefined,
): { plugin: PluginWindowPayload | null; invalidated: boolean } {
  if (!current || !removedId || current.id !== removedId) {
    return { plugin: current, invalidated: false };
  }
  return { plugin: null, invalidated: true };
}

export function applyInstalledCheckToWindow(
  current: PluginWindowPayload | null,
  installedIds: readonly string[],
): { plugin: PluginWindowPayload | null; invalidated: boolean } {
  if (!current) return { plugin: null, invalidated: false };
  if (installedIds.includes(current.id)) {
    return { plugin: current, invalidated: false };
  }
  return { plugin: null, invalidated: true };
}
