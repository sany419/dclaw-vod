# dclaw-vod 运行镜像（自包含，可直接构建）
#
# 说明：
#   1) 直播转码需要 ffmpeg：部分 IPTV 源是 H.264 + MPEG-1 音频(MP2)，
#      浏览器 MSE 不支持 MP2，必须把音频转成 AAC
#   2) 代码与静态资源直接 COPY 进镜像（简单可靠）
#   3) 数据（SQLite/海报缓存/密钥）全部在 /app/data，通过 volume 持久化
FROM node:24-alpine

# 构建阶段用 root 装包；运行阶段切到非 root 的 node 用户（uid 1000，见文件末尾）。
# 注意：宿主机挂载的 data/downloads/library 目录需对 uid 1000 可写，
# 老部署升级时如遇权限报错，在宿主机执行 chown -R 1000:1000 ./data ./downloads ./library，
# 或在 compose 里用 user: "原uid:原gid" 覆盖。

# ffmpeg（直播转码）+ tini（正确的信号处理）
# apk 官方源在国内较慢，换阿里云镜像；境外用户可删掉这一行 sed
RUN sed -i 's#dl-cdn.alpinelinux.org#mirrors.aliyun.com#g' /etc/apk/repositories \
 && apk add --no-cache ffmpeg tini

WORKDIR /app

# 先装依赖（利用 Docker 层缓存，代码改动不用重装）
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# 代码与前端静态资源（属主直接给 node，运行期不需要 root 写代码目录）
COPY --chown=node:node src ./src
COPY --chown=node:node web ./web
COPY --chown=node:node admin ./admin

# 数据目录预建并归 node 所有（挂 volume 时宿主机目录权限优先，见上方说明）
RUN mkdir -p /app/data /app/downloads /app/library \
 && chown -R node:node /app/data /app/downloads /app/library

ENV NODE_ENV=production \
    TZ=Asia/Shanghai \
    PORT=18888 \
    HOST=0.0.0.0 \
    DATA_DIR=/app/data \
    WEB_DIST=/app/web

USER node

EXPOSE 18888

VOLUME ["/app/data"]

ENTRYPOINT ["/sbin/tini","--"]
CMD ["node","src/index.js"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||18888)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
