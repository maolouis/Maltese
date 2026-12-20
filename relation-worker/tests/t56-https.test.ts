import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { get } from "node:https";
import { startTestServer } from "./support/server-harness.ts";

test("Node listener accepts verified local HTTPS with configured certificate", async () => {
 const dir=mkdtempSync(path.join(tmpdir(),"t56-tls-"));
 try {
  const cert=path.join(dir,"cert.pem"),key=path.join(dir,"key.pem");
  const config=path.join(dir,"openssl.cnf");
  writeFileSync(config,"[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=IP:127.0.0.1\n");
  const result=spawnSync("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-keyout",key,"-out",cert,"-days","1","-config",config],{encoding:"utf8"});
  assert.equal(result.status,0,result.stderr);
  const server=await startTestServer({env:{TLS_CERT_PATH:cert,TLS_KEY_PATH:key}});
  try {
   const status=await new Promise<number|undefined>((resolve,reject)=>{
    get({host:"127.0.0.1",port:server.port,path:"/health",ca:readFileSync(cert)},response=>{response.resume();response.on("end",()=>resolve(response.statusCode));}).on("error",reject);
   });
   assert.equal(status,200);
  } finally {await server.close();}
 } finally {rmSync(dir,{recursive:true,force:true});}
});
