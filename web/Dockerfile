# 小微群控 Web 访问：自建服务器镜像（Node.js 版，见 node/server.mjs）。
# 构建上下文是 web/ 目录（需要同时拿到 web/node 和 web/public）：
#   cd web && docker build -t android-desk-web .
#   docker run -d --restart unless-stopped -p 127.0.0.1:8787:8787 android-desk-web
# 镜像只提供 HTTP，HTTPS 交给前面的 Caddy / nginx（见 docker-compose.yml、deploy/）。
FROM node:22-alpine

ENV NODE_ENV=production \
    PORT=8787 \
    HOST=0.0.0.0

WORKDIR /app
COPY node/package.json node/package-lock.json ./node/
RUN cd node && npm ci --omit=dev && npm cache clean --force
COPY node/server.mjs ./node/
COPY public ./public

# 文件归 root 所有、只读；进程以镜像自带的非 root 用户 node 运行。
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/" || exit 1
CMD ["node", "node/server.mjs"]
