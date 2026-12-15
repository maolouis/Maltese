import { useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ExternalLink, Search, Settings2, Trash2 } from "lucide-react";
import {
  CUSTOM_SHORTCUTS_KEY,
  loadCustomShortcuts,
  shortcutPathKey,
  type CustomShortcut,
} from "./assistantSupport";
import "./PinnedAssistantPanel.css";

const TOOLS = [
  { id: "netease", label: "网易云音乐", detail: "打开本机网易云客户端" },
  { id: "doubao", label: "豆包", detail: "打开本机豆包客户端" },
  { id: "youdaodict", label: "有道词典", detail: "打开本地词典客户端" },
  { id: "calculator", label: "计算器", detail: "快速算一笔" },
];

function saveShortcuts(next: CustomShortcut[]) {
  try { window.localStorage.setItem(CUSTOM_SHORTCUTS_KEY, JSON.stringify(next)); } catch { /* storage unavailable */ }
}

export function PinnedAssistantPanel() {
  const [query, setQuery] = useState("");
  const [shortcuts, setShortcuts] = useState(loadCustomShortcuts);
  const [notice, setNotice] = useState("选择一个入口开始");
  const visibleTools = useMemo(() => TOOLS.filter((item) => item.label.includes(query.trim())), [query]);
  const visibleShortcuts = useMemo(() => shortcuts.filter((item) => item.label.includes(query.trim())), [query, shortcuts]);
  const launchTool = (id: string, label: string) => {
    setNotice(`正在打开 ${label}…`);
    void invoke("launch_tool", { tool: id }).then(() => setNotice(`${label} 已打开`)).catch((error) => setNotice(`打开失败：${String(error)}`));
  };
  const launchPath = (item: CustomShortcut) => {
    setNotice(`正在打开 ${item.label}…`);
    void invoke("launch_custom_shortcut", { path: item.path }).then(() => setNotice(`${item.label} 已打开`)).catch((error) => setNotice(`打开失败：${String(error)}`));
  };
  const remove = (item: CustomShortcut) => {
    const next = shortcuts.filter((entry) => shortcutPathKey(entry.path) !== shortcutPathKey(item.path));
    setShortcuts(next);
    saveShortcuts(next);
    setNotice(`${item.label} 已移除`);
  };
  return (
    <section className="pinned-assistant" aria-label="快捷入口">
      <div className="pinned-assistant__search">
        <Search size={16} aria-hidden="true" />
        <input value={query} onChange={(event) => setQuery(event.currentTarget.value)} placeholder="搜索快捷入口" aria-label="搜索快捷入口" />
      </div>
      <p className="pinned-assistant__status" role="status">{notice}</p>
      <div className="pinned-assistant__section">
        <h2>常用工具</h2>
        <div className="pinned-assistant__grid">
          {visibleTools.map((item) => (
            <button key={item.id} type="button" className="pinned-assistant__card" onClick={() => launchTool(item.id, item.label)}>
              <span><strong>{item.label}</strong><small>{item.detail}</small></span><ExternalLink size={15} aria-hidden="true" />
            </button>
          ))}
        </div>
      </div>
      <div className="pinned-assistant__section">
        <h2>我的快捷方式</h2>
        <div className="pinned-assistant__grid">
          {visibleShortcuts.length ? visibleShortcuts.map((item) => (
            <div className="pinned-assistant__card pinned-assistant__card--custom" key={item.path}>
              <button type="button" className="pinned-assistant__launch" onClick={() => launchPath(item)}>
                <span><strong>{item.label}</strong><small title={item.path}>{item.path}</small></span><ExternalLink size={15} aria-hidden="true" />
              </button>
              <button type="button" className="pinned-assistant__remove" aria-label={`移除 ${item.label}`} onClick={() => remove(item)}><Trash2 size={15} aria-hidden="true" /></button>
            </div>
          )) : <p className="pinned-assistant__empty">暂无自定义快捷方式，可在主窗口快捷页添加。</p>}
        </div>
      </div>
      <details className="pinned-assistant__manage">
        <summary><Settings2 size={15} aria-hidden="true" /> 管理快捷页</summary>
        <p>固定窗关闭了拖拽排序，避免误触；需要调整顺序或添加路径时请在主窗口操作。</p>
      </details>
    </section>
  );
}
