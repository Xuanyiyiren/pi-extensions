# @99percentpeople/pi-codex-api

用 ChatGPT 订阅让 Pi 当前模型直接听音频、复用媒体上传，并提供图片生成与编辑、搜索、Fast 模式和额度查看。**不需要 OpenAI API key**。

[English](README.md)

> **需要 Pi 1.11.0 或更高版本。** 从 0.7.0 升级时请注意：已移除 `codex_ask` 和对应设置，
> 旧配置 `askEnabled` 会被忽略。普通对话和媒体理解直接用当前模型，独立任务请交给已有的 sub-agent 扩展。

## 功能概览

| 工具或命令 | 功能 |
| --- | --- |
| `read` | `openai-codex/gpt-6.3-astra` 在当前会话中直接听音频文件 |
| `codex_image` | 生成或编辑图片，AI 按用途选择背景和 PNG 或 GIF 格式，不覆盖已有文件 |
| `codex_search` | 网页、论文、图片搜索，来源筛选、页面导航、PDF 截图，以及金融、天气、体育和时间查询 |
| `/codex` 或 `/codex usage` | 查看 Codex 套餐、脱敏账户、额度与重置卡 |
| `/codex redeem` | 选择并确认兑换可用的 Codex 额度重置卡 |

`/99settings` 的 **Codex API → Tools** 可分别开关 Search 和 Image。
关闭的工具立即从当前模型提示中移除；已经排队的调用也会在发出请求前检查开关。

## 安装与登录

```bash
pi install npm:@99percentpeople/pi-codex-api
```

Pi 1.11.0 提供两种订阅登录，分别面向不同服务。登录其中一个不会自动授权另一个。

| 功能 | 需要的登录 | 请求目标 |
| --- | --- | --- |
| `openai` 的 Fast 模式和回答详细程度 | `/login openai` → **Sign in with ChatGPT** | 经 Pi 调用 `api.openai.com/v1` Responses API |
| `openai-codex` 的 Fast 模式、回答详细程度、文件引用和 Astra 音频 | `/login openai-codex` → **OpenAI Codex** | 经 Pi 调用 ChatGPT Codex 后端 |
| 搜索、图片、额度、重置卡 | `/login openai-codex` | `chatgpt.com/backend-api` |

`openai` 下填写 API key 不等于 ChatGPT 订阅登录。功能是否开放仍取决于账户与工作区权限。

只有 `openai` OAuth 时，Codex 额度状态和命令不显示，搜索和图片工具会提示需要单独登录
`openai-codex`。不会向这些端点发送 `openai` token，也不会改走付费 API。
从第三方或 API-key 模型调用搜索和图片工具时，需开启 **Other providers**。
这个设置不替代 OAuth 登录，也不会给其他模型增加音频能力。

## 原生音频与文件引用

执行 `/login openai-codex`，在 `/model` 选择 `openai-codex/gpt-6.3-astra`，直接在对话中说：

> 听一下 `audio/before.wav` 和 `audio/after.m4a`，比较两段录音中的背景声和说话节奏。

当前模型对每段音频直接调用 `read`，后续请求在对应工具结果中携带原生 `input_audio`，
保留对话上下文。不调用转写接口、不转码、不切换模型、不开第二个模型会话。
请整段读取，不传行号范围，也不要嵌套在脚本中。按扩展名和文件头识别 WAV、MP3、M4A、WebM 和 Ogg。
编码、时长（每段最多 20 分钟）和解码后的合计大小由服务端判定。

- 音频只存在内存中，最多保留最近 64 次读取、合计 **50 MiB**，超出时淘汰较早的录音。
  Pi 历史只存工具参数和简短回执，不含音频。重新加载、切换分支、登录或模型后，需要时请重新读取。
  重放历史不会自动打开文件。图片仍遵循 Pi 原有的历史保存、缩放和禁用策略。
- 在内置 `openai-codex` 模型的对话中，图片和音频，以及 `codex_image` 编辑用的参考图，
  **单个不小于 256 KiB** 时会尝试上传到 ChatGPT Files，后续改用 `file_id` 引用。
  小文件和 `openai` 的视觉输入仍内联。首次多出创建、二进制上传和确认步骤。上传使用通用文件名；
  签名地址的 PUT 不携带 Pi 凭据、Cookie 或提供商请求头，也不跟随重定向。
- 显式读取文件时仍会核对权限和内容，SSH 读取也一样。媒体类型和字节相同时可复用上传。
  内存最多缓存 64 个 ID，有效期 30 分钟。登录、后端或 Pi 会话变化后不复用旧引用。
  清除本地缓存不等于删除服务器文件，也不决定服务端保留时间。
- 上传入口不存在（404/405/501）时改为内联。上传或权限错误会停止请求。
  模型或编辑接口明确拒绝 ID 时，插件不自动重发；手动再试时该接口改用内联。

## 搜索与引用

所有支持工具调用的模型都能直接使用 `codex_search`。先用 `/login openai-codex` 登录；
从第三方或 API-key 模型调用时，开启 **Other providers** 即可。无需选择搜索模型或保存默认对话模型。

插件直接请求 `POST /backend-api/codex/alpha/search`，不转发会话历史，也不另开模型对话。
该接口要求填写 `model` 字段，并据此判断是否支持论文检索。无论当前对话模型是什么，
插件都在请求中填写 `gpt-6.2-sol`，PDF 预打开也一样。这个字段不会切换当前模型，
也不作为工具参数或设置项。

用 Pi 的工具快捷键（`app.tools.expand`，默认 `Ctrl+O`）统一展开或折叠工具结果。
全屏模式下，点击 `codex_search` 结果只切换这一条。提示跟随实际按键配置。

`codex_search` 折叠时，每次调用显示 **1 行参数、最多 5 行结果**，警告和展开提示也计入上限。
批量查询按操作类型汇总数量，长行按终端可用宽度截短，不自动换行。并行调用分别计算。
来源、页面和结构化查询合计最多预览 **3 项**，混合返回时每类优先显示一项。
多项结果每项占一行，末尾提示还有多少项未显示。展开可查看完整查询列表、链接、摘要和警告。
这些限制只影响显示，不改变发给模型或保存到历史的内容。

`codex_search` 支持以下可选参数：

- `literature_search_query`：最多四条论文检索，支持与 `search_query` 相同的 `q`、`domains`、
  `recency`。可检索 arXiv 正文，不限于题名和摘要。请打开并引用原文。
  插件不限制调用方的模型 ID。服务端拒绝检索时直接返回错误，不自动重试或改用网页搜索。
- `filters`：`allowed_domains`、`blocked_domains` 使用不含协议和路径的域名，对整次请求及 PDF 预打开生效。
  这是服务端搜索筛选条件，不是网络访问控制。单条查询仍可用 `domains`。
- `user_location`：只传用户明确提供的近似位置，如 `{"country":"FR","city":"Toulouse","timezone":"Europe/Paris"}`，
  也可填 `region`。插件不自动定位、不保存位置偏好；参数和其他调用一样可能进入会话历史。
- `image_settings`：配合 `image_query` 请求返回数量 `max_results` 和图片描述 `caption`。

`codex_search` 将网页、论文和图片搜索结果渲染为来源卡片，将页面和结构化查询分别整理显示。
纯搜索会合并原文与不完整的元数据，保留部分失败和未知响应说明；短分隔符或仅换行
分隔时也能解析引用链接。模型输出移除 wordlim 标记和多余空行，保留完整摘要、日期
及所有来源引用编号，包括同一 URL 对应的多个编号。
搜索与 open/click/find/screenshot、time/weather 等混合调用时，同时保留来源卡片、
文档正文和查询卡片。来源引用编号和文档行号可继续
用于页面导航，未识别的结果说明也会保留。
模型侧按类型处理混合结果：来源和 lookup 继续压缩，只有文档块保留原文及导航元数据。
文档正文仅存一份，历史重载时重建卡片；全部模型输出仍受 2,000 行或 50 KB 上限约束。

工具参数 `search_mode` 只接受 `cached`、`indexed`、`live`；`auto` 仅用于用户设置。
省略参数时遵循设置，Auto 默认使用 `indexed`。固定设置优先于单次调用参数，但查询不支持
该模式时会切换到 `indexed`，并在结果中说明；例如 Cached 天气查询和 Live 体育查询。

- 先搜索，再打开返回的 reference ID；直接 URL 可能被后端安全检查拒绝。
- 页面导航每批最多三页。`response_length` 和 `open.lineno` 不保证缩短完整页面正文。
- 天气暂时无数据时只重试一次，再转网页搜索。
- 加密货币使用 `BTC`、`ETH`，不要写 `BTC-USD`。
- NHL standings 不由结构化体育接口提供，应搜索 NHL 官网。
- `finance.market` 只是提示，不能保证解析国际交易所代码。
- 普通搜索输出最多 2,000 行或 50 KB；结构化查询会先压缩，缺失的批量结果会有提示。

扩展通过 Pi 的 `registerMarkdownTransformer` 将回复中的 Codex 引用渲染为带域名的链接。
来源只采纳当前会话分支的 `codex_search` 结果；未知或冲突引用保留 reference ID，不编造 URL。
这只是 Markdown 显示转换，不修改历史、模型上下文、用户消息或代码块；不覆盖 Telegram/Feishu
等外部渲染器。

## 图片生成与编辑

图片模型在 `/99settings → Codex API → Image model` 中选择：

- `gpt-image-2.5-flare`：默认。
- `gpt-image-2.5-sunburst`。
- `gpt-image-2`：兼容选项。

两个新模型 ID 的请求拼装都有 mock 覆盖。**2026-11-09** 的 `openai-codex` OAuth 真实冒烟测试
已成功生成一张 `gpt-image-2.5-sunburst` PNG；Flare 和图片编辑仍未实测。
可用性取决于账户与后端 rollout；新模型被拒绝时可手动选择 `gpt-image-2`。
不会自动换模型重试，避免重复生成或消耗额度。
保留现有尺寸约束、最多五张参考图，以及 `auto` / `low` / `medium` / `high` quality 选项；
不假设公开 Images API 的所有参数都适用于订阅后端。

直接描述图片用途即可，不需要单独开关。AI 每次按用途选择背景和格式，优先遵循你明确指定的要求。
例如，叠加在照片上的贴纸可用透明 PNG，循环转动的加载图标可用 GIF。普通静态图默认输出 PNG。

- `transparent_background`：`true` 请求透明背景，`false` 请求不透明背景，省略时由图片模型决定。
  若后端提供尺寸和背景信息，工具会随保存路径一起显示。
- `gif`：`{}` 使用默认值（9 帧，每帧 200 毫秒）。AI 也可按需指定 `frame_count`（2–16 帧）
  和 `frame_duration_ms`（每帧 20–2,000 毫秒）。编辑动画请用规则网格帧图等静态参考，不要直接传 GIF。

GIF 仍是[官方实验功能](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/features/src/lib.rs)，
能否使用取决于所选图片模型、账户和后端。工具保存前检查文件头，不自动切换模型或重试。

编辑可使用图片文件或最近对话中的图片，两种引用方式不能混用。每次保存使用新路径，不覆盖已有文件。

`codex_image` 的 `referenced_paths`、`output_path` 和音频读取默认限于本地工作区。
启用 SSH Remote 后，直接在远端读写，不在本地暂存。读取远端音频请同步更新 SSH Remote；
插件不会抢占旧版 SSH 或其他扩展的 `read`。图片路径从 SSH Remote 0.8.2 起可在远端账户权限范围内使用当前目录以外的路径，
例如 `../assets/ref.jpg`、`/tmp/result.png` 或 `D:\Exports\result.png`。

随包提供的 `gpt-image-prompts` Skill 适用于 GPT Image 2 和 2.5，涵盖透明边缘、运动轨迹、
无缝循环，以及编辑时要保留的细节。提示词能引导构图，但不保证精确的宽高比或像素尺寸。
如果只需要提示词，不生成图片，可以这样用：

```text
/skill:gpt-image-prompts 帮我写一段提示词，做一个能叠加在照片上、循环转动的加载图标。
```

## 额度与重置卡

输入 `/codex` 后按空格可查看两个子命令及说明，输入 `us` 或 `re` 筛选，再按 Tab 补全。补全不会发起网络请求。

这里显示的是 **Codex 订阅额度**，不是公开 Responses API 的额度。
开启监控后，会话开始或切换模型时读取 WHAM 快照。普通 `openai-codex` 回复优先使用
SSE / WebSocket 的 `codex.rate_limits` 事件更新额度，HTTP 响应头补充数据，
不再为每次回复单独查询额度。状态栏每分钟在本地更新倒计时，额度请求超时为 15 秒。

- 状态栏只显示一个窗口，默认显示周期最短的有效窗口。仅短窗口用尽时，仍显示它的重置倒计时。
  当 Codex 报告限额且最长窗口也已用尽时，改为显示最长窗口的重置时间（如 `Codex weekly limit reached 3d`），
  无论短窗口是否还有额度。长窗口额度恢复后自动切回最短窗口。
- `/codex usage`（或直接执行 `/codex`）刷新套餐、脱敏账户、各窗口剩余额度、重置时间及可用重置卡。
- `/codex redeem` 按到期时间排列并编号，即使名称和到期时间相同也可区分。单卡直接进入确认，默认选项为 **No**。
- 只有 `reset` 表示成功，并显示重置窗口数。`nothing_to_reset`、`no_credit`、`already_redeemed`
  分别提示无需重置、无可用卡、已兑换，不会把 HTTP 200 当作兑换成功。
- 网络失败或结果未知时，先用 `/codex usage` 确认状态。五分钟内重试同一账户的同一张卡会沿用请求 ID。
- 没有对话框 UI 时，需在 10 秒内再次执行命令，确认使用最早过期的卡。
- 命令在确认 `openai-codex` OAuth 后注册。Pi 暂无命令注销 API；同一会话登出后，使用
  `/reload` 或新会话移除先前注册的命令，旧命令执行时仍会重新检查认证。

## 设置

配置保存在 `~/.pi/agent/99extensions.json` 的 `codex-api` 命名空间。

| 设置 | 行为 |
| --- | --- |
| Tools | Search 和 Image 独立开关，默认开启 |
| Fast mode | 默认关闭；向两种订阅文字路径请求 `service_tier: "priority"`，是否支持由模型/账户决定 |
| Answer detail | 默认跟随 provider；可选 Low、Medium、High，作用于普通订阅回复 |
| Usage monitor | 默认开启，只管理 Codex 后台额度状态；关闭不影响已注册的手动命令 |
| Other providers | 默认 **ChatGPT only**；选 Allow 才能从非订阅当前模型调用，仍需相应 OAuth |
| Search mode | Auto、Cached、Indexed、Live；固定模式优先，不支持该模式的查询切换到 Indexed 并提示 |
| Search context | 搜索上下文大小，默认 Medium |
| Image model | 默认 `gpt-image-2.5-flare`，下一次调用生效 |
| Image quality | 默认 Auto |
| Usage poll | 额度未及时更新时的轮询间隔，默认五分钟。修改立即生效；Off 取消待执行的轮询，不影响实时更新或手动刷新 |

Fast/detail 不修改普通 API-key 或第三方请求。`openai` 的回复和响应头不会触发或覆盖 Codex 额度更新。

## 安全与验证范围

- 两种 OAuth 凭据按服务隔离，不写入设置或工具结果。
- 插件复用 Pi 的内置 Codex 请求流和响应解析，附加媒体前核对实际登录、模型和地址，不替换其他扩展注册的提供方。
  媒体请求使用 Pi 的 SSE 传输，避免复用先前登录或后端的连接；其他请求保留 Pi 的传输设置。
- Codex 后端仅向 HTTPS `chatgpt.com` 同源地址发送认证，不允许 URL 用户名/密码或重定向。
- 后端客户端默认发送 `originator: pi` 和运行中 Pi SDK 的 `version`。提供商可覆盖默认头或用 `null` 删除；
  必需的认证头由所选 Codex 凭据重新构造。
- 回归使用真实 Pi 1.11.0 会话、ModelRegistry 与两种 Responses 适配器，HTTP 全部模拟。
  覆盖本地及模拟 SSH 读取、文字与视觉、登录隔离、Fast/detail、SSE 额度更新、轮询与兑换结果，不消耗订阅额度。
  搜索位置、图片搜索设置、图片背景和实验性 GIF 只按 Codex 0.179.0 接口做了离线验证。
- **原生媒体离线验证：** 已核对 Codex `rust-v0.180.0` 的[内容类型](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/protocol/src/models.rs)和[上传协议](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/codex-api/src/files.rs)，
  使用合成数据、Pi 的 Codex 适配器和模拟 HTTP 测试。文件能上传不代表各个接口都接受其 ID，尚未实测真实账户的文件复用和音频能力。
- **单独的线上搜索验证（2026-12-22）：** 带 Pi 版本头时，`gpt-6.2-sol`、`gpt-6.2-astra`、
  `gpt-6.3-astra` 的 Indexed 论文检索成功。直接把 `gpt-5.6-luna` 或 `deepseek-flash` 填入
  请求的 `model` 字段时，网页搜索成功，论文检索返回 HTTP 403。在隔离的 Pi 环境中保留完整
  Codex 模型列表，以 `deepseek-flash` 为当前模型，`codex_search` 一次请求返回 12 条论文引用，
  没有额外模型对话。实测的是搜索服务，不涉及 DeepSeek 推理。
- **此前的真实冒烟测试（2026-11-09）：**使用已有 `openai-codex` OAuth 完成文字、视觉识别、网页搜索与
  打开返回引用、结构化时间查询、WHAM 额度和重置卡只读查询，以及一次 `gpt-image-2.5-sunburst`
  PNG 生成；已检查 PNG 签名和尺寸，视觉调用正确识别了生成图片的内容。
- `openai` ChatGPT OAuth 仍只有 mock 覆盖；Flare、图片编辑、其他搜索查询族、
  priority tier 和重置卡兑换没有在该次实测中验证。未更改登录或设置，也未消耗重置卡。
  实测结果仅代表当次账户能力，不保证所有账户均可用。

要卸载插件，请运行 `pi remove npm:@99percentpeople/pi-codex-api` 并开启新会话。

## 开发与打包

```bash
bun install
bun run lint
node --import tsx --test tests/codex-api.test.ts tests/codex-api-oauth.test.ts tests/codex-api-media.test.ts
bun run check:privacy
bun run check
bun run pack:codex-api
pi -e ./extensions/codex-api/index.ts
```

开发 SDK 固定为 Pi 1.11.0；Pi/runtime 包仍作为 external，由宿主提供。
构建产物位于仓库根目录 `dist/codex-api/`，包含 minified 入口、linked source map、
中英文 README、LICENSE 和图片提示 skill。`pack:codex-api` 仅 dry-run，不发布。
