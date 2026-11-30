# CloudBase Run 服务

从待发布的提交执行 `npm ci` 和 `npm run build:cloudbase-run`。产物位于 `.cloudbase-build/weshirt-run`，包含 Dockerfile、锁定依赖、API 入口和前端文件。以该目录作为容器构建上下文。服务监听 `0.0.0.0:9000`，也可设置 `PORT`。HTTP 探针使用 `/healthz`，它只检查进程是否能接收请求。使用 `/api/site` 检查 PostgreSQL 读路径。

| 环境变量 | 用途 |
| --- | --- |
| `CLOUDBASE_ENV_ID` | 现有生产 PostgreSQL 所在的 CloudBase 环境 |
| `WESHIRT_PUBLIC_ORIGIN` | 当前业务的规范 HTTPS 源地址，用于钉钉回调和应用 URL |
| `WESHIRT_PROXY_HOSTS` | 若网关改写 Host，填入经实测需要接受的精确主机名列表，逗号分隔 |
| `WESHIRT_STAGING_SECRET` | 仅私有预览设置。32 至 128 个 ASCII 字母、数字、短横线或下划线 |
| `AUTH_SECRET`、`ADMIN_TOKEN` 等 | 生产沿用原有服务端配置。保留签名密钥、VAPID 和各通知通道配置以延续会话和订阅 |

服务使用 CloudBase Node SDK 直接调用已部署的 PostgreSQL RPC。通过服务运行身份或环境中配置的服务端凭据取得数据库角色。现有 CloudBase 定时抓取和同步请求继续访问 `/api/cron/ingest` 和 `/api/cron/sync`。容器仅承载 HTTP 服务。

预览模式通过 `Authorization: Bearer <WESHIRT_STAGING_SECRET>` 访问静态页面和匿名只读接口。使用 `GET /__staging/sse` 验证网关是否在结束帧前交付首帧。钉钉回调只开放无参数的重定向验证。测完后从生产环境变量中移除预览密钥。

构建时可把私有发行目录通过 `WESHIRT_OTA_DIR` 提供给打包脚本。目录内的 `latest.json` 使用 `/updates/android/<版本化文件名>.apk`，构建检查大小和 SHA-256。若由 CloudBase 静态托管分发安装包，配置同域的 `/updates/android` 前缀路由，并保持安装包与清单原路径。已发行 Android 客户端要求同域，对下载重定向会报错。
