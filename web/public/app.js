// 小微群控 Web 访问：输入令牌 → 经信令服务器与电脑建立 WebRTC 直连 → 认证 → 看画面、操作手机。
// 令牌不会发给服务器：服务器只收到房间号（令牌的 SHA-256）；认证在直连上用 HMAC 完成。

const ICE_SERVERS = [{ urls: ["stun:stun.cloudflare.com:3478", "stun:stun.miwifi.com:3478"] }];
const AUTH_VERSION = "android-desk-auth-v1";
const STORAGE_KEY = "androidDeskToken";

const $ = (id) => document.getElementById(id);
const encoder = new TextEncoder();
let session = null;

// ---------- 工具 ----------

/** 与电脑端一致：转大写、O→0、I/L→1，去掉分隔符和空格。 */
function normalize(token) {
  return token.toUpperCase().replace(/O/g, "0").replace(/[IL]/g, "1").replace(/[^0-9A-Z]/g, "");
}

function hex(buffer) {
  return [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(text) {
  return hex(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
}

async function hmacHex(key, message) {
  const imported = await crypto.subtle.importKey("raw", encoder.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", imported, encoder.encode(message)));
}

function fingerprint(sdp) {
  const match = sdp?.match(/^a=fingerprint:sha-256\s+(\S+)/im);
  return match ? match[1].toUpperCase() : null;
}

function setStatus(element, text, error = false) {
  element.textContent = text;
  element.classList.toggle("error", error);
}

function loginStatus(text, error = false) {
  setStatus($("login-status"), text, error);
}

function deskStatus(text, error = false) {
  setStatus($("desk-status"), text, error);
}

function showDesk(visible) {
  $("login").hidden = visible;
  $("desk").hidden = !visible;
}

// ---------- 会话 ----------

const RETRY_DELAYS = [1000, 2000, 5000, 10000];

class Session {
  constructor(token, remember) {
    this.token = normalize(token);
    this.remember = remember;
    this.closed = false;
    this.ready = false; // 至少登录成功过一次（页面停在设备界面）
    this.linked = false; // 当前这条直连已通过认证
    this.failures = 0;
    this.chain = Promise.resolve();
    this.pendingCandidates = [];
    this.pointers = new Map();
    this.devices = [];
    this.watching = null;
  }

  async start() {
    const room = await sha256Hex(`android-desk/room/v1:${this.token}`);
    if (this.closed) return;
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    if (!this.ready) loginStatus("正在连接服务器…");
    const ws = (this.ws = new WebSocket(`${scheme}://${location.host}/ws/${room}?role=web`));
    ws.onmessage = (event) => {
      if (ws !== this.ws || event.data === "pong") return;
      try {
        this.onServer(JSON.parse(event.data));
      } catch (error) {
        console.warn(error);
      }
    };
    ws.onclose = () => {
      if (ws !== this.ws) return;
      clearInterval(this.keepAlive);
      this.ws = null;
      if (this.closed) return;
      // 直连已建立就不再需要信令服务器；否则登录前报错，登录后自动重连。
      if (this.linked) return;
      if (this.ready) this.reconnect("与服务器的连接已断开");
      else this.fail("与服务器的连接已断开，请重试");
    };
    clearInterval(this.keepAlive);
    this.keepAlive = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send("ping"), 25000);
  }

  signal(data) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ t: "signal", data }));
  }

  status(text, error = false) {
    if (this.ready) deskStatus(text, error);
    else loginStatus(text, error);
  }

  onServer(message) {
    if (message.t === "desk") {
      if (this.linked) return;
      if (message.online) {
        this.status("电脑在线，正在建立直连…");
      } else {
        // 握手中途电脑掉线：丢掉这条半成品连接，等电脑重新上线后会发来新的 offer。
        this.dropPeer();
        this.status(this.ready
          ? "电脑已离线，等待电脑重新上线…"
          : "电脑端不在线：请确认电脑上已开启「Web 访问」、令牌无误。正在等待电脑上线…", this.ready);
      }
    } else if (message.t === "signal" && message.data && typeof message.data === "object") {
      const data = message.data;
      this.chain = this.chain.then(() => this.onSignal(data)).catch((error) => {
        console.error(error);
        this.lost(`建立连接失败：${error.message ?? error}`);
      });
    }
  }

  async onSignal(data) {
    if (this.closed) return;
    switch (data.type) {
      case "offer":
        await this.answer(data.sdp);
        break;
      case "candidate": {
        if (!data.candidate) break;
        // libdatachannel 给的是 "a=candidate:…"，浏览器要 "candidate:…"。
        const candidate = data.candidate.replace(/^a=/, "");
        const init = data.mid ? { candidate, sdpMid: data.mid } : { candidate, sdpMLineIndex: 0 };
        // offer 之前到达的候选先存着。
        if (!this.pc?.remoteDescription) this.pendingCandidates.push(init);
        else await this.addCandidate(this.pc, init);
        break;
      }
      case "busy":
        this.fail("电脑端的浏览器连接数已满，请关闭其它网页后重试");
        break;
      case "error":
        this.fail(data.message || "电脑端出错");
        break;
      case "bye":
        if (this.pc) this.lost("电脑端已断开连接");
        break;
    }
  }

  async addCandidate(pc, init) {
    try {
      await pc.addIceCandidate(init);
    } catch (error) {
      // 个别候选无效不影响其它候选。
      console.warn("候选地址无效", init, error);
    }
  }

  async answer(sdp) {
    this.dropPeer();
    const pending = this.pendingCandidates;
    this.pendingCandidates = [];
    const pc = (this.pc = new RTCPeerConnection({ iceServers: ICE_SERVERS }));
    pc.onicecandidate = (event) => {
      if (pc === this.pc && event.candidate?.candidate) {
        this.signal({ type: "candidate", candidate: event.candidate.candidate, mid: event.candidate.sdpMid ?? "" });
      }
    };
    pc.ontrack = (event) => {
      if (pc !== this.pc) return;
      // 尽量少缓冲，降低延迟。
      try { event.receiver.jitterBufferTarget = 0; } catch {}
      try { event.receiver.playoutDelayHint = 0; } catch {}
      const video = $("video");
      video.srcObject = new MediaStream([event.track]);
      video.play().catch(() => {});
    };
    pc.ondatachannel = (event) => {
      if (pc === this.pc && event.channel.label === "ctl") this.useChannel(event.channel);
    };
    pc.onconnectionstatechange = () => {
      if (pc !== this.pc) return;
      switch (pc.connectionState) {
        case "connected":
          this.status(this.linked ? "已直连" : "已直连，正在验证令牌…");
          break;
        case "disconnected":
          if (this.linked) deskStatus("直连中断，正在等待恢复…", true);
          break;
        case "failed":
          this.lost(this.ready ? "直连已断开" : "无法与电脑直连：双方网络都不允许直连（例如对称 NAT），可以换个网络再试");
          break;
      }
    };
    await pc.setRemoteDescription({ type: "offer", sdp });
    for (const init of pending) await this.addCandidate(pc, init);
    await pc.setLocalDescription(await pc.createAnswer());
    if (pc !== this.pc) return;
    this.signal({ type: "answer", sdp: pc.localDescription.sdp });
  }

  useChannel(channel) {
    this.channel = channel;
    channel.onmessage = (event) => {
      if (channel !== this.channel) return;
      let message;
      try {
        message = JSON.parse(event.data);
      } catch (error) {
        return console.warn(error);
      }
      this.onMessage(message).catch((error) => console.warn(error));
    };
    channel.onclose = () => {
      if (channel === this.channel) this.lost("与电脑的连接已断开");
    };
  }

  send(message) {
    if (this.linked && this.channel?.readyState === "open") this.channel.send(JSON.stringify(message));
  }

  async onMessage(message) {
    switch (message.t) {
      case "challenge": {
        if (message.name) $("desk-name").textContent = message.name;
        const pc = this.pc;
        // desk：电脑的 offer（我们的 remoteDescription）；web：我们的 answer。与电脑端 authenticate() 顺序一致。
        const desk = fingerprint(pc?.remoteDescription?.sdp);
        const web = fingerprint(pc?.localDescription?.sdp);
        if (!desk || !web) return this.fail("连接缺少加密指纹");
        const mac = await hmacHex(this.token, [AUTH_VERSION, message.nonce, desk, web].join("\n"));
        if (pc === this.pc && this.channel?.readyState === "open") this.channel.send(JSON.stringify({ t: "auth", mac }));
        break;
      }
      case "denied":
        localStorage.removeItem(STORAGE_KEY);
        this.fail(message.message || "令牌不正确");
        break;
      case "devices": {
        const first = !this.linked;
        this.linked = true;
        this.failures = 0;
        if (!this.ready) {
          this.ready = true;
          if (this.remember) localStorage.setItem(STORAGE_KEY, this.token);
          else localStorage.removeItem(STORAGE_KEY);
          showDesk(true);
          loginStatus("");
          this.placeholder("从左侧选择一台设备");
        }
        if (first) deskStatus("已直连");
        this.devices = Array.isArray(message.devices) ? message.devices : [];
        if (this.watching && !this.devices.some((device) => device.id === this.watching)) {
          this.watching = null;
          this.pointers.clear();
          this.placeholder("设备已断开");
        } else if (first && this.watching) {
          // 重连后接着看原来的设备。
          this.watch(this.watching);
        }
        this.renderDevices();
        break;
      }
      case "stream":
        if (message.id !== this.watching) return;
        if (message.state === "starting") this.placeholder("正在启动画面…");
        else if (message.state === "streaming") this.placeholder(null);
        else if (message.state === "failed") this.placeholder(`画面出错：${message.message ?? ""}`);
        break;
    }
  }

  renderDevices() {
    const list = $("devices");
    list.replaceChildren();
    if (this.devices.length === 0) {
      const empty = document.createElement("li");
      empty.className = "muted small";
      empty.textContent = "电脑上没有可用的设备";
      list.append(empty);
      return;
    }
    for (const device of this.devices) {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.className = device.id === this.watching ? "active" : "";
      const name = document.createElement("span");
      name.textContent = device.model;
      const detail = document.createElement("small");
      detail.textContent = `${device.connection} · ${device.id}`;
      button.append(name, detail);
      button.onclick = () => this.watch(device.id);
      item.append(button);
      list.append(item);
    }
  }

  watch(id) {
    this.watching = id;
    this.pointers.clear();
    this.renderDevices();
    this.placeholder("正在启动画面…");
    this.send({ t: "watch", id });
  }

  placeholder(text) {
    const element = $("placeholder");
    element.hidden = !text;
    element.textContent = text ?? "";
  }

  /** 当前直连断了：登录前报错；登录后自动重连（重新进房间，电脑会再发 offer）。 */
  lost(text) {
    if (this.closed) return;
    if (this.ready) this.reconnect(text);
    else this.fail(text);
  }

  reconnect(text) {
    if (this.closed || this.retryTimer) return;
    this.linked = false;
    this.pointers.clear();
    this.dropPeer();
    this.dropSocket();
    const delay = RETRY_DELAYS[Math.min(this.failures, RETRY_DELAYS.length - 1)];
    this.failures += 1;
    deskStatus(`${text}，正在重新连接…`, true);
    if (this.watching) this.placeholder("正在重新连接…");
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.closed) return;
      this.start().catch((error) => this.reconnect(`连接失败：${error.message ?? error}`));
    }, delay);
  }

  dropPeer() {
    const { channel, pc } = this;
    this.channel = null;
    this.pc = null;
    this.linked = false;
    this.pendingCandidates = [];
    try { channel?.close(); } catch {}
    try { pc?.close(); } catch {}
    $("video").srcObject = null;
  }

  dropSocket() {
    const ws = this.ws;
    this.ws = null;
    clearInterval(this.keepAlive);
    try { ws?.close(); } catch {}
  }

  fail(text) {
    if (this.closed) return;
    this.close();
    showDesk(false);
    loginStatus(text, true);
    $("token").value = this.token;
  }

  close() {
    this.closed = true;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.dropPeer();
    this.dropSocket();
    if (session === this) session = null;
  }

  // ---------- 操作 ----------

  /** 屏幕坐标 → 画面内 0…1 坐标（视频按比例缩放、居中）。clamp 为假时画面外返回 null。 */
  point(event, clamp) {
    const video = $("video");
    const { videoWidth: width, videoHeight: height } = video;
    if (!width || !height) return null;
    const rect = video.getBoundingClientRect();
    const scale = Math.min(rect.width / width, rect.height / height);
    const left = rect.left + (rect.width - width * scale) / 2;
    const top = rect.top + (rect.height - height * scale) / 2;
    let x = (event.clientX - left) / (width * scale);
    let y = (event.clientY - top) / (height * scale);
    if (!clamp && (x < 0 || x > 1 || y < 0 || y > 1)) return null;
    x = Math.min(Math.max(x, 0), 1);
    y = Math.min(Math.max(y, 0), 1);
    return { x, y };
  }

  pointerDown(event) {
    if (!this.watching) return;
    const point = this.point(event, false);
    if (!point) return;
    event.preventDefault();
    if (event.pointerType === "mouse" && event.button !== 0) {
      // 和 scrcpy 一样：右键返回、中键回主屏幕。
      const key = { 1: "home", 2: "back" }[event.button];
      if (key) this.send({ t: "key", k: key });
      return;
    }
    $("screen").setPointerCapture(event.pointerId);
    $("screen").focus();
    const used = new Set(this.pointers.values());
    let slot = 0;
    while (used.has(slot)) slot += 1;
    this.pointers.set(event.pointerId, slot);
    this.send({ t: "touch", a: 0, p: slot, ...point });
  }

  pointerMove(event) {
    const slot = this.pointers.get(event.pointerId);
    if (slot === undefined) return;
    event.preventDefault();
    const point = this.point(event, true);
    if (point) this.send({ t: "touch", a: 2, p: slot, ...point });
  }

  pointerUp(event) {
    const slot = this.pointers.get(event.pointerId);
    if (slot === undefined) return;
    this.pointers.delete(event.pointerId);
    const point = this.point(event, true) ?? { x: 0, y: 0 };
    this.send({ t: "touch", a: 1, p: slot, ...point });
  }

  wheel(event) {
    if (!this.watching) return;
    const point = this.point(event, false);
    if (!point) return;
    event.preventDefault();
    // 一格滚轮 ≈ 1（像素模式约 100px、行模式约 3 行），电脑端按 ±16 截断。
    // 方向按 Android：AXIS_HSCROLL 向右为正（与 deltaX 同号），AXIS_VSCROLL 向上为正（与 deltaY 反号）。
    const unit = event.deltaMode === 1 ? 1 / 3 : event.deltaMode === 2 ? 3 : 1 / 100;
    const clamp = (value) => Math.min(Math.max(value, -16), 16);
    const dx = clamp(event.deltaX * unit);
    const dy = clamp(-event.deltaY * unit);
    if (dx || dy) this.send({ t: "scroll", ...point, dx, dy });
  }
}

// ---------- 页面 ----------

function connect(token, remember) {
  session?.close();
  const current = (session = new Session(token, remember));
  current.start().catch((error) => current.fail(`连接失败：${error.message ?? error}`));
}

$("login-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const token = $("token").value;
  if (normalize(token).length < 16) {
    loginStatus("令牌不完整，请检查后重新输入", true);
    return;
  }
  connect(token, $("remember").checked);
});

$("logout").addEventListener("click", () => {
  localStorage.removeItem(STORAGE_KEY);
  session?.close();
  $("token").value = "";
  $("devices").replaceChildren();
  $("desk-name").textContent = "小微群控";
  deskStatus("");
  showDesk(false);
  loginStatus("已退出");
});

const screen = $("screen");
screen.addEventListener("pointerdown", (event) => session?.pointerDown(event));
screen.addEventListener("pointermove", (event) => session?.pointerMove(event));
screen.addEventListener("pointerup", (event) => session?.pointerUp(event));
screen.addEventListener("pointercancel", (event) => session?.pointerUp(event));
screen.addEventListener("lostpointercapture", (event) => session?.pointerUp(event));
screen.addEventListener("wheel", (event) => session?.wheel(event), { passive: false });
screen.addEventListener("contextmenu", (event) => event.preventDefault());
screen.addEventListener("keydown", (event) => {
  // 只在画面获得焦点时生效；文字输入框不在 #screen 里，不会触发。
  if (event.target !== screen || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
  const keys = { Enter: "enter", Backspace: "del", Escape: "back", Home: "home" };
  if (keys[event.key] && session?.watching) {
    event.preventDefault();
    session.send({ t: "key", k: keys[event.key] });
  }
});

for (const button of document.querySelectorAll("[data-key]")) {
  button.addEventListener("click", () => session?.watching && session.send({ t: "key", k: button.dataset.key }));
}

$("text-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const input = $("text");
  if (!input.value || !session?.watching) return;
  session.send({ t: "text", s: input.value });
  input.value = "";
});

const saved = localStorage.getItem(STORAGE_KEY);
if (saved) {
  $("token").value = saved;
  connect(saved, true);
}
