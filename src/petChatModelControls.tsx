import { useEffect, useState } from "react";
import { ChevronDown, Cpu } from "lucide-react";
import {
  DOUBAO_EFFORTS,
  LOCAL_CHAT_UPDATED_EVENT,
  loadLocalChatConfig,
  saveLocalChatConfig,
  type LocalChatConfig,
} from "./localChat";
import {
  doubaoModelEfforts,
  doubaoModelLabel,
  effortSupportHint,
  effortSupportSummary,
  useDoubaoModelCatalog,
} from "./petChatDoubaoModels";
import { DoubaoModelPicker } from "./DoubaoModelPicker";

/**
 * 聊天栏里的豆包 CLI「模型 + 运行强度」快捷区。
 *
 * 设置页里的强度下拉是唯一的入口时，用户在聊天中想换档得先开设置；
 * 而且旧版只硬编码了 low/high/max 三档，CLI 2.38.4 实际提供
 * low/medium/high/xhigh/max 五档，medium/xhigh 根本选不到。
 *
 * T-35：模型改为从 `doubao model list` 的真实清单里搜索/选择（留空 = 跟随 CLI 默认），
 * 不再让用户盲填自由文本；清单拉取失败时明确提示并保持留空。
 *
 * 组件自己读写 localStorage（saveLocalChatConfig 会广播更新事件），
 * 不进入 PetChat.tsx 的状态，避免聊天主模块继续膨胀。
 */
export function PetModelControls() {
  const [config, setConfig] = useState<LocalChatConfig>(loadLocalChatConfig);
  const [open, setOpen] = useState(false);
  const catalog = useDoubaoModelCatalog(config.backend === "doubao");

  useEffect(() => {
    const sync = () => setConfig(loadLocalChatConfig());
    window.addEventListener("storage", sync);
    window.addEventListener(LOCAL_CHAT_UPDATED_EVENT, sync);
    return () => {
      window.removeEventListener("storage", sync);
      window.removeEventListener(LOCAL_CHAT_UPDATED_EVENT, sync);
    };
  }, []);

  if (config.backend !== "doubao") return null;

  const models = catalog.catalog?.models ?? [];
  const effort = DOUBAO_EFFORTS.find((item) => item.value === config.doubaoEffort) ?? DOUBAO_EFFORTS[0];
  const modelLabel = doubaoModelLabel(models, config.doubaoModel);
  const supported = doubaoModelEfforts(models, config.doubaoModel);
  const effortHint = effortSupportHint(config.doubaoEffort, supported);
  const update = (patch: Partial<LocalChatConfig>) => {
    const next = { ...config, ...patch };
    setConfig(next);
    saveLocalChatConfig(next);
  };

  return (
    <div className="pet-chat__model-bar">
      <button
        type="button"
        className={`pet-chat__model-chip${open ? " is-open" : ""}`}
        aria-expanded={open}
        title="豆包 CLI：从 CLI 实际可用模型里选择 / 选运行强度（不用打开设置）"
        onClick={() => setOpen((value) => !value)}
      >
        <Cpu size={12} strokeWidth={1.9} />
        <span className="pet-chat__model-chip-model">{modelLabel}</span>
        <span className="pet-chat__model-chip-effort">
          强度：{effort.label}
          {effortHint ? "（跟随 CLI）" : ""}
        </span>
        <ChevronDown size={12} className="pet-chat__model-chip-arrow" />
      </button>
      {open && (
        <div className="pet-chat__model-pop" role="group" aria-label="豆包 CLI 模型与运行强度">
          <DoubaoModelPicker
            compact
            value={config.doubaoModel}
            onChange={(doubaoModel) => update({ doubaoModel })}
            catalog={catalog}
          />
          <label className="pet-chat__model-field">
            <span>运行强度</span>
            <select
              value={config.doubaoEffort}
              onChange={(event) =>
                update({ doubaoEffort: event.currentTarget.value as LocalChatConfig["doubaoEffort"] })}
            >
              {DOUBAO_EFFORTS.map((item) => (
                <option key={item.value || "auto"} value={item.value} title={item.hint}>
                  {item.label}
                  {effortSupportHint(item.value, supported) ? "（自动跟随 CLI）" : ""}
                </option>
              ))}
            </select>
          </label>
          <p className="pet-chat__model-note">
            {effortSupportSummary(supported) ||
              "档位来自豆包 CLI（浅 / 中 / 深 / 很高 / 最大）；「跟随 CLI」不覆盖默认。改动立即保存，下一条消息生效。"}
          </p>
        </div>
      )}
    </div>
  );
}
