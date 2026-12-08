import { useEffect } from "react";
import { useTranslation } from "./i18n";
import type { TabDescriptor, TabId } from "./tabPreferences";

/**
 * 主 Tab 栏：只负责渲染可见页签和键盘左右切页。
 *
 * 顺序、显隐、插件名全部来自 App 组装好的 `tabs`；这里不再硬编码页面，
 * 隐藏页签不会参与方向键循环。设置按钮不是页签，只负责拉起独立设置窗。
 */
export function IslandTabBar({
  tabs,
  page,
  expanded,
  onPageChange,
  onOpenSettings,
}: {
  tabs: TabDescriptor[];
  page: string;
  expanded: boolean;
  onPageChange: (page: TabId) => void;
  onOpenSettings: () => void;
}) {
  const t = useTranslation();

  useEffect(() => {
    if (!expanded) return;
    const order = tabs.map((tab) => tab.id);
    if (order.length === 0) return;
    const handler = (event: KeyboardEvent) => {
      if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
        return;
      }
      if (event.ctrlKey || event.altKey || event.metaKey || event.isComposing) {
        return;
      }
      const target = event.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) {
        return;
      }
      event.preventDefault();
      const index = order.indexOf(page as TabId);
      const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
      const from = index === -1 ? 0 : index;
      onPageChange(order[(from + step + order.length) % order.length]);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [expanded, onPageChange, page, tabs]);

  return (
    <nav className="island__tabs" aria-label="Maltese 功能切换">
      {tabs.map((tab) => (
        <button
          key={tab.id}
          className={`island-tab${page === tab.id ? " dot-button--active" : ""}${tab.kind === "plugin" ? " island-tab--plugin" : ""}${tab.fixed ? " island-tab--fixed" : ""}`}
          type="button"
          title={tab.label}
          aria-label={tab.label}
          aria-pressed={page === tab.id}
          onClick={(event) => {
            event.stopPropagation();
            onPageChange(tab.id);
          }}
        >
          {tab.label}
        </button>
      ))}
      <button
        className="island-tab island-tab--settings"
        type="button"
        title={t.island.layoutEditor}
        aria-label={t.island.layoutEditor}
        onClick={(event) => {
          event.stopPropagation();
          onOpenSettings();
        }}
      >
        {t.island.settings}
      </button>
    </nav>
  );
}
