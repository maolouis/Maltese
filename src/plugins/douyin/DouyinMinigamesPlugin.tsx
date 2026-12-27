import { useEffect, useMemo, useState } from "react";
import "./DouyinMinigamesPlugin.css";

type Game = { id: string; title: string; orientation: "portrait" | "landscape"; entry: string };
const GAMES: Game[] = [
  { id: "ep01-parkour", title: "小狗跑酷", orientation: "landscape", entry: "games/ep01-parkour/index.html" },
  { id: "ep02-xmas", title: "圣诞小站", orientation: "portrait", entry: "games/ep02-xmas/index.html" },
  { id: "ep03-pvz", title: "植物大战僵尸", orientation: "landscape", entry: "games/ep03-pvz/index.html" },
  { id: "ep04-squishy", title: "解压捏捏乐", orientation: "portrait", entry: "games/ep04-squishy/index.html" },
  { id: "ep05-eartraining", title: "听音训练", orientation: "landscape", entry: "games/ep05-eartraining/index.html" },
  { id: "ep06-rollingsky", title: "滚动天空", orientation: "landscape", entry: "games/ep06-rollingsky/index.html" },
  { id: "ep07-giveitup", title: "Give It Up", orientation: "portrait", entry: "games/ep07-giveitup/index.html" },
  { id: "ep08-dogcs", title: "小狗 CS", orientation: "landscape", entry: "games/ep08-dogcs/index.html" },
  { id: "ep10-talkingdog", title: "会说话的小狗", orientation: "portrait", entry: "games/ep10-talkingdog/index.html" },
];

export function DouyinMinigamesPlugin() {
  const [active, setActive] = useState<Game | null>(null);
  useEffect(() => () => setActive(null), []);
  const frameTitle = useMemo(() => active ? `${active.title}（离线沙盒）` : "抖音小站小游戏合集", [active]);
  if (active) return <section className="douyin-minigames"><header><button onClick={() => setActive(null)}>返回大厅</button><strong>{frameTitle}</strong><span>{active.orientation === "portrait" ? "竖屏" : "横屏"}</span></header><div className={`douyin-game-frame ${active.orientation}`}><iframe title={frameTitle} src={`/plugins/douyin-minigames/${active.entry}`} sandbox="allow-scripts allow-forms" referrerPolicy="no-referrer" /></div></section>;
  return <section className="douyin-minigames"><h2>抖音小站小游戏合集</h2><p className="hint">离线运行，游戏之间存档隔离。抖音投稿、支付、跳链和网络请求已禁用。</p><div className="douyin-game-grid">{GAMES.map(game => <button className="game-card" key={game.id} onClick={() => setActive(game)}><strong>{game.title}</strong><small>{game.orientation === "portrait" ? "竖屏" : "横屏"}</small></button>)}</div></section>;
}
