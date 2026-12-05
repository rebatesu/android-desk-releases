// 小微群控 Web 访问：网页 + 信令服务器。
//
// 每个房间（令牌的 SHA-256，64 位十六进制）对应一个 Durable Object，里面最多一个 Mac（role=desk）
// 和若干浏览器（role=web）。服务器只在双方之间转发几 KB 的 WebRTC 信令，
// 画面和操作走浏览器与 Mac 的直连，不经过这里；服务器也拿不到令牌本身。
//
//   浏览器 → 服务器：{t:"signal", data}              服务器 → 浏览器：{t:"desk", online}  {t:"signal", data}
//   Mac    → 服务器：{t:"signal", peer, data}        服务器 → Mac：{t:"join", peer}  {t:"leave", peer}  {t:"signal", peer, data}
//   双方都可以发文本 "ping"，服务器直接回 "pong"（不唤醒 Durable Object）。

import { DurableObject } from "cloudflare:workers";

const ROOM = /^\/ws\/([0-9a-f]{64})$/;
const MAX_WEB = 8;
const MAX_MESSAGE = 64 * 1024;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const match = url.pathname.match(ROOM);
    if (!match) return env.ASSETS.fetch(request);
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("需要 WebSocket", { status: 426 });
    }
    const role = url.searchParams.get("role");
    if (role !== "desk" && role !== "web") return new Response("role 无效", { status: 400 });
    return env.ROOMS.get(env.ROOMS.idFromName(match[1])).fetch(request);
  },
};

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request) {
    const role = new URL(request.url).searchParams.get("role");
    if (role === "web" && this.open("web").length >= MAX_WEB) {
      return new Response("浏览器连接过多", { status: 429 });
    }
    const [client, server] = Object.values(new WebSocketPair());
    const id = crypto.randomUUID();
    if (role === "desk") {
      // 同一个令牌只保留最新的一台 Mac。
      for (const old of this.open("desk")) old.close(4000, "replaced");
    }
    this.ctx.acceptWebSocket(server, [role]);
    server.serializeAttachment({ role, id });

    if (role === "desk") {
      for (const web of this.open("web")) {
        send(server, { t: "join", peer: info(web).id });
        send(web, { t: "desk", online: true });
      }
    } else {
      const desk = this.desk();
      send(server, { t: "desk", online: Boolean(desk) });
      if (desk) send(desk, { t: "join", peer: id });
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw.length > MAX_MESSAGE) return;
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (message?.t !== "signal" || typeof message.data !== "object" || message.data === null) return;
    const from = info(ws);
    if (from.role === "desk") {
      const web = this.open("web").find((socket) => info(socket).id === message.peer);
      if (web) send(web, { t: "signal", data: message.data });
    } else {
      const desk = this.desk();
      if (desk) send(desk, { t: "signal", peer: from.id, data: message.data });
    }
  }

  async webSocketClose(ws, code) {
    this.closed(ws);
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, "bye");
    } catch {}
  }

  async webSocketError(ws) {
    this.closed(ws);
  }

  closed(ws) {
    const from = info(ws);
    if (from.role === "web") {
      const desk = this.desk();
      if (desk) send(desk, { t: "leave", peer: from.id });
    } else if (!this.desk(ws)) {
      for (const web of this.open("web")) send(web, { t: "desk", online: false });
    }
  }

  open(tag) {
    return this.ctx.getWebSockets(tag).filter((socket) => socket.readyState === WebSocket.OPEN);
  }

  desk(except) {
    return this.open("desk").find((socket) => socket !== except);
  }
}

function info(ws) {
  return ws.deserializeAttachment() ?? {};
}

function send(ws, message) {
  try {
    ws.send(JSON.stringify(message));
  } catch {}
}
