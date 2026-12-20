# wb-trae-media-mcp

把 **WorkBuddy（腾讯）** 和 **Trae CN（字节）** 内置的生图 / 生视频能力封装成一个 MCP server（stdio）。
其他 agent 接入后，直接用这台电脑上已登录的两个账号生成图片和视频。

调用方式是逆向两款客户端得到的（接口、请求体、登录态解密），过程和证据见 [`docs/`](docs/)。

> **非官方实现。** 两家都没有公开这些接口，客户端一更新就可能失效。
> **每次生成都消耗你账号里的积分**；状态类工具（`media_status`、`wb_models`、任务查询）不消耗。

## 能力状态

| 能力 | 状态 |
|---|---|
| WorkBuddy 文生图 / 参考图编辑 | **已实测**：`hy-image-3.5`，2048×2048 PNG，2.18 积分 |
| WorkBuddy 生视频（文生视频 / 首尾帧 / 参考） | 已实现，**未实测**（视频积分贵，留给你确认后再跑） |
| Trae CN 文生图 | **已实测**：1024×1024 JPEG，带“AI生成”水印 |
| Trae CN 参考图生图 | 已实现，**未跑通**：Trae 的工具接口返回 `4011 rate limit` |
| Trae CN 生视频 | 已实现，**未实测** |

## 运行

要求：Node.js ≥ 22；无第三方依赖；本机已安装并登录 WorkBuddy 桌面版和 / 或 Trae CN（缺一个也能跑，对应工具会报未登录）。

```bash
node src/server.mjs        # 通过 stdin/stdout 讲 MCP，由 MCP 客户端拉起
```

接入 MCP 客户端时登记为一个 stdio server（路径按实际位置改）：

```json
{
  "command": "node",
  "args": ["<path-to-repo>\\src\\server.mjs"],
  "env": { "MEDIA_MCP_OUTPUT_DIR": "<path-to-repo>\\output" }
}
```

- **ZCode**：用户级写在 `~/.zcode/cli/config.json` 的 `mcp.servers` 下，项目级写在 `<项目>/.zcode/config.json` 的 `mcp.servers` 下；也可在“设置 → MCP”里查看状态。
- **其他客户端**（Claude Code、Cursor 等）：放在各自的 `mcpServers` 里，条目内容相同。

## 工具（10 个）

| 工具 | 作用 | 耗积分 |
|---|---|---|
| `media_status` | 两端的安装 / 登录状态、token 过期时间、Trae 剩余积分、WorkBuddy 模型目录 | 否 |
| `wb_models` | WorkBuddy 生图 / 生视频模型及其限制（分辨率、比例、参考数、时长） | 否 |
| `wb_generate_image` | 文生图或参考图编辑；参考图可以是本地路径、http(s) 或 data URL | 是 |
| `wb_generate_video` | 文生视频、首尾帧动画、参考图 / 视频 / 音频驱动 | 是 |
| `wb_task_status` | 查询 WorkBuddy 任务，完成后把结果下载到本地 | 否 |
| `wb_cancel_task` | 取消 WorkBuddy 任务 | 否 |
| `trae_generate_image` | Trae 文生图（1024×1024）；参考图只支持 http(s) URL，且当前被限流 | 是 |
| `trae_usage` | 读 Trae 账号的额度：剩余积分、总额度、已用量、各积分包的用量和到期时间 | 否 |
| `trae_generate_video` | Trae 生视频（Seedance，SSE 流式返回） | 是 |
| `trae_job_status` | 查询 Trae 视频任务并取回结果 | 否 |

约定：

- 生成的文件写到 `output_dir`（默认工作目录下的 `generated-media/`），文件名不会覆盖已有文件。
- 结果里 ≤ 8 MB 的图片会作为 `image` 内容嵌入、视频作为 `resource` 嵌入，同时给出落盘路径。
- 视频和慢任务超过 `wait_seconds` 还没完成时，返回一个任务句柄而不是一直阻塞；用 `wb_task_status` / `trae_job_status` 继续收，**不要重新提交**（会再扣一次积分）。
- Trae 的两个生成工具会在返回里带一行 `credits:`，是调用前后额度读数的差值（`creditsUsed`）。Trae 不提供逐笔账单，读数没变只说明“返回时还没入账”，以 `trae_usage` 为准。
- 所有失败都以 `isError: true` 返回，文本里带稳定的错误码（如 `CONTENT_REJECTED`、`QUOTA_EXCEEDED`、`WB_TOKEN_EXPIRED`）和下一步建议。

## 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `MEDIA_MCP_OUTPUT_DIR` | `<cwd>/generated-media` | 生成文件的默认目录 |
| `WORKBUDDY_APP_EXE` | 自动查找 | `WorkBuddy-app.exe` 的路径（解密登录态要用） |
| `WORKBUDDY_INSTALL_DIR` | `D:\workbuddy`、`C:\workbuddy`、`%LOCALAPPDATA%\Programs\WorkBuddy`… | 安装根目录，下面按 `versions\*` 找 |
| `WORKBUDDY_CONFIG_DIR` | `~/.workbuddy` | WorkBuddy 数据目录 |
| `WORKBUDDY_ENDPOINT` | `https://www.workbuddy.cn` | WorkBuddy 接口域名 |
| `TRAE_APP_DIR` | `D:\Trae\Trae CN`、`%LOCALAPPDATA%\Programs\Trae CN`… | Trae 安装目录（读 `product.json`） |
| `TRAE_STORAGE_JSON` | `%APPDATA%\Trae CN\User\globalStorage\storage.json` | Trae 登录态文件 |
| `TRAE_AGENT_ORIGIN` | 取自 `product.json` | Trae 接口域名（默认 `https://trae-api-cn.mchost.guru`） |
| `TRAE_POLL_INTERVAL_MS` | `5000` | Trae 文生图轮询间隔 |
| `TRAE_UNCONFIRMED_GRACE_MS` | `45000` | Trae 返回既不是占位图、也没有存储 ETag 的内容时，等多久后接受它 |

## 它怎么用你的账号

- **WorkBuddy**：读取 `~/.workbuddy/auth/` 下最新的 `.info` 文件。里面的 token 字段是 AES-256-GCM 加密的，密钥由一个编译期常量派生，这个常量只在 WorkBuddy 自带的 Electron 里。
  本项目用 `ELECTRON_RUN_AS_NODE=1` 把那个 `WorkBuddy-app.exe` 当 Node 跑一个几行的脚本（`src/providers/workbuddy/build-key-probe.cjs`）把常量取出来，
  **不会启动或影响正在运行的 WorkBuddy**。密钥只在内存里，不打印、不落盘。
- **Trae CN**：读取 `%APPDATA%\Trae CN\User\globalStorage\storage.json` 里的登录记录，用客户端自己的 `byteCrypto` 方案解密。
- **token 过期**：打开对应客户端，它会自己刷新；本实现每次调用都重新读盘。项目**不实现** token 刷新（刷新会轮换 refresh token，可能把客户端挤下线）。

## 已知限制

- **Trae 文生图只有 1024×1024**。请求 `2048x2048` 被接口接受，但返回的仍是 1024×1024；harness 里内置工具的 `image_size` 也只有这一个取值。
- **Trae 文生图是异步的**。模型没跑完时接口先回一张写着 “The image is generating… Please refresh page to preview” 的占位图（1832×1832）。本实现识别占位图并轮询到真图为止；生成慢时一次调用会等几十秒到一分钟。
- **Trae 同一 prompt + 尺寸的结果是缓存的**：再次请求返回同一张图，不会重新生成（实测字节相同）。
- **Trae 参考图生图**走另一个接口（`tool_text_to_image`），探测期间触发过 `4011 rate limit`，之后 25 分钟以上一直是这个错误，原因未查明。参考图只支持 URL，本地文件上传没有实现。
- **Trae 查不到逐笔明细**。用 IDE 的登录态只能读到总账（剩余 / 总额度 / 已用，以及每个积分包的用量）；逐条消费记录在官网 [www.trae.cn/personal/usage](https://www.trae.cn/personal/usage) 的“积分用量明细”里，需要浏览器登录，这个项目读不到。
- **Trae 文生图目前没有看到扣积分**：专门做了一次前后读数对照，生成一张新图后 4 分半内余额不变。是这条接口免费还是延迟入账，没有定论。
- **视频两条路径都没有实测**。请求体是照客户端代码拼的，但真实返回格式（尤其 Trae 的 SSE）没见过。
- 协议来自 5.13.2（WorkBuddy）和 3.4.38（Trae CN）；客户端升级后字段或加密方式变了就会失效，需要重新对照。

## 测试

```bash
npm test          # 离线：60 项检查，打的是假后端，不联网、不耗积分
npm run smoke     # 联网但不生成：initialize / tools/list / media_status / wb_models
```

真实生成（会耗积分）：

```bash
node --no-warnings tools/mcp-smoke.mjs --call wb_generate_image '{"prompt":"一只橘猫","output_dir":"D:/tmp/out"}'
node --no-warnings tools/trae-e2e.mjs "黄昏时分的海边白色灯塔"      # Trae，并验证同 prompt 重试不重复生成
```

## 目录

```
src/                     MCP server
  server.mjs             入口
  mcp/protocol.mjs       无依赖的 MCP stdio 协议层
  tools.mjs              10 个工具的定义
  providers/workbuddy/   登录态解密 + Miora 接口 + 参数整形
  providers/trae/        登录态解密 + 接口 + 占位图识别 + 参数整形
tools/                   逆向脚本（PE 分析、上下文搜索…）、离线测试和 fixtures/
docs/                    逆向文档
```

以下本地目录已加入 `.gitignore`，不包含在仓库中：

- `_rea/`：Rea 的输出与本地逆向证据（如 `wb-analyze.json`、抓包样本等，含本机账号信息）
- `_extracted/`：WorkBuddy `app.asar` 的本地解包结果
- `output/`、`generated-media/`：实测生成的本地图片/视频

本仓库不包含任何本机个人登录凭据、token 或账号数据；运行时从当前电脑已登录的客户端本地目录读取。
