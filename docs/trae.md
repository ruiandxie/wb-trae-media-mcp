# Trae CN 内置生图 / 生视频：调用方式（逆向记录）

对象：Trae CN（VS Code 1.107.1 分支，`appVersion 3.4.38`，`traeVersionCode 20250325`，构建于 2026-12-16），安装目录 `D:\Trae\Trae CN\`。

## 1. 代码位置

| 文件 | 内容 |
|---|---|
| `resources\app\product.json` | `bootConfig.agent.trae.normal` = 接口域名；`bootConfig.agent.appId`；`appVersion`；`traeVersionCode`；`iCubeApp.nativeAppConfig.authProviderId` |
| `resources\app\out\main.js` | 主进程。模块 `out-build/vs/code/electron-main/textToImageRequest.js` 负责给渲染进程发出的图片请求注入签名和登录头 |
| `resources\app\modules\ai-agent\harness.dll` | Rust 写的 agent（379 MB）。内置工具 `generate_image` / `generate_video`，请求结构体和取值都在这里 |
| harness 内的路径字符串 `harness\image-processing\src\processor\compress.rs` | 参考图的压缩、合规审查、上传 |

## 2. 登录态

- 文件 `%APPDATA%\Trae CN\User\globalStorage\storage.json`，键 `iCubeAuthInfo://icube.cloudide`（`icube.cloudide` 来自 `product.json` 的 `authProviderId`），值是 base64 的 byteCrypto 串。**不在** `state.vscdb` 里。
- 明文：`{ token, refreshToken, expiredAt, refreshExpiredAt, userId, userRegion: { region } }`。
- byteCrypto（VS Code 上游 `vs/base/common/byteCrypto` 的改版），解密步骤：
  1. 6 字节头 `74 63 05 10 00 00`（`"tc"` 加版本）。
  2. 接着 32 字节随机 seed，随密文一起存放。
  3. `n = SHA-512(seed) || STATIC`，`STATIC = V1 XOR W1`（两组各 64 字节的常量）；再 `n = SHA-512(n)`；`key = n[0..16]`，`iv = n[16..32]`。
  4. AES-128-CBC 解密其余字节，得到 `SHA-512(明文) || 明文`，校验前 64 字节。
- 常量和实现见 `src/providers/trae/credentials.mjs` 与 `_rea/snippets/trae-byteCrypto.js`。`tools/check-trae-crypto.mjs` 用 Trae 自己的那段函数跑同一个输入做交叉验证，结果一致。
- 用法：`Authorization: Cloud-IDE-JWT <token>`，同时带 `x-ide-token: <token>`、`x-user-region: <region>`。
- 刷新要走带设备证明的 `ExchangeToken` 流程，本实现不做：打开 Trae 它会自己刷新。

## 3. 接口

Base：`https://trae-api-cn.mchost.guru`（取自 `product.json`）。

公共请求头：

| 头 | 值 | 说明 |
|---|---|---|
| `Authorization` | `Cloud-IDE-JWT <token>` | |
| `x-ide-token` | `<token>` | |
| `x-user-region` | `CN` | |
| `x-app-id` | `bootConfig.agent.appId`（`6eefa01c-1036-4c7e-9ca5-d891f63bfcd8`） | **缺了它，所有 `tool_*` 接口都报 `failed to get app config: record not found`** |
| `x-app-version`、`x-ide-version` | `appVersion`（`3.4.38`） | |
| `x-ide-version-code` | `traeVersionCode`（`20250325`） | |

信封：`{ code, message, data }`，`code === 0` 成功；`4001` 是 prompt 为空。

### 3.1 文生图（渲染进程里内联图片的形式）

```http
GET /api/ide/v1/text_to_image?prompt=<prompt>&image_size=1024x1024
x-ide-sign: <md5>
```

- 签名（`textToImageRequest.js`）：`md5(prompt.toLocaleLowerCase() + image_size + "D39&a9..f0+c2-b5e.@")`。
  只覆盖 prompt 和 image_size，别的查询参数不参与；主进程只在请求是 GET、资源类型为 image、同源、路径等于该接口时才注入这个头。
- 行为（实测）：
  - 网关先挂起请求几秒；模型在这几秒内做完就直接返回真图（实测 5.1 s、5.6 s 两例）。
  - 没做完就返回 **HTTP 200 `image/jpeg` 的占位图**：画面是 “The image is generating… Please refresh page to preview”，1832×1832，176,626 字节，
    sha256 `e330cd023298a812503e10a067a3f88e1cbc094f37f6fd2a88fdb6799495b37e`，
    响应头 `cache-control: max-age=2592000`、`x-cache: null`，没有 ETag。样张在 `tools/fixtures/trae-generating-placeholder.jpg`。
  - 真图是 CDN 上的对象：带 `ETag`、`Last-Modified`、`Accept-Ranges`、`Via`、`x-bdcdn-cache-status`。一例里首请求在 04:32:58，图的 `Last-Modified` 是 04:33:59。
  - 结果按 prompt + image_size 缓存：之后带不带额外的查询参数，返回的都是同一个对象（同 ETag、同字节，两次调用 0.2 s 返回）。
- 输出固定是 **1024×1024 的 JPEG，右下角有“AI生成”水印**。请求 `2048x2048` 被接受，但返回的仍是 1024×1024；harness 里 `GenerateImageArgs.image_size` 的默认值也只有 `"1024x1024"`。
- 本实现的判定规则（`src/providers/trae/generating-placeholder.mjs`）：
  整文件 sha256 相同，或 JPEG 帧尺寸是 1832×1832 → 占位图，继续轮询；
  既不是占位图、又没有 `ETag` / `Last-Modified` → 待定，观察 45 s 后带警告接受。

### 3.2 参考图生图（agent 工具用的接口）

```http
POST /api/ide/v1/tool_text_to_image
Content-Type: application/json
```

```jsonc
{
  "prompt": "…", "image_size": "1024x1024", "image_urls": ["https://…"],
  "mode_type": 0, "request_type": "…", "message_origin": "…", "chat_mode": 0,
  "session_id": "…", "conversation_id": "…", "access_type": 0, "watermark": true
}
```

- 字段和类型来自 harness.dll 里 serde 序列化器的字符串表与调用序列（VA `0x1820f1720` 附近）：
  `mode_type`、`chat_mode`、`access_type` 是整数枚举（上面的 `0` 只是占位）；`request_type`、`message_origin`、`session_id`、`conversation_id` 是字符串；`watermark` 是布尔，传 `0` 会 HTTP 400。
- 整数枚举的具体取值没有找到，它们在别处的构造代码里。
- **实测结果**：补上 `x-app-id` 后请求能到模型网关，但一直返回

  ```json
  {"code":3003,"message":"model call failed: LLMRawChatV2 error: code=4011 message=We're sorry, your requests have exceeded the rate limit. Please wait and try again later."}
  ```

  它最早出现在一轮密集探测之后，25 分钟后重试仍然如此，而同一时间 3.1 的文生图正常。原因没有查明。

### 3.3 生视频

```http
POST /api/ide/v1/tool_text_to_video_stream
Accept: text/event-stream
Content-Type: application/json
```

```jsonc
{
  "prompt": "…", "image_urls": ["https://…"], "video_urls": ["https://…"],
  "total_input_video_duration_ms": 4200, "resolution": "720p", "ratio": "16:9", "duration": 5
}
```

- `resolution`：`480p` / `720p` / `1080p` / `4k`。
- `ratio`：`16:9` / `4:3` / `1:1` / `3:4` / `9:16` / `21:9` / `adaptive`。
- 上限（`harness\tools\src\generate_video\input.rs`）：参考图 9 个、参考视频 3 个、时长 15 s（`-1` 表示由后端决定）。
- 返回 SSE 流；输出结构 `GenerateVideoOutput { tos_uri, last_frame_uri, duration }`。
- 客户端自带的处置提示（`lifecycle.rs`）：合规审查拒绝、超时、网络错误时都**不要在本轮重试**。
- 没有实测，SSE 事件的真实格式没有见过。

### 3.4 临时 token（旁支）

`POST https://api.trae.cn/cloudide/api/v3/trae/GenerateTempToken`，请求头 `x-cloudide-token: <token>`，body `{"IDEVersion": "<appVersion>"}`，返回有效期 7 天的临时 JWT。
能成功签发，但它不是 `tool_*` 接口缺的那个 “app config” 关键。

### 3.5 额度 / 用量

IDE 的用量面板和标题栏的积分卡片（workbench 里的 `ICubeUsageService`）只读一个接口，调用免费：

```http
POST {bootConfig.ug.trae.normal}/trae/api/v2/pay/ide_user_ent_usage      (本机即 https://api.trae.cn)
Content-Type: application/json
Authorization: Cloud-IDE-JWT <token>

{ "require_usage": true, "req_source": 1 }        // req_source: 0 官网, 1 IDE, 2 Lite, 3 SoloWeb …
```

响应（节选，按积分计费的账号，数字为示例）：

```jsonc
{
  "is_credits_billing": true,
  "is_dollar_usage_billing": false,
  "total_quota": 1000,
  "total_balance": 800,
  // source 1 = TRAE 积分, 2 = 豆包订阅专属积分
  "balance_summary": [{ "source": 1, "total_balance": 800, "total_quota": 1000 }],
  "usage_summary": { "consumed_amount": 200, "consumption_ratio": 0.2, "total_amount": 1000 },
  "credit_category_summaries": [{ "category": 4, "quota_credits": 1000, "remaining_credits": 800, "earliest_expiring_credits": 50, "earliest_expire_time_ms": 0 }],
  "user_entitlement_pack_list": [
    {
      "display_desc": "签到奖励", "group_name": "每日签到", "status": 1,
      "entitlement_base_info": { "product_type": 2, "quota": { "credits_limit": 100 }, "start_time": 0, "end_time": 0 },
      "usage": { "credits_amount": 100 }
    }
  ],
  "doubao_subscription": { "link_status": 0 }
}
```

- 这是**总账**：每个权益包（免费套餐、每月登录赠送、签到奖励……）的额度和已用量，没有按调用拆分的记录。
- 实测：走 3.1 新生成一张图之后，4 分半内 `total_balance` 和各包的 `credits_amount` 都没有变化。
- 本实现：`src/providers/trae/usage.mjs` 把响应整理成余额、总额度、已用量、各包用量与到期时间，由免费工具 `trae_usage` 返回；每次 Trae 生成前后各读一次，差值作为该次的 `creditsUsed`。

另外两个相关接口，都用不上：

- `GET {agent.domain}/api/ide/v1/get_agent_plan_usage`：工作台 “Agent Plan 额度” 面板（美元计价）用的，只对 `account.scope === BYTEDANCE` 的内部账号开放，普通账号 404。
- `POST {ugApi}/trae/api/v1/pay/query_user_usage_group_by_session`：官网用量明细页的按会话查询（参数 `start_time`、`end_time`、`page_size`、`page_num`、`usage_type`）。IDE 的 token 能通过鉴权，但不带 `usage_type` 时恒返回空列表，带任何试过的取值（整数 0–16、100，若干字符串，布尔）都是 HTTP 400 且没有响应体，没找到能返回记录的参数。

## 4. 没解决的问题

1. `tool_text_to_image` 的 4011：是账号级限流、请求体缺字段导致的降级，还是必须有会话上下文，没有结论。
2. 请求体里整数枚举的取值。
3. 本地参考图上传：`api/v1/multimodal/upload_image`（`UploadImageRequest`，3 个字段），没有逆向。
4. 视频 SSE 的真实事件格式。
5. 逐笔额度明细：`query_user_usage_group_by_session` 的 `usage_type` 取值；以及 3.1 的文生图到底是免费还是延迟入账。
