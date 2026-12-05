# 洗衣助手接口与运行限制

Web 和原生安卓共用 `/api/assistant/*`，主应用仍使用钉钉登录。AI 配置仅总管可改，普通管理员按权限只读；读取配置返回 `keyConfigured`，不会返回密钥。旧配置未显式保存的新字段使用默认值，旧的显式每日、分钟额度继续保留。

## 模型与协议

`GET/PATCH /api/admin/assistant` 使用以下字段：

| 字段 | 说明 |
| --- | --- |
| `protocol` | `responses`、`chat-completions`、`anthropic` |
| `endpoint` | 公网 HTTPS 基础地址或完整接口，按协议自动切换路径 |
| `model` | 模型 ID，可手填 |
| `apiKey` / `clearKey` | 替换或清除服务端密钥，空字符串保留 |
| `reasoningMode` | `auto`、`off`、`on`；自动模式不给未知模型附加思考参数 |
| `reasoningEffort` | `auto/none/minimal/low/medium/high/xhigh/max`，受模型能力约束 |
| `thinkingMode` | Anthropic 的 `auto/adaptive/budget` |
| `modelCapabilities` | 归一化的 `reasoning`、`effortLevels`、`thinkingModes`、`contextWindow` |
| `dailyLimit` | 默认 1000，范围 1–10000，按北京时间重置，按用户提问计数 |
| `minuteLimit` | 默认 30，范围 1–30，每一次模型请求计数，含工具续问及失败尝试 |

`POST /api/admin/assistant/models` 接收临时的 `{ protocol, endpoint, apiKey? }`，不保存配置，留空密钥复用现有服务端密钥。最多 8 秒、3 页、300 个模型；失败时保留输入并允许手填。请求禁止重定向，响应受大小限制，公网地址校验与聊天一致。返回 `{ models: [{ id, name, capabilities }], manualSupported: true }`。上游未声明能力时只推断已知模型的常用能力，其余模型保持未知，管理员可依据供应商文档明确开启。

三套适配器分别维护 Responses `function_call_output`、Chat Completions `tool_call_id`、Anthropic `tool_result`，不会相互混用。Anthropic 使用服务端 `x-api-key`，OpenAI 兼容协议使用 Bearer；所有凭据只随请求发送给所配置端点。不会把推理文本显示为回答。

## 记忆、上下文与只读 MCP

历史记录保留 14 天、最多 256 条，每条不超过 6000 字。单次提问通过 `POST /api/assistant/chat` 或流式接口 `POST /api/assistant/chat/stream` 发送，支持上传单张图片与 `deepThink` 深度思考开关，另提供 `/api/assistant/transcribe` 语音转文字。用户可在设置页通过 `GET/PATCH/DELETE /api/assistant/memory` 开关个人洗衣记忆和备注（最多 500 字），不再提供个人提示词模板接口或自定义 Skills（`skillsEnabled: false`，请求携带 `skillId` 会返回 400）。

每次请求采用 128000 UTF-8 字节作为保守 token 上界，给系统提示、工具定义、工具结果与输出预留空间。达到预算时提取较早用户问题的短片段，并保留最近轮次原文；这是有损提取压缩，不会生成虚构摘要，也不复用旧的机器状态。响应的 `context.compressed` 用于显示压缩提示，`estimatedTokensUpperBound` 是保守上界，不是供应商精确计费 token 数。

只读 MCP 端点 `POST /api/mcp` 使用独立凭据 `ws_mcp.*`（通过 `GET/POST /api/assistant/mcp-token` 查看与重置，每月最多重置 5 次，生成时仅明文展示一次，服务端只存摘要），与主应用登录令牌隔离。MCP 仅暴露两个只读白名单工具：`get_machine_status`（查询当前账号绑定楼栋的实时机器状态，不返回占有人资料）与 `get_my_laundry`（查询当前账号本人的洗衣记录），均严格校验 `assistant.view` 与对应业务权限及楼栋范围，不接受任意服务器、URL、他人用户或跨楼参数，也不提供登记、预约、推送或修改数据工具。

## 并发与部署

生产环境运行在单机 VPS + PostgreSQL 架构，直接复用 PostgreSQL 原子存储（`mobile:limit:*` 命名空间）执行 CAS 分钟额度控制和按用户的限时聊天租约，防止同一账号并发写聊天历史。配额或租约核验失败返回 503，拒绝继续发送上游请求。单次提问最多执行 3 次模型请求，所有请求仍受每分钟上限共同约束。单实例本地开发环境未配置原子存储时沿用进程内锁与常规存储。

如在旧版多实例 CloudBase 环境部署，则通过对应原子存储网关提供跨实例 CAS 一致性；临时管理员口令相关迁移说明见 [临时口令文档](admin-access-codes.md)。

协议依据：[OpenAI Responses](https://developers.openai.com/api/docs/guides/migrate-to-responses)、[OpenAI Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)、[OpenAI Models](https://developers.openai.com/api/reference/resources/models/methods/list)、[Anthropic Messages](https://platform.claude.com/docs/en/api/messages/create)、[Anthropic Models](https://platform.claude.com/docs/en/api/models/list)。兼容端点的可选参数仍应以其自己的模型文档为准。
