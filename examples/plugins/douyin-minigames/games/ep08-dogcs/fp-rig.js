// 第一人称视角：毛绒小爪 + 玩具发射器（挂在相机下，只随视角晃动）
import { Group, DataTexture, SphereGeometry, TorusGeometry } from 'three';
import { G, add, basic, lam } from './dog-parts.js';
import { getSkin } from './skins.js';
import { makeGun } from './dog-model.js';

const plush=new SphereGeometry(1,32,22);
const pos=plush.attributes.position;
for(let i=0;i<pos.count;i++){
  const x=pos.getX(i),y=pos.getY(i),z=pos.getZ(i);
  const r=1+.014*Math.sin(53*x+27*z)*Math.cos(48*y-16*z);
  pos.setXYZ(i,x*r,y*r,z*r);
}
plush.computeVertexNormals();
// 固定噪声模拟绒毛，所有爪共享同一张离线生成于内存的纹理。
const fleece=new Uint8Array(128*128*4);
for(let i=0;i<fleece.length;i+=4){
  const n=224+Math.floor(31*Math.abs(Math.sin(i*7.71)*Math.cos(i*.002)));
  fleece.set([n,n,n,255],i);
}
const nap=new DataTexture(fleece,128,128);
nap.needsUpdate=true;
const cuff=new TorusGeometry(.118,.012,8,32);
export function createFpRig(skinId,team) {
  const skin = getSkin(skinId);
  const g = new Group();
  const white=(team||skin.faction)==='T';
  const fur=lam('plush',white?0xfffafa:0xffda96);
  fur.map=nap;
  fur.emissive.setHex(white?0x989394:0x966738);
  const pads=lam('pads',0xff92a1);
  pads.emissive.setHex(0x823138);
  function paw(x,y,z,sign){
    const p=new Group();
    p.position.set(x,y,z);
    p.rotation.set(-.26,-sign*.36,sign*-.42);
    g.add(p);
    const tuft=(material,x,y,z,w,h,d)=>add(p,plush,material,x,y,z,0,0,0,w,h,d);
    tuft(fur,0,-.17,.01,.119,.245,.116);
    tuft(fur,0,0,0,.159,.141,.132);
    tuft(pads,0,-.021,.126,.071,.05,.016);
    for(let i=-1;i<=1;i++){
      const yy=.112-.029*i*i;
      tuft(fur,i*.086,yy,.025,.072,.076,.092);
      tuft(pads,i*.079,yy-.002,.114,.032,.036,.013);
    }
    if(!white)add(p,cuff,lam('ribbon',0xe42e28),0,-.158,.01,Math.PI/2,0,0);
    if(skin.unlockKey)tuft(lam('pin',skin.gunAccent),0,-.185,.13,.034,.034,.015);
  }
  // 枪身朝 -Z 前方（模型绕 Y 旋转 PI）
  const gun = makeGun(skin);
  gun.rotation.y = Math.PI;
  gun.position.set(0.06, -0.02, -0.52);
  gun.scale.setScalar(1.04);
  g.add(gun);
  const flash = add(gun, G.tank, basic('flashFp', 0xfff3a8, 0.95), 0, 0.02, .76, 0, 0, 0, 0.6, 0.6, 0.6);
  flash.visible = false;

  paw(.086,-.116,-.56,1);
  paw(-.195,-.089,-.875,-1);

  // 基础位姿：屏幕右下角
  const base = { x: 0.44, y: -0.35, z: -0.62 };
  g.position.set(base.x, base.y, base.z);

  g.userData.flash = flash;
  g.userData.gun = gun;
  g.userData.update = function (st) {
    const t = st.time;
    const kick = Math.max(0, Math.min(1, st.kick || 0));
    const moving = st.moving || 0;
    const phase = st.phase || 0;
    const bx = base.x + Math.sin(t * 1.6) * 0.012 * (1 + moving) + Math.sin(phase) * 0.035 * moving;
    const by = base.y + Math.sin(t * 2.1) * 0.01 + Math.abs(Math.sin(phase)) * 0.045 * moving - (st.airborne ? 0.06 : 0);
    g.scale.setScalar(.175);
    gun.scale.z=1.08+.12*(st.level||1);
    gun.rotation.y=Math.PI+.37;
    gun.children[0].material=lam('stageBarrel',[skin.gunColor,skin.gunColor,0xff7791,0x76edce,0xffba24,0xffba24][st.level||1]);
    const near=st.near||0;
    g.position.set(bx + kick * 0.03, by + kick * 0.035, base.z + kick * 0.16);
    g.position.multiplyScalar(.175);
    g.position.y-=near*.014;
    g.rotation.x = -near*.2+kick * 0.24 + (st.reload || 0) * 0.5;
    g.rotation.y = -(st.reload || 0) * 0.35 + Math.sin(t * 1.2) * 0.015;
    g.rotation.z = (st.reload || 0) * 0.45 + (st.turn || 0) * 0.12 + (st.pitch || 0) * 0.25;
    flash.visible = kick > 0.6;
    if (flash.visible) flash.scale.setScalar(0.5 + (1 - kick) * 0.8);
  };
  g.userData.update({ time: 0, moving: 0, phase: 0 });
  return g;
}
