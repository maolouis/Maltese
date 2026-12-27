import { useEffect, useRef, useState } from "react";
import { useTranslation } from "./i18n";
import { preparePet } from "./v13Renderer";
import "./ThreeDPetPreview.css";

function Stage({ pose, face }: { pose: string; face: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(false);
  const t = useTranslation().v13;
  useEffect(() => {
    const node = canvas.current!;
    const controller = new AbortController();
    const { signal } = controller;
    void preparePet(node, pose, face, signal).then(draw => {
      if (!draw || signal.aborted) return;
      let yaw = 0, zoom = 1, start = 0;
      draw(yaw, zoom);
      node.addEventListener("pointerdown", e => {
        node.setPointerCapture(e.pointerId);
        start = e.clientX - yaw * 90;
      }, { signal });
      node.addEventListener("pointermove", e => {
        if (node.hasPointerCapture(e.pointerId)) {
          yaw = Math.max(-Math.PI, Math.min(Math.PI, (e.clientX - start) / 90));
          draw(yaw, zoom);
        } else {
          draw(yaw + (e.offsetX / node.clientWidth - .5) * .35, zoom);
        }
      }, { signal });
      node.addEventListener("pointerleave", () => draw(yaw, zoom), { signal });
      node.addEventListener("wheel", e => {
        e.preventDefault();
        zoom = Math.max(.65, Math.min(1.5, zoom - e.deltaY * .001));
        draw(yaw, zoom);
      }, { passive: false, signal });
    }).catch(() => {
      if (!signal.aborted) {
        controller.abort();
        setFailed(true);
      }
    });
    return () => controller.abort();
  }, [pose, face]);
  return failed ? <p role="alert">{t.error}</p> :
    <canvas width={560} height={560} ref={canvas} aria-label={t.hint} />;
}

export function ThreeDPetPreview() {
  const t = useTranslation().v13;
  const [enabled, setEnabled] = useState(false);
  const [visible, setVisible] = useState(!document.hidden);
  const [dog, setDog] = useState("xiaobai");
  const [action, setAction] = useState("A00");
  const [face, setFace] = useState("E01");
  useEffect(() => {
    const sync = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", sync);
    return () => document.removeEventListener("visibilitychange", sync);
  }, []);
  return <section className="sw-card v13">
    <button type="button" aria-expanded={enabled} onClick={() => setEnabled(!enabled)}>
      {enabled ? t.close : t.open}
    </button>
    {enabled && <>
      <div className="v13-controls">
        <select aria-label={t.role} value={dog} onChange={e => setDog(e.target.value)}>
          <option value="xiaobai">{t.white}</option><option value="xiaojimao">{t.gold}</option>
        </select>
        <select aria-label={t.pose} value={action} onChange={e => setAction(e.target.value)}>
          {t.actions.map((a,i) => <option key={a} value={`A0${i}`}>A0{i} · {a}</option>)}
        </select>
        <select aria-label={t.face} value={face} onChange={e => setFace(e.target.value)}>
          {t.faces.map((a,i) => <option key={a} value={`E0${i+1}`}>E0{i+1} · {a}</option>)}
        </select>
      </div>
      {visible && <Stage key={dog+action+face} pose={dog+"-"+action} face={dog+"-"+face} />}
      <small>{t.hint}</small>
    </>}
  </section>;
}
