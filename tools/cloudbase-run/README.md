# CloudBase Run 服务

从待发布的提交执行 `npm ci` 和 `npm run build:cloudbase-run`。产物位于 `.cloudbase-build/weshirt-run`，包含 Dockerfile、锁定依赖、API 入口和前端文件。以该目录作为容器构建上下文。服务监听 `0.0.0.0:9000`，也可设置 `PORT`。HTTP 探针使用 `/healthz`，它只检查进程是否能接收请求。使用 `/api/site` 检查 PostgreSQL 读路径。

| 环境变量 | 用途 |
| --- | --- |
| `CLOUDBASE_ENV_ID` | 现有生产 PostgreSQL 所在的 CloudBase 环境 |
| `WESHIRT_STORAGE_MODE` | 默认 `cloudbase-direct`。运行环境无法获得 PostgreSQL 服务身份时设为 `cloudbase-bridge` |
| `SITE_STORE_URL` / `SITE_STORE_SECRET` | 桥接模式下的站点存储函数地址和独立服务端凭据 |
| `MOBILE_ATOMIC_STORE_URL` / `MOBILE_ATOMIC_STORE_SECRET` | 桥接模式下的原子存储函数地址和独立服务端凭据 |
| `WESHIRT_PUBLIC_ORIGIN` | 当前业务的规范 HTTPS 源地址，用于钉钉回调和应用 URL |
| `WESHIRT_PROXY_HOSTS` | 若网关改写 Host，填入经实测需要接受的精确主机名列表，逗号分隔 |
| `WESHIRT_STAGING_SECRET` | 仅私有预览设置。32 至 128 个 ASCII 字母、数字、短横线或下划线 |
| `AUTH_SECRET`、`ADMIN_TOKEN` 等 | 生产沿用原有服务端配置。保留签名密钥、VAPID 和各通知通道配置以延续会话和订阅 |
| `WESHIRT_RUNTIME_CONFIG_GZIP` | 环境变量大小受限时，可将服务端应用配置 JSON gzip 压缩后转为无填充 Base64URL，仅通过云端运行时变量注入 |

直连模式使用 CloudBase Node SDK 调用 PostgreSQL RPC。桥接模式通过现有的两个 CloudBase HTTPS 函数调用同一数据库，启动时验证官方网关地址和凭据。一次部署固定使用一种存储模式。现有 CloudBase 定时抓取和同步请求继续访问 `/api/cron/ingest` 和 `/api/cron/sync`。容器仅承载 HTTP 服务。

压缩配置会在启动时解包。解包后最多 32 KiB，必须是字符串键值对象。同一变量同时以独立变量和压缩配置提供时，值必须一致。压缩值与原密钥具有相同的保密要求，请仅保存在服务端运行时配置中。

预览模式通过 `Authorization: Bearer <WESHIRT_STAGING_SECRET>` 访问静态页面和匿名只读接口。使用 `GET /__staging/sse` 验证网关是否在结束帧前交付首帧。钉钉回调只开放无参数的重定向验证。测完后从生产环境变量中移除预览密钥。

构建时可把私有发行目录通过 `WESHIRT_OTA_DIR` 提供给打包脚本。目录内的 `latest.json` 使用 `/updates/android/<版本化文件名>.apk`，构建检查大小和 SHA-256。若由 CloudBase 静态托管分发安装包，配置同域的 `/updates/android` 前缀路由，并保持安装包与清单原路径。已发行 Android 客户端要求同域，对下载重定向会报错。
