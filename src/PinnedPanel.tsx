import { Component, useEffect, useMemo, useRef, useState, type ErrorInfo, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Grid2x2, ListTodo, MessageCircle, Music, PinOff, X } from "lucide-react";
import { PetChat } from "./PetChat";
import { PinnedTodo } from "./PinnedTodo";
import { PinnedMusic } from "./PinnedMusic";
import { PinnedAssistantPanel } from "./PinnedAssistantPanel";
import { PinnedPluginHost } from "./PinnedPluginHost";
import {
  isLegacyDisabledMigrated,
  markLegacyDisabledMigrated,
  mergeDisabledPlugins,
  reconcileDisabledPluginIds,
  saveDisabledPlugins,
  type DisabledPluginState,
} from "./pluginCatalog";
import {
  BUILTIN_PINNED_PAGES,
  buildPinnedPageTabs,
  decidePinnedFallback,
  normalizePinnedPageId,
  PINNED_FALLBACK_PAGE_ID,
  resolvePinnedPageForWindow,
  type BuiltinPinnedPageId,
  type PinnedPageDescriptor,
  type PinnedPageResolution,
  type PinnedPluginSnapshot,
} from "./pinnedPageRegistry";
import { acceptPinnedPageUpdate, comparePinnedPageVersion, type PinnedPageVersion } from "./pinnedPageSync";
import "./PinnedPanel.css";

type RustSnapshot = { pinned?: boolean; pageId?: string; fallback?: boolean; invalidReason?: string | null; generation?: number; updatedAt?: string };
type PluginList = { plugins?: PinnedPluginSnapshot[] };
type EventPayload = { id?: string; page?: string; pageId?: string; pluginId?: string; state?: string; reason?: string; fallback?: string; snapshot?: RustSnapshot; generation?: number; updatedAt?: string; persisted?: boolean; persistError?: string };
const BUILTIN_IDS = new Set(["builtin:chat", "builtin:todo", "builtin:music", "builtin:assistant"]);
const FALLBACK_NOTICE_MS = 6500;

function legacyPage(): string {
  try {
    const value = window.localStorage.getItem("maltese-pinned-page-v2") ?? window.localStorage.getItem("maltese-pinned-page") ?? "builtin:chat";
    const normalized = normalizePinnedPageId(value);
    return normalized.ok ? normalized.id : "builtin:chat";
  } catch { return "builtin:chat"; }
}

function legacyDisabledIds(): string[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem("maltese-disabled-plugins") ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch { return []; }
}

function safeText(value: unknown, fallback = ""): string {
  return typeof value === "string" && value.trim().length > 0 ? value : fallback;
}

function descriptorLabel(descriptor: PinnedPageDescriptor): string {
  return safeText(descriptor?.label) || safeText(descriptor?.pluginId) || safeText(descriptor?.id) || "未命名页面";
}

function TabIcon({ id }: { id: string }) {
  if (id === "builtin:chat") return <MessageCircle size={15} aria-hidden="true" />;
  if (id === "builtin:todo") return <ListTodo size={15} aria-hidden="true" />;
  if (id === "builtin:music") return <Music size={15} aria-hidden="true" />;
  if (id === "builtin:assistant") return <Grid2x2 size={15} aria-hidden="true" />;
  return null;
}

function PinnedPanelHeader({ onUnpin }: { onUnpin: () => void }) {
  return (
    <header className="pinned-panel__head" data-tauri-drag-region>
      <span className="pinned-panel__badge" data-tauri-drag-region>📌 已固定在桌面</span>
      <div className="pinned-panel__actions">
        <button type="button" className="pinned-panel__btn" onClick={onUnpin} title="取消固定"><PinOff size={14} aria-hidden="true" />取消固定</button>
        <button type="button" className="pinned-panel__btn pinned-panel__btn--ghost" onClick={onUnpin} aria-label="关闭这个窗口"><X size={14} aria-hidden="true" /></button>
      </div>
    </header>
  );
}

function BuiltinPageView({ pageId }: { pageId: string }) {
  if (pageId === "builtin:chat") return <PetChat />;
  if (pageId === "builtin:todo") return <PinnedTodo />;
  if (pageId === "builtin:music") return <PinnedMusic />;
  if (pageId === "builtin:assistant") return <PinnedAssistantPanel />;
  return null;
}

function EmptyState({ resolution, onFallback }: { resolution: Exclude<PinnedPageResolution, { status: "ready" | "loading" }>; onFallback: () => void }) {
  const message = safeText(resolution.message, "当前固定页暂不可用");
  const actionCommand = safeText(resolution.action?.command);
  const actionLabel = safeText(resolution.action?.label);
  return (
    <div className="pinned-panel__empty" role="status">
      <strong>{message}</strong>
      {resolution.status === "missing" && <p>请先在插件中心安装并启用此插件。</p>}
      {actionCommand && actionLabel && <button type="button" onClick={() => void invoke(actionCommand)}>{actionLabel}</button>}
      {resolution.status !== "unsupported" && <button type="button" onClick={onFallback}>打开快捷页</button>}
    </div>
  );
}

class PinnedTabsBoundary extends Component<{ children: ReactNode; activePage: string; onSelect: (id: string) => void }, { hasError: boolean }> {
  state = { hasError: false };
  static getDerivedStateFromError() { return { hasError: true }; }
  componentDidCatch(_error: unknown, _info: ErrorInfo) { /* 降级到内置标签栏，阻止单条插件元数据异常弄崩固定窗 */ }
  render() {
    if (!this.state.hasError) return this.props.children;
    return (
      <nav className="pinned-panel__tabs" aria-label="固定窗口的标签页">
        {BUILTIN_PINNED_PAGES.map((tab) => (
          <button key={tab.id} type="button" className={`pinned-panel__tab${this.props.activePage === tab.id ? " is-active" : ""}`} aria-pressed={this.props.activePage === tab.id} onClick={() => this.props.onSelect(tab.id)} title={tab.label}>
            <TabIcon id={tab.id} />
            <span>{tab.label}</span>
          </button>
        ))}
      </nav>
    );
  }
}

class PinnedPanelBoundary extends Component<{ children: ReactNode }, { hasError: boolean; activeBuiltin: BuiltinPinnedPageId }> {
  state: { hasError: boolean; activeBuiltin: BuiltinPinnedPageId } = { hasError: false, activeBuiltin: PINNED_FALLBACK_PAGE_ID };
  static getDerivedStateFromError() { return { hasError: true }; }
  componentDidCatch(_error: unknown, _info: ErrorInfo) { /* 顶层错误隔离：保留内置页与取消固定入口 */ }
  render() {
    if (!this.state.hasError) return this.props.children;
    const unpin = () => { void invoke("unpin_page_from_desktop").catch(() => undefined); };
    return (
      <div className="pinned-panel">
        <PinnedPanelHeader onUnpin={unpin} />
        <nav className="pinned-panel__tabs" aria-label="固定窗口的标签页">
          {BUILTIN_PINNED_PAGES.map((tab) => (
            <button key={tab.id} type="button" className={`pinned-panel__tab${this.state.activeBuiltin === tab.id ? " is-active" : ""}`} aria-pressed={this.state.activeBuiltin === tab.id} onClick={() => this.setState({ activeBuiltin: tab.id })} title={tab.label}>
              <TabIcon id={tab.id} />
              <span>{tab.label}</span>
            </button>
          ))}
        </nav>
        <p className="pinned-panel__notice" role="status">
          固定窗部分视图渲染异常，已切回内置安全模式。
          <button type="button" className="pinned-panel__btn" style={{ marginLeft: 8 }} onClick={() => this.setState({ hasError: false })}>重试</button>
        </p>
        <main className="pinned-panel__body">
          <BuiltinPageView pageId={this.state.activeBuiltin} />
        </main>
      </div>
    );
  }
}

function PinnedPanelInner() {
  const [page, setPage] = useState(legacyPage);
  const [plugins, setPlugins] = useState<PinnedPluginSnapshot[] | null>(null);
  const [disabledIds, setDisabledIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState("");
  const [runtimeErrorIds, setRuntimeErrorIds] = useState<string[]>([]);
  const fallbackHandled = useRef("");
  const appliedVersion = useRef<PinnedPageVersion>({ generation: 0, updatedAt: "" });
  const fallbackGuard = useRef(false);
  const writes = useRef<Promise<unknown>>(Promise.resolve());
  const writeSequence = useRef(0);
  const writePending = useRef(false);
  const persistPage = (next: string) => {
    const sequence = ++writeSequence.current;
    writePending.current = true;
    writes.current = writes.current.catch(() => undefined).then(() => invoke<RustSnapshot>("set_pinned_page", { page: next })).then((snapshot) => {
      if (sequence === writeSequence.current) {
        writePending.current = false;
        const version = { generation: snapshot.generation, updatedAt: snapshot.updatedAt };
        if (comparePinnedPageVersion(version, appliedVersion.current) >= 0) {
          appliedVersion.current = version;
          fallbackGuard.current = false;
          if (snapshot.pageId) setPage(snapshot.pageId);
          if (snapshot.fallback && snapshot.invalidReason) setNotice(`${snapshot.invalidReason}，已切回快捷页`);
        } else {
          refresh();
        }
      }
    }, (error) => {
      if (sequence === writeSequence.current) writePending.current = false;
      throw error;
    });
    return writes.current;
  };
  const tabsRef = useRef<HTMLElement | null>(null);
  const activeTabRef = useRef<HTMLButtonElement | null>(null);

  const refresh = () => {
    setLoading(true);
    const fetchRustDisabledState = (): Promise<DisabledPluginState | null> =>
      invoke<DisabledPluginState>("get_disabled_plugin_state")
        .then((state) => (state && Array.isArray(state.disabledIds) ? state : null))
        .catch(() =>
          invoke<string[]>("get_disabled_plugins")
            .then((ids) => (Array.isArray(ids) ? { disabledIds: ids, migrated: isLegacyDisabledMigrated() } : null))
            .catch(() => null),
        );
    void Promise.all([
      invoke<RustSnapshot>("get_pinned_page_snapshot").catch(() => null),
      invoke<PluginList>("list_plugins").catch(() => ({ plugins: [] })),
      fetchRustDisabledState(),
    ]).then(async ([snapshot, list, initialRustState]) => {
      if (snapshot) {
        const incoming: PinnedPageVersion = { generation: snapshot.generation, updatedAt: snapshot.updatedAt };
        if (!writePending.current && acceptPinnedPageUpdate(snapshot.pageId ?? "", incoming, appliedVersion.current, fallbackGuard.current, true)) {
          appliedVersion.current = incoming;
          if (snapshot.pinned && snapshot.pageId) {
            setPage(snapshot.pageId);
            if (snapshot.pageId === PINNED_FALLBACK_PAGE_ID) fallbackGuard.current = false;
          }
          if (snapshot.fallback && snapshot.invalidReason) setNotice(snapshot.invalidReason);
        }
      }
      else if (!snapshot) setPage(legacyPage());
      setPlugins(Array.isArray(list?.plugins) ? list.plugins : []);
      const legacy = legacyDisabledIds();
      if (!initialRustState) {
        // 读不到 Rust 权威态时保留已知拦截，绝不放行。
        setDisabledIds((current) => mergeDisabledPlugins(current, legacy));
        return;
      }
      let rustState = initialRustState;
      if (!rustState.migrated) {
        try {
          const syncedIds = await invoke<string[]>("sync_disabled_plugins", { ids: legacy });
          rustState = {
            disabledIds: Array.isArray(syncedIds) ? syncedIds : mergeDisabledPlugins(rustState.disabledIds, legacy),
            migrated: true,
          };
        } catch {
          // 同步失败时保守合并，不丢弃既有拦截。
        }
      }
      const migrated = Boolean(rustState.migrated);
      const { disabledIds: mergedDisabled } = reconcileDisabledPluginIds(rustState.disabledIds, legacy, migrated);
      setDisabledIds(mergedDisabled);
      if (migrated) {
        if (!isLegacyDisabledMigrated()) {
          const markResult = markLegacyDisabledMigrated();
          if (!markResult.ok) {
            setNotice((current) => current || `本地迁移标记写入失败（${markResult.error}）`);
          }
        }
        const localUnique = mergeDisabledPlugins(legacy, []);
        const needsRepair =
          mergedDisabled.length !== localUnique.length ||
          mergedDisabled.some((id) => !localUnique.includes(id));
        if (needsRepair) {
          const repairResult = saveDisabledPlugins(mergedDisabled);
          if (!repairResult.ok) {
            setNotice((current) => current || `本地停用镜像修复失败（${repairResult.error}）`);
          }
        }
      }
    }).finally(() => setLoading(false));
  };

  useEffect(() => {
    refresh();
    let stopPage: (() => void) | null = null;
    let stopInvalidated: (() => void) | null = null;
    let stopState: (() => void) | null = null;
    let stopList: (() => void) | null = null;
    let disposed = false;
    const keepStop = (assign: (stop: () => void) => void) => (stop: () => void) => { if (disposed) stop(); else assign(stop); };
    void listen<EventPayload>("maltese-pinned-page", (event) => {
      const payload = event.payload ?? {};
      const next = payload.snapshot?.pageId ?? payload.page ?? payload.pageId;
      const incoming: PinnedPageVersion = {
        generation: payload.snapshot?.generation ?? payload.generation,
        updatedAt: payload.snapshot?.updatedAt ?? payload.updatedAt,
      };
      if (writePending.current || !next || !acceptPinnedPageUpdate(next, incoming, appliedVersion.current, fallbackGuard.current)) return;
      // A fallback invalidation is authoritative until the persisted assistant
      // snapshot arrives; stale plugin events must not resurrect the old view.
      appliedVersion.current = incoming;
      if (next === PINNED_FALLBACK_PAGE_ID) fallbackGuard.current = false;
      setPage(next);
    }).then(keepStop((stop) => { stopPage = stop; }));
    void listen<EventPayload>("maltese-pinned-page-invalidated", (event) => {
      const payload = event.payload ?? {};
      const forcedRemoval = payload.state === "removed" || payload.persisted === false;
      if (!forcedRemoval && comparePinnedPageVersion(payload, appliedVersion.current) <= 0) return;
      fallbackGuard.current = true;
      if (payload.persisted !== false && Number.isFinite(payload.generation)) {
        appliedVersion.current = {
          generation: Number(payload.generation),
          updatedAt: payload.updatedAt,
        };
      }
      setPage(PINNED_FALLBACK_PAGE_ID);
      const persistHint = payload.persistError ? `（${payload.persistError}）` : "";
      setNotice(`插件 ${payload.pluginId ?? ""} 已失效，已切回快捷页${persistHint}`);
      window.setTimeout(() => setNotice(""), FALLBACK_NOTICE_MS);
      refresh();
    }).then(keepStop((stop) => { stopInvalidated = stop; }));
    void listen<EventPayload>("maltese-plugin-state-changed", (event) => {
      const payload = event.payload ?? {};
      const changedId = payload.id ?? payload.pluginId;
      if (payload.state === "removed" && typeof changedId === "string" && changedId) {
        setPage((current) => {
          if (current === `plugin:${changedId}`) {
            fallbackGuard.current = true;
            return PINNED_FALLBACK_PAGE_ID;
          }
          return current;
        });
        if (payload.persistError) {
          setNotice(`插件 ${changedId} 已卸载，但${payload.persistError}`);
        }
      }
      refresh();
    }).then(keepStop((stop) => { stopState = stop; }));
    void listen<EventPayload>("maltese-plugin-list-changed", () => refresh()).then(keepStop((stop) => { stopList = stop; }));
    return () => { disposed = true; stopPage?.(); stopInvalidated?.(); stopState?.(); stopList?.(); };
  }, []);

  const tabs = useMemo(() => {
    try {
      return buildPinnedPageTabs({ plugins, disabledIds, extraPageIds: [page] }).filter(
        (tab): tab is PinnedPageDescriptor => Boolean(tab && typeof tab.id === "string" && tab.id),
      );
    } catch {
      return [...BUILTIN_PINNED_PAGES];
    }
  }, [plugins, disabledIds, page]);
  const outcome = useMemo(() => resolvePinnedPageForWindow({ pageId: page, plugins, disabledIds, loading, runtimeErrorPluginIds: runtimeErrorIds }), [page, plugins, disabledIds, loading, runtimeErrorIds]);
  const resolution = outcome.resolution;
  useEffect(() => {
    if (loading || resolution.status === "ready" || resolution.status === "loading") return;
    const key = `${resolution.pageId}:${resolution.status}`;
    if (fallbackHandled.current === key) return;
    fallbackHandled.current = key;
    const fallback = decidePinnedFallback(resolution);
    if (!fallback) return;
    setPage(PINNED_FALLBACK_PAGE_ID);
    fallbackGuard.current = true;
    setNotice(fallback.message);
    window.setTimeout(() => setNotice(""), fallback.noticeMs);
    void persistPage(PINNED_FALLBACK_PAGE_ID).catch(() => undefined);
  }, [loading, resolution]);

  useEffect(() => {
    const active = activeTabRef.current;
    if (!active) return;
    try { active.scrollIntoView({ block: "nearest", inline: "nearest" }); } catch { active.scrollIntoView(); }
  }, [page, tabs]);

  const selectTab = (next: string) => {
    fallbackGuard.current = false;
    fallbackHandled.current = "";
    setNotice("");
    const selected = resolvePinnedPageForWindow({ pageId: next, plugins, disabledIds, loading, runtimeErrorPluginIds: runtimeErrorIds });
    if (selected.fallback) {
      fallbackGuard.current = true;
      setPage(PINNED_FALLBACK_PAGE_ID);
      setNotice(selected.fallback.message);
      window.setTimeout(() => setNotice(""), selected.fallback!.noticeMs);
      void persistPage(PINNED_FALLBACK_PAGE_ID).catch((error) => setNotice(String(error)));
      return;
    }
    setPage(next);
    try { window.localStorage.setItem("maltese-pinned-page-v2", next); } catch { /* storage unavailable */ }
    void persistPage(next).catch((error) => setNotice(String(error)));
  };
  const unpin = () => { void invoke("unpin_page_from_desktop").catch((error) => setNotice(String(error))); };
  const onRuntimeError = (pluginId: string, message: string) => { setRuntimeErrorIds((current) => current.includes(pluginId) ? current : [...current, pluginId]); setNotice(message); };
  const activePluginResolution = resolution.status === "ready" && !BUILTIN_IDS.has(resolution.pageId) ? resolution : null;

  return (
    <div className="pinned-panel">
      <PinnedPanelHeader onUnpin={unpin} />
      <PinnedTabsBoundary activePage={page} onSelect={selectTab}>
        <nav ref={tabsRef} className="pinned-panel__tabs" aria-label="固定窗口的标签页">
          {tabs.map((tab) => {
            const label = descriptorLabel(tab);
            return (
              <button ref={page === tab.id ? activeTabRef : undefined} key={tab.id} type="button" className={`pinned-panel__tab${page === tab.id ? " is-active" : ""}`} aria-pressed={page === tab.id} onClick={() => selectTab(tab.id)} title={label}>
                <TabIcon id={tab.id} />
                <span>{label}</span>
              </button>
            );
          })}
        </nav>
      </PinnedTabsBoundary>
      {notice && <p className="pinned-panel__notice" role="status">{notice}</p>}
      <main className="pinned-panel__body">
        {resolution.status === "loading" && <div className="pinned-panel__empty" role="status">正在加载插件列表…</div>}
        {resolution.status === "ready" && !activePluginResolution && <BuiltinPageView pageId={resolution.pageId} />}
        {activePluginResolution && <PinnedPluginHost resolution={activePluginResolution} onRuntimeError={onRuntimeError} />}
        {resolution.status !== "ready" && resolution.status !== "loading" && <EmptyState resolution={resolution} onFallback={() => selectTab(PINNED_FALLBACK_PAGE_ID)} />}
      </main>
    </div>
  );
}

export default function PinnedPanel() {
  return (
    <PinnedPanelBoundary>
      <PinnedPanelInner />
    </PinnedPanelBoundary>
  );
}
