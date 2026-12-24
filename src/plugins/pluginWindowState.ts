// 独立插件窗口的失效与停用状态纯转换（供 PluginWindow 与单测共用）。

export type PluginWindowPayload = {
  id: string;
  name: string;
  builtin: boolean;
  ui: string | null;
  section?: string | null;
  integrity?: string;
  locked?: boolean;
  trust?: string;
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

export function resolveVerifiedPluginWindowState(input: {
  targetId: string;
  section: string | null;
  installedPlugins: readonly PluginWindowPayload[];
  rustDisabledIds: readonly string[] | null;
  rustMigrated: boolean;
  localDisabledIds: readonly string[];
  fallbackDisabledIds: readonly string[];
}): {
  plugin: PluginWindowPayload | null;
  disabledIds: string[];
  blocked: boolean;
  removed: boolean;
  shouldRequestSettings: boolean;
} {
  let disabledIds: string[];
  if (Array.isArray(input.rustDisabledIds)) {
    disabledIds = input.rustMigrated
      ? [...new Set(input.rustDisabledIds)]
      : [...new Set([...input.rustDisabledIds, ...input.localDisabledIds])];
  } else {
    // 读不到 Rust 权威态时保守保留已知拦截，不得退回放行。
    disabledIds = [...new Set([...input.fallbackDisabledIds, ...input.localDisabledIds])];
  }

  const found = input.installedPlugins.find((item) => item.id === input.targetId) ?? null;
  if (!found) {
    return {
      plugin: null,
      disabledIds,
      blocked: false,
      removed: true,
      shouldRequestSettings: false,
    };
  }

  const plugin: PluginWindowPayload = {
    id: found.id,
    name: found.name,
    builtin: found.builtin,
    ui: found.ui ?? null,
    section: input.section,
    ...(found.integrity ? { integrity: found.integrity } : {}),
    ...(found.locked !== undefined ? { locked: found.locked } : {}),
    ...(found.trust ? { trust: found.trust } : {}),
  };
  const blocked = isPluginBlockedInWindow(plugin, disabledIds);
  const isHost = plugin.builtin || plugin.ui === "host";
  return {
    plugin,
    disabledIds,
    blocked,
    removed: false,
    shouldRequestSettings: Boolean(input.section) && isHost && !blocked,
  };
}
