# dclaw-vod 运行镜像（自包含，可直接构建）
#
# 说明：
#   1) 直播转码需要 ffmpeg：部分 IPTV 源是 H.264 + MPEG-1 音频(MP2)，
#      浏览器 MSE 不支持 MP2，必须把音频转成 AAC
#   2) 代码与静态资源直接 COPY 进镜像（简单可靠）
#   3) 数据（SQLite/海报缓存/密钥）全部在 /app/data，通过 volume 持久化
FROM node:24-alpine

USER root

# ffmpeg（直播转码）+ tini（正确的信号处理）
# apk 官方源在国内较慢，换阿里云镜像；境外用户可删掉这一行 sed
RUN sed -i 's#dl-cdn.alpinelinux.org#mirrors.aliyun.com#g' /etc/apk/repositories \
 && apk add --no-cache ffmpeg tini

WORKDIR /app

# 先装依赖（利用 Docker 层缓存，代码改动不用重装）
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# 代码与前端静态资源
COPY src ./src
COPY web ./web
COPY admin ./admin

ENV NODE_ENV=production \
    TZ=Asia/Shanghai \
    PORT=18888 \
    HOST=0.0.0.0 \
    DATA_DIR=/app/data \
    WEB_DIST=/app/web

EXPOSE 18888

VOLUME ["/app/data"]

ENTRYPOINT ["/sbin/tini","--"]
CMD ["node","src/index.js"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||18888)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
