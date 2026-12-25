# freetoken

[**官方tg频道**](https://t.me/xinglingdefuckds)



将 **chat.deepseek.com 网页版** 包装成 **OpenAI / Anthropic 双协议兼容 API**。

上下文不打在服务端：每条请求都把历史按 `System` / `User:` / `Assistant:` 段落格式拼成一条 prompt 发给模型。**对话、联网搜索与工具调用**（工具调用走 `?tool_use{工具名;{JSON参数}}` 格式，见下文）；**不需要填 Token**，在管理后台填账号密码登录即可；**无自动化注册**。

**架构：登录走真浏览器，转发走逆向接口（hybrid）。**

- **登录**留在 Playwright 里：填表 → 真实点击 → 数美点选 → 邮箱验证码 → 拿到 `userToken`。
  这一步有设备指纹、请求体加密、行为风控，只有真浏览器能稳过。
- **转发**不再经过浏览器：直接打 `chat.deepseek.com` 的内部接口
  （`chat_session/create` → `create_pow_challenge` → `chat/completion` SSE）。
  接口 / PoW / 增量协议见 [逆向日记](/root/dsh/DeepSeek网页接口逆向日记.md)，
  实现见 `src/direct/`。省掉导航、真实点击、DOM 轮询三个环节，

| 模式（`DS_ENGINE`） | 转发通道 | 登录 | 单轮耗时 | 依赖 |
| --- | --- | --- | --- | --- |
| **hybrid**（默认） | 逆向 HTTP 接口 + PoW | Playwright 自动登录 | ~0.6–1.5s | `bin/ds-pow`（Go 构建） |

```
┌──────────────┐  OpenAI HTTP  ┌──────────────┐   HTTP + PoW   ┌───────────────────┐
│ OpenAI 客户端 │ ────────────▶ │  本服务      │ ─────────────▶ │ chat.deepseek.com │
│ (SDK/curl)   │ ◀──────────── │ prompt 拼接  │ ◀───────────── │  内部 /api/v0/*   │
└──────────────┘   SSE 流式    └──────────────┘     SSE patch  └───────────────────┘
                                     │  ▲
                        Playwright 登录 │  │ userToken（只在拿号/换号时）
                                     ▼  │
                              ┌──────────────────┐
                              │ chat.deepseek.com │
                              │  （真浏览器里）    │
                              └──────────────────┘
```

## 特性

- **OpenAI 兼容**：`POST /v1/chat/completions` 非流式 + SSE 流式；增量与最终文本逐字符一致
- **Anthropic 兼容**：`POST /v1/messages`（流式 / 非流式 / thinking 块）+ `count_tokens`，Claude SDK 直接指过来就能用
- 上下文无状态，每个请求都是一次全新对话
- **联网搜索**：请求加 `"search": true` 或后台打开「智能搜索」，走网页版原生搜索
- **超长上下文自动转附件**：超过 165 万字时把较早的对话塞进 `.txt` 附件，用 `ref_file_ids` 注入（见下文）
- **图片输入**：`image_url`（data URL 或 http 链接）→ 自动传成网页附件 → `ref_file_ids`
- 原生「深度思考」默认开启：服务端把模型原生的思考片段映射成 `reasoning_content` / `thinking` 块，**一定排在正文之前**（`DEEPSEEK_THINKING=never` 可关闭）
- **自动登录**：真浏览器填表 → 真实点击「登录」→ 数美点选由 OpenCV 识别 → 邮箱验证码由 IMAP 自动收取 → token 自动写入号池
- 账号级限流保护：发送间隔 + 冷却重试
- **网页控制台**：`/admin`（React + Vite + [mdui 2](https://www.mdui.org)）管状态 / 号池 / 测试 / 日志 / 配置，不用再敲命令
- 无 root 环境（Android 容器）有现成的 Chromium 依赖解包脚本

---

## 快速开始

要求：Node.js ≥ 23.4（用到内置 `node:sqlite`）。

```bash
npm install
npm run pow:build                 # 编译 Go 版 PoW 求解器 → bin/ds-pow（hybrid / direct 必需）
npx playwright install chromium   # 或复用系统 Chromium（BROWSER_EXECUTABLE_PATH）
```

> `bin/ds-pow` 负责解 `create_pow_challenge` 下发的 DeepSeekHashV1 挑战（14.4 万次搜索约 20–30ms）。
> 没有它时 hybrid/direct 会在第一次请求就报「找不到 PoW 求解器」。编译成二进制时它会**内联进二进制**，运行期自动解包到 `$TMPDIR/freetoken-pow/`。
### 1. 登录（全自动，真浏览器）

整条链路都在真浏览器里跑，**不碰任何手写的 HTTP 请求**：

```
填邮箱/密码（CDP 键盘，isTrusted=true）
  → 真实点击「登录」
  → biz_code 14？→ 点「发送验证码」
  → 数美点选（OpenCV 识别 → CDP 真鼠标点击）
  → IMAP 收邮件拿 6 位码 → 填写 → 点「验证并登录」
  → 读 localStorage.userToken → 写入号池
```

```bash
# 环境变量（也可写进 data/config.db，后台设置页能改）
export DS_EMAIL='you@example.com'
export DS_PASSWORD='你的密码'
export MAIL_USER='you@gmail.com'      # 收验证码的邮箱
export MAIL_PASS='xxxx xxxx xxxx xxxx'  # Gmail 应用专用密码，不是登录密码

npm run login                          # 或后台「账号 → 自动登录」
```

掉进 MFA 时它会自己等邮件（默认 120s，`MAIL_CODE_TIMEOUT_MS` 可调），
数美点选是 `select` 那类「点击图中最小的绿色三棱柱」，识别器在 `tools/captcha/shumei_select.py`。

登录成功后会话自动保存进号池（`data/auth.json` / SQLite，0600，已 gitignore），不需要手动填 Token。

### 2. 启动

```bash
npm run up        # 后台启动（detach，日志 data/server.log，pid data/server.pid）
npm run status    # 看状态 / 引擎 / PoW 是否就绪
npm run restart   # 重启（换 token / 改 HOST·PORT·ENGINE 等启动项用；普通设置保存即生效）
npm run down      # 停止
```

前台跑用 `npm start`。

> **如果用 pm2 托管**（`pm2 list` 里能看到 `index`），重启请用 `pm2 restart index`：
> `npm run down` 杀掉进程后会被 pm2 立刻拉起，`npm run up` 则会发现端口已被占用。
> 改完代码后确认进程启动时间晚于文件 mtime，或直接 `pm2 restart index`。

> **网页控制台（推荐）**：先构建一次前端，然后打开 <http://127.0.0.1:8787/admin>：
>
> ```bash
> npm run admin:install   # 安装 web/ 的前端依赖（React + Vite + mdui）
> npm run admin:build     # 构建到 web/dist，服务会自动托管
> ```
>
> 状态、账号登录、号池、测试请求、日志、配置、重启都能在页面里点。
> 如果配置了 `API_KEY`，打开 `/admin` 会弹框要求输入同一个 key（存在浏览器 localStorage，右上角钥匙图标可修改 / 清除）。
> 开发前端时用 `npm run admin:dev`（Vite 会热更新并把 /admin/api、/v1 代理到 8787）。

### 3. 调用

```bash
curl -N http://127.0.0.1:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "deepseek-flash",
    "stream": true,
    "messages": [
      {"role": "system", "content": "你是一个简洁的助手"},
      {"role": "user", "content": "用一句话解释什么是 QUIC"}
    ]
  }'
```

```python
from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:8787/v1", api_key="any")
stream = client.chat.completions.create(
    model="deepseek-flash",
    messages=[{"role": "user", "content": "用一句话解释 QUIC"}],
    stream=True,
)
for chunk in stream:
    print(chunk.choices[0].delta.content or "", end="", flush=True)
```

带图片的请求（支持 `data:` URL 和 http 链接，单张 ≤10MB、最多 8 张）：

```bash
curl -s http://127.0.0.1:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "deepseek-flash",
    "messages": [{
      "role": "user",
      "content": [
        {"type": "text", "text": "这张图是什么颜色？"},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,iVBORw0..."}}
      ]
    }]
  }'
# → 红色
```

### 4. Anthropic（Claude）客户端调用

服务同时实现了 Anthropic Messages API，官方 SDK 直接改 `base_url` 就能用：

```python
from anthropic import Anthropic

client = Anthropic(base_url="http://127.0.0.1:8787", api_key="any")
msg = client.messages.create(
    model="deepseek-flash",
    max_tokens=1024,
    messages=[{"role": "user", "content": "用一句话解释什么是 QUIC"}],
)
print(msg.content[0].text)
```

```bash
# 非流式
curl -s http://127.0.0.1:8787/v1/messages \
  -H "Content-Type: application/json" \
  -H "x-api-key: any" \
  -H "anthropic-version: 2023-06-01" \
  -d '{
    "model": "deepseek-flash",
    "max_tokens": 1024,
    "system": "你是一个简洁的助手",
    "messages": [{"role": "user", "content": "用一句话解释 QUIC"}]
  }'

# 流式 + 工具
curl -N http://127.0.0.1:8787/v1/messages \
  -H "Content-Type: application/json" \
  -H "x-api-key: any" \
  -d '{
    "model": "deepseek-flash",
    "max_tokens": 1024,
    "stream": true,
    "tools": [{"name": "exec_shell", "description": "Exec shell command",
               "input_schema": {"type": "object", "properties": {"command": {"type": "string"}}}}],
    "messages": [{"role": "user", "content": "内核是什么版本"}]
  }'

# token 估算
curl -s http://127.0.0.1:8787/v1/messages/count_tokens \
  -H "Content-Type: application/json" -H "x-api-key: any" \
  -d '{"model":"deepseek-flash","messages":[{"role":"user","content":"你好"}]}'
```

协议映射关系：

| Anthropic | 本服务内部 | 说明 |
| --- | --- | --- |
| `system`（顶层，字符串 / text 块数组） | `## System` | 多条 text 块按换行合并 |
| `content` 里的 `text` 块 | 正文 | |
| `content` 里的 `image` 块（base64 / url） | `image_url` → 网页附件 | 单张 ≤10MB，最多 8 张 |
| `thinking: {type:"enabled"}` | 可选的显式开关（默认已开启原生深度思考） | |
| 响应 `stop_reason` | `end_turn` / `tool_use` | 有工具调用时为 `tool_use`，content 里带 `tool_use` 块 |
| 响应 `thinking` 块 | 网页思考内容 | 流式是 `thinking_delta` |

鉴权同时认 `x-api-key: <key>` 和 `Authorization: Bearer <key>`；错误体是 Anthropic 格式
`{"type":"error","error":{"type","message"}}`。`temperature` / `max_tokens` 等采样字段接受但忽略（网页版调不了）；`tools` / `tool_choice` 正常支持。

端到端自检（会真的访问 DeepSeek）：

```bash
npm run smoke
```

---

## 号池（多账号轮询）

限流是按「窗口内消息条数」算的，跟发送间隔无关，所以靠放慢没用。正确做法是准备多个账号：

在后台「账号」页逐个填账号密码登录即可，会话自动进号池。

行为：

- 请求按轮询分配账号，每个账号有自己的 PoW 缓存、会话池、设备 ID
- 某个账号命中 `rate_limit_reached` → 标记冷却（`ACCOUNT_COOLDOWN_MS`，默认 60s）→ **立刻换下一个账号重试**，不等待
- 某个账号登录态失效 / 上游报错 → **同一个请求里立刻换号重试**，并把坏号停用（登录态失效停用 24h，重新登录或重启后恢复）；
  不会再出现「先撞一次坏号、要客户端重发才能换号，下一次又轮回到坏号」的情况
- 池里全都冷却中：等待不超过 `MAX_COOLDOWN_WAIT_MS`（默认 5s），超过就返回 `429` + `Retry-After`；
  如果全是登录态失效停用的号，直接返回 `503`（提示重新登录）
- `GET /healthz` 里能看到每个账号的可用状态、剩余冷却、请求数、最近一次失败原因（`lastError` / `authFailed`）


## prompt 拼接顺序

历史拼成一条 prompt，顺序固定：客户端 system 在最上面，对话历史（user）在最后。

```
# Messages:
System
  …客户端传入的 system…
User:
  …对话历史…
Assistant:
  …模型历史回答…
User:
  …要回答的问题（离生成位置最近）…
```

历史里的 `assistant.tool_calls` / Anthropic `tool_use` 块回写成 `?tool_use{工具名;{JSON参数}}` 行，
`tool`/`function` 消息和 `tool_result` 块回写成 `Tool:` 开头的结果段。

超长上下文会自动把较早段落拆成 `.txt` 附件用 `ref_file_ids` 注入，正文保留最近段落；
`OVERFLOW_TO_ATTACHMENT=false` 可恢复旧行为（超限直接 413）。

## 工具调用

工具调用走 DeepSeek 网页版实测的 `?tool_use{...}` 格式，OpenAI 与 Anthropic 两条链路都支持。

请求带 `tools` 时，工具声明以规范 JSON 数组注入 system 段（每个工具含完整的
`name` / `description` / `parameters` JSON Schema，含 `type` / `properties` / `required`，
`properties` 每个字段带 `type` 和 `description`）：

```
工具调用规范：使用?tool_use{<name>;<schema>} 调用工具。可用工具如下：
Tools: [
  {
    "name": "Bash",
    "description": "Run a shell command",
    "parameters": {
      "type": "object",
      "properties": {
        "command": { "type": "string", "description": "The command to run" }
      },
      "required": ["command"]
    }
  }
]
需要调用工具时，单独一行输出：?tool_use{<name>;{<JSON参数>}}，……
工具执行结果会以 `Tool:` 开头回喂给你，……
```

模型输出工具调用就是一行（可以多个、可以与正文混排）：

```
?tool_use{Bash;{"command": "ls -la"}}
```

服务端解析后转成标准响应：OpenAI 的 `message.tool_calls` + `finish_reason: "tool_calls"`，
Anthropic 的 `tool_use` content 块 + `stop_reason: "tool_use"`。流式时原始 `?tool_use`
文本不会泄漏给客户端，确认完整后以 `tool_calls` 增量 / `input_json_delta` 发出。

历史回写：`assistant.tool_calls` / `tool_use` 块 → `?tool_use{...}` 行；
`tool` 消息 / `tool_result` 块 → `Tool: <结果>` 段。`tool_choice` 支持
`auto` / `none` / `required`（Anthropic 的 `any`）/ 指定工具名。

没带 `tools` 的请求不注入规范、不解析：模型自发输出的 `?tool_use{...}`
当普通正文原样返回。声明了工具但模型调用了未声明的工具名、或参数不是合法 JSON 时，
该段同样按普通正文处理，不会吞掉内容。

---

## API

| 接口 | 协议 | 说明 |
| --- | --- | --- |
| `POST /v1/chat/completions` | OpenAI | 聊天补全，支持 `stream` / `search`（联网搜索）/ `tools` / `stream_options.include_usage` |
| `POST /v1/completions` | OpenAI | 旧版补全 |
| `POST /v1/messages` | Anthropic | Messages API，支持 `stream` / `thinking` / `tools` |
| `POST /v1/messages/count_tokens` | Anthropic | token 估算（返回 `input_tokens`） |
| `GET /v1/models` | 通用 | 模型列表 |
| `GET /healthz` | 通用 | 健康检查（公开）：引擎、模式、并发、号池数量与可用数、登录态；**不含** token 明细 |
| `GET /` | 通用 | 说明页 |
| `GET /admin` | 控制台 | 网页后台（React + Vite + mdui 2，静态资源由同一进程托管） |

### 后台管理接口

控制台页面在 `/admin`（首次使用先 `npm run admin:install && npm run admin:build`）。
接口都在 `/admin/api/*`，配置了 `API_KEY` 时要求带同一个 key（`Authorization: Bearer <key>` 或 `x-api-key: <key>`）：

| 接口 | 说明 |
| --- | --- |
| `GET /admin/api/overview` | 服务状态 / 账号池 / 运行环境 |
| `GET /admin/api/accounts` | 号池（运行中 + 已保存） |
| `POST /admin/api/login` | 账号密码登录（`{email, password}`），会话自动进号池 |
| `POST /admin/api/accounts/remove` | 删除已保存账号（`{index}`，1 起） |
| `GET /admin/api/config` · `PUT /admin/api/config` | 读写 SQLite `data/config.db`，保存即生效；仅 `HOST` / `PORT` / `ENGINE` / `CONCURRENCY` / `QUEUE_LIMIT` / `WARMUP` 需重启 |
| `GET /admin/api/logs?lines=300` | 读 `data/server.log` 尾部 |
| `POST /admin/api/restart` | 调 `server-ctl restart` 重启服务 |

> 静态页面本身公开，`/admin/api/*` 才鉴权。浏览器端在首次 401 时弹出输入框，
> key 保存在 localStorage（`fuckds-admin-api-key`），右上角钥匙图标可修改 / 清除。

思考：原生深度思考默认开启（`DEEPSEEK_THINKING=always`），服务端把原生思考片段映射成 `reasoning_content`（OpenAI）/ `thinking` 块（Anthropic）。

| 字段 | 行为 |
| --- | --- |
| 图片 `image_url` | ✅ 支持（data URL / http） |
| `stream` | ✅ 真流式 |
| `stream_options.include_usage` | ✅ 末尾 usage（按字符估算；`completion_tokens` 含思考 token，和 OpenAI 口径一致，客户端 tok/s 不会虚低） |
| `tools` / `tool_calls` | ✅ `?tool_use{...}` 格式，见「工具调用」章节 |
| 联网搜索 `search` | ✅ 网页版原生搜索 |
| `reasoning_content` | ✅ 先于 `content` 输出 |
| `temperature` / `top_p` / `max_tokens` / `stop` | ⚠️ 接受但忽略 |
| 图片 / 音频输入 | ❌ 返回 400 |

---

## 配置

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `DS_EMAIL` / `DS_PASSWORD` | – | 登录账号密码（也可在后台「账号」页填） |
| `DEEPSEEK_SEARCH` | `false` | 是否开「智能搜索」 |
| `HOST` / `PORT` | `127.0.0.1` / `8787` | 监听地址 |
| `API_KEY` | 空 | 设置后要求 `Authorization: Bearer <key>`（后台接口也要求同一个 key） |
| `CONCURRENCY` | `1` | 并发请求数 |
| `SEND_INTERVAL_MS` | `4000` | 两次发送的最小间隔 |
| `RATE_LIMIT_BACKOFF_MS` | `4000` | 命中限流后的冷却（按次数递增） |
| `REQUEST_TIMEOUT_MS` | `240000` | 单次请求超时 |
| `PROMPT_AS_ATTACHMENT` | `false` | 正文整包作为 .txt 附件上传、输入框只放引导（默认关=直接填输入框；输入框塞不下时仍由 overflow 拆附件） |
| `DS_ENGINE` | `hybrid` | 引擎模式：`hybrid`（登录用浏览器 + 转发直连，默认且推荐）。旧值 `browser` 已废弃，会自动降级成 `hybrid` |
| `DS_POW_BIN` | `bin/ds-pow` | PoW 求解器路径（`npm run pow:build` 生成） |
| `BROWSER_LOCALE` | `zh-CN` | 浏览器界面语言（自动登录的按钮/文案匹配按它来，中英双语兜底） |
| `SETTLE_MS` | `800` | 浏览器引擎判定生成结束 |
| `REASONING_HOLD_MS` | `900` | 首段正文最多等思考多久 |
| `WARMUP` | `true` | 启动时预热（预热直连的 PoW + 会话） |
| `BROWSER_CAPTURE_WAIT_MS` | `20000` | DOM 判定结束后，最多再等原始流收尾多久（补尾部 token） |
| `MAX_PROMPT_CHARS` | `1650000` | 单次输入框上限；超过就拆附件 |
| `MAX_ATTACHMENT_CHARS` | `2000000` | 拆到附件的上下文上限（字符） |
| `OVERFLOW_TO_ATTACHMENT` | `true` | 超长时转附件；`false` 则超限直接 413 |
| `IDLE_SHUTDOWN_MS` | `900000` | 浏览器引擎空闲回收 |

上面这些（以及日志级别、并发、超时等）大多可以在网页控制台的「设置」页直接改：配置写入 SQLite `data/config.db` 并**即时生效**，只有 `HOST` / `PORT` / `ENGINE` / `CONCURRENCY` / `QUEUE_LIMIT` / `WARMUP` 需要重启。老 `.env` 只会在首次建库（表为空）时迁移一次，之后不再读写；不迁移也可以，所有值都有默认值。默认值说明见 [.env.example](.env.example)。

---

## 目录结构

```
src/
├── engine.mjs            # 引擎装配：登录走浏览器、转发走直连（hybrid / direct）
├── index.mjs             # 启动入口
├── server.mjs            # HTTP 路由 + 两个协议的响应编排
├── chat-runner.mjs       # 协议无关的执行逻辑（超长转附件 / 流式对齐）
├── direct/               # 直连引擎（转发通道）：逆向接口 + PoW + SSE patch
│   ├── client.mjs        # 会话 / PoW / 补全 / 错误映射
│   ├── account-pool.mjs  # 号池：轮询 / 冷却 / 登录失效停用
│   ├── fingerprint.mjs   # 请求头与设备指纹伪装
│   ├── pow.mjs           # Go 求解器（bin/ds-pow）封装
│   └── stream.mjs        # SSE patch 解析
├── browser/              # Playwright：自动登录 / 登录态体检（不再承担转发）
├── config.mjs            # 配置加载 / 热更新映射
├── config-store.mjs      # SQLite 配置存储（data/config.db）
├── prompt/               # prompt 拼接 / 超长转附件
│   ├── special.mjs       # 段落标记
│   ├── build.mjs         # 历史 → 段落 prompt
│   └── overflow.mjs      # 超长转附件
├── admin/                # 网页控制台接口（/admin/api/* + web/dist 静态托管）
├── anthropic/            # Anthropic Messages API（请求归一化 / 块与事件 / SSE）
└── openai/               # OpenAI 协议 / SSE
cmd/powd/main.go          # Go PoW 求解器
web/                      # 后台前端（React + Vite + mdui 2，构建产物 web/dist）
deepseek_hash.go          # DeepSeekHashV1
deepseek_pow.go           # SolvePow / header 组装
```

## 测试

```bash
npm test        # 全部用例（浏览器相关的在没装 Chromium 时自动跳过）
npm run smoke   # 真实接口：非流式 / 流式 / 多轮
```

## 常见问题

**为什么慢 / 怎么更快**
hybrid / direct 单轮约 0.6–1.5s（会话预建 + PoW 预解都在上一轮生成期间做完了，首字只等模型）；
回退到 `DS_ENGINE=browser` 是 2.2–3.5s（导航 + 真实点击 + DOM 轮询）。
原生深度思考默认开启，开启时单轮会多出思考耗时。客户端显示的 tok/s 会把首字延迟算进分母，

**为什么返回 429**
账号有短时消息预算，连发几轮会命中限流。命中后冷却重试，仍失败返回 `429` + `Retry-After`。多准备几个账号轮询最有效。

**图片输入有什么限制**
图片需要在网页里手动上传，服务端不代传。单张 ≤10MB、一条请求最多 8 张。

**页面/接口改版**
改 `src/browser/page-scripts.mjs` 顶部的选择器。

**网页控制台打不开 / 只有一行提示**
前端要先构建：`npm run admin:install && npm run admin:build`，产物在 `web/dist`。
如果看到「控制台还没构建」，按页面上的命令跑一遍即可；开发时也可以用 `npm run admin:dev`。

**配了 API_KEY，怎么访问控制台**
打开 `/admin` 后页面会弹框要求输入 key（和 API 用的是同一个 `API_KEY`），输一次存在浏览器 localStorage；
以后换 key 或清除，点右上角的钥匙图标。也可以在「设置」页修改 `API_KEY`（写入 SQLite，保存后下一次请求即生效），或通过环境变量覆盖。
## 免责声明

本项目只做协议封装，不是 DeepSeek 官方产品。请遵守其服务条款；账号风险（限流、风控、封禁）由使用者自行承担。
## License



---

## 防封（逆向自网页端风控，commit ac4432ce）

风控是**四层**的，真人浏览器主要踩的是后两层：

| 层 | 机制 | 触发码 |
| --- | --- | --- |
| L1 边缘 WAF | AWS WAF（`x-amzn-waf-action: 405=captcha / 202=challenge`）、Cloudflare（`cf-mitigated: challenge`） | 静默 challenge / 弹 captcha |
| L2 协议校验 | PoW（`create_pow_challenge`，带服务端 `signature`，一次性、带 `expire_at`） | `40300` / `40301` |
| L3 人机挑战 | 数美 `smcp.min.js` + hCaptcha + AWS captcha，解完用 `x-ds-challenge-response` 重放 | `40303` / `40304` |
| L4 账号状态机 | IP / 设备 / 账号三级累计 | `40029` IP、`50006` 禁言、`40012` 停用、注册侧 `11` 风险设备 |

服务端判定**不依赖前端埋点**（`/api/v0/telemetry` 那套只补画像），它看的是请求层信号。
所以本工具做了这些（均可配，见 `.env.example`）：

1. **一号一出口**：`DEEPSEEK_PROXIES` 按账号下标粘性绑定（HTTP/HTTPS 代理 CONNECT、SOCKS5 都支持，零依赖实现）。
   命中 `40029` 时把**同出口的所有账号**一起停用 —— 换号对同 IP 无效，只会让风控看到「连续换号」。
2. **设备一致性**：每个 token 固定一个 uuid v4 deviceId（非法历史值会自动重建），
   每个请求都带 `x-device-id` + `x-device-model: ""`（真网页两者都发），
   冷启动按账号懒执行并定期补 `client/settings/report` 回执。
3. **头/版本对齐**：`x-client-version` 跟随网页端（当前 `2.7.1`）、`x-client-locale`、时区偏移。
4. **拟人节奏**：同账号最小间隔 + 抖动，可选长休与活跃时段（`DIRECT_MIN_INTERVAL_MS` 等）。
5. **会话比例**：`DEEPSEEK_SESSION_REUSE=N` 让同一会话连发 N 条，
   避免「会话:消息 = 1:1」这个极强的机器人指纹（默认 0 = 旧行为）。
6. **风控分级处置**：PoW 类原地换 challenge 重试；挑战/封禁/禁言/IP 类给足冷却、不硬撞；
   一次请求最多换 `MAX_ACCOUNT_SWITCHES` 个账号，避免「换号风暴」。
7. **监控**：`GET /healthz` 里能直接看到每个号的 `exit`（出口）、`exitGroup`、`did`、`risks`、`lastRisk`。

仍然做不到的（如实说明）：

- TLS/JA3 指纹仍是 Node 的（真 Chrome 的 ClientHello 需要 curl-impersonate / utls）；
- 撞上 `40303` 时进长冷却，靠自动登录重走一遍（登录链路能自解数美挑战）；
- 封号是一张综合评分表，本工具只是把**已知的加分项逐条消掉**，不承诺「永不封」。



### 会话续聊（像人的关键一步）

旧实现**每条消息都 `chat_session/create` 一个新会话**——真人一个对话聊 N 条，我们是 N 个会话各 1 条，
「会话创建速率」本身就是极强的机器人指纹（线上吊销案例里，`chat_session/create` : `completion` = 1:1 反复出现）。

现在改成真实会话续聊：

- 会话身份 `conversationKey = sha1(调用方提示 + 第一条 user 消息)`，同一段对话稳定不变；
- 引擎记住该会话「已经发到第几条消息」（`consumedCount`）与上一条回复的 `message_id`；
- 续聊时**只把新增消息**拼成 prompt 发出去，`parent_message_id` 指向上一条回复（和网页端完全一致）；
- 一个会话最多 `DEEPSEEK_SESSION_REUSE` 轮（默认 8），到上限才开新会话；
- 前缀对不上（分支/编辑/换话题）→ 自动开新会话发全量，不会把历史重复灌进去。

配合另外三道闸（都在 `.env.example`）：

| 配置 | 默认 | 作用 |
| --- | --- | --- |
| `MAX_PROMPT_CHARS` | 120000 | 单次 prompt 上限，超了把早期上下文转附件 |
| `BIG_PROMPT_CHARS` / `WINDOW_CHARS_LIMIT` | 80000 / 1500000 | 单次过大告警、1 小时累计过大强制长休 |

`/healthz` 的 `usageShape` 字段能直接看到：`requests / bigRequests / throttles / maxPromptChars / windowChars`。
`bigRequests` 长期不为 0，就说明你还在高危形态里。


---

