import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ChevronDown, Cpu } from "lucide-react";
import {
  DOUBAO_EFFORTS,
  LOCAL_CHAT_UPDATED_EVENT,
  loadLocalChatConfig,
  saveLocalChatConfig,
  type LocalChatConfig,
} from "./localChat";

/**
 * 聊天栏里的豆包 CLI「模型 + 运行强度」快捷区。
 *
 * 设置页里的强度下拉是唯一的入口时，用户在聊天中想换档得先开设置；
 * 而且旧版只硬编码了 low/high/max 三档，CLI 2.38.4 实际提供
 * low/medium/high/xhigh/max 五档，medium/xhigh 根本选不到。这里把
 * 真实五档直接放到聊天栏，模型也用 CLI 的建议列表做下拉。
 *
 * 组件自己读写 localStorage（saveLocalChatConfig 会广播更新事件），
 * 不进入 PetChat.tsx 的状态，避免聊天主模块继续膨胀。
 */
export function PetModelControls() {
  const [config, setConfig] = useState<LocalChatConfig>(loadLocalChatConfig);
  const [open, setOpen] = useState(false);
  const [models, setModels] = useState<string[]>([]);
  const modelsTriedRef = useRef(false);

  useEffect(() => {
    const sync = () => setConfig(loadLocalChatConfig());
    window.addEventListener("storage", sync);
    window.addEventListener(LOCAL_CHAT_UPDATED_EVENT, sync);
    return () => {
      window.removeEventListener("storage", sync);
      window.removeEventListener(LOCAL_CHAT_UPDATED_EVENT, sync);
    };
  }, []);

  // 切到豆包后端时拉一次模型建议；失败就静默，保持用户手填的名称。
  useEffect(() => {
    if (config.backend !== "doubao" || modelsTriedRef.current) return;
    modelsTriedRef.current = true;
    let cancelled = false;
    void invoke<string[]>("doubao_models")
      .then((list) => {
        if (!cancelled && Array.isArray(list)) setModels(list);
      })
      .catch(() => {
        if (!cancelled) modelsTriedRef.current = false;
      });
    return () => {
      cancelled = true;
    };
  }, [config.backend]);

  if (config.backend !== "doubao") return null;

  const effort = DOUBAO_EFFORTS.find((item) => item.value === config.doubaoEffort) ?? DOUBAO_EFFORTS[0];
  const modelLabel = config.doubaoModel.trim() || "CLI 默认模型";
  const currentNotInList = config.doubaoModel.trim() && !models.includes(config.doubaoModel.trim());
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
        title="豆包 CLI：换模型 / 选运行强度（不用打开设置）"
        onClick={() => setOpen((value) => !value)}
      >
        <Cpu size={12} strokeWidth={1.9} />
        <span className="pet-chat__model-chip-model">{modelLabel}</span>
        <span className="pet-chat__model-chip-effort">强度：{effort.label}</span>
        <ChevronDown size={12} className="pet-chat__model-chip-arrow" />
      </button>
      {open && (
        <div className="pet-chat__model-pop" role="group" aria-label="豆包 CLI 模型与运行强度">
          <label className="pet-chat__model-field">
            <span>模型</span>
            <select
              value={config.doubaoModel}
              onChange={(event) => update({ doubaoModel: event.currentTarget.value })}
            >
              <option value="">CLI 默认模型</option>
              {models.map((name) => (
                <option key={name} value={name}>{name}</option>
              ))}
              {currentNotInList && (
                <option value={config.doubaoModel.trim()}>{config.doubaoModel.trim()}</option>
              )}
            </select>
          </label>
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
                </option>
              ))}
            </select>
          </label>
          <p className="pet-chat__model-note">
            档位来自豆包 CLI（浅 / 中 / 深 / 很高 / 最大）；「跟随 CLI」不覆盖默认。改动立即保存，下一条消息生效。
          </p>
        </div>
      )}
    </div>
  );
}
