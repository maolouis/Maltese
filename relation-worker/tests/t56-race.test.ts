import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { SqliteD1 } from "../server/sqlite-d1.ts";

test("independent SQLite connections racing 100 active relations allow one winner", async () => {
 const dir=mkdtempSync(path.join(tmpdir(),"t56-race-"));
 const filename=path.join(dir,"race.sqlite");
 const db=new SqliteD1(filename);
 try {
  db.migrate(fileURLToPath(new URL("../migrations/",import.meta.url)));
  const add=db.db.prepare("INSERT INTO accounts(account_id,display_name,invite_code_hash,created_at) VALUES (?,?,?,1)");
  add.run("a","a","a");
  for(let i=0;i<100;i++){const id=`b${String(i).padStart(3,"0")}`;add.run(id,id,id);}
  const start=new SharedArrayBuffer(4);
  const code=`const {parentPort,workerData}=require('node:worker_threads');const {DatabaseSync}=require('node:sqlite');
  const db=new DatabaseSync(workerData.filename);db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=10000');
  const gate=new Int32Array(workerData.start);Atomics.wait(gate,0,0);let won=0, unexpected=[];
  for(let i=workerData.offset;i<100;i+=8){const peer='b'+String(i).padStart(3,'0');try{db.prepare("INSERT INTO relations VALUES (?, 'a', ?, 'a', 'active', 1, 1)").run('r'+i,peer);won++;}catch(e){if(!String(e).includes('active_partner_conflict'))unexpected.push(String(e));}}
  db.close();parentPort.postMessage({won,unexpected});`;
  const workers=Array.from({length:8},(_,offset)=>new Worker(code,{eval:true,workerData:{filename,start,offset}}));
  const outcomes=workers.map(worker=>new Promise<{won:number;unexpected:string[]}>((resolve,reject)=>{worker.once("message",resolve);worker.once("error",reject);}));
  Atomics.store(new Int32Array(start),0,1); Atomics.notify(new Int32Array(start),0,8);
  const result=await Promise.all(outcomes);
  assert.deepEqual(result.flatMap(x=>x.unexpected),[]);
  assert.equal(result.reduce((sum,x)=>sum+x.won,0),1);
  assert.equal(db.scalar("SELECT count(*) FROM relations WHERE status='active'"),1);
 } finally {db.close();rmSync(dir,{recursive:true,force:true});}
});
