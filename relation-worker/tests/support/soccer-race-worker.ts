import { parentPort, workerData } from "node:worker_threads";
import { SqliteD1 } from "../../server/sqlite-d1.ts";
import worker from "../../src/index.ts";

const data = workerData as { filename: string; gate: SharedArrayBuffer; token: string; path: string; method: string; body?: unknown };
const db = new SqliteD1(data.filename);
const gate = new Int32Array(data.gate);
Atomics.add(gate, 1, 1);
Atomics.notify(gate, 1);
Atomics.wait(gate, 0, 0);
try {
  const response = await worker.fetch(new Request(`http://relation.local${data.path}`, {
    method: data.method,
    headers: { authorization: `Bearer ${data.token}`, "content-type": "application/json" },
    ...(data.body === undefined ? {} : { body: JSON.stringify(data.body) }),
  }), { DB: db, DISABLE_RATE_LIMIT: "1" });
  parentPort!.postMessage({ status: response.status, body: await response.json() });
} catch (error) {
  parentPort!.postMessage({ error: String(error) });
} finally { db.close(); }
