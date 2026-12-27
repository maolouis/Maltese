import { Group, Mesh, PlaneGeometry, CircleGeometry, MeshBasicMaterial, TextureLoader, SRGBColorSpace } from 'three';
import { G, add, basic, getStarTexture, lam } from './dog-parts.js';
import { getSkin } from './skins.js';

const BLACK = 0x2a2433;
const PINK = 0xff7f9e;

// 玩具水枪 / 毛球发射器（沿 +Z 朝前）
export function makeGun(skin) {
  const g = new Group();
  const body = lam('gun', skin.gunColor);
  const acc = basic('gunAcc', skin.gunAccent);
  const dark = lam('grip', 0x3b4259);
  const white = lam('gunWhite', 0xffffff);
  if (skin.gunKind === 'sniper') {
    add(g, G.barrelLong, body, 0, 0.02, 0.42, Math.PI / 2);
    add(g, G.nozzle, acc, 0, 0.02, 0.88, Math.PI / 2);
    add(g, G.tank, acc, 0, 0.13, 0.12, 0, 0, 0, 0.7, 0.55, 1.5);
  } else {
    add(g, G.barrel, body, 0, 0.02, 0.34, Math.PI / 2);
    add(g, G.tank, white, 0, 0.12, 0.16, 0, 0, 0, 0.95, 0.85, 1.35);
    add(g, G.tank, acc, 0, 0.12, 0.28, 0, 0, 0, 0.55, 0.6, 0.7);
    add(g, G.nozzle, skin.gunKind === 'ball' ? acc : body, 0, 0.02, 0.64, Math.PI / 2);
    if (skin.gunKind === 'ball') add(g, G.ball, acc, 0, 0.02, 0.71);
    else add(g, G.tank, basic('bubble', 0xb8f1ff, 0.9), 0, 0.02, 0.66, 0, 0, 0, 0.42, 0.42, 0.42);
  }
  add(g, G.grip, dark, 0, -0.13, 0.08, 0.28);
  return g;
}


const maps = {};
const body = new PlaneGeometry(1.65,1.65);
const disc = new CircleGeometry(1,32);
const loader = new TextureLoader();
export function createDog(skinId, team) {
  const skin=getSkin(skinId), white=(team||skin.faction)==='T';
  const name=white?'snow':'honey';
  if(!maps[name]){
    maps[name]=white?[
    loader.load('./snow0.png'),
    loader.load('./snow1.png'),
    loader.load('./snow2.png'),
    loader.load('./snow3.png'),
    loader.load('./snow4.png'),
    loader.load('./snow5.png'),
    loader.load('./snow6.png')
    ]:[
    loader.load('./honey0.png'),
    loader.load('./honey1.png'),
    loader.load('./honey2.png'),
    loader.load('./honey3.png'),
    loader.load('./honey4.png'),
    loader.load('./honey5.png'),
    loader.load('./honey6.png')
    ];
    for(const tex of maps[name])tex.colorSpace=SRGBColorSpace;
  }
  const root=new Group(), pivot=new Group();
  root.add(pivot);
  const mat=new MeshBasicMaterial({map:maps[name][0],transparent:true,alphaTest:.22});
  const photo=new Mesh(body,mat);
  photo.position.y=.821;
  pivot.add(photo);
  const shadow=new Group();
  root.add(shadow);
  for(let i=0;i<4;i++){
    const m=new Mesh(disc,new MeshBasicMaterial({transparent:true,opacity:.09,color:0x542e35,depthWrite:false}));
    m.rotation.x=-Math.PI/2;
    m.position.y=.009+i*.001;
    m.scale.set(.64-i*.08,.32-i*.04,1);
    shadow.add(m);
  }
  const gun=makeGun(skin);
  gun.scale.setScalar(.57);
  function orient(yaw,eye){
    const az=Math.atan2(eye.x-root.position.x,eye.z-root.position.z);
    root.rotation.y=az;
    const rel=yaw-az, side=Math.sin(rel), front=Math.cos(rel);
    const deg=Math.acos(Math.max(-1,Math.min(1,front)))*180/Math.PI;
    const index=deg<12.5?0:deg<32.5?1:deg<52.5?2:deg<77.5?3:deg<112.5?4:deg<157.5?5:6;
    mat.map=maps[name][index];
    photo.scale.x=side<0?-1:1;
    gun.rotation.y=rel;
    gun.position.x=-.60*front+.32*side;
    gun.position.z=.60*side+.32*front;
    badge.visible=front>.65;
  }
  pivot.add(gun);
  const badge=new Mesh(disc,new MeshBasicMaterial({color:white?0xff434e:0x1870ff}));
  badge.scale.setScalar(.085);
  badge.position.set(white?-.27:.27,.48,.027);
  pivot.add(badge);
  if(skin.unlockKey){
    const band=new Mesh(new PlaneGeometry(.83,.088),new MeshBasicMaterial({color:skin.gunColor}));
    band.position.set(0,.674,.015);
    pivot.add(band);
    const pin=new Mesh(disc,new MeshBasicMaterial({color:skin.gunAccent}));
    pin.scale.setScalar(.069);pin.position.set(0,.674,.026);pivot.add(pin);
  }
  function update(st){
    const stride=Math.sin(st.phase||0)*(st.moving||0), kick=st.kick||0;
    const size=st.dead?Math.max(.001,1-st.deadT*4):1;
    pivot.scale.set(size,size*(1+.024*Math.abs(stride)+.011*Math.sin(3*st.time)-.028*kick),size);
    pivot.rotation.z=.019*stride+.02*kick;
    pivot.position.y=(st.celebrate||0)*.09*Math.abs(Math.sin(st.time*9));
    mat.color.set(st.hitFlash>.12?0xff887e:0xffffff);
    gun.children[0].material=lam('stageBarrel',[skin.gunColor,skin.gunColor,0xff7791,0x76edce,0xffba24,0xffba24][st.level||1]);
    gun.scale.z=.45+(st.level||1)*.045;
    gun.position.set(white?.34:-.34,.48+kick*.05,.135);
    gun.rotation.x=-kick*.32;
    shadow.position.y=-(st.air||0);
    shadow.scale.setScalar(size/(1+(st.air||0)*.4));
  }
  update({time:0});
  return {root,update,orient,dispose(){mat.dispose();badge.material.dispose();for(const m of shadow.children)m.material.dispose();}};
}
