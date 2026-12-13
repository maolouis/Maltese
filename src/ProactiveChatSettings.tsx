// T-48：主动聊天设置（主开关 + 记录开关 + 自测 / 方式 / 主动程度）。
// 抽成独立组件，避免 App.tsx 继续膨胀；两个记录开关只控制写入位置，不影响气泡。
import { SliderControl, ToggleControl } from "./uiControls";
import { describeProactivePlan, proactivePlan, saveProactiveLevel } from "./proactiveChat";
import type { Translations } from "./i18n/types";

export type ProactiveChatSettingsValue = {
  proactiveChat: boolean;
  proactiveLogToChat: boolean;
  proactiveLogToDiary: boolean;
  proactiveChatMode: "interval" | "state";
  proactiveLevel: number;
};

type Props = {
  settings: ProactiveChatSettingsValue;
  t: Translations;
  onChange: (patch: Partial<ProactiveChatSettingsValue>) => void;
};

export function ProactiveChatSettings({ settings, t, onChange }: Props) {
  const labels = t.settings.proactiveChat;
  return (
    <>
      <ToggleControl
        label="让模型观察并主动找你聊天（本机模型 / DSH）"
        checked={settings.proactiveChat}
        onChange={(proactiveChat) => onChange({ proactiveChat })}
      />
      {settings.proactiveChat && (
        <>
          <ToggleControl
            label={labels.recordToChat}
            checked={settings.proactiveLogToChat}
            onChange={(proactiveLogToChat) => onChange({ proactiveLogToChat })}
          />
          <ToggleControl
            label={labels.recordToDiary}
            checked={settings.proactiveLogToDiary}
            onChange={(proactiveLogToDiary) => onChange({ proactiveLogToDiary })}
          />
          <p className="settings-section__hint">{labels.recordHint}</p>
          <div className="appearance-mode-control">
            <span>主动聊天自测</span>
            <div className="appearance-mode-control__segments">
              <button
                type="button"
                onClick={() => {
                  // 手动触发一次：先收起面板，回到挂机态才能弹云朵气泡。
                  window.dispatchEvent(new Event("maltese-collapse-panel"));
                  window.setTimeout(() => {
                    window.dispatchEvent(new Event("maltese-proactive-chat-now"));
                  }, 600);
                }}
              >
                立即试一句
              </button>
            </div>
          </div>
          <div className="appearance-mode-control">
            <span>主动聊天方式</span>
            <div className="appearance-mode-control__segments" role="group" aria-label="主动聊天方式">
              <button
                type="button"
                className={settings.proactiveChatMode === "interval" ? "appearance-mode-control--active" : ""}
                aria-pressed={settings.proactiveChatMode === "interval"}
                onClick={() => onChange({ proactiveChatMode: "interval" })}
              >
                定时
              </button>
              <button
                type="button"
                className={settings.proactiveChatMode === "state" ? "appearance-mode-control--active" : ""}
                aria-pressed={settings.proactiveChatMode === "state"}
                onClick={() => onChange({ proactiveChatMode: "state" })}
              >
                跟随状态
              </button>
            </div>
          </div>
          <SliderControl
            label="主动程度"
            value={settings.proactiveLevel}
            min={0}
            max={100}
            step={5}
            suffix="%"
            onChange={(proactiveLevel) => {
              saveProactiveLevel(proactiveLevel);
              onChange({ proactiveLevel });
            }}
          />
          <p className="settings-hint">
            {settings.proactiveLevel === 0
              ? "0% —— 小狗不会主动开口，只在被叫到时说话。"
              : `${settings.proactiveLevel}% —— ${describeProactivePlan(proactivePlan(settings.proactiveLevel))}`}
          </p>
        </>
      )}
    </>
  );
}
