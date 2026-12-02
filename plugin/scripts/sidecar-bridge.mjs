import { createServer, request as httpRequest } from "node:http";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const TASKBOARD_ROOT = resolve(SCRIPT_DIR, "../..");
const SERVER_ENTRY = join(TASKBOARD_ROOT, "packages/server/dist/index.js");

const upstreamPort = Number(process.env.PORT || 19900);
const webPortRaw = process.env.ANTIGRAVITY_SIDECAR_WEB_PORT?.trim();
const webPort = webPortRaw ? Number(webPortRaw) : null;
const uiToken = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN?.trim() || "";

let ownedChild = null;
let proxyServer = null;
let pollTimer = null;
let closing = false;
let reuseAnnounced = false;

async function isUpstreamHealthy(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return false;
    const data = await res.json();
    return data?.ok === true && data?.service === "agy-taskboard";
  } catch {
    return false;
  }
}

function spawnUpstream() {
  if (ownedChild && ownedChild.exitCode === null && !ownedChild.killed) {
    return ownedChild;
  }
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: TASKBOARD_ROOT,
    env: { ...process.env, PORT: String(upstreamPort) },
    stdio: "inherit",
  });
  ownedChild = child;
  child.once("exit", (code) => {
    if (ownedChild === child) ownedChild = null;
    if (!closing && !proxyServer) {
      process.exit(code ?? 0);
    }
  });
  return child;
}

async function ensureUpstream() {
  if (await isUpstreamHealthy(upstreamPort)) {
    if (!reuseAnnounced) {
      console.log(`AGY Taskboard reusing http://127.0.0.1:${upstreamPort}`);
      reuseAnnounced = true;
    }
    return true;
  }
  spawnUpstream();
  for (let i = 0; i < 40; i++) {
    if (closing) return false;
    if (await isUpstreamHealthy(upstreamPort)) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

function loadPreloadJs() {
  const candidates = [
    join(
      process.env.ANTIGRAVITY_APP_DATA_DIR ||
        join(homedir(), ".gemini/antigravity"),
      "lib/node_modules/sidecar_sdk/preload.js",
    ),
    join(homedir(), ".gemini/antigravity/lib/node_modules/sidecar_sdk/preload.js"),
  ];
  for (const p of candidates) {
    try {
      if (existsSync(p)) return readFileSync(p, "utf8");
    } catch {}
  }
  return "// Antigravity sidecar preload stub\n";
}

function appendTokenToHtml(html, token, convId) {
  if (!token) return html;
  const suffix =
    `token=${encodeURIComponent(token)}` +
    (convId ? `&conversationId=${encodeURIComponent(convId)}` : "");
  return html.replace(
    /\b(href|src)=(["'])(\/[^"'\s>]*)\2/g,
    (match, attr, quote, rawPath) => {
      if (rawPath.startsWith("//")) return match;
      const [base, ...hashParts] = rawPath.split("#");
      const hash = hashParts.length ? `#${hashParts.join("#")}` : "";
      const sep = base.includes("?") ? "&" : "?";
      return `${attr}=${quote}${base}${sep}${suffix}${hash}${quote}`;
    },
  );
}

function startSidecarProxy(listenPort) {
  const preloadJs = loadPreloadJs();
  proxyServer = createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader(
      "Access-Control-Allow-Methods",
      "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    );
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, X-Sidecar-Token",
    );
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${listenPort}`);
    if (req.method === "GET" && reqUrl.pathname === "/preload.js") {
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
      });
      res.end(preloadJs);
      return;
    }

    const reqToken =
      (typeof req.headers["x-sidecar-token"] === "string"
        ? req.headers["x-sidecar-token"].trim()
        : "") ||
      reqUrl.searchParams.get("token")?.trim() ||
      "";
    const convId = reqUrl.searchParams.get("conversationId")?.trim() || "";

    if (uiToken && req.method !== "GET" && reqToken !== uiToken) {
      res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }

    const forwardParams = new URLSearchParams(reqUrl.searchParams);
    forwardParams.delete("token");
    forwardParams.delete("conversationId");
    const forwardSearch = forwardParams.toString();
    const forwardPath = `${reqUrl.pathname}${forwardSearch ? `?${forwardSearch}` : ""}`;

    const forwardHeaders = { ...req.headers };
    forwardHeaders.host = `127.0.0.1:${upstreamPort}`;
    forwardHeaders.origin = `http://127.0.0.1:${upstreamPort}`;
    delete forwardHeaders["x-sidecar-token"];
    if (req.method === "GET" && !reqUrl.pathname.startsWith("/api/")) {
      delete forwardHeaders["accept-encoding"];
    }

    const upstreamReq = httpRequest(
      {
        hostname: "127.0.0.1",
        port: upstreamPort,
        path: forwardPath,
        method: req.method,
        headers: forwardHeaders,
      },
      (upstreamRes) => {
        const contentType = String(upstreamRes.headers["content-type"] || "");
        const isHtml =
          req.method === "GET" &&
          contentType.toLowerCase().includes("text/html") &&
          Boolean(reqToken || uiToken);

        if (isHtml) {
          const chunks = [];
          upstreamRes.on("data", (chunk) => chunks.push(chunk));
          upstreamRes.on("end", () => {
            const rawHtml = Buffer.concat(chunks).toString("utf8");
            const rewritten = appendTokenToHtml(
              rawHtml,
              reqToken || uiToken,
              convId,
            );
            const headers = { ...upstreamRes.headers };
            delete headers["content-length"];
            delete headers["content-encoding"];
            headers["content-type"] = "text/html; charset=utf-8";
            headers["access-control-allow-origin"] = "*";
            res.writeHead(upstreamRes.statusCode || 200, headers);
            res.end(rewritten);
          });
          return;
        }

        if (contentType.toLowerCase().includes("text/event-stream")) {
          res.socket?.setNoDelay?.(true);
        }
        const headers = {
          ...upstreamRes.headers,
          "access-control-allow-origin": "*",
        };
        res.writeHead(upstreamRes.statusCode || 200, headers);
        upstreamRes.pipe(res);
      },
    );

    upstreamReq.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502, {
          "Content-Type": "application/json; charset=utf-8",
        });
        res.end(
          JSON.stringify({
            error: `Upstream taskboard unavailable: ${err.message}`,
          }),
        );
      } else {
        res.end();
      }
    });

    res.on("close", () => {
      if (!res.writableEnded) upstreamReq.destroy();
    });
    req.pipe(upstreamReq);
  });

  return new Promise((resolveListen, rejectListen) => {
    proxyServer.once("error", rejectListen);
    proxyServer.listen(listenPort, "127.0.0.1", () => {
      console.log(
        `[sidecar] listening on 127.0.0.1:${listenPort} -> http://127.0.0.1:${upstreamPort}`,
      );
      resolveListen();
    });
  });
}

function shutdown() {
  if (closing) return;
  closing = true;
  if (pollTimer) clearInterval(pollTimer);
  if (ownedChild && ownedChild.exitCode === null && !ownedChild.killed) {
    try {
      ownedChild.kill("SIGTERM");
    } catch {}
  }
  if (proxyServer) {
    proxyServer.closeAllConnections?.();
    proxyServer.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  } else {
    process.exit(0);
  }
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

await ensureUpstream();
if (webPort && Number.isFinite(webPort) && webPort !== upstreamPort) {
  await startSidecarProxy(webPort);
}

pollTimer = setInterval(() => {
  if (closing) return;
  void ensureUpstream();
}, 5000);
