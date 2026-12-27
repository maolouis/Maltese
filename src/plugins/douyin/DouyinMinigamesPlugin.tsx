import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowLeft, Play } from "lucide-react";
import { useLocale, useTranslation } from "../../i18n";
import catalog from "../../../examples/plugins/douyin-minigames/games.json";
import shim from "../../../examples/plugins/douyin-minigames/dy-desktop-shim.js?raw";
import { handleArchive } from "./minigameArchive";
import "./DouyinMinigamesPlugin.css";

type Game = typeof catalog.games[number];
type Files = Record<string, string>;

async function loadGame(game: Game) {
  const files = await invoke<Files>("read_minigame", { gameId: game.id });
  const html = new TextDecoder().decode(Uint8Array.from(atob(files["index.html"]), c => c.charCodeAt(0)));
  const policy = "default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'; worker-src 'none'";
  const marker = `<script src="../../dy-desktop-shim.js" data-game="${game.id}"></script>`;
  if (!html.includes(marker)) throw Error("Missing bootstrap");
  return html.replace("<head>", `<head><meta http-equiv="Content-Security-Policy" content="${policy}">`)
    .replace(marker, () => `<script id="resources" type="application/json">${JSON.stringify(files)}</script>
      <script data-game="${game.id}">${shim}</script>`)
    .replace('<script type="module" src="main.js"></script>', '<script type="module">import "game/main.js"</script>');
}

function GameFrame({ game }: { game: Game }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [html, setHtml] = useState("");
  const t = useTranslation().minigames;
  useEffect(() => {
    let alive = true;
    const receive = (event: MessageEvent) => handleArchive(event, ref.current?.contentWindow ?? null, game.id, localStorage);
    window.addEventListener("message", receive);
    loadGame(game).then(value => { if (alive) setHtml(value); }, () => { if (alive) setHtml("error"); });
    return () => {
      alive = false;
      window.removeEventListener("message", receive);
    };
  }, [game]);
  if (html === "error") return <p role="alert">{t.error}</p>;
  return <div className={"mg-stage " + game.orientation}>
    {html && <iframe ref={ref} sandbox="allow-scripts" title={game.title} srcDoc={html} referrerPolicy="no-referrer" />}
  </div>;
}

export function DouyinMinigamesPlugin() {
  const [active, select] = useState<Game | null>(null);
  const t = useTranslation().minigames;
  const { locale } = useLocale();
  useEffect(() => {
    const leave = () => { if (document.hidden) select(null); };
    document.addEventListener("visibilitychange", leave);
    const hide = () => select(null);
    window.addEventListener("maltese-plugin-hide", hide);
    return () => {
      document.removeEventListener("visibilitychange", leave);
      window.removeEventListener("maltese-plugin-hide", hide);
    };
  }, []);
  return <section className="douyin-minigames">
    {active ? <>
      <header>
        <button onClick={() => select(null)}><ArrowLeft size={16} />{t.back}</button>
        <strong>{active.title}</strong>
      </header>
      <GameFrame game={active} />
    </> : <>
      <h2>{t.name}</h2>
      <div className="mg-grid">
        {catalog.games.map(game => (
          <button key={game.id} onClick={() => select(game)} data-game={game.id}>
            <span className="mg-cover" aria-hidden>{game.cover}</span>
            <strong>{game.title}</strong>
            <small>{locale === "en" ? game.en : game.description}</small>
            <span>{game.orientation === "portrait" ? t.portrait : t.landscape}
              <b><Play size={12} />{t.play}</b>
            </span>
          </button>
        ))}
      </div>
    </>}
  </section>;
}
