import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || "127.0.0.1";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".png": "image/png",
};

function serviceCandidates() {
  const list = [];
  if (process.env.OPENCODE_SERVICE_FILE) list.push(process.env.OPENCODE_SERVICE_FILE);
  list.push(path.join(os.homedir(), ".local", "state", "opencode", "service.json"));
  list.push(path.join(os.homedir(), "AppData", "Local", "opencode", "service.json"));
  return list;
}

function loadUpstream() {
  if (process.env.OPENCODE_URL && process.env.OPENCODE_PASSWORD) {
    return {
      url: process.env.OPENCODE_URL.replace(/\/+$/, ""),
      password: process.env.OPENCODE_PASSWORD,
      source: "env",
    };
  }
  for (const file of serviceCandidates()) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (parsed && parsed.url && parsed.password) {
        return {
          url: String(parsed.url).replace(/\/+$/, ""),
          password: String(parsed.password),
          source: file,
        };
      }
    } catch (_) {
      /* try next */
    }
  }
  return null;
}

function authHeader(password) {
  return "Basic " + Buffer.from("opencode:" + password).toString("base64");
}

async function proxyRequest(req, res, upstream) {
  const target = upstream.url + req.url;
  const headers = Object.assign({}, req.headers);
  delete headers.host;
  delete headers.origin;
  delete headers.referer;
  headers.authorization = authHeader(upstream.password);

  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);

  const options = { method: req.method, headers };
  if (chunks.length) options.body = Buffer.concat(chunks);

  const response = await fetch(target, options);
  res.statusCode = response.status;
  response.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === "content-encoding" || lower === "content-length" || lower === "transfer-encoding") {
      return;
    }
    res.setHeader(key, value);
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  res.end(buffer);
}

function serveStatic(req, res) {
  let pathname = decodeURIComponent((req.url || "/").split("?")[0]);
  if (pathname === "/") pathname = "/index.html";

  const filePath = path.join(__dirname, path.normalize(pathname).replace(/^(\.\.[/\\])+/, ""));
  if (!filePath.startsWith(__dirname)) {
    res.statusCode = 403;
    res.end("Forbidden");
    return;
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.statusCode = 404;
      res.setHeader("content-type", "text/plain; charset=utf-8");
      res.end("Not found");
      return;
    }
    res.statusCode = 200;
    res.setHeader("content-type", MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream");
    res.end(data);
  });
}

let upstream = loadUpstream();

const server = http.createServer(async (req, res) => {
  try {
    if (req.url && (req.url.startsWith("/api/") || req.url === "/openapi.json")) {
      if (!upstream) upstream = loadUpstream();
      if (!upstream) {
        res.statusCode = 503;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.end(
          JSON.stringify({
            error: "OpenCode server not found. Start OpenCode or set OPENCODE_URL and OPENCODE_PASSWORD.",
          })
        );
        return;
      }
      try {
        await proxyRequest(req, res, upstream);
      } catch (firstErr) {
        const reloaded = loadUpstream();
        if (reloaded && reloaded.url !== upstream.url) {
          upstream = reloaded;
          await proxyRequest(req, res, upstream);
        } else {
          throw firstErr;
        }
      }
      return;
    }
    serveStatic(req, res);
  } catch (err) {
    res.statusCode = 502;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ error: String((err && err.message) || err) }));
  }
});

server.listen(PORT, HOST, () => {
  const link = "http://" + HOST + ":" + PORT + "/";
  console.log("OpenCode Live Dashboard");
  console.log("  dashboard : " + link);
  if (upstream) {
    console.log("  upstream  : " + upstream.url + "  (" + upstream.source + ")");
  } else {
    console.log("  upstream  : NOT FOUND — set OPENCODE_URL and OPENCODE_PASSWORD");
  }
  console.log("  stop      : Ctrl+C");
});
