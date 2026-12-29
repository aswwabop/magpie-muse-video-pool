# 叠号侧 Magpie 桥：设计与实现清单

目标：插件装进 magpie 后，**自动识别本机叠号**；叠号里每个已接入的 Muse 账号自动生成一个名为 **`magpie-muse`** 的旁聊（direct-chat topic）；使用插件/magpie 的 agent 发来的任务由桥自动分配到空闲账号的 `magpie-muse` 旁聊里执行，成片再经 magpie 返回给 agent。

## 现状核查（叠号 v0.8.0 源码）

- 叠号是 Tauri 桌面应用（`com.ldjx.accountmanager`，精简版 `com.ldjx.accountmanager.slim`），账号以 `AccountRecord { provider_id, uuid, alias, auth_state, quota_* }` 存，Muse 的 provider id 是 `muse`。
- 每个账号的单聊是 `CueDirectChatRecord`：一个当前话题（`active_topic_id/title` + `thread_url` + `messages`）加 `archived_topics: Vec<DirectChatTopic>`。话题有 `id/title/thread_url/messages`，所以“给每个账号建一个 magpie-muse 旁聊”在数据模型上就是建一个固定 id 的 topic，不需要新表。
- 现有本地服务有两个，都默认关闭、都要 token：
  - 本地 MCP：`127.0.0.1:19732/mcp`（`mcp_bridge.rs`），`initialize` 返回 `serverInfo.name = "diehao-desktop"`，但只暴露桌面控制工具，不暴露账号聊天。
  - 浏览器桥：`127.0.0.1:17865`（`browser_bridge.rs`），`GET /health` 无鉴权返回 `ok`，其余是给浏览器扩展的 WebSocket。
- 账号聊天只能经 Tauri command 从管理页调用（`send_direct_message` 等都校验 `webview.label() == "manager"`），**没有任何外部进程能直接给账号发消息**。这就是必须在叠号里加一个桥的原因：插件在外部，够不到账号会话。

结论：自动识别现在就能做（插件已实现，见下）；自动建旁聊和自动分配任务需要在叠号里新增一个 Magpie 桥模块，复用现有的 `SessionManager` 发送管线。

## 插件侧（已实现）

`discoverLocalDiehao()` 按顺序探三个回环端口（结果缓存 30 秒，用户显式配置的网关地址永远优先）：

1. `GET http://127.0.0.1:19733/magpie/health` → JSON `{app:"diehao", kind:"magpie-bridge", version, accounts:[{alias, provider, topic}]}`，命中即把网关地址切到 `http://127.0.0.1:19733/v1`，无需用户填地址。
2. `GET http://127.0.0.1:17865/health` → `ok`，证明叠号在运行（浏览器桥已开启）。
3. `POST http://127.0.0.1:19732/mcp` initialize → `diehao-desktop` 或 401，证明叠号在运行（本地 MCP 已开启）。

只命中 2/3 时，用量卡片会写明“叠号在运行，但 Magpie 桥没开”，引导用户去叠号设置里打开，而不是报一个看不懂的连接失败。探针不读账号数据、不读凭据。

## 叠号侧（待实现，照 `mcp_bridge.rs` 的形状加）

新模块 `src-tauri/src/magpie_bridge.rs`，与 `LocalMcpServerRuntime` 同构：设置里一个开关 + 端口（默认 **19733**）+ token（生成后显示给用户填进 magpie 插件登录的 key 栏），只绑 `127.0.0.1`。

### 接口

| 接口 | 鉴权 | 说明 |
| --- | --- | --- |
| `GET /magpie/health` | 无 | 发现用。只回 `{app, kind, version, accounts:[{alias, provider:"muse", topic:"magpie-muse", ready, busy, maxVideoSeconds, quotaPercent}], groups:[{name, members:[alias…]}]}`，不回 cookie 等敏感信息 |
| `GET /v1/models` | Bearer token | `{data:[{id:"muse-video"}]}` |
| `POST /v1/videos` | Bearer token | 建任务：`{model, prompt, input_reference?, seconds?, size?}` → `{id, status:"queued"}`，立即返回，调度器异步分配 |
| `GET /v1/videos/{id}` | Bearer token | `{id, status, account_alias?, url?}`，status ∈ queued/running/completed/failed |
| `GET /v1/videos/{id}/content` | Bearer token | 成片字节（从媒体缓存读文件回吐） |
| `POST /v1/chat/completions` | Bearer token | 可选：聊天形状的任务（插件已能翻译，桥也可以直接支持） |
| `POST /v1/videos/assemble` | Bearer token | 长视频剪辑拼接：`{segment_ids, segments, prompt, seconds}` → 拼好的完整视频 `{id, status, url}`。用 ffmpeg 按分段顺序 concat、统一分辨率/帧率/音轨、加转场与字幕；成片同时落媒体缓存与用户下载目录，agent 页面只展示拼好的那一条，分段清单保留可查 |

### 自动建 `magpie-muse` 旁聊

桥开启时（以及之后每次有新 Muse 账号登录成功时）对每个 `provider_id == muse && auth_state == Authenticated` 的账号执行 `ensure_magpie_topic(uuid)`：

- 在该账号的 `CueDirectChatRecord` 里找 `id == "magpie-muse"` 的 topic（当前话题或 archived 里都没有）→ 新建 `DirectChatTopic { id:"magpie-muse", title:"magpie-muse", thread_url:None, messages:[] }` 放进 `archived_topics`，**不切换用户当前话题**。
- `archive_current_direct_topic` 会把 archived 截断到 30 个，`magpie-muse` 必须豁免截断（pinned），否则会被挤掉、thread_url 丢失。
- 账号级开关：设置里每个 Muse 账号一个“加入 Magpie 号池”勾选，默认关，用户逐个打开，避免主账号被自动卷入。

### 号池账号由用户自己选（三层）

1. **叠号侧勾选（硬边界）**：上面那个“加入 Magpie 号池”勾选决定哪些账号进池，没勾的账号桥永远不会派任务。
2. **叠号分组**：叠号现成的群聊分组（`GroupChatRecord { name, members: Vec<AccountKey> }`）直接当号池分组用。桥的 `/magpie/health` 回 `groups:[{name, members:[alias…]}]`（只含已加入号池的 Muse 成员）；用户在叠号里把小号编进“视频组”，之后增减成员只改分组，不用改 magpie 配置。
3. **magpie 插件登录时选子集**：插件登录多了一栏“号池账号/分组”，填别名或 `@分组名`（如 `小号一, @视频组`），留空 = 全部已加入账号。选择随每次请求以 `x-muse-pool-accounts` / `x-muse-pool-groups` 头（中文别名 percent-encode）和建任务 body 的 `pool_accounts` / `pool_groups` 发给桥。不同 agent 可以用不同登录各选各的子集（比如 Codex 只用视频组、另一个 agent 只用某个小号），magpie 的多账号故障转移再叠一层。
4. **单任务指定（可选）**：建任务 body 可带 `account: "别名"` 把这条任务钉在某个账号上（续聊/复用同一账号上下文时用），不带则由调度器在选定范围内挑。

调度器选号范围 = 已加入账号 ∩（插件选的账号 ∪ 所选分组展开的成员）；选了不存在的账号/分组时插件用量卡片会直接报名字，桥建任务时也应 400 说明，而不是默默用别的账号。

### 任务分配（调度器）

- 任务队列 + 每账号并发 1（视频生成慢且吃额度，并发只会互相拖）。
- 选号策略：空闲且未冷却的账号里，优先额度余量高（`quota_percent` 低）、最近最少用的；任务绑定的账号记在任务记录里，旁聊里能看到是哪条任务。
- 执行：把任务拼成一条消息发进该账号的 `magpie-muse` topic。关键改造是**后台话题执行**：现有 `send_direct_message` 只作用于当前话题，桥不能为了跑任务去切换用户正在看的话题。做法是把发送管线抽成“对指定 topic 发送”：以 topic 的 `thread_url/last_remote_event_id` 为上下文走协议客户端，回复（含 `media` 附件）追加回该 topic 的 `messages`，不碰 active topic。第一版若图省事可以“切换→发送→切回”并加全局锁，但用户正在手动聊天时会闪话题，只适合过渡。
- 消息格式（让旁聊里的人和 Muse 都看得懂，也方便 agent 续聊）：

  ```
  [magpie 任务 vid_xxx · 来自 Codex]
  请生成一段视频：<prompt>
  时长/尺寸：<seconds>/<size>（如有）
  完成后请直接把视频发在这条对话里。
  ```

- 长视频分段：单账号有单段时长上限（如 30 秒，health 里以 `maxVideoSeconds` 声明，插件用量卡片和选账号下拉都会显示）。超过上限的请求由插件切段并行派给不同账号，每段带统一协调 brief（角色/风格/叙事承接）；桥负责把分段剪辑拼成完整视频再返回 agent。分镜拆分可借叠号群聊指挥模式：一个账号当导演拆分镜，其余账号出片段。
- 完成判定：回复消息带 `media` 且类型为 video → 任务 completed，成片落媒体缓存，`/content` 回吐文件；回复是纯文本且命中额度/上限类文案 → 该账号冷却（如 6 小时或到额度重置），任务自动换下一个空闲账号重试（上限 2 次）；超时（如 15 分钟）→ 换号重试，原账号标记忙碌待恢复。
- agent 续聊：任务完成后，agent 可以在同一任务上追加指令（改镜头、续生成），桥把追加消息发进同一个账号的同一个 `magpie-muse` topic，上下文天然连续。

### 安全边界

- 只绑回环地址；除 `/magpie/health` 外全部要 Bearer token，常量时间比较（复用 `browser_bridge::constant_time_eq`）。
- health 不泄露 cookie、邮箱、uuid 全量列表之外的信息；账号只回 alias。
- 号池是用户自己的账号、自己的机器：桥不做账号注册、不做 cookie 导出、不对外提供服务。是否符合 Muse 服务条款、账号被限的风险，设置页开关旁写明。

## 落地顺序

1. ✅ 插件自动发现（探针 + 用量提示），mock 网关可先跑通 magpie 侧。
2. 叠号加 `magpie_bridge.rs`：health + models + videos 三件套 + 设置开关/token，先用一个小号账号手动验证出片。
3. `ensure_magpie_topic` + 后台话题执行 + 调度器/冷却/换号。
4. 账号级加入开关、任务记录页（哪个 agent、哪个账号、成片预览）。
5. 精简版同步同一套改动（端口/identifier 隔离，避免与原版同时运行时抢 19733）。
