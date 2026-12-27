import {Group, Mesh, SphereGeometry, CylinderGeometry, MeshBasicMaterial} from 'three';
export const modes=['团队死斗','爆破拆包','抢金骨头','枪王升阶'];
export const rules=['60 秒内先淘汰 8 只，倒下后重生','匪方携包到 A/B 点，警方靠近自动拆包','夺取中央金骨头送回己方，先得 2 分','每次淘汰升级玩具枪，个人先到 5 级'];
const distance=(a,b)=>Math.hypot(a.x-b.x,a.z-b.z);
const center={x:0,z:0};
export function createMatch(arena,archive,unlock,end,respawn){
  const toy=new Group(),bone=new Group(),bomb=new Group();
  arena.group.add(toy);toy.add(bone,bomb);
  const gold=new MeshBasicMaterial({color:0xffbd0a});
  const rod=new Mesh(new CylinderGeometry(.095,.095,.68,12),gold);
  rod.rotation.z=1.57;bone.add(rod);
  const ball=new SphereGeometry(.14,12,8);
  for(const x of [-.32,.32])for(const y of [-.09,.09]){
    const knob=new Mesh(ball,gold);knob.position.set(x,y,0);bone.add(knob);
  }
  const shell=new Mesh(new SphereGeometry(.28,16,12),new MeshBasicMaterial({color:0xff566e}));
  bomb.add(shell);
  const cap=new Mesh(new CylinderGeometry(.11,.13,.18,12),gold);
  cap.position.y=.29;bomb.add(cap);
  let all,me,timer,carrier,drop,planted,progress,site,mode,score,actor;
  const base=t=>t==='CT'?arena.siteA:arena.siteB;
  function start(id,list,p,clock,n){
    all=list;me=p;mode=id;timer=clock;planted=false;progress=0;actor=null;
    site=n%2?arena.siteA:arena.siteB;
    carrier=id===1?list.find(f=>f.team==='T'&&!f.slot):null;
    drop=center;score={CT:0,T:0};
    for(const f of all){f.level=1;f.ai.path=null;}
    toy.visible=id===1||id===2;bone.visible=id===2;bomb.visible=id===1;
    locate();
  }
  function locate(){
    const p=carrier||drop;
    toy.position.set(p.x,carrier?carrier.feetY+2.15:planted?2.18:.57,p.z);
  }
  function kill(f,a){
    if(carrier===f){drop={x:f.x,z:f.z};carrier=null;progress=0;}
    if(!a||a.team===f.team)return;
    if(mode===0)score[a.team]++;
    if(mode===3){a.level++;a.mag=30;a.reloadT=0;score[a.team]=Math.max(score[a.team],a.level-1);}
    if(score[a.team]>=(mode===3?4:8))end(a.team===me.team,'target');
  }
  function goal(f){
    if(mode===2)return carrier===f?base(f.team):carrier||drop;
    if(mode!==1)return null;
    if(planted)return drop;
    if(!carrier)return drop;
    if(f.team==='T')return f===carrier?site:carrier;
    return f.slot===1?site:carrier;
  }
  // Cached breadth-first path over traversable half-metre cells.
  function steer(f,to,blocked){
    const ai=f.ai;
    if(!ai.path||distance(ai.last,to)>.9||ai.ttl--<=0){
      ai.last={x:to.x,z:to.z};ai.ttl=26;
      const node=(x,z,prev)=>({x,z,prev});
      const q=[node(Math.round(f.x*2)/2,Math.round(f.z*2)/2,null)],seen=new Set();
      let best=q[0],cost=distance(best,to);
      for(let i=0;i<q.length&&cost>.48;i++){
        const a=q[i];
        for(const [dx,dz] of [[.5,0],[-.5,0],[0,.5],[0,-.5]]){
          const x=a.x+dx,z=a.z+dz,k=x*200+z*2;
          if(Math.abs(x)>11||Math.abs(z)>15||seen.has(k))continue;
          seen.add(k);if(blocked(x,z,.87))continue;
          const b=node(x,z,a);q.push(b);
          const d=distance(b,to);if(d<cost){cost=d;best=b;}
        }
      }
      ai.path=[];while(best.prev){ai.path.push(best);best=best.prev;}
    }
    while(ai.path.length&&distance(f,ai.path[ai.path.length-1])<.37)ai.path.pop();
    const p=ai.path[ai.path.length-1]||to,d=distance(f,p)||1;
    return [(p.x-f.x)/d,(p.z-f.z)/d];
  }
  function tick(dt){
    if(mode!==1)for(const f of all)if(!f.alive&&f.deadT>=2)respawn(f);
    const live=all.filter(f=>f.alive);
    if(mode===1||mode===2){
      if(!carrier&&!planted)carrier=live.filter(f=>mode===2||f.team==='T').sort((a,b)=>distance(a,drop)-distance(b,drop)).find(f=>distance(f,drop)<1.14);
      if(mode===2&&carrier&&distance(carrier,base(carrier.team))<1.72){
        const t=carrier.team;
        if(carrier===me)unlock(archive.updateMax({bones:archive.state.bones+1}));
        carrier=null;drop=center;
        if(++score[t]>=2)return end(me.team===t,'capture');
      }
      if(mode===1){
        const ct=live.filter(f=>f.team==='CT'),ts=live.filter(f=>f.team==='T');
        if(!ct.length||(!planted&&!ts.length))return end(me.team===(ct.length?'CT':'T'),'wipe');
        const at=planted?ct.find(f=>distance(f,drop)<1.65):carrier&&[arena.siteA,arena.siteB].some(s=>distance(s,carrier)<1.72)?carrier:null;
        if(actor!==at)progress=0;
        actor=at;progress=at?progress+dt:0;
        if(progress>=(planted?2.5:1.6)){
          if(planted){
            if(at===me)unlock(archive.updateMax({defuses:archive.state.defuses+1}));
            return end(me.team==='CT','defuse');
          }
          drop=distance(at,arena.siteA)<1.72?arena.siteA:arena.siteB;
          carrier=null;planted=true;timer.timeLeft=18;progress=0;
        }
      }
      locate();toy.rotation.y+=dt*2.2;
    }
    if(timer.timeLeft<=0){
      timer.timeLeft=0;
      if(mode===1)return end(me.team===(planted?'T':'CT'),planted?'boom':'guard');
      end(score[me.team]>score[me.team==='T'?'CT':'T'],score.CT===score.T?'timeout':'points');
    }
  }
  function status(){
    const s=score.CT+' : '+score.T;
    if(mode===0)return '死斗  '+s+'  / 8';
    if(mode===3)return ['','水枪','连射','脉冲','金炮','枪王'][me.level]+' Lv.'+me.level+'  '+s;
    if(progress)return (planted?'拆包 ':'安放 ')+Math.floor(progress*100/(planted?2.5:1.6))+'%';
    let to=goal(me),msg=mode===2?'金骨 '+s:planted?'已安放':carrier?'护包':'拾包';
    if(mode===1&&carrier===me)to=distance(me,arena.siteA)<distance(me,arena.siteB)?arena.siteA:arena.siteB;
    if(mode===2&&carrier===me)msg='送回基地 '+s;
    if(mode===1&&carrier===me)msg='去 '+(to===arena.siteA?'A':'B')+' 点';
    if(mode===1&&planted&&me.team==='T')msg='守包';
    if(mode===1&&me.team==='CT')msg=planted?'靠近拆包':'拦截';
    const a=Math.atan2(to.x-me.x,to.z-me.z)-me.yaw;
    return msg+' '+['↑','左前','←','左后','↓','右后','→','右前'][(Math.round(a*4/Math.PI)+8)%8]+' '+Math.ceil(distance(me,to))+'m';
  }
  return {start,tick,status,kill,goal,steer};
}
