# 部署到 VPS

Web、API、频道 WebSocket 和上游同步共用一个 Node 进程，数据保存在同一台服务器上的 PostgreSQL。Docker Compose 启动 PostgreSQL、应用和 Caddy，Caddy 负责签发 HTTPS 证书。公网只开放 80 和 443 端口。

## 初始化

1. 安装 Docker Engine 与 Docker Compose 2.30 或更新版本。从仓库根目录进入 `tools/vps`。
2. 把 `.env.example` 复制为 `.env`，把 `runtime.env.example` 复制为 `.env.runtime`。两个文件设为仅当前账户可读。填写站点域名，并分别为数据库管理员和应用账户生成不同的 32 字节随机密码，使用十六进制格式。Compose 在应用的 PostgreSQL 连接串中使用应用账户密码，应用始终以 `weshirt_app` 连接。
3. 将原服务的签名密钥、海乐生活数据源、钉钉、推送、内容审核、AI 等仍需使用的运行配置放进 `.env.runtime`。保留现有 `AUTH_SECRET` 且恢复原子存储，可保留尚未过期的登录会话。参考仓库根目录 `.env.example`；各值直接写 `NAME=value`，JSON 保留原样。已有频道网关地址、公开看板地址、CloudBase 存储桥接凭据由本地实例替代。
4. 先执行 `docker compose up -d --build db`。在 `db` 健康后导入业务数据和会话数据，保持 `WESHIRT_SYNC_INTERVAL_SECONDS=0`，确认导入完成再启动 `docker compose up -d --build app`。首次建库时自动执行 PostgreSQL 迁移脚本。数据库容器启动后保留它的卷，容器重建会继续使用该卷。

## 验证并切换域名

从服务器上确认两个服务状态为 `healthy`。在服务器上以真实域名作为 HTTP Host 请求如下接口。命令中的 `laundry.example.org` 替换为配置的域名。

```sh
docker compose ps
docker compose exec app node -e "fetch('http://localhost:9000/api/site',{headers:{host:'laundry.example.org'}}).then(async r=>console.log(r.status, Boolean((await r.json()).name))).catch(()=>process.exit(1))"
```

使用已导入的数据验证洗衣房、频道和个人任务。检查服务器到海乐生活上游的连通性后，设置 `WESHIRT_SYNC_INTERVAL_SECONDS=60`，通过 `docker compose up -d app` 启用定时同步。确认旧环境的同步和通知任务已停，再切换 DNS 到 VPS 并执行 `docker compose up -d proxy`。等待 HTTPS 签发并复测钉钉登录、WebSocket、安卓更新及提醒。旧服务仍在使用 CloudBase 内容审核等外部服务时，将对应外部配置纳入迁移验证。

安卓 APK 和 `latest.json` 放在 `WESHIRT_OTA_DIRECTORY`，保留已有版本号与 APK 签名。下载页地址为 `/download/`，更新清单地址为 `/updates/android/latest.json`。上传 APK 后再原子替换清单并核对哈希，避免客户端读到半个发行包。

原生 VPS 部署可将演示视频放在 `/var/lib/weshirt/demo/WeShirt-demo.mp4`，也可用服务端变量 `WESHIRT_DEMO_VIDEO_FILE` 指定文件位置。应用账号需有读权限，文件留在静态目录之外。由同机 Caddy 转发时，应用从回环代理取得访客 IP。下载页点击播放时签发短期、同源且绑定 IP 的 Cookie，媒体支持单段 Range，并限制签发频率、流量及并发。

## 备份和日志

使用 PostgreSQL 管理用户定期导出两张持久化业务表，并对备份加密后存放到另一台机器。同步保存受保护的运行配置和 OTA 发行包。读取容器日志使用 `docker compose logs --tail 100 app db proxy`。如更改数据库密码，先在 PostgreSQL 内更新对应账户，再更新 Compose 配置并重建应用。首次初始化脚本只在空数据库卷执行。

## 使用 Pigsty 管理 PostgreSQL

使用 Pigsty `meta` 时，先在 Pigsty 配置中调整基础设施的 Nginx 端口，把 80/443 留给 Caddy。应用的同步器使用 PostgreSQL 会话锁，`DATABASE_URL` 直连 PostgreSQL 的 5432 端口。应用与数据库同机时使用回环地址，并限制数据库、Patroni 和 etcd 的外部访问。

在已有 Pigsty PostgreSQL 中，以数据库管理员创建空库 `weshirt`，将应用随机密码放进 `WESHIRT_DATABASE_PASSWORD`，然后从仓库根目录执行下列命令。数据库管理员读取该变量，避免将密码放在参数里。脚本会新建应用专用角色，适合独立实例。

```sh
psql -X -v ON_ERROR_STOP=1 --single-transaction -d weshirt -f tools/vps/postgres/bootstrap.sql
```

导入数据库后，用 `npm ci` 和 `npm run build:vps` 构建应用。原生运行时设置 `WESHIRT_LISTEN_HOST=127.0.0.1`、`PORT=9000`，从仓库根目录以专用服务账号启动。运行配置用受保护的 dotenv 文件保存，可通过命令 `node --env-file=/etc/weshirt/runtime.env tools/vps/index.mjs` 加载。原生 Caddy 配置中的上游地址改为 `127.0.0.1:9000`。发行包放在 `dist/updates/android`，每次构建后从单独保存的发行目录恢复。
