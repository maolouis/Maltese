import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Grid2x2, ListTodo, MessageCircle, Music, PinOff, X } from "lucide-react";
import { PetChat } from "./PetChat";
import { PinnedTodo } from "./PinnedTodo";
import { PinnedMusic } from "./PinnedMusic";
import { PinnedAssistantPanel } from "./PinnedAssistantPanel";
import { PinnedPluginHost } from "./PinnedPluginHost";
import {
  buildPinnedPageTabs,
  decidePinnedFallback,
  normalizePinnedPageId,
  PINNED_FALLBACK_PAGE_ID,
  resolvePinnedPageForWindow,
  type PinnedPageDescriptor,
  type PinnedPageResolution,
  type PinnedPluginSnapshot,
} from "./pinnedPageRegistry";
import { acceptPinnedPageUpdate, comparePinnedPageVersion, type PinnedPageVersion } from "./pinnedPageSync";
import "./PinnedPanel.css";

type RustSnapshot = { pinned?: boolean; pageId?: string; fallback?: boolean; invalidReason?: string | null; generation?: number; updatedAt?: string };
type PluginList = { plugins?: PinnedPluginSnapshot[] };
type EventPayload = { page?: string; pageId?: string; pluginId?: string; state?: string; reason?: string; fallback?: string; snapshot?: RustSnapshot; generation?: number; updatedAt?: string };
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

function descriptorLabel(descriptor: PinnedPageDescriptor) { return descriptor.label || descriptor.pluginId || descriptor.id; }

function EmptyState({ resolution, onFallback }: { resolution: Exclude<PinnedPageResolution, { status: "ready" | "loading" }>; onFallback: () => void }) {
  return (
    <div className="pinned-panel__empty" role="status">
      <strong>{resolution.message}</strong>
      {resolution.status === "missing" && <p>请先在插件中心安装并启用此插件。</p>}
      {resolution.action && <button type="button" onClick={() => void invoke(resolution.action!.command)}>{resolution.action.label}</button>}
      {resolution.status !== "unsupported" && <button type="button" onClick={onFallback}>打开快捷页</button>}
    </div>
  );
}

export default function PinnedPanel() {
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
    void Promise.all([
      invoke<RustSnapshot>("get_pinned_page_snapshot").catch(() => null),
      invoke<PluginList>("list_plugins").catch(() => ({ plugins: [] })),
      invoke<string[]>("get_disabled_plugins").catch(() => []),
    ]).then(([snapshot, list, disabled]) => {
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
      setDisabledIds(Array.isArray(disabled) && disabled.length ? disabled : legacyDisabledIds());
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
      if (comparePinnedPageVersion(payload, appliedVersion.current) <= 0) return;
      fallbackGuard.current = true;
      if (Number.isFinite(payload.generation)) {
        appliedVersion.current = {
          generation: Number(payload.generation),
          updatedAt: payload.updatedAt,
        };
      }
      setPage(PINNED_FALLBACK_PAGE_ID);
      setNotice(`插件 ${payload.pluginId ?? ""} 已失效，已切回快捷页`);
      window.setTimeout(() => setNotice(""), FALLBACK_NOTICE_MS);
      refresh();
    }).then(keepStop((stop) => { stopInvalidated = stop; }));
    void listen<EventPayload>("maltese-plugin-state-changed", () => refresh()).then(keepStop((stop) => { stopState = stop; }));
    void listen<EventPayload>("maltese-plugin-list-changed", () => refresh()).then(keepStop((stop) => { stopList = stop; }));
    return () => { disposed = true; stopPage?.(); stopInvalidated?.(); stopState?.(); stopList?.(); };
  }, []);

  const tabs = useMemo(() => buildPinnedPageTabs({ plugins, disabledIds, extraPageIds: [page] }), [plugins, disabledIds, page]);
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
      <header className="pinned-panel__head" data-tauri-drag-region>
        <span className="pinned-panel__badge" data-tauri-drag-region>📌 已固定在桌面</span>
        <div className="pinned-panel__actions">
          <button type="button" className="pinned-panel__btn" onClick={unpin} title="取消固定"><PinOff size={14} aria-hidden="true" />取消固定</button>
          <button type="button" className="pinned-panel__btn pinned-panel__btn--ghost" onClick={unpin} aria-label="关闭这个窗口"><X size={14} aria-hidden="true" /></button>
        </div>
      </header>
      <nav ref={tabsRef} className="pinned-panel__tabs" aria-label="固定窗口的标签页">
        {tabs.map((tab) => (
          <button ref={page === tab.id ? activeTabRef : undefined} key={tab.id} type="button" className={`pinned-panel__tab${page === tab.id ? " is-active" : ""}`} aria-pressed={page === tab.id} onClick={() => selectTab(tab.id)} title={descriptorLabel(tab)}>
            {tab.id === "builtin:chat" ? <MessageCircle size={15} aria-hidden="true" /> : tab.id === "builtin:todo" ? <ListTodo size={15} aria-hidden="true" /> : tab.id === "builtin:music" ? <Music size={15} aria-hidden="true" /> : tab.id === "builtin:assistant" ? <Grid2x2 size={15} aria-hidden="true" /> : null}
            <span>{descriptorLabel(tab)}</span>
          </button>
        ))}
      </nav>
      {notice && <p className="pinned-panel__notice" role="status">{notice}</p>}
      <main className="pinned-panel__body">
        {resolution.status === "loading" && <div className="pinned-panel__empty" role="status">正在加载插件列表…</div>}
        {resolution.status === "ready" && !activePluginResolution && resolution.pageId === "builtin:chat" && <PetChat />}
        {resolution.status === "ready" && !activePluginResolution && resolution.pageId === "builtin:todo" && <PinnedTodo />}
        {resolution.status === "ready" && !activePluginResolution && resolution.pageId === "builtin:music" && <PinnedMusic />}
        {resolution.status === "ready" && !activePluginResolution && resolution.pageId === "builtin:assistant" && <PinnedAssistantPanel />}
        {activePluginResolution && <PinnedPluginHost resolution={activePluginResolution} onRuntimeError={onRuntimeError} />}
        {resolution.status !== "ready" && resolution.status !== "loading" && <EmptyState resolution={resolution} onFallback={() => selectTab(PINNED_FALLBACK_PAGE_ID)} />}
      </main>
    </div>
  );
}
