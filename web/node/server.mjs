// 小微群控 Web 访问：自建服务器（Node.js ≥ 18）。
//
// 与 ../src/worker.js（Cloudflare Worker 版）行为一致：
//   - 提供 ../public 里的网页（静态文件）；
//   - /ws/<64 位小写十六进制房间号>?role=desk|web 是 WebSocket 信令，只在 Mac 和浏览器之间转发几 KB 的
//     WebRTC 信令；画面和操作走浏览器与 Mac 的直连，不经过这里；服务器也拿不到令牌本身。
//
//   浏览器 → 服务器：{t:"signal", data}              服务器 → 浏览器：{t:"desk", online}  {t:"signal", data}
//   Mac    → 服务器：{t:"signal", peer, data}        服务器 → Mac：{t:"join", peer}  {t:"leave", peer}  {t:"signal", peer, data}
//   双方都可以发文本 "ping"，服务器直接回 "pong"。
//
// 环境变量：PORT（默认 8787）、HOST（默认 0.0.0.0）、PUBLIC_DIR（默认 ../public）。
// 不直接提供 HTTPS：请放在 Caddy / nginx 等反向代理后面，由它们负责证书。

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket } from "ws";

const ROOM = /^\/ws\/([0-9a-f]{64})$/;
const MAX_WEB = 8;
const MAX_MESSAGE = 64 * 1024;
const KEEPALIVE_MS = 30_000; // 每 30 秒发一次协议层 ping，上一次的 pong 没回来就断开

const PORT = Number(process.env.PORT) || 8787;
const HOST = process.env.HOST || "0.0.0.0";
const PUBLIC_DIR = path.resolve(
  process.env.PUBLIC_DIR || path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public"),
);

// ---------- 房间 ----------

/** 房间号 → Set<WebSocket>。房间空了就删掉。 */
const rooms = new Map();
/** WebSocket → { role, id, room, alive } */
const info = new WeakMap();

function open(room, role) {
  const sockets = rooms.get(room);
  if (!sockets) return [];
  return [...sockets].filter((socket) => socket.readyState === WebSocket.OPEN && info.get(socket).role === role);
}

function desk(room, except) {
  return open(room, "desk").find((socket) => socket !== except);
}

function send(ws, message) {
  try {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  } catch {}
}

function accept(room, role, ws) {
  const id = randomUUID();
  if (role === "desk") {
    // 同一个令牌只保留最新的一台 Mac。
    for (const old of open(room, "desk")) old.close(4000, "replaced");
  }
  if (!rooms.has(room)) rooms.set(room, new Set());
  rooms.get(room).add(ws);
  info.set(ws, { role, id, room, alive: true });

  ws.on("error", () => {}); // 随后总会有 close 事件
  ws.on("pong", () => (info.get(ws).alive = true));
  ws.on("message", (data, isBinary) => {
    info.get(ws).alive = true;
    if (isBinary) return;
    const raw = data.toString("utf8");
    if (raw === "ping") {
      try {
        ws.send("pong");
      } catch {}
      return;
    }
    message(ws, raw);
  });
  ws.on("close", () => {
    const sockets = rooms.get(room);
    sockets?.delete(ws);
    closed(ws);
    if (sockets?.size === 0) rooms.delete(room);
  });

  if (role === "desk") {
    for (const web of open(room, "web")) {
      send(ws, { t: "join", peer: info.get(web).id });
      send(web, { t: "desk", online: true });
    }
  } else {
    const current = desk(room);
    send(ws, { t: "desk", online: Boolean(current) });
    if (current) send(current, { t: "join", peer: id });
  }
}

function message(ws, raw) {
  if (raw.length > MAX_MESSAGE) return;
  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    return;
  }
  if (message?.t !== "signal" || typeof message.data !== "object" || message.data === null) return;
  const from = info.get(ws);
  if (from.role === "desk") {
    const web = open(from.room, "web").find((socket) => info.get(socket).id === message.peer);
    if (web) send(web, { t: "signal", data: message.data });
  } else {
    const current = desk(from.room);
    if (current) send(current, { t: "signal", peer: from.id, data: message.data });
  }
}

function closed(ws) {
  const from = info.get(ws);
  if (from.role === "web") {
    const current = desk(from.room);
    if (current) send(current, { t: "leave", peer: from.id });
  } else if (!desk(from.room, ws)) {
    for (const web of open(from.room, "web")) send(web, { t: "desk", online: false });
  }
}

// ---------- 静态文件 ----------

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

function plain(res, status, text, headers = {}) {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Content-Length": Buffer.byteLength(text), ...headers });
  res.end(res.req.method === "HEAD" ? undefined : text);
}

/** 把 URL 路径映射到 PUBLIC_DIR 里的文件；越界、隐藏文件、非法编码都返回 null。 */
function resolveFile(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return null;
  if (decoded.split("/").some((part) => part.startsWith("."))) return null;
  const file = path.resolve(PUBLIC_DIR, "." + path.posix.normalize("/" + decoded));
  const relative = path.relative(PUBLIC_DIR, file);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
  return file;
}

async function serveStatic(req, res, pathname) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return plain(res, 405, "Method Not Allowed", { Allow: "GET, HEAD" });
  }
  let file = resolveFile(pathname);
  if (!file) return plain(res, 404, "Not Found");
  let stat;
  try {
    stat = await fs.promises.stat(file);
    if (stat.isDirectory()) {
      file = path.join(file, "index.html");
      stat = await fs.promises.stat(file);
    }
    if (!stat.isFile()) throw new Error("not a file");
  } catch {
    return plain(res, 404, "Not Found");
  }
  // 与 Cloudflare 静态资源一致：每次向服务器确认（网页更新后浏览器马上拿到新版），没变就回 304。
  const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const headers = {
    "Content-Type": TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream",
    "Cache-Control": "public, max-age=0, must-revalidate",
    ETag: etag,
    "Last-Modified": stat.mtime.toUTCString(),
    "X-Content-Type-Options": "nosniff",
  };
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  res.writeHead(200, { ...headers, "Content-Length": stat.size });
  if (req.method === "HEAD") return res.end();
  fs.createReadStream(file)
    .on("error", () => res.destroy())
    .pipe(res);
}

function pathnameOf(req) {
  try {
    return new URL(req.url, "http://localhost");
  } catch {
    return null;
  }
}

// ---------- HTTP / WebSocket ----------

const server = http.createServer((req, res) => {
  const url = pathnameOf(req);
  if (!url) return plain(res, 400, "Bad Request");
  if (ROOM.test(url.pathname)) return plain(res, 426, "需要 WebSocket");
  serveStatic(req, res, url.pathname).catch(() => {
    if (!res.headersSent) plain(res, 500, "Internal Server Error");
    else res.destroy();
  });
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

function reject(socket, status, text) {
  const body = Buffer.from(text);
  const head =
    `HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\n` +
    `Content-Type: text/plain; charset=utf-8\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`;
  socket.end(Buffer.concat([Buffer.from(head), body]));
}

server.on("upgrade", (req, socket, head) => {
  socket.on("error", () => {});
  const url = pathnameOf(req);
  const match = url && url.pathname.match(ROOM);
  if (!match) return reject(socket, 404, "Not Found");
  if ((req.headers.upgrade ?? "").toLowerCase() !== "websocket") return reject(socket, 426, "需要 WebSocket");
  const role = url.searchParams.get("role");
  if (role !== "desk" && role !== "web") return reject(socket, 400, "role 无效");
  const room = match[1];
  if (role === "web" && open(room, "web").length >= MAX_WEB) return reject(socket, 429, "浏览器连接过多");
  wss.handleUpgrade(req, socket, head, (ws) => accept(room, role, ws));
});

// 清理断线：对方既没回 pong 也没发过任何消息，就直接断开（会触发 close，正常通知另一方）。
const keepalive = setInterval(() => {
  for (const ws of wss.clients) {
    const state = info.get(ws);
    if (!state) continue;
    if (!state.alive) {
      ws.terminate();
      continue;
    }
    state.alive = false;
    try {
      ws.ping();
    } catch {}
  }
}, KEEPALIVE_MS);

function shutdown() {
  clearInterval(keepalive);
  for (const ws of wss.clients) ws.close(1001, "server shutdown");
  server.close();
  setTimeout(() => process.exit(0), 500).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

server.listen(PORT, HOST, () => {
  console.log(`小微群控 Web 访问服务器：http://${HOST}:${PORT}（网页目录 ${PUBLIC_DIR}）`);
});
