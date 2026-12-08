// 首次启用 P2P 的公网 IP 披露确认；取消则不启用 P2P（自动停留在中转）。
import { ShieldAlert } from "lucide-react";

interface IpDisclosureProps {
  open: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function IpDisclosure({ open, onConfirm, onCancel }: IpDisclosureProps) {
  if (!open) return null;
  return (
    <div className="relation-modal-backdrop" role="presentation">
      <div className="relation-modal" role="dialog" aria-modal="true" aria-labelledby="relation-ip-title">
        <span className="relation-modal__icon" aria-hidden="true">
          <ShieldAlert size={22} strokeWidth={2} />
        </span>
        <h3 id="relation-ip-title">启用 P2P 直连前，请确认</h3>
        <p>
          P2P 直连会让双方设备交换网络候选信息，对方可能看到你的公网 IP。
          如果不想暴露，可以选择“仅中转”：状态仍会同步，但数据经过 Maltese 的 Workers 中转。
        </p>
        <p className="relation-modal__hint">
          不购买 TURN；直连失败会在 8 秒内自动回退中转。
        </p>
        <div className="relation-modal__actions">
          <button type="button" className="relation-modal__cancel" onClick={onCancel}>
            仅中转，不启用 P2P
          </button>
          <button type="button" className="relation__primary" onClick={onConfirm}>
            我知道了，启用 P2P
          </button>
        </div>
      </div>
    </div>
  );
}
