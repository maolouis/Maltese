import { useEffect, useId, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Check, LoaderCircle, Server, X } from "lucide-react";
import { useTranslation } from "./i18n";
import {
  DOUBAO_EFFORTS,
  loadLocalChatConfig,
  resetLocalChatConfig,
  saveLocalChatConfig,
  LOCAL_CHAT_UPDATED_EVENT,
  type LocalChatConfig,
  THINKING_DEPTHS,
} from "./localChat";
import {
  catalogStatusText,
  doubaoModelEfforts,
  effortSupportHint,
  effortSupportSummary,
  useDoubaoModelCatalog,
} from "./petChatDoubaoModels";
import { DoubaoModelPicker } from "./DoubaoModelPicker";
import { DoubaoCliSetup } from "./DoubaoCliSetup";
import {
  MEMORY_UPDATED_EVENT,
  clearMemory,
  loadMemory,
  loadMemoryDepth,
  saveMemoryDepth,
  setWatchMemoryEnabled,
  watchMemoryEnabled,
  type MemoryDepth,
} from "./petMemory";
import "./LocalChatSettings.css";

export function LocalChatSettings({
  onClose,
  embedded = false,
}: {
  onClose?: () => void;
  embedded?: boolean;
}) {
  const t = useTranslation();
  const listId = useId();
  const [config, setConfig] = useState<LocalChatConfig>(loadLocalChatConfig);
  const [models, setModels] = useState<string[]>([]);
  const [testing, setTesting] = useState(false);
  const [testStatus, setTestStatus] = useState<{ ok: boolean; text: string } | null>(null);
  /** 豆包 CLI：模型清单（来自 `doubao_model_catalog`，只读 + 缓存）。 */
  const doubaoCatalog = useDoubaoModelCatalog(config.backend === "doubao");
  /** T-43：设置页「恢复默认聊天设置」的二次确认（会清空聊天 API Key，历史保留）。 */
  const [confirmingChatReset, setConfirmingChatReset] = useState(false);
  const [memoryDepth, setMemoryDepth] = useState<MemoryDepth>(loadMemoryDepth);
  const [memoryCleared, setMemoryCleared] = useState(false);
  const [watchMemory, setWatchMemory] = useState(() => watchMemoryEnabled());
  const [dataDirectory, setDataDirectory] = useState<{ root: string; legacyRoot: string } | null>(null);
  useEffect(() => {
    let cancelled = false;
    void invoke<{ root: string; legacyRoot: string; webviewProfile: string }>("data_directory_info")
      .then((info) => {
        if (!cancelled) setDataDirectory({ root: info.root, legacyRoot: info.legacyRoot });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);
  // 渲染期不再直接读 localStorage：挂载/记忆更新时解析一次，避免每次渲染都 JSON.parse。
  const [memoryFactCount, setMemoryFactCount] = useState(() => loadMemory().facts.length);
  useEffect(() => {
    const sync = () => setMemoryFactCount(loadMemory().facts.length);
    sync();
    const onStorage = (event: StorageEvent) => {
      if (!event.key || event.key === "maltese-pet-memory") sync();
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener(MEMORY_UPDATED_EVENT, sync);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(MEMORY_UPDATED_EVENT, sync);
    };
  }, []);

  useEffect(() => {
    const sync = () => setConfig(loadLocalChatConfig());
    window.addEventListener("storage", sync);
    window.addEventListener(LOCAL_CHAT_UPDATED_EVENT, sync);
    return () => {
      window.removeEventListener("storage", sync);
      window.removeEventListener(LOCAL_CHAT_UPDATED_EVENT, sync);
    };
  }, []);

  const update = (patch: Partial<LocalChatConfig>) => {
    const next = { ...config, ...patch };
    setConfig(next);
    saveLocalChatConfig(next);
    setTestStatus(null);
  };

  const test = async () => {
    setTesting(true);
    setTestStatus(null);
    try {
      const found = await invoke<string[]>("local_chat_models", {
        baseUrl: config.baseUrl,
        apiKey: config.apiKey.trim() || null,
      });
      setModels(found);
      setTestStatus({
        ok: true,
        text: found.length > 0 ? t.chat.modelTestOk(found.length) : t.chat.modelTestEmpty,
      });
    } catch (error) {
      setTestStatus({ ok: false, text: String(error) });
    } finally {
      setTesting(false);
    }
  };

  return (
    <section
      className={`local-chat-settings${embedded ? " local-chat-settings--embedded" : ""}`}
      aria-label={t.chat.modelSettings}
    >
      <div className="local-chat-settings__head">
        <span className="local-chat-settings__title">
          <Server size={14} strokeWidth={1.9} aria-hidden="true" />
          {t.chat.modelBackend}
        </span>
        {onClose && (
          <button
            type="button"
            className="local-chat-settings__close"
            onClick={onClose}
            aria-label={t.chat.modelClose}
            title={t.chat.modelClose}
          >
            <X size={14} strokeWidth={2} />
          </button>
        )}
      </div>

      <div className="local-chat-settings__backends" role="group" aria-label={t.chat.modelBackend}>
        <button
          type="button"
          className={config.backend === "dsh" ? "is-active" : ""}
          aria-pressed={config.backend === "dsh"}
          onClick={() => update({ backend: "dsh" })}
        >
          {t.chat.modelDsh}
        </button>
        <button
          type="button"
          className={config.backend === "local" ? "is-active" : ""}
          aria-pressed={config.backend === "local"}
          onClick={() => update({ backend: "local" })}
        >
          {t.chat.modelLocal}
        </button>
        <button
          type="button"
          className={config.backend === "doubao" ? "is-active" : ""}
          aria-pressed={config.backend === "doubao"}
          onClick={() => update({ backend: "doubao" })}
        >
          {t.chat.modelDoubao}
        </button>
      </div>

      {config.backend === "local" ? (
        <>
          <p className="local-chat-settings__hint">{t.chat.modelLocalHint}</p>
          <div className="local-chat-settings__presets">
            <button
              type="button"
              onClick={() => update({ baseUrl: "http://127.0.0.1:11434/v1" })}
            >
              {t.chat.modelPresetOllama}
            </button>
            <button
              type="button"
              onClick={() => update({ baseUrl: "http://127.0.0.1:1234/v1" })}
            >
              {t.chat.modelPresetLmStudio}
            </button>
          </div>
          <label className="local-chat-settings__field">
            <span>{t.chat.modelBaseUrl}</span>
            <input
              type="url"
              value={config.baseUrl}
              placeholder="http://127.0.0.1:11434/v1"
              spellCheck={false}
              onChange={(event) => update({ baseUrl: event.currentTarget.value })}
            />
          </label>
          <p className="local-chat-settings__hint">{t.chat.modelBaseUrlHint}</p>
          <label className="local-chat-settings__field">
            <span>{t.chat.modelName}</span>
            <input
              type="text"
              list={listId}
              value={config.model}
              placeholder={t.chat.modelNamePlaceholder}
              spellCheck={false}
              onChange={(event) => update({ model: event.currentTarget.value })}
            />
            <datalist id={listId}>
              {models.map((model) => <option key={model} value={model} />)}
            </datalist>
          </label>
          <label className="local-chat-settings__field">
            <span>{t.chat.modelApiKey}</span>
            <input
              type="password"
              value={config.apiKey}
              placeholder="sk-…"
              autoComplete="off"
              onChange={(event) => update({ apiKey: event.currentTarget.value })}
            />
          </label>
          <p className="local-chat-settings__hint">{t.chat.modelApiKeyHint}</p>
          <fieldset className="local-chat-settings__fieldset">
            <legend>{t.chat.modelGenerationTitle}</legend>
            <label className="local-chat-settings__field">
              <span>{t.chat.modelMaxTokens}</span>
              <input
                type="number"
                min={32}
                max={2048}
                step={32}
                value={config.maxTokens}
                onChange={(event) => update({ maxTokens: Number(event.currentTarget.value) })}
              />
            </label>
            <label className="local-chat-settings__field">
              <span>{t.chat.modelTemperature}</span>
              <input
                type="number"
                min={0}
                max={2}
                step={0.1}
                value={config.temperature}
                onChange={(event) => update({ temperature: Number(event.currentTarget.value) })}
              />
            </label>
            <label className="local-chat-settings__field">
              <span>{t.chat.modelTopP}</span>
              <input
                type="number"
                min={0.1}
                max={1}
                step={0.05}
                value={config.topP}
                onChange={(event) => update({ topP: Number(event.currentTarget.value) })}
              />
            </label>
            <div className="local-chat-settings__row">
              <span>{t.chat.modelThinking}</span>
              <div className="local-chat-settings__segments" role="group" aria-label={t.chat.modelThinking}>
                {THINKING_DEPTHS.map((depth) => (
                  <button
                    key={depth.value}
                    type="button"
                    className={config.thinkingDepth === depth.value ? "is-active" : ""}
                    aria-pressed={config.thinkingDepth === depth.value}
                    title={depth.hint}
                    onClick={() => {
                      update({ thinkingDepth: depth.value });
                      // 点完立刻给一句确认：以前只有按钮变色，用户看不出到底开没开。
                      setTestStatus({
                        ok: true,
                        text:
                          depth.value === "off"
                            ? "思考已关闭：不推理，回复最快。"
                            : `思考已开启（${depth.label}）：首字会慢一点，聊天里会显示等待秒数。`,
                      });
                    }}
                  >
                    {depth.label}
                  </button>
                ))}
              </div>
            </div>
              <p className="local-chat-settings__hint">
                {config.thinkingDepth === "off"
                  ? "当前：关，不推理，最快。"
                  : `当前：${THINKING_DEPTHS.find((item) => item.value === config.thinkingDepth)?.label ?? "标准"}，先推理再回答。`}
              </p>
            <div className="local-chat-settings__row">
              <span>记忆深度</span>
              <div className="local-chat-settings__segments" role="group" aria-label="记忆深度">
                {(["off", "normal", "deep"] as MemoryDepth[]).map((depth) => (
                  <button
                    key={depth}
                    type="button"
                    className={memoryDepth === depth ? "is-active" : ""}
                    aria-pressed={memoryDepth === depth}
                    onClick={() => {
                      setMemoryDepth(depth);
                      saveMemoryDepth(depth);
                    }}
                  >
                    {depth === "off" ? "关闭" : depth === "deep" ? "深入" : "普通"}
                  </button>
                ))}
              </div>
            </div>
            <div className="local-chat-settings__row">
              <span>数据目录</span>
              <span className="local-chat-settings__hint" title={dataDirectory?.root ?? ""}>
                {dataDirectory?.root ?? "读取中…"}
              </span>
              <button type="button" onClick={() => void invoke("open_data_directory")}>
                打开目录
              </button>
            </div>
            <div className="local-chat-settings__row">
              <span>记忆 {memoryFactCount} 条</span>
              <button
                type="button"
                onClick={() => {
                  clearMemory();
                  setMemoryCleared(true);
                }}
              >
                {memoryCleared ? "已清空" : "清空记忆"}
              </button>
            </div>
            <label className="local-chat-settings__check">
              <input
                type="checkbox"
                checked={watchMemory}
                onChange={(event) => {
                  const next = event.currentTarget.checked;
                  setWatchMemory(next);
                  setWatchMemoryEnabled(next);
                }}
              />
              把看过的视频写进记忆（强兴趣/久看）
            </label>
            <p className="local-chat-settings__hint">
              普通约 70 token；深入约 300；清空不删聊天。
            </p>
            <label className="local-chat-settings__check">
              <input
                type="checkbox"
                checked={config.stream}
                onChange={(event) => update({ stream: event.currentTarget.checked })}
              />
              <span>{t.chat.modelStream}</span>
            </label>
            <label className="local-chat-settings__check">
              <input
                type="checkbox"
                checked={config.showThinking}
                onChange={(event) => update({ showThinking: event.currentTarget.checked })}
              />
              <span>展示思考过程（默认折叠）</span>
            </label>
            <p className="local-chat-settings__hint">{t.chat.modelVision}</p>
          </fieldset>
          <div className="local-chat-settings__actions">
            <button
              type="button"
              className="local-chat-settings__test"
              disabled={testing || !config.baseUrl.trim()}
              onClick={() => void test()}
            >
              {testing ? <LoaderCircle size={13} className="local-chat-settings__spin" /> : <Server size={13} />}
              {testing ? t.chat.modelTesting : t.chat.modelTest}
            </button>
            {testStatus && (
              <span
                className={`local-chat-settings__status${testStatus.ok ? " is-ok" : " is-error"}`}
                role={testStatus.ok ? "status" : "alert"}
              >
                {testStatus.ok && <Check size={12} aria-hidden="true" />}
                {testStatus.text}
              </span>
            )}
          </div>
        </>
      ) : config.backend === "doubao" ? (
        <>
          <p className="local-chat-settings__hint">{t.chat.modelDoubaoHint}</p>
          <p className="local-chat-settings__default-note">
            <Check size={11} aria-hidden="true" />
            {t.chat.doubaoCliDefaultNote}
          </p>
          {/* T-43：安装 / 登录 / 状态统一由共享组件负责（D4/D5）。 */}
          <DoubaoCliSetup onSwitchBackend={(backend) => update({ backend })} />
          <DoubaoModelPicker
            value={config.doubaoModel}
            onChange={(doubaoModel) => update({ doubaoModel })}
            catalog={doubaoCatalog}
            label={t.chat.modelDoubaoModel}
          />
          <p className="local-chat-settings__hint">{t.chat.modelDoubaoModelHint}</p>
          <p className="local-chat-settings__hint">{catalogStatusText(doubaoCatalog)}</p>
          <label className="local-chat-settings__field">
            <span>{t.chat.modelDoubaoEffort}</span>
            <select
              value={config.doubaoEffort}
              onChange={(event) =>
                update({ doubaoEffort: event.currentTarget.value as LocalChatConfig["doubaoEffort"] })}
            >
              {DOUBAO_EFFORTS.map((effort) => (
                <option key={effort.value || "auto"} value={effort.value} title={effort.hint}>
                  {effort.label}
                  {effortSupportHint(
                    effort.value,
                    doubaoModelEfforts(doubaoCatalog.catalog?.models ?? [], config.doubaoModel),
                  )
                    ? "（自动跟随 CLI）"
                    : ""}
                </option>
              ))}
            </select>
          </label>
          {doubaoModelEfforts(doubaoCatalog.catalog?.models ?? [], config.doubaoModel) ? (
            <p className="local-chat-settings__hint">
              {effortSupportSummary(
                doubaoModelEfforts(doubaoCatalog.catalog?.models ?? [], config.doubaoModel),
              )}
            </p>
          ) : null}
          <p className="local-chat-settings__hint">{t.chat.modelDoubaoTiming}</p>
          <p className="local-chat-settings__hint">{t.chat.modelDoubaoPermission}</p>
        </>
      ) : (
        <p className="local-chat-settings__hint">{t.chat.modelDshHint}</p>
      )}

      {/* T-43（D2）：聊天设置自己的恢复入口；二次确认明确提示会清空 API Key、保留历史。 */}
      <div className="local-chat-settings__reset">
        {confirmingChatReset ? (
          <div className="local-chat-settings__reset-confirm" role="alertdialog">
            <p>{t.chat.resetChatConfirm}</p>
            <div className="local-chat-settings__reset-actions">
              <button type="button" onClick={() => setConfirmingChatReset(false)}>
                {t.chat.resetChatCancel}
              </button>
              <button
                type="button"
                className="is-danger"
                onClick={() => {
                  resetLocalChatConfig();
                  setConfig(loadLocalChatConfig());
                  setConfirmingChatReset(false);
                  setTestStatus(null);
                }}
              >
                {t.chat.resetChatConfirmAction}
              </button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            className="local-chat-settings__reset-button"
            onClick={() => setConfirmingChatReset(true)}
          >
            {t.chat.resetChatDefaults}
          </button>
        )}
      </div>

      {onClose && (
        <div className="local-chat-settings__footer">
          <button type="button" className="local-chat-settings__done" onClick={onClose}>
            {t.chat.modelClose}
          </button>
        </div>
      )}
    </section>
  );
}
