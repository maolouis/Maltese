// 豆包 CLI 模型选择器：可搜索的下拉列表，空值 = 跟随 CLI 默认。
//
// T-35 要求设置页（LocalChatSettings）与聊天栏（PetModelControls）都不再让
// 用户盲填自由文本：列表来自 `doubao_model_catalog`（后台读 `doubao model list`），
// 拉取失败时只保留「CLI 默认模型」并明确提示，绝不阻塞聊天。

import { useMemo, useRef, useState } from "react";
import { Check, RefreshCw, Search } from "lucide-react";
import {
  catalogStatusText,
  filterDoubaoModels,
  findDoubaoModel,
  isModelMissing,
  loadDoubaoModelCatalog,
  type DoubaoCatalogSnapshot,
} from "./petChatDoubaoModels";
import "./DoubaoModelPicker.css";

export function DoubaoModelPicker({
  value,
  onChange,
  catalog,
  label = "模型（留空 = 跟随 CLI 默认）",
  compact = false,
}: {
  value: string;
  onChange: (value: string) => void;
  catalog: DoubaoCatalogSnapshot;
  label?: string;
  compact?: boolean;
}) {
  const [query, setQuery] = useState("");
  const listRef = useRef<HTMLDivElement | null>(null);
  const models = catalog.catalog?.models ?? [];
  const filtered = useMemo(() => filterDoubaoModels(models, query), [models, query]);
  const current = findDoubaoModel(models, value);
  const missing = isModelMissing(models, value);
  const loading = catalog.status === "loading";

  const pick = (next: string) => {
    onChange(next);
    setQuery("");
    listRef.current?.scrollTo({ top: 0 });
  };

  return (
    <div className={`doubao-model-picker${compact ? " is-compact" : ""}`}>
      <span className="doubao-model-picker__label">{label}</span>
      <div className="doubao-model-picker__search">
        <Search size={12} aria-hidden="true" />
        <input
          type="search"
          value={query}
          placeholder="搜索模型（名称或 ID）"
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => setQuery(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              setQuery("");
              return;
            }
            if (event.key === "Enter" && filtered.length > 0) {
              event.preventDefault();
              pick(filtered[0].id);
            }
          }}
        />
        {loading && <span className="doubao-model-picker__loading">读取中…</span>}
      </div>
      <div className="doubao-model-picker__list" role="listbox" aria-label="豆包 CLI 可用模型" ref={listRef}>
        <button
          type="button"
          role="option"
          aria-selected={!value.trim()}
          className={`doubao-model-picker__option${!value.trim() ? " is-selected" : ""}`}
          onClick={() => pick("")}
        >
          <span className="doubao-model-picker__option-main">
            <span className="doubao-model-picker__option-name">CLI 默认模型</span>
          </span>
          <span className="doubao-model-picker__option-meta">留空 = 跟随 CLI 默认（最稳）</span>
          {!value.trim() && <Check size={12} aria-hidden="true" />}
        </button>
        {filtered.map((model) => {
          const selected = current?.id === model.id;
          return (
            <button
              key={model.id}
              type="button"
              role="option"
              aria-selected={selected}
              className={`doubao-model-picker__option${selected ? " is-selected" : ""}`}
              title={`${model.name}（${model.id}）`}
              onClick={() => pick(model.id)}
            >
              <span className="doubao-model-picker__option-main">
                <span className="doubao-model-picker__option-name">{model.name}</span>
                {model.isDefault && <em className="doubao-model-picker__option-badge">默认</em>}
              </span>
              <span className="doubao-model-picker__option-meta">
                {model.id} · 强度 {model.efforts.join(" / ") || "无声明"}
              </span>
              {selected && <Check size={12} aria-hidden="true" />}
            </button>
          );
        })}
        {filtered.length === 0 && (
          <p className="doubao-model-picker__empty">
            {models.length > 0 ? "没有匹配的模型，换个关键词试试。" : catalogStatusText(catalog)}
          </p>
        )}
      </div>
      {missing && (
        <p className="doubao-model-picker__warn">
          当前值「{value.trim()}」不在 CLI 列表里（可能已下线）：重选一个，或点「CLI 默认模型」清空。
        </p>
      )}
      {catalog.error && catalog.catalog?.stale && (
        <p className="doubao-model-picker__warn">
          这次读取失败，展示的是缓存：{catalog.error}
        </p>
      )}
      <div className="doubao-model-picker__foot">
        <button
          type="button"
          className="doubao-model-picker__refresh"
          disabled={loading}
          onClick={() => void loadDoubaoModelCatalog(true)}
        >
          <RefreshCw size={11} aria-hidden="true" />
          刷新模型列表
        </button>
        <span className="doubao-model-picker__count">
          {models.length > 0 ? `${models.length} 个可用模型` : "暂无可用模型"}
        </span>
      </div>
    </div>
  );
}
