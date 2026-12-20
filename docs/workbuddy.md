# WorkBuddy 内置生图 / 生视频：调用方式（逆向记录）

对象：WorkBuddy 桌面版 5.13.2（`cli/product.json` 的 `genieVersion=5.13.2`，commit `396a5079…`，构建于 2026-12-16），安装目录 `D:\workbuddy\versions\5.13.2\`。

## 1. 代码位置

| 文件 | 内容 |
|---|---|
| `resources\app.asar`（解包到 `_extracted\workbuddy\`） | 应用主体 |
| `cli\dist\codebuddy-lite-wb.mjs` | Miora media client：`/miora/v1` 下的 capabilities / uploads / tasks，以及错误处置 `describeMioraError` |
| `main\index.js`、`main\credential-protection.js` | 登录态的落盘加密（`$wbEncrypted`） |
| `~\.workbuddy\plugins\cache\workbuddy-builtin\mcp-miora\<版本>\dist\cli.cjs` | 官方内置的生图 / 生视频 MCP server（ImageGen / VideoGen service）。WorkBuddy 的 agent 实际调用的就是它，本项目的参数校验照它来 |

格式化后的关键片段在 `_rea/snippets/`：`wb-miora-client.js`、`wb-image-gen-service.js`、`wb-video-gen-service.js`、`wb-media-helpers.js`、`wb-credential-protection.js`、`wb-file-authentication-storage.js`、`wb-miora-mcp-cli.cjs`。

## 2. 登录态

- 文件：`~\.workbuddy\auth\workbuddy-desktop.info`（代码取 `auth\` 下最新的 `*.info`）。
- 明文结构：

  ```jsonc
  {
    "auth": { "accessToken": "…", "refreshToken": "…", "tokenType": "…", "domain": "…", "expiresAt": 0, "refreshExpiresAt": 0 },
    "account": { "uin": "…", "nickname": "…" }
  }
  ```

  其中 `accessToken`、`refreshToken`、`nickname` 被包成 `{ "$wbEncrypted": 1, "envelope": "<base64>" }`。
- `envelope` 解 base64 是 JSON：`{ "suite": 1, "keyId": "…", "nonce": "…", "authTag": "…", "ciphertext": "…" }`，AES-256-GCM。
- 密钥是 `SHA-256(atRestSecretKey)`。`atRestSecretKey` 是编译期常量，JS 层拿不到，只能通过定制 Electron 的 native binding `electron_browser_workbuddy_storage` 的 `loggerGet()` 读。
  所以取密钥必须在那份 `WorkBuddy-app.exe` 进程里：用 `ELECTRON_RUN_AS_NODE=1` 让它以 Node 模式执行 `src/providers/workbuddy/build-key-probe.cjs`，不启动应用、不影响正在运行的 WorkBuddy。
- AAD（sym-v1，整值 framing）：

  ```
  "WB-AAD\0" | 0x01 | lp("WBEV1") | lp("sym-v1") | u32(suite) | lp(keyId) | 0x02 | 0x00 | 0x00
  ```

  `lp(s)` 是 4 字节大端长度前缀的 UTF-8 串，`u32` 是 4 字节大端整数。
- 同目录的 `keyblob`（`loadOrCreateKeyblobMasterKey`，`static-v1`，文件级 framing）是另一层主密钥机制；5.13.2 解 `.info` 字段用不到它。
- 用法：`Authorization: Bearer <accessToken>`。`expiresAt` 是毫秒时间戳。

## 3. Miora media API

Base `https://www.workbuddy.cn`，前缀 `/miora/v1`。

| 方法 | 路径 | 请求 | 返回 |
|---|---|---|---|
| GET | `/capabilities` | — | `{ capabilities: [{ key, title, default_model, models: [{ model_id, label, displayName, description, default, capabilities: {…} }] }] }` |
| POST | `/uploads` | `{ mime_type, bytes, sha256 }` | `{ file_key, reused, upload: { url, method, headers } }`；`reused === false` 时再对 `upload.url` 做一次 PUT 传原始字节 |
| POST | `/tasks` | `{ capability, model?, params }`，请求头 `Idempotency-Key` | task 对象 |
| POST | `/tasks/batch-get` | `{ task_ids: […] }` | `{ tasks: […] }` |
| POST | `/tasks/{id}/cancel` | `{}` | — |

- 信封：`{ code, msg, data, error_code, retryable, retry_after_seconds, requestId }`，`code === 0` 为成功。
- 错误码与官方处置（`describeMioraError`）：

  | `error_code` | 处置 |
  |---|---|
  | `INVALID_ARGUMENT` | 改参数重调 |
  | `MODEL_NOT_AVAILABLE` | 换可用模型 |
  | `CONTENT_REJECTED` | 内容审核拒绝，**不要**用同样内容重试 |
  | `QUOTA_EXCEEDED` | 积分不足，不要重试 |
  | `RATE_LIMITED` / `CONCURRENCY_LIMITED` / `UPSTREAM_BUSY` | 稍后至多重试一次 |

- task 对象：

  ```jsonc
  {
    "task_id": "…", "capability": "image.generate", "status": "running",
    "next_poll_after_ms": 1000,
    "artifacts": [{ "kind": "image", "mime_type": "image/png", "url": "https://…", "expired": false }],
    "billing": { "actual_credit": 2.18 },
    "error": { "code": "…", "message": "…", "retryable": false, "requestId": "…" }
  }
  ```

  状态终态 `succeeded` / `failed` / `cancelled`。轮询间隔取 `next_poll_after_ms`，夹在 0.5–10 s。
- `artifacts[].url` 是预签名地址，直接 GET 下载。

## 4. 任务参数（`params`）

### `capability: "image.generate"`

| 字段 | 说明 |
|---|---|
| `prompt` | 必填。长度上限取模型的 `capabilities.promptLengthLimit`（缺省 4000） |
| `references` | 参考图数组，每项是 `/uploads` 返回的 `{ file_key }`。有它即编辑模式，需要模型的 `supportedTools` 含 `edit_image`，数量不超过 `maxReferenceImages` |
| `size` | 精确像素 `"WxH"`，优先级高于下面两个 |
| `resolution` + `aspect_ratio` | 档位（如 `2K`）加比例（如 `16:9`），取值要落在模型的 `allowedResolutions` / `aspectRatios` 里 |
| `n` | 张数，大于 1 时传 |
| `output_format` | `png` / `jpeg` / `webp` |
| `footnote` | 水印开关 |
| `background` | `transparent`，需要 `supportsBackground` |

### `capability: "video.generate"`

| 字段 | 说明 |
|---|---|
| `type` | `text` / `frames` / `reference` |
| `prompt` | 必填 |
| `first_frame`、`last_frame` | `{ file_key }`。`last_frame` 依赖 `first_frame`；两者不能与 reference 类同时用 |
| `reference_images` / `reference_videos` / `reference_audios` | `{ file_key }` 数组，上限 16 / 8 / 8，还要落在模型的 `reference*Range` 内 |
| `seconds` | 时长，落在 `secondsRange` 内 |
| `resolution`、`aspect_ratio` | 同图片 |
| `audio` | 布尔，需要 `supportsAudioControl` |

输入类型：参考图 `image/png`、`image/jpeg`、`image/webp`；输入视频 `video/mp4`、`video/quicktime`；输入音频 `audio/mpeg`、`audio/wav`。
大小上限取模型的 `referenceImagePreprocess.maxSizeBytes`、`inputImageMaxSizeBytes`。

## 5. 实测

- `GET /capabilities` 的脱敏夹具保存在 `tools/fixtures/wb-capabilities.json`（本地原始抓包在 `_rea/wb-capabilities.json`，不提交）。
- 文生图：`hy-image-3.5`，2048×2048，任务 `mmt_<redacted>`，`billing.actual_credit = 2.18`，产物约 6.24 MB 的 PNG（保存在本地 `output/`，不提交）。
- 这个账号看到的模型：图片 `hy-image-3.5`、`hy-image-3.5-preview`、`minimax-image-h3`、`minimax-image-h3-highspeed`、`kling-image-v4`；视频 `minimax-h3`、`custom-model-happywan`、`custom-model-happywan-prime`、`minimax-video-h3-lite`、`minimax-video-h3-highspeed`、`kling-vi…`。以 `wb_models` 的实时结果为准。
- 视频没有实测。
