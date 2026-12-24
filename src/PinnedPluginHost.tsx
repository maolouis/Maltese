import { Component, useEffect, useRef, useState, type ErrorInfo, type ReactNode } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { renderHostPlugin } from "./plugins/pluginHostRegistry";
import type { PinnedPageDescriptor, PinnedPageResolution } from "./pinnedPageRegistry";
import { PLUGIN_IFRAME_CSP, PLUGIN_IFRAME_SANDBOX } from "./plugins/pluginSandbox";
import {
  isPluginIntegrityBlocked,
  isPresetPluginEntry,
  PLUGIN_INTEGRITY_BLOCKED_MESSAGE,
  PLUGIN_PRESET_INTEGRITY_BLOCKED_MESSAGE,
} from "./pluginIntegrity.ts";

type BoundaryProps = { children: ReactNode; onError: (message: string) => void };
type BoundaryState = { error: string | null };

export class PinnedPluginBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): BoundaryState {
    return { error: String(error) };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    this.props.onError(`${String(error)}${info.componentStack ? ` ${info.componentStack.trim()}` : ""}`);
  }

  render() {
    if (this.state.error) {
      return <div className="pinned-plugin__error" role="alert">插件界面运行异常，请切换到快捷页重试。</div>;
    }
    return this.props.children;
  }
}

type PinnedPluginHostProps = {
  resolution: Extract<PinnedPageResolution, { status: "ready" }>;
  onRuntimeError: (pluginId: string, message: string) => void;
};

function HostView({ descriptor, onRuntimeError }: { descriptor: PinnedPageDescriptor; onRuntimeError: PinnedPluginHostProps["onRuntimeError"] }) {
  const [notice, setNotice] = useState("");
  const content = renderHostPlugin(descriptor.pluginId ?? "", (message) => setNotice(message));
  if (!content) {
    onRuntimeError(descriptor.pluginId ?? "", "没有找到宿主插件界面");
    return <div className="pinned-plugin__empty" role="status">插件界面暂不可用。</div>;
  }
  return <div className="pinned-plugin__host">{content}{notice && <p className="pinned-plugin__notice" role="status">{notice}</p>}</div>;
}

function IframeView({ descriptor, onRuntimeError }: { descriptor: PinnedPageDescriptor; onRuntimeError: PinnedPluginHostProps["onRuntimeError"] }) {
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const timer = useRef<number | null>(null);
  const pluginId = descriptor.pluginId ?? "";
  const src = descriptor.manifestPath ? convertFileSrc(descriptor.manifestPath) : "";
  useEffect(() => {
    timer.current = window.setTimeout(() => {
      setState("error");
      onRuntimeError(pluginId, "插件界面加载超时");
    }, 8000);
    return () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = null;
    };
  }, [pluginId, onRuntimeError]);
  if (!src || state === "error") return <div className="pinned-plugin__empty" role="status">{state === "error" ? "插件界面加载失败，请检查插件文件。" : "插件界面路径无效。"}</div>;
  return (
    <div className="pinned-plugin__iframe-wrap">
      {state === "loading" && <p className="pinned-plugin__loading" role="status">正在加载插件界面…</p>}
      <iframe
        className="pinned-plugin__iframe"
        title={descriptor.label}
        src={src}
        sandbox={descriptor.sandbox ?? PLUGIN_IFRAME_SANDBOX}
        csp={PLUGIN_IFRAME_CSP}
        onLoad={() => {
          if (timer.current !== null) window.clearTimeout(timer.current);
          setState("ready");
        }}
        onError={() => {
          if (timer.current !== null) window.clearTimeout(timer.current);
          setState("error");
          onRuntimeError(pluginId, "插件界面加载失败");
        }}
      />
    </div>
  );
}

export function PinnedPluginHost({ resolution, onRuntimeError }: PinnedPluginHostProps) {
  const { descriptor } = resolution;
  const pluginId = descriptor.pluginId ?? "";
  if (isPluginIntegrityBlocked(resolution.plugin)) {
    const message = isPresetPluginEntry(resolution.plugin)
      ? PLUGIN_PRESET_INTEGRITY_BLOCKED_MESSAGE
      : PLUGIN_INTEGRITY_BLOCKED_MESSAGE;
    return (
      <div className="pinned-plugin__empty" role="alert">
        {message}
      </div>
    );
  }
  if (!descriptor.embeddable) {
    return (
      <div className="pinned-plugin__empty" role="status">
        <strong>{descriptor.unsupportedReason ?? "此插件不支持固定窗内嵌"}</strong>
        {descriptor.action && <button type="button" onClick={() => void invoke(descriptor.action!.command).catch((error) => onRuntimeError(pluginId, String(error)))}>{descriptor.action.label}</button>}
      </div>
    );
  }
  return (
    <PinnedPluginBoundary onError={(message) => onRuntimeError(pluginId, message)}>
      {descriptor.kind === "iframe"
        ? <IframeView descriptor={descriptor} onRuntimeError={onRuntimeError} />
        : <HostView descriptor={descriptor} onRuntimeError={onRuntimeError} />}
    </PinnedPluginBoundary>
  );
}
