// 绗竴鏂?host 鎻掍欢鐨勫涓荤晫闈㈡敞鍐岃〃銆?
//
// 鎻掍欢绐楀彛鍜屼富闈㈡澘閲岀殑 `plugin:<id>` 椤电鍏辩敤杩欎唤鏄犲皠锛岄伩鍏嶄袱澶勫悇缁存姢
// 涓€濂?renderBuiltin銆傝繖閲屽彧鏀跺綍鐢卞涓?React 娓叉煋鐨勬彃浠讹紙瑙嗛 / Orca /
// 鍏崇郴 / 鎶栭煶 / 鎷撳睍琛ㄦ儏鍖咃級锛涘彴鐞冪敱 `PluginTabPage` 鍗曠嫭娓叉煋杞婚噺
// `BilliardsTabPage`锛岀涓夋柟 HTML 璧?iframe銆?
import type { ReactNode } from "react";
import { VideoPage } from "../VideoPage";
import { OrcaMonitor } from "./orca-monitor/OrcaMonitor";
import { DouyinOpenCliPanel } from "./douyin/DouyinOpenCliPlugin";
import { RelationPlugin } from "./relation/RelationPlugin";
import { StickerPackPlugin } from "./sticker-pack/StickerPackPlugin";
import { DouyinMinigamesPlugin } from "./douyin/DouyinMinigamesPlugin";

type NoticeSink = (notice: string) => void;

const HOST_PLUGIN_RENDERERS: Record<string, (onNotice: NoticeSink) => ReactNode> = Object.assign(
  Object.create(null) as Record<string, (onNotice: NoticeSink) => ReactNode>,
  {
    "video-automation": (onNotice) => <VideoPage onNotice={onNotice} />,
    "orca-monitor": (onNotice) => <OrcaMonitor onNotice={onNotice} />,
    relation: () => <RelationPlugin />,
    "douyin-open-cli": (onNotice) => <DouyinOpenCliPanel onNotice={onNotice} />,
    "sticker-pack": (onNotice) => <StickerPackPlugin onNotice={onNotice} />,
    "douyin-minigames": () => <DouyinMinigamesPlugin />,
  } satisfies Record<string, (onNotice: NoticeSink) => ReactNode>,
);

function getHostRenderer(id: string): ((onNotice: NoticeSink) => ReactNode) | null {
  if (typeof id !== "string" || !id || !Object.prototype.hasOwnProperty.call(HOST_PLUGIN_RENDERERS, id)) return null;
  const renderer = HOST_PLUGIN_RENDERERS[id];
  return typeof renderer === "function" ? renderer : null;
}

/** 鏈敞鍐岀殑 host 鎻掍欢杩斿洖 null锛岀敱璋冪敤鏂瑰喅瀹氱┖鎬佹枃妗堛€?*/
export function renderHostPlugin(id: string, onNotice: NoticeSink): ReactNode {
  return getHostRenderer(id)?.(onNotice) ?? null;
}

export function hasHostPluginUi(id: string): boolean {
  return getHostRenderer(id) !== null;
}


