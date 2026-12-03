import { useEffect, useState } from "react";
import { Check, PawPrint } from "lucide-react";
import {
  DOG_PERSONA_OPTIONS,
  DOG_PERSONA_UPDATED_EVENT,
  dogPersonaLabel,
  loadDogPersonaChoice,
  saveDogPersonaChoice,
  type DogPersonaChoice,
} from "./petChatPersona";

/**
 * 聊天头部的小狗人设开关。默认「跟随当前形象」，可锁定某一只小狗，
 * 也可关闭成纯助手直答；选择写 localStorage，并对豆包 CLI / DSH /
 * 本地模型三个后端的下一条请求同时生效。控件自身管理状态，不进入
 * PetChat.tsx，保持聊天主模块行数不增长。
 */
export function PetPersonaControl() {
  const [choice, setChoice] = useState<DogPersonaChoice>(loadDogPersonaChoice);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const sync = () => setChoice(loadDogPersonaChoice());
    window.addEventListener("storage", sync);
    window.addEventListener(DOG_PERSONA_UPDATED_EVENT, sync);
    return () => {
      window.removeEventListener("storage", sync);
      window.removeEventListener(DOG_PERSONA_UPDATED_EVENT, sync);
    };
  }, []);

  const label = dogPersonaLabel(choice);
  const enabled = choice !== "off";
  const pick = (value: DogPersonaChoice) => {
    setChoice(saveDogPersonaChoice(value));
    setOpen(false);
  };

  return (
    <div className="pet-chat__persona">
      <button
        type="button"
        className={`pet-chat__model-toggle${enabled ? " is-active" : ""}`}
        title={`小狗人设：${label}（点一下切换）`}
        aria-label={`小狗人设：${label}`}
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <PawPrint size={15} strokeWidth={1.8} />
      </button>
      {open && (
        <div className="pet-chat__persona-pop" role="group" aria-label="小狗人设选择">
          <p className="pet-chat__persona-title">小狗人设</p>
          {DOG_PERSONA_OPTIONS.map((item) => {
            const selected = item.value === choice;
            return (
              <button
                key={item.value}
                type="button"
                className={`pet-chat__persona-option${selected ? " is-selected" : ""}`}
                aria-pressed={selected}
                onClick={() => pick(item.value)}
              >
                <span className="pet-chat__persona-option-text">
                  <strong>{item.label}</strong>
                  <small>{item.hint}</small>
                </span>
                {selected && <Check size={13} strokeWidth={2.2} />}
              </button>
            );
          })}
          <p className="pet-chat__persona-note">
            选择会本地保存，下一条消息起对豆包 CLI / DSH / 本地模型同时生效。
          </p>
        </div>
      )}
    </div>
  );
}
