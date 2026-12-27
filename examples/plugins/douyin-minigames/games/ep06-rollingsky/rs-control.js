const clamp = x => Math.max(0, Math.min(4, x));
export function controls(host) {
  let epoch=0, zero=null, raw=0, filtered=0, last=0, timer=null;
  const c={mode:0, gain:1, ready:false, message:'左右滑动控制方向'};
  function sample(e){
    if(typeof e.gamma!=='number'||!Number.isFinite(e.gamma)) return;
    raw=e.gamma;
    if(zero===null){zero=raw;c.message='已连接 · 保持舒适姿势校准';}
    last=Date.now(); c.ready=true;
  }
  function reset(msg){
    epoch++;
    clearTimeout(timer);
    if(host.removeEventListener) host.removeEventListener('deviceorientation',sample);
    zero=null; filtered=0; c.ready=false; c.mode=0; c.message=msg;
  }
  const fallback=()=>reset('感应不可用 · 已切回滑动');
  c.choose=async mode=>{
    reset('左右滑动控制方向');
    if(!mode)return;
    const id=epoch;
    try{
      const D=host.DeviceOrientationEvent;
      if(!D||!host.addEventListener)return fallback();
      c.message='等待感应 · 可先滑动';
      timer=setTimeout(()=>{if(id===epoch&&!c.ready)fallback()},3500);
      if(typeof D.requestPermission==='function'){
        const permission=await D.requestPermission();
        if(id!==epoch)return;
        if(permission!=='granted')return fallback();
      }
      c.mode=mode;
      host.addEventListener('deviceorientation',sample);
    }catch(err){if(id===epoch)fallback();}
  };
  c.calibrate=()=>{
    if(!c.ready)return;
    zero=raw;filtered=0;c.message='已校准 · 当前姿势为水平';
  };
  c.slide=(run,dx)=>{
    if(c.mode!==1||!c.ready)run.targetLane=clamp(run.targetLane+dx*c.gain/89);
  };
  c.tick=(run,dt,dragging)=>{
    if(!c.ready)return;
    if(Date.now()-last>1200)return fallback();
    filtered+=(raw-zero-filtered)*(1-Math.exp(-dt*21));
    if(!run||dragging&&c.mode===2)return;
    const d=Math.max(0,Math.abs(filtered)-1.6);
    const speed=Math.sign(filtered)*Math.min(11,d*d/(d+2)*.59)*c.gain;
    run.targetLane=clamp(run.targetLane+speed*dt);
  };
  return c;
}
