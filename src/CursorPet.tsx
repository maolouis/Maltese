import {
  rotationFramesForState,
  usePetGifRotationConfig,
  usePetGifRotationStates,
} from "./petGifRotation";
import { usePetGifRotation } from "./usePetGifRotation";
import { characterFramesForState, usePetCharacter } from "./petCharacters";
import { applyBuiltinFrameFallback, clearFrameFallback } from "./petFrameFallback";
import { usePetStickerPackOverlay } from "./petStickerPacks";
import "./DesktopExtras.css";

// 鼠标指针皮肤：窗口本身由 Rust 每 16ms 跟随光标并保持鼠标穿透。
export default function CursorPet() {
  const character = usePetCharacter();
  const gifRotationConfig = usePetGifRotationConfig(character);
  const gifRotationStates = usePetGifRotationStates();
  // T-67：只读表情包覆盖层；禁用/卸载/缺件时无缝回退内置帧。
  const stickerPackOverlay = usePetStickerPackOverlay();
  const gifSrc = usePetGifRotation(
    rotationFramesForState(
      gifRotationConfig,
      "idle",
      gifRotationStates,
      character,
      undefined,
      stickerPackOverlay,
    ),
    { intervalMs: 13_000 },
  );
  return (
    <div className="cursor-pet" aria-hidden="true">
      <img
        src={gifSrc}
        alt=""
        draggable={false}
        onLoad={(event) => clearFrameFallback(event.currentTarget)}
        onError={(event) =>
          applyBuiltinFrameFallback(event.currentTarget, characterFramesForState(character, "idle")[0])
        }
      />
    </div>
  );
}