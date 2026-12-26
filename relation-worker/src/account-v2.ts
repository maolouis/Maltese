import { authenticate, detectPlatform, randomHex, sanitizeAppVersion, sha256Hex } from "./auth.ts";
import { UUID_PATTERN } from "./contracts.ts";
import { changedRows, nowSeconds, type D1DatabaseLike } from "./db.ts";
import { consumeRateLimit, rateLimited, requestIp } from "./durable-rate-limit.ts";
import { errorResponse, json, readJsonBody, type RouteContext } from "./http.ts";

const ITERATIONS = 210_000;
const encoder = new TextEncoder();
async function passwordHash(password: string, saltHex: string): Promise<string> {
  const salt = Uint8Array.from(saltHex.match(/../g) ?? [], (v) => parseInt(v, 16));
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name:"PBKDF2", hash:"SHA-256", salt, iterations:ITERATIONS }, key, 256);
  return Array.from(new Uint8Array(bits), b=>b.toString(16).padStart(2,"0")).join("");
}
function equal(a:string,b:string):boolean {
  if(a.length!==b.length) return false;
  let diff=0; for(let i=0;i<a.length;i++) diff|=a.charCodeAt(i)^b.charCodeAt(i); return diff===0;
}
function validPassword(value:unknown):value is string { return typeof value === "string" && value.length >= 12 && encoder.encode(value).length <= 256; }
function validName(value:unknown,max:number):value is string {return typeof value === "string" && value.trim().length>=1 && value.trim().length<=max && !/[\u0000-\u001f\u007f]/.test(value);}

/**
 * 旧账号接入 v2 凭证：旧库账号只有设备令牌、没有密码，无法在新设备登录或找回。
 * 用当前设备令牌认证后设置密码，服务端返回一次性恢复码（只存哈希）。
 * 已有凭证的账号必须同时提供 current_password，避免设备令牌泄漏即被改密。
 */
async function attachLegacyAccount(ctx:RouteContext,db:D1DatabaseLike):Promise<Response> {
  const auth=await authenticate(ctx.request,ctx.env);
  if(!auth.ok) return auth.response;
  if(ctx.env.DISABLE_RATE_LIMIT !== "1") {
    const rate=await consumeRateLimit(db,`account:attach:${auth.account_id}`,5,600);
    if(!rate.ok) return rateLimited(rate.retryAfter);
  }
  const parsed=await readJsonBody(ctx.request);
  if(!parsed.ok) return parsed.response;
  const body=parsed.value;
  if(!body||typeof body!=="object"||Array.isArray(body)) return errorResponse(400,"invalid_body","Invalid account request.");
  const input=body as Record<string,unknown>;
  const allowedKeys=["password","current_password"];
  if(Object.keys(input).some(k=>!allowedKeys.includes(k))||!validPassword(input.password)) return errorResponse(400,"invalid_body","Invalid account request.");
  if(input.current_password!==undefined&&typeof input.current_password!=="string") return errorResponse(400,"invalid_body","Invalid account request.");
  const existing=await db.prepare("SELECT password_salt,password_hash FROM account_credentials WHERE account_id=?").bind(auth.account_id).first<{password_salt:string;password_hash:string}>();
  if(existing) {
    const current=typeof input.current_password==="string"?await passwordHash(input.current_password,existing.password_salt):"";
    if(!equal(current,existing.password_hash)) return errorResponse(401,"unauthorized","Current password is required to change credentials.");
  }
  const salt=randomHex(16),hash=await passwordHash(input.password,salt),recoveryCode=randomHex(),recoveryHash=await sha256Hex(recoveryCode);
  const now=nowSeconds();
  const result=existing
    ? await db.prepare("UPDATE account_credentials SET password_salt=?,password_hash=?,recovery_hash=?,updated_at=? WHERE account_id=? AND password_hash=?")
        .bind(salt,hash,recoveryHash,now,auth.account_id,existing.password_hash).run()
    : await db.prepare("INSERT OR IGNORE INTO account_credentials(account_id,password_salt,password_hash,recovery_hash,updated_at) VALUES (?,?,?,?,?)")
        .bind(auth.account_id,salt,hash,recoveryHash,now).run();
  if(changedRows(result)!==1) return errorResponse(409,"credentials_conflict","Credentials were changed by another request.");
  return json({account_id:auth.account_id,recovery_code:recoveryCode});
}

export async function accountRoute(ctx:RouteContext):Promise<Response> {
  if(ctx.env.ACCOUNT_V2_ENABLED !== "1") return errorResponse(503,"accounts_disabled","Account registration and recovery are disabled.");
  const db=ctx.env.DB;
  if(!db) return errorResponse(503,"database_unavailable","Database unavailable.");
  const action=ctx.params.action;
  if(action==="attach") return attachLegacyAccount(ctx,db);
  // T-70：开放密码注册与登录/恢复拆分。默认（未设置或非 "1"）拒绝公网免邀请抢注；
  // 内测预置账号由管理员受控脚本开户，客户端仅开放 /v2/auth/login。
  if(action==="register" && ctx.env.ACCOUNT_V2_REGISTER_ENABLED !== "1") return errorResponse(403,"registration_disabled","Public registration is disabled.");
  if(ctx.env.DISABLE_RATE_LIMIT !== "1") {
    const global=await consumeRateLimit(db,`account:${action}:global`,1000,600);
    if(!global.ok) return rateLimited(global.retryAfter);
    const ip=await consumeRateLimit(db,`account:${action}:ip:${await sha256Hex(requestIp(ctx.request))}`,10,600);
    if(!ip.ok) return rateLimited(ip.retryAfter);
  }
  const parsed=await readJsonBody(ctx.request); if(!parsed.ok) return parsed.response;
  if(!parsed.value || typeof parsed.value!=="object" || Array.isArray(parsed.value)) return errorResponse(400,"invalid_body","Invalid account request.");
  const body=parsed.value as Record<string,unknown>;
  const allowed=action==="register"?["display_name","device_name","password"]:action==="login"?["account_id","device_name","password"]:["account_id","device_name","password","recovery_code"];
  if(Object.keys(body).some(k=>!allowed.includes(k)) || !validName(body.device_name,32) || !validPassword(body.password) || (action==="register" ? !validName(body.display_name,24) : typeof body.account_id!=="string" || !UUID_PATTERN.test(body.account_id)) || (action==="recover" && (typeof body.recovery_code!=="string" || !/^[a-f0-9]{64}$/.test(body.recovery_code)))) return errorResponse(400,"invalid_body","Invalid account request.");
  const accountId=action==="register"?crypto.randomUUID():body.account_id as string;
  if(ctx.env.DISABLE_RATE_LIMIT !== "1" && action!=="register") {
    const rate=await consumeRateLimit(db,`account:${action}:id:${accountId}`,10,600);
    if(!rate.ok) return rateLimited(rate.retryAfter);
  }
  const deviceId=crypto.randomUUID(), deviceToken=randomHex(), refreshToken=randomHex(), recoveryCode=randomHex();
  const now=nowSeconds();
  const deviceHash=await sha256Hex(deviceToken), refreshHash=await sha256Hex(refreshToken);
  const deviceName=(body.device_name as string).trim();
  const platform=detectPlatform(ctx.request),version=sanitizeAppVersion(ctx.request);
  const salt=randomHex(16), hash=await passwordHash(body.password as string,salt), recoveryHash=await sha256Hex(recoveryCode);
  const deviceSql="INSERT INTO devices(device_id,account_id,device_name,platform,app_version,device_token_hash,refresh_token_hash,token_issued_at,revoked_at,created_at,last_seen_at) SELECT ?,?,?,?,?,?,?,?,NULL,?,? WHERE EXISTS (SELECT 1 FROM accounts a JOIN account_credentials c ON c.account_id=a.account_id WHERE a.account_id=? AND a.status='active' AND c.password_hash=? AND c.recovery_hash=?)";
  if(action==="register") {
    const raw=ctx.env.MAX_ACCOUNTS ?? "0";
    if(!/^\d+$/.test(raw)||Number(raw)>1_000_000) return errorResponse(503,"invalid_configuration","Invalid account limit.");
    try {
      await db.batch([
        db.prepare("INSERT INTO accounts(account_id,display_name,invite_code_hash,status,created_at) SELECT ?,?,?, 'active',? WHERE ?=0 OR (SELECT COUNT(*) FROM accounts) < ?").bind(accountId,(body.display_name as string).trim(),await sha256Hex(randomHex()),now,Number(raw),Number(raw)),
        db.prepare("INSERT INTO account_credentials(account_id,password_salt,password_hash,recovery_hash,updated_at) VALUES (?,?,?,?,?)").bind(accountId,salt,hash,recoveryHash,now),
        db.prepare(deviceSql).bind(deviceId,accountId,deviceName,platform,version,deviceHash,refreshHash,now,now,now,accountId,hash,recoveryHash),
      ]);
    } catch {return errorResponse(409,"registration_unavailable","Registration unavailable or account limit reached.");}
    return json({account_id:accountId,device_id:deviceId,device_token:deviceToken,refresh_token:refreshToken,recovery_code:recoveryCode});
  }
  const row=await db.prepare("SELECT c.password_salt,c.password_hash,c.recovery_hash FROM account_credentials c JOIN accounts a ON a.account_id=c.account_id WHERE c.account_id=? AND a.status='active'").bind(accountId).first<{password_salt:string;password_hash:string;recovery_hash:string}>();
  if(!row) return errorResponse(401,"unauthorized","Invalid account credentials.");
  if(action==="login") {
    const candidate=await passwordHash(body.password as string,row.password_salt);
    if(!equal(candidate,row.password_hash)) return errorResponse(401,"unauthorized","Invalid account credentials.");
    const inserted=await db.prepare(deviceSql).bind(deviceId,accountId,deviceName,platform,version,deviceHash,refreshHash,now,now,now,accountId,row.password_hash,row.recovery_hash).run();
    if(changedRows(inserted)!==1) return errorResponse(401,"unauthorized","Invalid account credentials.");
    return json({account_id:accountId,device_id:deviceId,device_token:deviceToken,refresh_token:refreshToken});
  }
  const supplied=await sha256Hex(body.recovery_code as string);
  if(!equal(supplied,row.recovery_hash)) return errorResponse(401,"unauthorized","Invalid account credentials.");
  const result=await db.batch([
    db.prepare("UPDATE account_credentials SET password_salt=?,password_hash=?,recovery_hash=?,updated_at=? WHERE account_id=? AND recovery_hash=? AND EXISTS (SELECT 1 FROM accounts WHERE account_id=? AND status='active')").bind(salt,hash,recoveryHash,now,accountId,supplied,accountId),
    db.prepare("UPDATE devices SET revoked_at=? WHERE account_id=? AND revoked_at IS NULL AND EXISTS (SELECT 1 FROM account_credentials WHERE account_id=? AND recovery_hash=?)").bind(now,accountId,accountId,recoveryHash),
    db.prepare(deviceSql).bind(deviceId,accountId,deviceName,platform,version,deviceHash,refreshHash,now,now,now,accountId,hash,recoveryHash),
  ]);
  if(changedRows(result[0])!==1||changedRows(result[2])!==1) return errorResponse(401,"unauthorized","Invalid account credentials.");
  return json({account_id:accountId,device_id:deviceId,device_token:deviceToken,refresh_token:refreshToken,recovery_code:recoveryCode});
}
