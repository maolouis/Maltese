import { useEffect, useRef, useState } from "react";
import "./ThreeDPetPreview.css";

export type ThreeDPetCharacter = "xiaobai" | "xiaojimao";
export type ThreeDPetAction = `A0${0|1|2|3|4|5|6|7|8}`;

const ACTIONS: ThreeDPetAction[] = ["A00","A01","A02","A03","A04","A05","A06","A07","A08"];
const EMOTIONS = ["happy", "calm", "sleepy", "surprised", "shy", "excited", "sad", "love"] as const;

export interface ThreeDPetPreviewProps { enabled?: boolean; onEnabledChange?: (enabled: boolean) => void; }

/** Lightweight V13 preview. It deliberately uses a canvas fallback so the 2D native window stays untouched. */
export function ThreeDPetPreview({ enabled: controlled, onEnabledChange }: ThreeDPetPreviewProps) {
  const [localEnabled, setLocalEnabled] = useState(false);
  const enabled = controlled ?? localEnabled;
  const [character, setCharacter] = useState<ThreeDPetCharacter>("xiaobai");
  const [action, setAction] = useState<ThreeDPetAction>("A00");
  const [emotion, setEmotion] = useState<(typeof EMOTIONS)[number]>("calm");
  const [rotation, setRotation] = useState(0);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragRef = useRef<{x:number; rotation:number} | null>(null);
  const setActive = (next: boolean) => { if (controlled === undefined) setLocalEnabled(next); onEnabledChange?.(next); };

  useEffect(() => {
    if (!enabled) return;
    const canvas = canvasRef.current; if (!canvas) return;
    const ctx = canvas.getContext("2d"); if (!ctx) return;
    let frame = 0; let raf = 0;
    const draw = (time: number) => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2), w = 240, h = 240;
      if (canvas.width !== w*dpr || canvas.height !== h*dpr) { canvas.width=w*dpr; canvas.height=h*dpr; canvas.style.width=`${w}px`; canvas.style.height=`${h}px`; }
      ctx.setTransform(dpr,0,0,dpr,0,0); ctx.clearRect(0,0,w,h);
      const bob = Math.sin(time/500)*3, cx=w/2 + Math.sin(rotation*Math.PI/180)*10;
      ctx.save(); ctx.translate(cx, 120+bob); ctx.rotate(rotation*Math.PI/180*0.12);
      ctx.fillStyle = character === "xiaobai" ? "#f8fafc" : "#f5d7a0"; ctx.strokeStyle="#38434a"; ctx.lineWidth=4;
      ctx.beginPath(); ctx.ellipse(0,18,65,78,0,0,Math.PI*2); ctx.fill(); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(-48,-42); ctx.lineTo(-68,-88); ctx.lineTo(-22,-62); ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(48,-42); ctx.lineTo(68,-88); ctx.lineTo(22,-62); ctx.closePath(); ctx.fill(); ctx.stroke();
      ctx.fillStyle="#38434a"; ctx.beginPath(); ctx.arc(-23,-4,5,0,Math.PI*2); ctx.arc(23,-4,5,0,Math.PI*2); ctx.fill();
      ctx.strokeStyle="#38434a"; ctx.beginPath(); ctx.arc(0,12,14,0,Math.PI); ctx.stroke();
      ctx.fillStyle="#9ad8c4"; ctx.font="12px sans-serif"; ctx.textAlign="center"; ctx.fillText(`${action} · ${emotion}`,0,105); ctx.restore();
      frame++; raf=requestAnimationFrame(draw);
    }; raf=requestAnimationFrame(draw);
    return () => { cancelAnimationFrame(raf); void frame; };
  }, [enabled, character, action, emotion, rotation]);

  return <section className="three-d-pet-preview" data-enabled={enabled} aria-label="3D pet preview">
    <header><strong>V13 3D</strong><button type="button" onClick={() => setActive(!enabled)}>{enabled ? "切回 2D" : "启用 3D"}</button></header>
    {enabled && <><canvas ref={canvasRef} onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId); dragRef.current={x:e.clientX,rotation}; }} onPointerMove={e => { if(dragRef.current) setRotation(Math.max(-35,Math.min(35,dragRef.current.rotation+(e.clientX-dragRef.current.x)*.4))); }} onPointerUp={() => {dragRef.current=null;}} onWheel={e => e.preventDefault()} />
      <div className="three-d-controls"><select value={character} onChange={e => setCharacter(e.target.value as ThreeDPetCharacter)}><option value="xiaobai">小白</option><option value="xiaojimao">小鸡毛</option></select><select value={action} onChange={e => setAction(e.target.value as ThreeDPetAction)}>{ACTIONS.map(a=><option key={a}>{a}</option>)}</select><select value={emotion} onChange={e => setEmotion(e.target.value as typeof emotion)}>{EMOTIONS.map(a=><option key={a}>{a}</option>)}</select></div></>}
  </section>;
}
export default ThreeDPetPreview;
