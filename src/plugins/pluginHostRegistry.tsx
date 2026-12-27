// 第一方 host 插件的宿主界面注册表。
//
// 插件窗口和主面板里的 `plugin:<id>` 页签共用这份映射，避免两处各维护
// 一套 renderBuiltin。这里只收录由宿主 React 渲染的插件（视频 / Orca /
// 关系 / 抖音 / 拓展表情包）；台球由 `PluginTabPage` 单独渲染轻量
// `BilliardsTabPage`，第三方 HTML 走 iframe。
import { DouyinMinigamesPlugin } from "./douyin/DouyinMinigamesPlugin";
import type { ReactNode } from "react";
import { VideoPage } from "../VideoPage";
import { OrcaMonitor } from "./orca-monitor/OrcaMonitor";
import { DouyinOpenCliPanel } from "./douyin/DouyinOpenCliPlugin";
import { RelationPlugin } from "./relation/RelationPlugin";
import { StickerPackPlugin } from "./sticker-pack/StickerPackPlugin";

type NoticeSink = (notice: string) => void;

const HOST_PLUGIN_RENDERERS: Record<string, (onNotice: NoticeSink) => ReactNode> = Object.assign(
  Object.create(null) as Record<string, (onNotice: NoticeSink) => ReactNode>,
  {
    "video-automation": (onNotice) => <VideoPage onNotice={onNotice} />,
    "orca-monitor": (onNotice) => <OrcaMonitor onNotice={onNotice} />,
    relation: () => <RelationPlugin />,
    "douyin-open-cli": (onNotice) => <DouyinOpenCliPanel onNotice={onNotice} />,
    "douyin-minigames": () => <DouyinMinigamesPlugin />,
    "sticker-pack": (onNotice) => <StickerPackPlugin onNotice={onNotice} />,
  } satisfies Record<string, (onNotice: NoticeSink) => ReactNode>,
);

function getHostRenderer(id: string): ((onNotice: NoticeSink) => ReactNode) | null {
  if (typeof id !== "string" || !id || !Object.prototype.hasOwnProperty.call(HOST_PLUGIN_RENDERERS, id)) return null;
  const renderer = HOST_PLUGIN_RENDERERS[id];
  return typeof renderer === "function" ? renderer : null;
}

/** 未注册的 host 插件返回 null，由调用方决定空态文案。 */
export function renderHostPlugin(id: string, onNotice: NoticeSink): ReactNode {
  return getHostRenderer(id)?.(onNotice) ?? null;
}

export function hasHostPluginUi(id: string): boolean {
  return getHostRenderer(id) !== null;
}
