import test from "node:test";
import assert from "node:assert/strict";
import { describeConfig, loadConfig } from "../server/config.ts";

test("Node defaults to loopback, pairing disabled and proxy trust requires loopback", () => {
  const config=loadConfig({});
  assert.equal(config.host,"127.0.0.1");
  assert.equal(config.pairingEnabled,false);
  assert.throws(()=>loadConfig({HOST:"0.0.0.0",TRUST_PROXY:"1"}),/loopback/);
  assert.throws(()=>loadConfig({HOST:"0.0.0.0"}),/plaintext HTTP/);
  assert.throws(()=>loadConfig({PAIRING_ENABLED:"1"}),/PAIRING_HMAC_SECRET/);
  const secret="s".repeat(32);
  const enabled=loadConfig({PAIRING_ENABLED:"1",PAIRING_HMAC_SECRET:secret,TRUST_PROXY:"1"});
  assert.equal(enabled.pairingEnabled,true);
  assert.doesNotMatch(JSON.stringify(describeConfig(enabled)),new RegExp(secret));
  assert.throws(()=>loadConfig({TLS_CERT_PATH:"cert.pem"}),/certificate and key/);
  const tls=loadConfig({TLS_CERT_PATH:"cert.pem",TLS_KEY_PATH:"key.pem"});
  assert.equal(describeConfig(tls).tls_enabled,true);
});
