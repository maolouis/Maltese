/**
 * T-31 M0 spike runner：本地静态服务器 + 无头 Edge/Chrome + 结果回传。
 *
 * 用法：
 *   node spike/run-spike.mjs --browser edge
 *   node spike/run-spike.mjs --browser chrome --out spike/results/chrome-2026-12-04.json
 *   node spike/run-spike.mjs --browser both --timeout 120000
 *
 * 说明：不依赖 puppeteer/CDP；页面跑完后 POST /__results 回传 JSON。
 * 浏览器崩溃/超时会打印 stderr 尾部，并写失败诊断文件，绝不伪造结果。
 */
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const spikeDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(spikeDir, "..");
const targetDir =
  process.env.MALTESE_T31_TARGET ?? "F:\\temp\\maltese-t31-m0-target";

const BROWSERS = {
  edge: {
    name: "edge",
    env: "MALTESE_EDGE_PATH",
    paths: [
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    ],
  },
  chrome: {
    name: "chrome",
    env: "MALTESE_CHROME_PATH",
    paths: [
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    ],
  },
};

function parseArgs(argv) {
  const options = {
    browser: "both",
    out: null,
    timeoutMs: 120_000,
    keepProfile: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--browser") {
      options.browser = argv[index + 1] ?? "both";
      index += 1;
    } else if (arg === "--out") {
      options.out = argv[index + 1] ?? null;
      index += 1;
    } else if (arg === "--timeout") {
      options.timeoutMs = Number(argv[index + 1] ?? options.timeoutMs);
      index += 1;
    } else if (arg === "--keep-profile") {
      options.keepProfile = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "用法: node spike/run-spike.mjs --browser <edge|chrome|both> [--out <file>] [--timeout ms]",
      );
      process.exit(0);
    }
  }
  return options;
}

function resolveBrowser(name) {
  const definition = BROWSERS[name];
  if (!definition) return null;
  const override = process.env[definition.env];
  if (override && existsSync(override)) return override;
  for (const candidate of definition.paths) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function timestampForFile(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}-${pad(
    date.getHours(),
  )}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function readRequestBody(request, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("请求体过大"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

async function startServer() {
  let resolveResult;
  let rejectResult;
  const resultPromise = new Promise((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  const state = { pageErrors: [] };

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (process.env.MALTESE_SPIKE_TRACE === "1") {
      console.log(`[http] ${request.method} ${url.pathname}`);
    }
    try {
      if (request.method === "POST" && url.pathname === "/__results") {
        const body = await readRequestBody(request);
        response.writeHead(204, { "cache-control": "no-store" });
        response.end();
        resolveResult(JSON.parse(body));
        return;
      }
      if (request.method === "GET" && url.pathname === "/__results" && url.searchParams.has("data")) {
        response.writeHead(204, { "cache-control": "no-store" });
        response.end();
        resolveResult(JSON.parse(url.searchParams.get("data")));
        return;
      }
      if (request.method === "POST" && url.pathname === "/__error") {
        const body = await readRequestBody(request);
        state.pageErrors.push(body);
        console.error("[page-error]", body);
        response.writeHead(204);
        response.end();
        return;
      }

      const files = {
        "/": ["index.html", "text/html; charset=utf-8"],
        "/index.html": ["index.html", "text/html; charset=utf-8"],
        "/spike.js": ["spike.js", "text/javascript; charset=utf-8"],
        "/policy.js": ["policy.js", "text/javascript; charset=utf-8"],
      };
      const entry = files[url.pathname];
      if (!entry) {
        response.writeHead(404);
        response.end("not found");
        return;
      }
      const content = await readFile(path.join(spikeDir, entry[0]));
      response.writeHead(200, {
        "content-type": entry[1],
        "cache-control": "no-store",
      });
      response.end(content);
    } catch (error) {
      response.writeHead(500);
      response.end(String(error));
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    server,
    port,
    state,
    resultPromise,
    rejectResult,
  };
}

function killTree(child) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
    });
    killer.on("error", () => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    });
  } else {
    try {
      child.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }
}

async function runBrowser(name, options) {
  const exe = resolveBrowser(name);
  if (!exe) {
    return {
      browser: name,
      ok: false,
      error: `未找到 ${name} 可执行文件（可用 ${BROWSERS[name]?.env ?? "环境变量"} 覆盖）`,
    };
  }

  const label = `${name}-${timestampForFile()}`;
  const profileDir = path.join(targetDir, `spike-profile-${label}`);
  await mkdir(profileDir, { recursive: true });
  await mkdir(targetDir, { recursive: true });

  let lastError = null;
  let result = null;
  let usedVariant = null;
  let usedPort = null;

  for (const variant of ["--headless=new", "--headless"]) {
    const { server, port, resultPromise, state } = await startServer();
    const pageUrl = `http://127.0.0.1:${port}/index.html`;
    const logPath = path.join(targetDir, `spike-${label}-${variant.replace(/=/g, "")}.stderr.log`);
    const child = spawn(
      exe,
      [
        variant,
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-features=WebRtcHideLocalIpsWithMdns",
        "--remote-allow-origins=*",
        `--user-data-dir=${profileDir}`,
        "--window-size=900,700",
        pageUrl,
      ],
      { stdio: ["ignore", "ignore", "pipe"], windowsHide: true },
    );

    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 200_000) stderr = stderr.slice(-200_000);
    });
    const exitPromise = new Promise((resolve) => {
      child.on("exit", (code, signal) => resolve({ kind: "exit", code, signal }));
      child.on("error", (error) => resolve({ kind: "spawn-error", error }));
    });

    const timer = new Promise((resolve) =>
      setTimeout(() => resolve({ kind: "timeout" }), options.timeoutMs),
    );

    const outcome = await Promise.race([
      resultPromise.then((value) => ({ kind: "result", value })),
      exitPromise,
      timer,
    ]);

    if (outcome.kind === "result") {
      result = outcome.value;
      usedVariant = variant;
      usedPort = port;
      killTree(child);
      await new Promise((resolve) => server.close(resolve));
      await writeFile(logPath, stderr, "utf8").catch(() => {});
      break;
    }

    lastError = {
      variant,
      outcome,
      stderrTail: stderr.split(/\r?\n/).slice(-25).join("\n"),
      pageErrors: [...state.pageErrors],
    };
    killTree(child);
    await new Promise((resolve) => server.close(resolve));
    await writeFile(logPath, stderr, "utf8").catch(() => {});
    console.error(
      `[${name}] ${variant} 未拿到结果（${outcome.kind}${outcome.code !== undefined ? ` code=${outcome.code}` : ""}）`,
    );
  }

  if (!options.keepProfile) {
    await rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }

  if (!result) {
    await mkdir(path.join(spikeDir, "results"), { recursive: true });
    const failurePath = path.join(spikeDir, "results", `${name}-failure.json`);
    await writeFile(failurePath, JSON.stringify(lastError, null, 2) + "\n", "utf8");
    return {
      browser: name,
      ok: false,
      error: `无法从页面拿到结果，诊断写入 ${failurePath}`,
      diagnostics: lastError,
    };
  }

  const enriched = {
    ...result,
    runner: {
      browser: name,
      executable: exe,
      headlessVariant: usedVariant,
      port: usedPort,
      wallClock: new Date().toISOString(),
      host: "local-windows",
      repoRoot,
      script: "relation-worker/spike/run-spike.mjs",
    },
  };

  const outPath =
    options.out ?? path.join(spikeDir, "results", `${label}.json`);
  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(outPath, JSON.stringify(enriched, null, 2) + "\n", "utf8");

  return {
    browser: name,
    ok: enriched.summary?.failed === 0,
    summary: enriched.summary,
    outPath,
    durationMs: enriched.durationMs,
    checks: enriched.checks,
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const names =
    options.browser === "both" ? ["edge", "chrome"] : [options.browser];
  const results = [];

  for (const name of names) {
    if (!BROWSERS[name]) {
      results.push({ browser: name, ok: false, error: `未知浏览器 ${name}` });
      continue;
    }
    console.log(`\n=== 运行 ${name} spike ===`);
    const result = await runBrowser(name, options);
    results.push(result);
    if (result.ok) {
      console.log(
        `[${name}] PASS ${result.summary.passed}/${result.summary.total}，${result.durationMs}ms → ${result.outPath}`,
      );
      for (const check of result.checks) {
        console.log(
          `  - ${check.ok ? "OK  " : "FAIL"} ${check.id}${
            check.gatherMs !== undefined ? ` gather=${check.gatherMs}ms` : ""
          }${check.detail?.relayAtMs !== undefined ? ` relayAt=${check.detail.relayAtMs}ms` : ""}`,
        );
      }
    } else {
      console.error(
        `[${name}] FAIL ${result.error ?? JSON.stringify(result.summary ?? {})}`,
      );
    }
  }

  const failed = results.filter((result) => !result.ok);
  console.log(
    `\n汇总：${results.length - failed.length}/${results.length} 浏览器通过` +
      (failed.length ? `，失败：${failed.map((item) => item.browser).join(", ")}` : ""),
  );
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
