import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { SqliteD1 } from "../server/sqlite-d1.ts";
import worker from "../src/index.ts";

test("independent registration, login and one-time recovery rotate credentials and revoke devices",async()=>{
 const db=new SqliteD1(":memory:");
 try {
  db.migrate(fileURLToPath(new URL("../migrations/",import.meta.url)));
  const env={DB:db,ACCOUNT_V2_ENABLED:"1",ACCOUNT_V2_REGISTER_ENABLED:"1",DISABLE_RATE_LIMIT:"1",MAX_ACCOUNTS:"2"};
  const send=(action:string,body:unknown)=>worker.fetch(new Request(`http://local/v2/auth/${action}`,{method:"POST",body:JSON.stringify(body)}),env);
  const response=await send("register",{display_name:"alice",device_name:"laptop",password:"correct horse battery"});
  assert.equal(response.status,200);
  const account=await response.json() as {account_id:string;recovery_code:string;device_token:string};
  assert.equal(db.scalar("SELECT count(*) FROM relations"),0);
  assert.notEqual(db.scalar("SELECT recovery_hash FROM account_credentials"),account.recovery_code);
  assert.equal((await send("login",{account_id:account.account_id,device_name:"phone",password:"wrong password!"})).status,401);
  const login=await send("login",{account_id:account.account_id,device_name:"phone",password:"correct horse battery"});
  assert.equal(login.status,200);
  const recovered=await send("recover",{account_id:account.account_id,device_name:"new",password:"a new secure password",recovery_code:account.recovery_code});
  assert.equal(recovered.status,200);
  assert.equal(db.scalar("SELECT count(*) FROM devices WHERE revoked_at IS NULL"),1);
  assert.equal((await send("recover",{account_id:account.account_id,device_name:"new",password:"a new secure password",recovery_code:account.recovery_code})).status,401);
  assert.equal((await send("login",{account_id:account.account_id,device_name:"new",password:"correct horse battery"})).status,401);
  assert.equal((await send("login",{account_id:account.account_id,device_name:"new",password:"a new secure password"})).status,200);
  assert.equal((await send("register",{display_name:"bob",device_name:"laptop",password:"correct horse battery"})).status,200);
  assert.equal((await send("register",{display_name:"carol",device_name:"laptop",password:"correct horse battery"})).status,409);
  assert.equal(db.scalar("SELECT count(*) FROM accounts"),2);
 } finally {db.close();}
});
