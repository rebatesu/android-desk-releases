# 自建 Web 访问服务器

「Web 访问」让你在任何浏览器里输入令牌，查看和操作这台 Mac 连接的手机。它需要一台**信令服务器**，做两件事：

1. 提供网页（登录页和操作界面，就是 `web/public` 里的三个文件）；
2. 在 Mac 和浏览器之间转发几 KB 的 WebRTC 握手信息（`/ws/…` 的 WebSocket）。

画面和操作走浏览器与 Mac 之间的 WebRTC 直连，不经过服务器，所以服务器几乎不耗流量和 CPU，最便宜的 VPS 或 Cloudflare 免费档都够用。应用不再内置公共服务器，请按下面任选一种方式自己部署一台，然后把地址填进应用。

| 方式 | 需要什么 | 适合 |
| --- | --- | --- |
| [A. Cloudflare Worker](#a-cloudflare-worker不需要服务器) | Cloudflare 账号，最好有一个托管在 Cloudflare 的域名 | 没有服务器，想零成本 |
| [B. Docker + Caddy](#b-docker--caddyvps-一条命令自动-https) | 一台 VPS、一个域名 | 有 VPS，想一条命令搞定 HTTPS |
| [C. Node + 现有 nginx / 宝塔](#c-node--现有-nginx--宝塔) | 已经在跑 nginx（宝塔面板等）的服务器 | 服务器上已有网站和证书 |
| [D. 其它平台](#d-其它平台未测试) | 能跑 Dockerfile 并支持 WebSocket 的托管平台 | 熟悉这些平台的用户 |

两个实现（`web/src/worker.js` 和 `web/node/server.mjs`）的行为完全一致，网页也是同一份，可以随时换。

## 部署前须知

- **必须用 HTTPS。** 网页用浏览器的 `crypto.subtle` 计算房间号和认证签名，这个接口只在安全上下文里可用：`https://` 网址，或者本机的 `http://localhost` / `http://127.0.0.1`。用 `http://<IP 或域名>` 打开时页面能显示，但无法登录。下面各方式都会自动配好 HTTPS。
- **下载服务端代码。** 代码在公开仓库 [rebatesu/android-desk-releases](https://github.com/rebatesu/android-desk-releases) 的 `web` 目录里，方式 A、B、C 都要用到。任选一种下载：

  ```sh
  git clone https://github.com/rebatesu/android-desk-releases.git
  cd android-desk-releases
  ```

  或者下载 [ZIP 压缩包](https://github.com/rebatesu/android-desk-releases/archive/refs/heads/main.zip) 解压。下文的 `web/...` 路径都相对于这个仓库的根目录。

  方式 B、C 要把 `web` 目录放到服务器上。可以直接在服务器上执行上面的 `git clone`，再把 `web` 移到 `/opt/android-desk-web`：

  ```sh
  git clone https://github.com/rebatesu/android-desk-releases.git /tmp/android-desk-releases
  sudo mv /tmp/android-desk-releases/web /opt/android-desk-web
  ```

  下文假设服务器上的目录是 `/opt/android-desk-web`（也就是仓库里的 `web`）。以后升级时重新下载，覆盖这个目录即可。

## A. Cloudflare Worker（不需要服务器）

用 Cloudflare Workers + Durable Objects 运行，免费档即可。

1. 在电脑上安装 [Node.js](https://nodejs.org/) 18 或更新版本，注册 [Cloudflare](https://dash.cloudflare.com/sign-up) 账号。
2. 部署：

   ```sh
   cd web
   npm install
   npx wrangler login     # 浏览器里授权 wrangler
   npx wrangler deploy
   ```

   第一次部署时 wrangler 可能会让你注册一个 `workers.dev` 子域。部署成功后会打印网址，形如 `https://android-desk.<你的子域>.workers.dev`。
3. **绑定自己的域名（推荐）。** `workers.dev` 在中国大陆经常无法访问，建议用自己的域名。域名需要已经托管在同一个 Cloudflare 账号里。编辑 `web/wrangler.toml`，取消 `routes` 那行的注释并改成你的域名：

   ```toml
   workers_dev = true          # 不想保留 workers.dev 地址时改成 false
   routes = [{ pattern = "desk.example.com", custom_domain = true }]
   ```

   再执行一次 `npx wrangler deploy`，Cloudflare 会自动创建 DNS 记录和证书（几分钟内生效）。也可以在 Cloudflare 控制台的 Workers → android-desk → 设置 → 域和路由里添加自定义域。

额度：Workers 免费档每天 10 万次请求，Durable Objects 免费档也有每日请求和时长额度。Mac 和浏览器的心跳由 Cloudflare 直接应答，几台电脑、几个浏览器日常使用远远用不完；具体以 [Workers 价格](https://developers.cloudflare.com/workers/platform/pricing/) 和 [Durable Objects 价格](https://developers.cloudflare.com/durable-objects/platform/pricing/) 为准。

建议在域名的「安全性 → WAF → 速率限制规则」里加一条规则，防止有人刷连接：例如「URI 路径 开头为 `/ws/`」，同一 IP 每 10 秒超过 20 次请求就阻止。免费档可以建 1 条速率限制规则。这只对自己的域名有效，`workers.dev` 地址上用不了。

更新网页或服务器代码后，再执行一次 `npx wrangler deploy`。

## B. Docker + Caddy（VPS，一条命令，自动 HTTPS）

`web/docker-compose.yml` 会启动两个容器：Node 服务器和 [Caddy](https://caddyserver.com/)。Caddy 自动向 Let's Encrypt 申请和续期证书，并转发 WebSocket。

> 注意：Dockerfile 和 compose 文件按常规写法编写，作者还没有实际构建测试过。遇到问题欢迎反馈。

前提：

- 一台有公网 IP 的 Linux 服务器，已安装 [Docker](https://docs.docker.com/engine/install/)（含 `docker compose` 插件）；
- 80 和 443 端口没有被别的程序占用，并已在防火墙/云服务商安全组放行（Caddy 用 80 端口验证域名）；
- 域名（例如 `desk.example.com`）的 A 记录（有 IPv6 时也加 AAAA 记录）已指向这台服务器。

部署：

```sh
cd /opt/android-desk-web
echo "DOMAIN=desk.example.com" > .env
docker compose up -d --build
docker compose logs -f caddy     # 看证书是否申请成功，Ctrl+C 退出
```

更新：把新的 `web` 目录覆盖上去后再执行 `docker compose up -d --build`。停止：`docker compose down`。

如果服务器上已经有 nginx/宝塔占着 80、443，不要启动 Caddy，只启动 Node 容器（它只监听本机 `127.0.0.1:8787`），然后按方式 C 的第 3 步配置 nginx：

```sh
docker compose up -d --build web
```

## C. Node + 现有 nginx / 宝塔

适合已经在跑 nginx 的服务器。Node 服务器只监听本机端口，nginx 负责域名和 HTTPS。

1. **安装 Node.js 18 或更新版本。** 宝塔用户可以在「软件商店」装「Node.js 版本管理器」；其它系统见 [Node.js 下载](https://nodejs.org/zh-cn/download)。用 `node -v` 确认版本。
2. **安装依赖并启动。** 服务器只有一个依赖（`ws`）：

   ```sh
   cd /opt/android-desk-web/node
   npm ci --omit=dev
   PORT=8787 HOST=127.0.0.1 node server.mjs     # 先前台试运行，看到「Web 访问服务器」字样后 Ctrl+C
   ```

   然后让它常驻，两种方式任选：

   - **systemd**（推荐）：使用 `web/deploy/android-desk-web.service`。先用 `which node` 确认 node 路径，必要时修改文件里的 `ExecStart`（宝塔装的 node 在 `/www/server/nodejs/<版本>/bin/node`）。

     ```sh
     sudo cp /opt/android-desk-web/deploy/android-desk-web.service /etc/systemd/system/
     sudo systemctl daemon-reload
     sudo systemctl enable --now android-desk-web
     systemctl status android-desk-web
     ```

   - **pm2**：

     ```sh
     cd /opt/android-desk-web/node
     PORT=8787 HOST=127.0.0.1 pm2 start "node server.mjs" --name android-desk-web
     pm2 save && pm2 startup     # 开机自启，按提示执行它打印的命令
     ```

   可用的环境变量：`PORT`（默认 8787）、`HOST`（默认 `0.0.0.0`，放在反向代理后面时请设成 `127.0.0.1`）、`PUBLIC_DIR`（网页目录，默认 `../public`）。

3. **配置 nginx。** 示例在 `web/deploy/nginx.conf`，关键是 `/ws/` 要带上 WebSocket 升级头，并把读超时调长：

   ```nginx
   location ^~ /ws/ {
       proxy_pass http://127.0.0.1:8787;
       proxy_http_version 1.1;
       proxy_set_header Upgrade $http_upgrade;
       proxy_set_header Connection "upgrade";
       proxy_set_header Host $host;
       proxy_buffering off;
       proxy_read_timeout 1h;
       proxy_send_timeout 1h;
   }

   location / {
       proxy_pass http://127.0.0.1:8787;
       proxy_http_version 1.1;
       proxy_set_header Host $host;
   }
   ```

   **宝塔面板**：
   1. 「网站」→「添加站点」，填域名，PHP 版本选「纯静态」。
   2. 在站点设置的「SSL」里申请 Let's Encrypt 证书，并开启「强制 HTTPS」。
   3. 打开站点设置的「配置文件」，把上面两个 `location` 块粘贴到 `server { }` 里；再删除（或在行首加 `#` 注释掉）宝塔默认带的两段静态文件缓存规则 `location ~ .*\.(gif|jpg|jpeg|png|bmp|swf)$ { … }` 和 `location ~ .*\.(js|css)?$ { … }`。正则规则比 `location /` 优先，不删的话 `/app.js`、`/style.css` 会被当成站点目录里的文件返回 404，页面空白或没有样式。如果配置里本来就有 `location / { … }`，也删掉，避免重复。`.well-known` 相关的规则（证书续期用）保留不动。
   4. 保存，宝塔会检查配置并重载 nginx。

   宝塔自带的「反向代理」功能也能用，但同样要处理上面的静态文件规则，并确认生成的配置里有 `Upgrade` 和 `Connection` 两个头。

   **已经在用 Caddy**：在 Caddyfile 里加一段即可（WebSocket 自动支持，证书自动申请）：

   ```caddyfile
   desk.example.com {
       reverse_proxy 127.0.0.1:8787
   }
   ```

   或者临时用一条命令：`caddy reverse-proxy --from desk.example.com --to 127.0.0.1:8787`。

更新网页：直接覆盖 `public` 目录里的文件即可，服务器每次请求都从磁盘读取，不用重启。更新 `server.mjs` 后需要重启服务（`systemctl restart android-desk-web` 或 `pm2 restart android-desk-web`）。

## D. 其它平台（未测试）

`web/Dockerfile` 是普通的 Node 镜像，监听 `PORT` 环境变量指定的端口（默认 8787），不需要数据库或磁盘。理论上任何能从 Dockerfile 部署、支持 WebSocket 长连接的平台都能运行，例如 Fly.io、Render、Railway：把根目录（或构建上下文）设为 `web`，内部端口设为 8787，再在平台上绑定域名。作者没有在这些平台上测试过。注意：

- 只能跑**一个实例**。房间信息保存在进程内存里，多实例时 Mac 和浏览器可能连到不同实例而互相看不到。
- 有些免费档会在空闲时休眠或限制连接时长，Mac 的长连接会被断开，不适合。

## 在应用里填写服务器地址

打开「小微群控」左栏的「Web 访问」，在「服务器」里填你的网址，例如 `https://desk.example.com`（只写协议和域名，不要带路径），点「保存」，然后打开「开启」开关。

浏览器访问同一个网址，输入应用里显示的令牌即可。Mac 和浏览器必须使用**同一台**服务器。

## 验证

1. 浏览器打开 `https://desk.example.com`，能看到「小微群控」登录页，地址栏显示锁（证书有效）。
2. 应用的「Web 访问」状态变成绿色的「已连接服务器」。
3. 网页里输入令牌后能看到设备列表。

想单独检查 WebSocket 是否打通，可以在任意电脑上执行（64 个 0 是一个空房间，不影响别人）：

```sh
curl -i --http1.1 -m 5 \
  -H "Connection: Upgrade" -H "Upgrade: websocket" \
  -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" \
  "https://desk.example.com/ws/0000000000000000000000000000000000000000000000000000000000000000?role=web"
```

第一行是 `HTTP/1.1 101 Switching Protocols` 就说明正常（随后会因 `-m 5` 超时退出，属正常现象）。返回 `426` 说明请求到了服务器，但反向代理没有转发 WebSocket 升级头。

## 安全须知

- **服务器拿不到令牌。** 浏览器和 Mac 只把令牌的 SHA-256（房间号）发给服务器；登录认证在 WebRTC 直连上用 HMAC 完成。画面和操作也不经过服务器。
- **但服务器提供网页本身。** 能改动服务器文件或 Cloudflare 账号的人，可以把网页换成会偷令牌的版本。请保护好服务器登录、宝塔面板和 Cloudflare 账号（开启两步验证），不要把服务器交给不信任的人管理。
- **令牌等于密码。** 知道令牌的人就能查看和操作所有连到这台 Mac 的手机。令牌泄露后在应用里点「重新生成…」，旧令牌立即失效。不要在不信任的电脑上勾选「在这台设备上记住令牌」。
- 每个房间最多同时连 8 个浏览器，同一令牌只保留最后连上的一台 Mac。可以按方式 A 的建议加速率限制；nginx 也可以用 `limit_req` / `limit_conn` 限制单个 IP。

## 常见问题

**应用显示「连不上服务器」**
- 先在浏览器打开同一网址，确认能看到登录页、证书有效。
- 地址只写 `https://域名`，不要带 `/ws/` 等路径。
- 用上面的 `curl` 检查 WebSocket：得到 `426` 是反向代理没转发升级头（检查 nginx 的 `Upgrade` / `Connection` 两行）；`502` 是 Node 服务器没在运行或端口不对；`404` 一般是请求没有到达本服务器（域名指向或 `location` 配置错误）。

**网页显示电脑端不在线**
- 应用里的「Web 访问」要处于开启状态，并显示「已连接服务器」。
- 应用和浏览器要用同一个服务器地址、同一个令牌（令牌重新生成过的话，浏览器要用新令牌）。
- 应用显示「已被另一台电脑使用同一令牌顶替」：另一台 Mac 用了同一个令牌。每个令牌只能给一台 Mac 用。

**网页打不开或无法登录**
- 用 `http://` 打开（本机 `localhost` 除外）时无法登录，必须用 `https://`。
- 页面没有样式、空白：宝塔默认的静态文件正则规则抢走了 `/app.js`、`/style.css`，见方式 C 第 3 步。
- 同一令牌最多 8 个浏览器同时在线（服务器返回 HTTP 429），超出的会连不上服务器，关掉一些页面再试。

**能登录但一直连不上电脑 / 没有画面**

信令只负责牵线，画面靠浏览器和 Mac 之间的 WebRTC 直连（借助公共 STUN 服务器打洞）。为了不让画面经过任何服务器，本项目**有意不提供 TURN 中继**，所以下列网络环境可能连不上：双方都在对称型 NAT 后面（部分 4G/5G 移动网络、公司或学校网络）、防火墙禁止 UDP。可以尝试：换一个网络（例如手机热点换成 Wi-Fi）、让浏览器和 Mac 在同一局域网、确保双方网络有 IPv6。这和服务器部署在哪里无关。

**服务器重启后怎么办**

不用做任何事。服务器不保存数据，Mac 和网页都会自动重连。
