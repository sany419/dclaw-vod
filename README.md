# DClaw VOD

自部署的影视库系统：采集、管理、点播、直播，一站式跑在自己的设备上（NAS / 家用服务器 / VPS 均可）。

![tech](https://img.shields.io/badge/node-%3E%3D22.13-green) ![license](https://img.shields.io/badge/license-MIT-blue)

## 功能

- **采集管理**：添加标准苹果 CMS V10 采集接口，定时增量采集 + 深采补历史，自动分类归档
- **点播播放**：HLS 流播放（AES-128 解密代理）、播放签名防盗链、豆瓣评分/海报、全屏竖屏旋转
- **直播 IPTV**：m3u 订阅导入、频道分类、ffmpeg 转码（MP2→AAC，浏览器可播）、核显硬编可选
- **下载到媒体库**：播放页一键把片子下载归档到自己的媒体库目录
- **访问控制**：局域网免密直连、外网访问可选整站口令 + 管理员登录
- **TVBox 接口**：内置 TVBox 格式输出，可直接导入 TVBox 类播放器

## 快速开始

### Docker Compose（推荐）

```bash
git clone https://github.com/sany419/dclaw-vod.git
cd dclaw-vod
mkdir -p data downloads library
docker compose up -d --build
```

浏览器打开 `http://<设备IP>:18888` 即可使用。

> 首次启动的管理员账号密码：未设置 `ADMIN_PASSWORD` 时会自动生成随机密码，打印在容器日志里：
> ```bash
> docker logs dclaw-vod | grep -i password
> ```

### 直接用 Node 运行（不用 Docker）

需要 Node.js ≥ 22.13：

```bash
git clone https://github.com/sany419/dclaw-vod.git
cd dclaw-vod
mkdir -p data downloads library
npm ci --omit=dev
PORT=18888 node src/index.js
```

浏览器打开 `http://localhost:18888` 即可。直播转码需要本机装有 ffmpeg，没有也不影响点播。

### 常用配置（docker-compose.yml）

| 变量 | 说明 | 默认 |
|---|---|---|
| `PORT` | 服务端口 | `18888` |
| `ADMIN_USER` / `ADMIN_PASSWORD` | 首次启动创建的管理员；留空则随机生成并打印在日志 | `admin` / 空 |
| `GATE_USER` / `GATE_PASS` | 整站访问口令（仅对非局域网来源生效），**暴露公网时强烈建议设置** | 空 = 不启用 |
| `LIBRARY_DIR` 挂载 | 影视库根目录，改成你自己的媒体库路径 | `./library` |
| `PLAY_SEG_CACHE_MB` | 播放分片内存缓存大小（MB），0 关闭 | `128` |
| `PLAY_PREFETCH` | 下一分片预取，0 关闭 | 开 |
| `PLAY_M3U8_CACHE_MS` | 播放列表短缓存（毫秒），0 关闭 | `10000` |
| `POSTER_CACHE_MAX_MB` | 海报磁盘缓存上限（MB），超限删最旧，0 不限 | `2048` |
| `RATE_LIMIT` | IP 限流（搜索/播放/登录防刷，局域网豁免），0 关闭 | 开 |
| `FTS_DISABLE` | 关闭搜索全文索引（退回 LIKE） | 关 |

### 直播转码（可选）

把核显挂给容器可启用硬件转码（compose 里已给出注释掉的配置段，取消注释即可）。
没有核显的设备删掉那段也能跑，只是直播转码走 CPU。

## 使用说明

1. 登录管理后台（`/admin`），添加你的采集源接口
2. 触发一次采集，影片入库后自动分类
3. 前台点播、收藏、下载；直播页添加 m3u 订阅即可看电视
4. TVBox 播放器导入站点接口即可在电视盒子上看

## 目录结构

```
├── Dockerfile
├── docker-compose.yml
├── src/          # 服务端（Node.js 原生 http + fastify，SQLite 存储）
├── web/          # 前台页面（原生 JS，无构建步骤）
└── admin/        # 管理后台页面
```

## 技术要点

- Node.js ≥ 22.13（使用内置 `node:sqlite`），依赖极少（fastify + 3 个插件）
- SQLite 单文件存储，数据全部在 `data/` 目录，备份即拷贝
- 前端零构建：改文件 `docker restart` 即生效
- 播放代理支持 HLS AES-128 解密、Referer 伪造、播放签名防外链

## ⚠️ 免责声明

**本项目仅供学习、研究和个人技术交流使用。**

1. 本项目本身是一个通用的媒体库管理工具，**不内置、不分发任何影视内容源、直播源或播放地址**；所有采集接口、直播订阅均由使用者自行添加和配置。
2. 使用者应确保自己的使用行为符合所在国家/地区的法律法规，并尊重内容版权。因使用本项目而产生的一切法律责任与后果，由使用者自行承担，与本项目作者无关。
3. 请勿将本项目用于任何商业用途，或向不特定公众分发受版权保护的内容。
4. 如本项目侵犯了任何第三方权益，请联系作者，我们会第一时间处理。

## License

[MIT](./LICENSE)
