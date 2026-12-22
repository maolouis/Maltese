# 桌宠聊天（DSH / 本地模型 / 豆包 CLI）

展开岛屿后切到「聊天」，可以选择三种后端：

- **DSH**：通过本机 DSH CLI 的 `headless` profile 对话，复用已保存的会话。
- **本地模型**：连接本地 OpenAI 兼容服务（Ollama、LM Studio、llama.cpp 等）的 Chat Completions 接口，地址与模型名在聊天设置里手动填写。
- **豆包 CLI**：走本机已登录的 `doubao acp serve`，只做闲聊，不提供工具；安装、超时与安全边界见下文「豆包 CLI 工作方式」。

聊天记录保存在浏览器 `localStorage`（`focusd-island-pet-chat-messages`），DSH 会话 id 保存在 `focusd-island-pet-chat-session`；点右上角垃圾桶会清空这两项。模型后端配置保存在 `maltese-local-chat-settings`，三种后端共用同一份聊天记录。每次请求还会带上当前桌宠形象（小白 / 小鸡毛 / 两只一起），所以切换形象后，新回复会使用对应的性格。

## 聊天没反应？先看模型加载状态（排查第一步）

本机的本地模型服务默认是 **`lazy_load`**：**进程在跑 ≠ 模型已加载**，
`GET /v1/models` 的 `status.value` 会长时间是 `unloaded`，此时发消息会很久没有任何事件。

1. 查状态：`curl http://127.0.0.1:8080/v1/models`，看 `data[0].status.value`（`loaded` / `unloaded`）。
2. 立刻加载：`curl -X POST http://127.0.0.1:8080/load -H "content-type: application/json" -d "{}"`
   （实测冷加载约 26–32s，热加载约 8s）。
3. 重启本地服务：用你自己部署目录里的启动脚本
   （端口占用时它只进监控；先关掉本地模型窗口或 `POST /stop` 再启动）。
4. 空闲卸载：`serve/server.py:4866` 里 `idle_unload_s` 默认 **0 = 从不在空闲后卸载**；
   只有预设里显式配了才会卸。

我们自动做的（不需要用户操作）：
- 打开聊天 / 发送前调用 `ensure_local_model`：发现 `unloaded` 就先 `POST /load`，
  再**每 2s 轮询到 `loaded:true`，上限 240s**；加载期间气泡显示「正在加载本地模型…（已 Ns）」，
  可点「停止生成」取消；
- 聊天打开期间每 4 分钟一次心跳保活，防止预设里配了 `idle_unload_s` 时被卸载；
- 每次 ensure / 加载结果写入 `%APPDATA%\com.maolouis.maltese\local-model.log`，排查时先看它。

## 头像

小狗回复的每一行左边都带当前形象的头像，标题栏和空状态也用同一张；切换形象后立即跟着换。

- 三张头像是从对应角色的 GIF 里截的正面帧，统一裁成 160×160 透明 PNG，放在 `assets/pets/avatars/{xiaobai,xiaojimao,duo}.png`（会随 `assets/pets` 一起打进安装包）。
- 解析走 `src/petAvatars.ts` 的 `petAvatarUrl()`，与 GIF 同一套资源目录逻辑，开发 / 安装路径都能加载。
- 想换头像：直接替换同名 PNG 即可（建议方形、透明底）；小鸡毛和小白各自的头像互不影响。

## 主动聊天（会弹气泡）

在设置 →「感知与陪伴」或独立设置窗口「陪伴与感知」里打开「让模型观察并主动找你聊天」，再选方式和间隔（5–240 分钟，默认 30）。

两种方式：

- **定时**（默认）：每隔设定分钟数说一次。
- **跟随状态**：只有情境变化时才说。「情境」= 前台程序类型 + 是否在播放媒体 + 是否离开电脑（闲置超过 10 分钟）。
  - 情境一变只更新计时，不立刻说话；
  - 新情境稳定 **3 分钟**后才可能开口，避免频繁切应用时不停打扰；
  - 同一个情境只主动说一次；两次之间至少有「最短间隔」（即上面那个分钟数）的冷却。

- 到点且小狗处于**挂机（收起态）**时，读取前台程序、正在播放的音乐、系统闲置时长和当前时间，交给当前后端（本地模型 / DSH）生成一句不超过 30 字的中文关心。
- 生成后弹出只显示正文的云朵聊天气泡。记录位置由两个独立开关控制；**开关关掉只影响记录，气泡仍照常显示**：
  - 「记录到聊天框」默认开：写入 `focusd-island-pet-chat-messages`，下次打开聊天能看到这句话；
  - 「记录到小狗日记」默认关：打开后把这句话写进 `focusd-island-diary-events`（kind=`pet`），日记时间线立即可见。
  - 两个开关独立持久化在 `focusd-island-settings`，支持全开 / 仅聊天框 / 仅日记 / 全关，重启后准确恢复。情绪由现有 GIF 和互动场景表达，不再用「小狗想你了」类标题表达情绪。
- 面板展开或正在聊天时本轮跳过，等回到挂机状态再说，避免打断。
- 模型未配置、调用失败或返回空内容时，用按时间段准备的本地兜底台词，保证气泡照常出现。
- 主动聊天提示词会按当前形象加入《亲爱的小狗》的故事语气。小白是安静细心、略害羞的白色马尔济斯，小鸡毛是活泼黏人、带一点贪吃和撒娇的金黄色小金毛；选择两只一起时保留一静一动的陪伴感。模型不可用时，兜底台词也按形象切换。
- 模型可在正文后附 `[情绪:陪伴]` 或 `[互动:踢球]` 标记。程序会把标记转换为白名单互动，并从气泡正文中移除。没有标记时按前台活动和正文关键词推断情绪。
- 计时基准只在第一次进入挂机时记录；切歌、开关面板等状态变化不会重置它（早期版本会，导致主动聊天几乎不会触发）。

## 《亲爱的小狗》的设定取用

本轮语气调整参考公开书介。故事集把小白和小鸡毛写成白色马尔济斯与金毛组成的好朋狗，内容围绕四季里的日常陪伴、无声默契、寻找幸福和与伙伴互动展开。实现只提取人物关系与情绪方向，不复述具体篇章，主动聊天仍以用户当前窗口、音乐和闲置状态为主要依据。

参考来源：[治愈系顶流来袭！线条小狗首部漫画萌化全宇宙！](https://www.sohu.com/a/894795117_121124734)

## 切换本地模型

1. 打开 **聊天**，点击右上角的模型设置按钮。
2. 选择「本地模型」。
   接口地址和模型名称**默认都是空的**——本地服务是每台机器自己装的，程序不预填任何地址或模型名；
   点下面的 Ollama / LM Studio 预设按钮可以一键填好地址，也可以手动填写。
3. 填写接口地址和模型名称：
   - **Ollama**：`http://127.0.0.1:11434/v1`，模型例如 `qwen2.5:7b`
   - **LM Studio**：`http://127.0.0.1:1234/v1`，模型用 LM Studio 里加载的名称
   - **llama.cpp server**：`http://127.0.0.1:8080/v1`，模型名按服务端 `--model` 配置填写
   - **其它 OpenAI 兼容服务**：按服务自己的地址和模型名填写
4. 点「测试连接」，服务返回模型列表后会显示连接成功，并把模型列表加入输入建议。
5. 发送消息即可。API Key 通常留空；服务开启鉴权时再填。

设置里的「生成参数」会随本地请求发送 `max_tokens`、`temperature`、`top_p`、`enable_thinking`。启用流式输出后，本地服务会通过 SSE 将增量 token 直接显示在桌宠聊天气泡中。

图片按钮位于聊天输入框左侧。图片会以 OpenAI `image_url` 内容块发送给本地服务。当前多模态路径面向本地模型，DSH 后端会提示切换到本地模型。视觉编码是否走 CPU 由本地服务自己的配置决定。

接口地址可以只填服务根地址（如 `http://127.0.0.1:11434`），程序会自动补齐 `/v1/chat/completions`；也可以填完整的 `/v1/chat/completions` 地址。

## 本地模型工作方式

- 前端 `src/PetChat.tsx` 调用原生命令 `local_chat_stream`，传入当前文本、最近 16 条消息、接口地址、模型名、当前形象、生成参数和可选图片。关闭流式输出时回退到 `local_chat`。
- Rust `src-tauri/src/local_chat.rs` 向 `POST <base>/v1/chat/completions` 发送 OpenAI 兼容请求，流式响应通过 `local-chat-stream` 事件逐段转发给前端；连接超时为 25 秒，请求超时为 180 秒。
- 每次请求会带当前形象的桌宠 system prompt，并要求用简体中文、1 到 3 句话回答。小白的设定是安静温柔、细心、略害羞；小鸡毛的设定是活泼、贪吃、爱撒娇；两只一起时，模型必须分别用「小白：」和「小鸡毛：」各说一句，同时保持一静一动的陪伴关系。
- 「测试连接」调用 `local_chat_models`，读取 `<base>/v1/models`；只用于展示模型列表，不会保存服务返回的其他内容。
- 桌宠不再内置任何一台机器专属的模型启动器：T-33 已移除写死本机启动器路径的 `strata_launch` 命令与「启动 Strata」按钮。本地服务由用户自己先启动；`ensure_local_model` 只对 `127.0.0.1/localhost:8080` 做 lazy-load 探测（未加载时 `POST /load` 并轮询），服务没起来时返回未就绪，不会代替用户启动任何外部程序。
- 接口只接受 `http` / `https`。请求从本机直接发到配置的地址，不经过 DSH 或 Maltese 的服务器。

## 本机大模型部署备注（示例，不属于仓库配置）

- 模型文件、tokenizer、engine 与启动配置都在用户自己的部署目录里；桌宠不读取也不写入这些路径。
- 当前示例部署用 Qwen3.6 的 engine：`--max-context 8192 --prefill auto --mtp 2 --vision`。dense 权重和一部分热门专家放入显存，其余专家放入 pinned host memory，再由 CPU worker 与 CUDA kernel 交错处理。
- 12 GB 显卡的自动布局约放入 26 个专家、约 1.90 GiB 专家缓存。Qwen3.6 engine 不接受通用 `--expert-cache`，显式提高 `--expert-vram` 或 `--expert-slots` 可能触发 pinned host memory 分配失败，所以保留自动布局。
- `/health` 报告上下文上限 8192、视觉服务已开启；实时状态用服务自带的 monitor 命令查看。

## DSH 工作方式

- 前端 `src/PetChat.tsx` 调用原生命令 `dsh_chat`，传入用户文本、当前形象和可选 `sessionId`。
- Rust `src-tauri/src/dsh_chat.rs` 启动：

  ```text
  dsh.cmd --patch <headless-credentials.yml> --profile headless --json [--session-id <id>] <prompt>
  ```

  `--patch` 必须放在 profile 名之前，否则会被 headless 当成未知 app 参数。命令用 `CREATE_NO_WINDOW`，不弹终端，120 秒超时。

- 默认 headless profile 关闭了 `credentials`、`authorization`、`deepseek-account` 模块。首次调用时在应用数据目录写入 patch 文件，让 headless 读到 DSH 已保存的凭据；不复制、不打印、不上传密钥。
- patch 里还会把默认模型指到 `provider: deepseek-account` + `model: deepseek-flash`。headless 默认的 `deepseek-official` 路由需要 `DEEPSEEK_API_KEY`，没配过的机器会直接报 `MISSING_CREDENTIAL`，聊天完全用不了；改用桌面端登录后的账号路由即可正常对话。
- 解析 NDJSON：`session` 取 `sessionId`，`final` 取最终文本；没有 `final` 时回退到最后一个 `text`。空回复会报错，由界面显示。
- `sessionId` 让 DSH 复用同一会话；CLI 返回新 id 时前端自动更新。会话不存在等错误由后端清空 id 后重试一次。

## 豆包 CLI 工作方式

- T-43 起：**新装默认后端是豆包 CLI**（`DEFAULT_LOCAL_CHAT.backend = "doubao"`），但老用户不静默切换——首次读取聊天配置时写一次性标记 `maltese-chat-default-decision-v1`：已有 `maltese-local-chat-settings` 或任意旧应用数据（`focusd-island-settings` / `-todos` / `-position` / `-locale` / 聊天记录等）判为 `legacy`，保留原 backend；全干净的 profile 才是 `new`，默认豆包。判定在 `App.tsx` 的 `loadSettings()` 里、任何保存设置 effect 之前完成。
- 聊天设置里把模型后端切到「豆包 CLI」。前端 `src/PetChat.tsx` 调 `doubao_chat` / `doubao_chat_cancel`；Rust `src-tauri/src/doubao_chat.rs` 负责超时、取消和进程树回收，`doubao_acp.rs` 只做 ACP 协议收发，`doubao_stream.rs` 管流式事件。
- 逐行解析的容错边界（`doubao_stream::classify_line` / `feed_line`）：空行跳过；非空但不是 JSON 的行（CLI 横幅、进度条、调试输出、被截断的半行）**跳过并留痕到 `StreamState.noise_lines`（最多 16 行），绝不 panic**；合法 JSON 一律照常进 `apply_event`，混排流里噪声不会吞掉后续事件。`saw_output` 只由非空行置位，用来区分「CLI 一行没写」和「CLI 在跑但没答」。`doubao model list --json` 的读取也走同一套归类，避免各调用点各写一份 `match from_str`。
- 先决条件：本机安装豆包 CLI（`npm install -g @bytedance/doubao-cli`）并执行过 `doubao login`。设置页/聊天错误区现在提供完整引导：「安装豆包 CLI」只打开[官方 npm 包页](https://www.npmjs.com/package/@bytedance/doubao-cli)并支持复制固定安装命令，**不自动执行任何 npm/shell**；「登录豆包 CLI」调用 Rust `doubao_cli_login()`，在 Windows 新控制台（`CREATE_NEW_CONSOLE`）用 `cmd.exe /C ""<cli>" login"` 跑固定 `doubao login`（cmd 直接等待 CLI，退出码原样回传，5 秒内非 0 退出立即通知前端，不再空等 180 秒），前端每 2 秒串行轮询 `doubao_cli_probe(true)`、最长 180 秒，成功后无需重启即更新状态。状态显示版本/路径/登录态（实测 `doubao 2.38.4`，路径中的用户目录脱敏为 `C:\Users\<user>`），不展示 `auth status` 原文；聊天窗错误条会同步展示早退 code 与升级建议，并立即恢复登录按钮。
- `doubao_cli_probe` 带两层 60 秒缓存（前端内存 + Rust `Mutex<TimedProbeCache>`）；`force=true` 绕过缓存并复用已缓存的 path/version，只重跑 `auth status`，把登录轮询从两命令降到一命令。成功后 `emit("maltese-doubao-cli-status")`，主聊天窗与独立设置窗共享同一份状态。发送前只拦截「明确未安装 / 明确未登录」，登录状态未知或探测失败一律允许尝试；错误区按 `CHAT_DOUBAO_MISSING/AUTH/EXIT/PROTOCOL/ERROR/TIMEOUT` 给「安装 / 登录 / 重新检查」动作，并始终保留「改用 DSH / 本地模型」入口。
- 启动命令先不带 `--permission-mode` 做 ACP 模式发现：优先 `default`，受限账号才按档位条件回退 `auto`，永不使用 `bypass_permissions` / `-y`；随后按会话声明的 `configOptions` 下发参数。T-35 起：模型不再手填自由文本，而是从本机 `doubao model list --json` 的实际清单里搜索/下拉选择（设置页与聊天栏共用 `src/DoubaoModelPicker.tsx`，数据来自只读命令 `doubao_model_catalog`，3 分钟缓存、失败降级不阻塞启动）；**留空 = 跟随 CLI 默认（最稳）**。推理强度只在 CLI + 该模型都明确声明支持后才下发：`session/new` 的 effort 是全局五档，但每个模型 `efforts` 不同（如 GLM 5.4 只有 low/high/max），不支持时自动回退「跟随 CLI」并在消息下附非阻断提示，聊天不会中断。`session/load`（续聊）不返回 `configOptions` 时，先用 `doubao model list` 校验所选模型；清单也拿不到就**不下发未经校验的 model / effort**，直接走 CLI 默认并记录降级说明。
- 参数被拒时的错误文案必须含「当前值 + 可用值（列表或无声明说明）+ 下一步」，由 `src-tauri/src/doubao_acp.rs` 的 `model_error` / effort 提示和 `src/chatGuard.ts` 的 `doubaoArgumentMessage` 共同保证，不再用一句通用指引盖掉细节。
- 安全边界：ACP 下所有工具调用先经过四档门禁（严格默认拒绝、只读/读写按白名单、全部档仍受审计与自保护）；`session/request_permission` 只允许 `allow_once`，收到拒绝即 `session/cancel` 并按档位 0ms/200ms 强杀。聊天工作目录固定为 `<数据目录>\doubao-chat`，不接受调用方传入目录。四档配置、确认流程与审计字段见 [agent-permissions.md](agent-permissions.md)。
- 超时与取消：启动握手 20 秒、首正文 45 秒、输出后空窗 45 秒、单轮总 240 秒；前端另有 300 秒总上限（两端口径待统一，见 [TODO T-23](TODO.md)）。「停止生成」会发 `session/cancel` 再杀进程树，已经生成的部分保留。
- 能力边界：豆包后端只做闲聊，不支持图片输入，也不提供文件 / 命令 / 技能工具；需要这些能力请切 DSH 或本地模型。
- 小狗人设：聊天头部可选「跟随当前形象（默认）/ 小白 / 小鸡毛 / 双狗 / 纯助手（关闭人设）」。关闭时前端传 `assistant` 哨兵，豆包 CLI、DSH、本地模型三个后端统一切纯助手 system prompt，不再拼小狗后缀或贴纸指令；默认 follow 保持原角色。选择按发送这一刻读取，存 `localStorage` 的 `maltese-dog-persona`。
- 常见错误码由界面转成下一步提示：`CHAT_DOUBAO_AUTH`（未登录）、`CHAT_DOUBAO_MISSING`（未安装）、`CHAT_DOUBAO_ARGUMENTS`（模型 / 强度参数不被接受，文案带当前值、可用值与下一步操作）、`CHAT_DOUBAO_EXIT`（进程异常退出）、`CHAT_DOUBAO_PROTOCOL`（ACP 协议不匹配）、`CHAT_DOUBAO_BUSY`（正忙）、`CHAT_DOUBAO_TIMEOUT`（超时）。`CHAT_DOUBAO_EXIT` / `CHAT_DOUBAO_PROTOCOL` 标记 `notDsh`，DSH / 本地模型的空窗超时回落到 `CHAT_TIMEOUT`，不会被豆包规则误判。

> 状态：T-16 的初版接入为 `8466733` + `65db433`；2.0.8 又合入 `15e70f1` / `79d73af`（五档强度、模型快捷区、小狗人设开关），以及 T-19-S1 `aecde73`、T-25 `49c7e16`。当前 `main` 已包含这些提交，发布走独立发版流程。

## Agent 四档权限与审计日志（T-46，2026-12-10）

- 设置页「Agent 权限」按接入 CLI 分键（`byCli.doubao` / `dsh` / `local`），策略文件是 `<data_root>\agent-permissions.json`；文件缺失、损坏、版本未知或字段缺失一律 fail-closed 回落到 `strict`，老用户升级不会静默获得工具权限。
- 四档：严格（默认，拒绝全部工具）、只读（工作区 + 设置页添加的授权只读目录的 read/search/think）、读写（工作区内 read/search/think/edit）、全部（跟随 CLI 非 bypass 模式）。DSH / 本地模型没有工具协议，代码层只接受 `strict`，UI 置灰说明。
- 「全部」须经风险清单、勾选、输入「全部权限」、后端至少 5 秒计时和 60 秒一次性 token 确认；应用重启后必须重新确认，聊天红条可一键降级为严格。
- 工具写路径与提供的路径参数会拦截自保护目录，但命令执行不等价于 OS 沙箱，命令可能间接访问受保护目录；请自行核对命令风险并在用完后降级。
- 路径严格规范化（拒绝 `..` / UNC / 设备路径 / ADS / 环境变量 / 尾部点空格）；只读和读写档限制读取范围，全部档可读取工作区外目录。敏感和系统目录的工具写入仍被拦截。
- 审计落盘 `<data_root>\agent-audit\audit-YYYYMMDD[-N].jsonl`：append-only、8MB 分片、30 天/200MB 清理、SHA-256 哈希链 + `audit-head.json`。只记工具名/kind/脱敏参数摘要/占位路径/决策原因/结果/耗时，不记 prompt、回复正文、文件内容、`rawInput` 原文、token 或完整用户目录。
- 审计不可写时，非严格档本轮强制退回严格并提示；任何档位都不能通过工具改写审计或策略文件。设置页可筛选、校验完整性、导出到 `agent-audit\exports` 并打开、二次确认清空。
- G1：没有前置 `tool_call` 的迟到 `tool_call_update` 记 `late_violation` 并提示；G2：Agent 自行切换到超档位模式记 `mode_violation`，立即 `session/cancel` + 强杀；G3：用户可见的 `ToolCallInfo` 摘要只显示标题与「涉及 N 个路径」，不泄露完整用户目录。

## 形象与聊天提示词

- `src/petCharacters.ts` 是前端唯一的形象来源，`usePetCharacter()` 将当前选择同步到聊天组件。
- `src-tauri/src/dsh_chat.rs`、`local_chat.rs`、`doubao_chat.rs` 都根据 `character` 生成 system prompt；关闭小狗人设时前端传 `assistant` 哨兵，三个后端统一走纯助手提示词。未知值回退到小白，避免旧客户端或异常调用导致聊天不可用。

## 配置覆盖

| 变量 | 作用 |
| --- | --- |
| `MALTESE_DSH_CLI` | 指定 `dsh.cmd` 绝对路径，优先于自动探测 |
| `MALTESE_DSH_CHAT_PATCH` | 指定凭据 patch 文件，跳过自动生成 |
| `MALTESE_DOUBAO_CLI` | 指定 `doubao.exe` 绝对路径，优先于自动探测（状态页会显示实际路径供核对） |

自动探测顺序：`%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`、`E:\dsh\resources\runtime\cli\bin\dsh.cmd`、`C:\Program Files\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`。

## 边界

- DSH 需要本机已安装并登录；本地模型需要对应的本地服务已启动；豆包 CLI 需要本机已安装并执行过 `doubao login`。连接失败时聊天页会显示具体地址和错误，不影响宠物其他功能。
- DSH 的消息会发送给其当前配置的模型提供方；本地模型的消息只发送到填写的地址；豆包 CLI 的消息发送给当前登录的豆包账号。
- 本地模型的 API Key 只保存在本机 `localStorage`，请求时通过 `Authorization: Bearer` 发给配置的服务；不会上传到 GitHub 或 Maltese 服务器。
- 本功能不注入 DSH GUI 进程，也不依赖 GUI 是否打开。


## 2026-11-14 小狗技能扩展（六项）

新增/调整的技能动作（`src/petSkills.ts`，默认全部开启，可在技能设置里关）：

| 动作 | 用途 | 触发话术示例 |
| --- | --- | --- |
| `todo_start` | 开始给待办计时，没有这条待办就新建；其它进行中的待办自动暂停 | 「我要开始学雅思口语」 |
| `todo_pause` | 暂停计时并累计时长 | 「休息一下」「暂停雅思」 |
| `diary_add` | 写进今天的时间线日记 | 「记一下今天…」 |
| `diary_read` | 读出今天记了什么 | 「今天都记了什么」 |
| `music_play` | 播放系统当前播放器；一个播放器都没有时尝试唤起音乐软件 | 「帮我播放音乐」 |
| `open_app` | 改为「开始菜单应用 + 桌面/开始菜单 exe、lnk」双通道匹配打开 | 「打开微信」 |
| `pet_settings` | 调整小狗自己的设置，目前支持形象（小白/小鸡毛/双狗） | 「换成小鸡毛」 |
| `web_search` | 联网搜资料，再由模型整理成回答 | 「帮我查一下…」 |

实现要点：

- 待办/日记直接写主窗口同一份 localStorage（`focusd-island-todos`、
  `focusd-island-active-todo`、`focusd-island-diary-events`），并派发
  `maltese-todos-updated` / `maltese-diary-updated`；`App.tsx` 监听这两个事件即时刷新，
  因为之前同窗口写入不会触发 `storage` 事件，技能改了数据面板却不动。
- `web_search` 是新增 Rust 命令（`src-tauri/src/web_search.rs`）：DuckDuckGo HTML 版优先、
  Bing 兜底，只取标题/链接/摘要，过滤广告跳转位；不依赖任何 API Key。
- **DSH 后端也能用技能了**：之前技能决策只在 `backend === "local"` 时执行，默认 DSH 下技能形同虚设。
  现在决策与总结都按当前后端走（DSH 用 `sessionId: null` 的独立短会话，不污染聊天上下文），
  决策失败会自动退回普通聊天。


## 2026-11-17 聊天「卡死」修复

现象：聊天发消息后长时间没有回复，像卡死。

原因有两个，叠加放大：

1. `dsh_chat` 原来是等整个 `dsh --profile headless --json` 进程退出后才把文字返回前端，
   模型慢时中间完全没有任何输出。实测一次最简回复约 7.5 秒，长回复更久。
2. 上一轮技能扩展让**每条消息**都先跑一轮完整的技能判断（DSH 下同样要走一次 CLI），
   等于回复前白等一轮，两轮串联就是十几秒无反馈。

修复：

- `src-tauri/src/dsh_chat.rs`：逐行读取 dsh stdout，`type:"text"` 事件通过
  `dsh-chat-stream`（`requestId` + `text`）实时推给前端；`dsh_chat` 新增可选 `request_id`，
  不传则保持旧的非流式行为（主动聊天等调用方不受影响）。120 秒硬超时保留。
- `src/PetChat.tsx`：DSH 回复改为监听 `dsh-chat-stream` 边收边显示；
  技能判断加了关键词门禁（开始/暂停/记一下/播放/打开/查一下…才触发），
  并给判断 20s、总结 25s 的超时，超时或失败一律退回普通聊天，不再阻塞回复。

注意：在本机沙箱里直接跑 dsh CLI 会报 `EPERM ... .dsh/profiles/headless/cordis.yml`，
那是沙箱可写目录限制，不是应用故障；沙箱外运行正常。

## 小狗状态 / 近期互动接入模型上下文（2026-11-17）

- 数据源：`localStorage["maltese-pet-vitals"]`（dev-shell 的 vitals 落盘），防御式读取：
  缺字段或损坏返回 null，不抛错、不阻塞聊天；不读取聊天正文，互动描述只来自 `lastAt` 时间戳。
- 聊天：`PetChat.tsx` 把状态拼成一条 **system 消息**放进历史，不污染用户消息：
  `【小狗现在】体力 32（有点累）、情绪 78（心情不错）、亲密 64（很黏你）、专注 20`
  `【最近的互动】3 分钟前被摸头；刚刚被喂食`
  再附一句行为约束（体力低 → 更安静/撒娇；情绪高 → 更活泼）。总长度 **≤120 字**，
  放不下时先丢互动行，保证不拖慢首字。无状态时整段不注入。
- 主动消息：`ProactiveContext` 新增可选 `vitals` / `recentInteractions`；`buildPrompt`
  在「已知信息」里加一行「它现在的状态：…」。**没有数据时提示词与旧版逐字一致**
  （`tests/pet-context.test.mjs` 用改动前的 `buildPrompt` 输出做基线断言）。
- 低体力时主动消息优先「累/困/趴」类台词与 `care/empathy/self` 角度。
- 模型忙碌态：聊天气泡在 3s 后显示「小狗在加载模型或思考，稍等（Ns）」+「停止生成」
  （把「加载/思考/等待」变成可见文案；表情状态映射需要 App 侧接线，由 dev-shell 提供）。
- 单测：`tests/pet-context.test.mjs` 6 条（旧提示词逐字一致、状态摘要与 120 字上限、
  行为约束分档、互动描述来自 lastAt、损坏存储容错、低体力台词/角度）。

## 聊天超时与自检（2026-11-17 实测修正）

本机本地模型实测（`scripts/probe-chat.mjs`）：流式关思考首个正文 0.4–17s；思考标准
首个正文 **25–45s**；带 vitals system 注入首个正文 **44.9s**；非流式 128 token 55s。
因此旧的「首字 8s / 总 60s」会把正常但慢的请求全部误杀（用户表现：完全没回复→报错）。

当前分级：

| 档位 | 首字（无任何事件） | 总上限 | 空窗中止 |
| --- | --- | --- | --- |
| 关 / 浅 | 15s | 120s | 20s |
| 标准 / 深 | 25s | 120s | 20s |

- 判断逻辑 `shouldAbortStream`：**只要还有事件（reasoning/delta/progress）就不算卡死**；
  已开始输出的请求不会被「首字慢」误杀，只看 20s 空窗和 120s 总时长；
- 失败链：模板拒绝注入 → 去注入重试；流式失败 → **退回非流式**再试一次；
  仍失败才报错（中文原因 + 重试按钮），并把完整错误对象 `console.error("[chat] error", {code, raw, error})`；
- 非流式只有 120s 总时长兜底（本机 55s 属正常）；
- 一键自检：`node scripts/probe-chat.mjs`（打印首字/总耗时/finish_reason/content 长度/是否只有 reasoning）。

## 聊天里的「小狗状态条」（2026-11-17）

- 聊天头部下方一行 ≤28px：`体力 32 · 情绪 78 · 亲密 64 · 专注 20`，点一下折叠/展开
  （折叠状态存 `maltese-pet-statebar-collapsed`）；
- 没有 `maltese-pet-vitals` 或设置里 `petVitalsEnabled=false` 时整行不渲染，聊天布局不变；
- 忙碌时右侧显示「小狗在加载模型或思考… Ns」+ 呼吸小点（数据来自现有 `waitSeconds`）；
- 阈值跨越（体力跌破 35 / 情绪升过 75）在聊天里插一条灰色小字「（小白看起来有点累了）」，
  每 10 分钟最多一次、去重，**不写进消息、不发给模型**；
- 单测：`tests/pet-state-bar.test.mjs` 6 条（文案/显隐/阈值/节流/折叠容错/忙碌文案）。

## 模型「未加载 / 单槽位排队」导致的「完全没回复」（2026-11-17 实机取证）

实机抓到用户看到的那句报错原文与错误码（持久化在 `localStorage["maltese-chat-last-error"]`）：

```
{"code":"CHAT_UNKNOWN","raw":"Error: 模型中途 20 秒没有新内容，已停止。","at":...}
{"code":"CHAT_TIMEOUT","raw":"Error: 模型中途 45 秒没有新内容，已停止。","at":...}
```
UI 显示：`模型响应超时，已停止。首次加载会比较慢，稍后重试或调浅思考。`（带「重试」按钮）

真正原因（本机本地模型实测）：
- 端口活着 ≠ 模型可用：`GET /health` 会出现 `"loaded": false`，此时 `/v1/chat/completions`
  会先**加载模型**，期间长时间没有任何 SSE 事件；旧的前端看门狗把它当成「卡死」取消。
- 单槽位：`/slots` `is_processing: true` 时新请求排在队头后面，同样长时间无事件。

修复：
- `local_chat.rs::ensure_local_model` 现在会检查 `/v1/models` 的 `status.value`：`unloaded` 时
  先发一次 `max_tokens:1` 的极短补全把模型**预热**（最多 240s），前端发送前等待它完成；
  打不开聊天也会在后台预热。
- 前端看门狗：**没有任何事件时不中止**（只提示「排队 / 模型忙」），开始输出后才按 45s 空窗判卡死，
  总上限 180s；错误映射新增 `CHAT_MODEL_NOT_READY` / `CHAT_BUSY` / `CHAT_BACKEND_ERROR`。
- 失败时把完整错误对象写 `console.error` 并持久化到 `maltese-chat-last-error`（不含聊天正文），
  方便下次直接取证。

## 本地模型一直是 `loaded:false`：lazy_load 与 /load（2026-11-17 定案）

用户实测 `http://127.0.0.1:8080/health` 一直 `loaded:false`，等不来。只读排查结论：

- `serve/runconfig.py:38` → `lazy_load`：「Start without loading the model; the first request loads it (text only)」。
  这台机器的本地服务是 lazy 启动：**进程在跑 ≠ 模型已加载**，`/v1/models` 的 `status.value` 长时间是 `unloaded`。
- `serve/server.py:4866` → `idle_unload_s = 0`（默认 0 = 从不在空闲后卸载）；只有显式配置/`--idle-unload`
  才会卸载。所以「加载后又被卸载」只在预设里设过 `idle_unload_s` 时才发生。
- `serve/server.py:8228` → `POST /load`：「load now, e.g. ahead of a request」，本地控制请求可用；
  实测 `POST /load` 返回 200，从 unload 到真正 `loaded:true` 冷加载约 **26s**（我们机器）。

我们做的：
- `ensure_local_model(base_url, model)`：读 `/v1/models` 判断 `status.value`；不是 `loaded` 就先 `POST /load`，
  然后**每 2s 轮询 `/v1/models` 直到 `loaded:true`，最多 240s**（只有真加载好才返回 true）。
- 前端：打开聊天即后台预热；发送前等待预热完成，期间气泡显示
  「正在加载本地模型…（已 Ns，首次约 1–4 分钟）」+「停止生成」；加载失败给中文原因
  「模型没能加载：请检查本地模型服务是否在运行、显存是否够」。
- 保活：聊天打开期间每 4 分钟轻触一次 `ensure_local_model`，防止预设里配了 `idle_unload_s` 时被卸载。

手动排查/恢复：
1. `curl http://127.0.0.1:8080/v1/models` 看 `status.value`（`loaded` / `unloaded`）。
2. 想立刻加载：`curl -X POST http://127.0.0.1:8080/load -H "content-type: application/json" -d "{}"`。
3. 想彻底重启：用你自己部署目录里的启动脚本（仓库不内置、也不写死任何本机路径），
   （端口占用时它只进监控；先 `curl -X POST http://127.0.0.1:8080/stop` 或关掉本地模型窗口）。

## 停止加载 / 错误文案统一（2026-11-17）

- 「正在加载本地模型…」阶段点「停止生成」：前端调用 `local_model_load_cancel(token)`，
  Rust `ensure_local_model` 每 2s 检查取消登记表，取消后**立即返回 `Err("已停止")`**，
  不再 `POST /load` 轮询到 240s、也不会在后台偷偷出结果；下一次发送会自动清掉旧 token。
- 三类失败统一成同一句可操作文案：`CHAT_MODEL_NOT_READY` / `CHAT_BACKEND_DOWN` /
  「连不上」都显示「模型没能加载：请检查本地模型服务是否在运行、显存是否够，或聊天设置里的地址是否正确。」
  + 「重试」按钮；用户主动停止映射为 `CHAT_STOPPED`（「已停止生成。想继续可以点「重试」或再说一句。」）。
- 日志：`%APPDATA%\com.maolouis.maltese\local-model.log` 会记录 `ensure: call` / `loaded after N ms` /
  `cancelled by user` / `load timeout`，排查先看它。

## 字体与 emoji 回退链（2026-11-17）

聊天主字体是像素字 **Fusion Pixel**，它没有彩色 emoji 字形。现在聊天容器/气泡/输入框/
思考面板/状态条统一使用这条回退链（`src/PetChat.css` 末尾）：

```
"Maltese Emoji", "Segoe UI Emoji", "Segoe UI Symbol", "Nirmala UI",
"Fusion Pixel", "Microsoft YaHei", "Segoe UI", sans-serif
```

- `Maltese Emoji` 是 `App.css` 里用 `unicode-range` 指向系统彩色 emoji 的 `@font-face`；
- 颜文字里的卡纳达/组合符号（`ಥ`、`•̀`）靠 `Segoe UI Symbol` / `Nirmala UI` 兜底；
- 中文正文仍由 Fusion Pixel 渲染，观感不变；
- 如果仍有方块：确认系统里有 `Segoe UI Emoji`（Windows 自带），或用浏览器 devtools 看
  该字符命中了哪个字体（Computed → Rendered Fonts）。

## 表情包信使（sticker 标记）

本机没有可用的生图路径（预研：`docs/research-chat-sticker.md`），聊天表情包走「模型输出标记 →
前端从既有素材库取 GIF」：

- **指令在 Rust 侧 persona 注入**（前端 system 消息会被 `build_messages` 过滤掉，模型看不到，
  所以不能放前端）：
  - `src-tauri/src/local_chat.rs`：`sticker_instruction()` + `build_messages(..., sticker)`；
    命令 `local_chat` / `local_chat_stream` 新增 `sticker: Option<bool>`。
  - `src-tauri/src/dsh_chat.rs`：`STICKER_INSTRUCTION` + `dsh_chat` / `chat` 的 `sticker` 参数。
  - 只有正常聊天传 `sticker: true`；技能判断/工具调用/摘要传 `false`，避免污染动作决策。
- **标记格式**：回复末尾单独一行 `<sticker:表情>`，最多一个；表情只能取：
  `happy` `celebrate` `love` `pet` `play` `sleeping` `eating` `chin` `peek` `cry` `angry` `relax`。
- **渲染**：`src/chatSticker.ts` 解析并从正文移除标记；`PetChat` 用 `stickerPoolOrder`
  依次尝试「微博 stickers 池（happy/pet/eating/sleeping）→ 当前角色动作 → duo 回退 shared→xiaobai」，
  找到 GIF 后 96×96 圆角内联显示，点击放大；取不到素材或图片 `onError` 时静默隐藏（绝不显示破图）。
- **去重**：连续 3 条消息不重复同一 sticker（重复则这次不显示）。
- **持久化**：消息记录新增可选 `sticker` 字段；旧记录没有该字段照常渲染。
- **调试取证**：最近 10 次解析结果写到 `localStorage["maltese-chat-sticker-debug"]`
  （只存 id、时间和模型原文末尾 80 字，便于确认标记来自模型）。

## 「停止生成」：排队 / 加载 / 输出三个阶段都能停（2026-11-19 补文档）

聊天只有一个模型槽位，点「停止生成」时必须区分当前处在哪个阶段；三个阶段都**可以取消**，
并且取消后不会在后台偷偷继续、也不会把半截结果写进记录：

| 阶段 | UI 文案 | 停止后会怎样 |
| --- | --- | --- |
| **排队中**（前面还有请求，`GET /slots` 显示 `is_processing=true`） | 「前面还有请求，排队中…（已 Ns）」 | 立即从客户端队列里撤下这条，不再发往后端；气泡提示「已停止生成」。 |
| **加载中**（模型 `loaded:false`，`ensure_local_model` 在 `POST /load`） | 「正在加载本地模型…（已 Ns）」 | 调用 `local_model_load_cancel(token)`，Rust 每 2s 检查取消登记表，取消后立即返回 `Err("已停止")`，不再轮询到 240s。 |
| **已开始输出**（收到正文/reasoning 事件后） | 「正在输出…（已 Ns）」+ 已显示的增量文本 | 断流并保留已经显示的内容；记录里只落已经收到的完整文本，不会写入「生成中断」的半句。 |

- 上限：排队 240s（超时报 `CHAT_QUEUED`，不是超时）、加载按模型加载超时、**开始输出后**空窗 45s 判 `CHAT_TIMEOUT`、总上限 300s；这些上限**只在中止时生效**，不影响正常的长回答。
- 客户端发送队列：同一窗口忙时连发消息会提示「已排队 N 条，等前面回答完就发…」，停止时**只撤当前这条**，队列里的下一条仍会继续（用户可再点一次停止逐条清空）。
- 多入口（岛内聊天 / 固定标签页聊天）requestId 各自独立，取消登记表按 id 成对登记/取出，不会互相误杀。
## 排队与超时分级（2026-11-18）

单槽位模型（部分本地服务默认 1 个槽）下，连发消息时第二条会在后端排队，**期间没有任何 SSE 事件**；
旧逻辑把「没有事件」一律当超时（45s 空窗），于是第二条消息必现 `CHAT_TIMEOUT`。

三态判定：
- **排队中**：还没有任何事件，且后端 `GET /slots` 的 `is_processing=true`（或拿不到状态时，
  发请求后 3s 无事件即视为排队）。UI 显示「前面还有请求，排队中…（已 Ns）」，**不中止**；
  排队上限 240s，超过后报 `CHAT_QUEUED`（不是超时）。
- **加载中**：模型 `loaded:false` 时由 `ensure_local_model` 先 `POST /load` 并轮询，
  UI 显示「正在加载本地模型…（已 Ns）」，同样不中止。
- **已开始输出**：收到正文或 reasoning 事件后，才启用 **45s 空窗**判定 → 触发才是
  `CHAT_TIMEOUT`（「已经输出了一部分但中途 45 秒没有新内容」）。总上限 300s。

多入口（岛内聊天 + 固定标签页聊天）同时发：requestId 各自独立，取消登记表按 id 成对登记/取出，
不会互相误杀；同一窗口忙时连发走**客户端发送队列**（气泡显示「已排队 N 条，等前面回答完就发…」），
前一条结束后自动发下一条。

`GET /slots` 取不到时退化为「3s 无事件即显示排队提示」，只是提示，不影响最终是否中止。

## 表情包消息（2026-11-18 调整）

- 模型输出 `<sticker:x>` 后**拆成两条消息**：文字消息（去掉标记；若文字为空则只产生下面那条）
  → 独立的 `kind:"sticker"` 消息（只有 GIF，不带文字）。顺序固定「文字 → 表情包」。
- 兼容：旧记录没有 `kind`、`sticker` 内联在文字消息里的，照旧内联渲染。
- 尺寸：内联默认 **150px**（144–160 区间，最小 128、最大 180；源 GIF 小于 128 时按自然尺寸渲染，不拉伸），
  圆角 12、与文字间距 ≥8px、淡阴影；点击放大到 **窗口 60%**，点任意处或 Esc 关闭。
- 兜底：模型没给标记且当前**体力 < 35** 时，用 `pickStickerForVitals`（dev-shell 的 vitals 权重表）
  从白名单里挑一个安静表情（`avoid` 最近 3 条，避免重复）；其他状态不自说自话补表情。
- 调试：`localStorage["maltese-chat-sticker-debug"]` 记录最近 10 次解析（id + 模型原文末尾），
  用来确认标记确实来自模型。

## 状态栏显示条件与默认值（2026-11-18）

PetStateBar（聊天头部下方「体力 · 情绪 · 亲密 · 专注」）之前有概率整行不渲染，原因是
**没有 vitals 数据时直接隐藏**：新装/清缓存/从未互动的用户根本没有
localStorage[maltese-pet-vitals]，loadVitalsSummary() 返回 null → stateBarVisible=false。

现在的规则：
- **数据缺失/损坏 → 用默认值兜底并写回**：energy 70 / mood 70 / bond 50 / focus 0，
  首次读取（loadVitalsSummary(storage, { writeDefault: true })）就落盘成 petVitals 能读回的完整结构；
- **只有 focusd-island-settings.petVitalsEnabled === false 才隐藏**；旧版本没有该字段默认显示；
- 数据来源：mount 先同步读一次 + 订阅 maltese-pet-vitals-changed/storage + **2s 轮询兜底**
  （跨窗口事件收不到时也能更新）；
- usePetVitals 挂载时立即结算一次（含衰减）并落盘，避免「打开聊天时还没有第一次写入」；
- 渲染条件清单：PetChat 里 <PetStateBar bus={busy} waitSeconds thinkingOn /> 无条件渲染；
  组件内部只判断 stateBarVisible(vitals, enabled)（enabled=false 才隐藏）；
  折叠只影响文案（保留小圆点），不会整行消失；CSS 固定一行 24–28px，不参与 flex 压缩。

单测：	ests/pet-context.test.mjs 缺数据→默认值+写回；	ests/pet-state-bar.test.mjs
默认值可见/开关关闭隐藏/文案格式。

## 三层记忆（默认注入 ≤70 token）

- **短期**：最近 10 条消息原文（RECENT_TURNS，从 16 收紧；按 token 估算超 6000 或轮次 >12 触发 compact，保留最近 8 条，旧内容交摘要）。
- **中期**：当日摘要（≤200 字/天，保留 3 天），只存摘要文本，不存原始长对话。
- **长期事实卡**：{key,value,confidence,updatedAt}，按 key 去重、上限 20 条，注入 top5。
- **注入走 Rust**：local_chat / local_chat_stream / dsh_chat 新增 memoryContext 参数，拼进 system（本地）或 prompt（DSH），因为前端 history 里的 system 会被 build_messages 丢掉。
- **顺序与预算**：persona → 事实 top5（≤40 token）→ 摘要 1–2 句（≤30 token）→ 最近 8 轮 → 当前消息；总预算 normal ≤70 token、deep ≤300 token，memoryDepth: off|normal|deep 可在聊天设置里切换。
- **存储与隐私**：localStorage 键 maltese-pet-memory（facts/summaries/updatedAt），设置页有「清空记忆」（只清摘要与事实，不动聊天记录）；深度存 maltese-pet-memory-depth。
- **不抢单槽位**：摘要/事实抽取只在聊天 idle ≥30s 时执行，失败即放弃（canRunMaintenance）。
- 单测：	ests/pet-memory.test.mjs（token 估算、compact 阈值、事实去重/上限、摘要裁剪、注入顺序与预算、清空、维护窗口）。

### 记忆维护（摘要 / 事实抽取）

- src/petMemoryMaintenance.ts：buildMaintenancePrompt（最近 16 条、要求严格 JSON）、
  parseMaintenanceReply（容错 `json` 围栏/前后解释、摘要 ≤200 字、事实 ≤3 条、confidence 0–1）、
  applyMaintenance（当日摘要 + 3 天裁剪 + 事实按 key 合并上限 20）。
- **调度**：scheduleMemoryMaintenance 在每次助手回复落盘后调用；默认延迟 30s，到点复核
  canRunMaintenance(now,lastUserAt,busy)，若 30s 内有新消息或请求在跑则直接放弃（不抢聊天单槽位）。
  模型调用复用 askAgent（按当前后端 local/dsh），失败/超时静默降级（记忆不更新，聊天照常）。
- 单测：	ests/pet-memory-maintenance.test.mjs（prompt 内容、坏 JSON/围栏解析、摘要与事实上限、
  当日摘要与旧摘要淘汰、busy/近期消息/未到 idle 不调用模型）。

### Token 统计（本地模型）

- usage-YYYY-MM-DD.jsonl 记录本地 local 后端调用（dsh 同链路但属于 DSH 会话）；
- durationMs = 从发出 HTTP 请求到收到完整响应（非流式）/ 到流结束（流式）的真实耗时，不再写 0；
- 外部平台（Codex/Claude Code/豆包）不在此统计范围，见 docs/research-external-token-usage.md。

### 人设与「求安慰」规则（2026-11-20）

- **人设**：天真烂漫、单纯、心思简单、容易满足、爱撒娇，把开心和难过都写在脸上；口语化、短句、偶尔叠词，不用术语不说教；不装可怜骗互动、不道德绑架。已写入 local_chat 的全部 persona（PERSONA_SUFFIX）与 proactiveChat 的提示词。
- **求安慰触发**（src/petComfort.ts + App.tsx 主动消息 tick）：mood < 40（或 bond < 40）且要发主动消息时，角度切到 comfort；
  - 每天 ≤2 次、与上一次间隔 ≥3 小时；
  - mood 恢复到 ≥60 后 24 小时内不再求安慰（	rackMoodRecovery）；
  - 用户正在工作（前台 code/document/meeting + 系统空闲 <60s）时跳过；
  - 状态存 localStorage[maltese-comfort-state]。
- **聊天**：persona 已约束「状态低落时可以轻轻表达想被安慰」，不写死台词；mood 正常时不主动提。
- **UI**：状态卡 mood < 40 时显示「小狗今天有点低落，可能需要陪陪它」。
- 单测：	ests/pet-comfort.test.mjs（低 mood、每日/间隔/恢复冷却、人设关键词、存储与空态）。

### 观看记忆（只记强兴趣/看较久的视频）

- 数据来源：视频会话 `items[]`（title/author/tags/canonicalUrl）+ `digest.dogTake`；
- **写入门槛**（任一满足）：条目 `verdict.level === "strong"`、完成度 ≥60%、观看 ≥60 秒、或进入当日 digest；
  不满足一律跳过（`WATCH_MEMORY_SKIP reason=weak`）；
- **上限**：每天 ≤20 条（按时长降序）、全量 ≤200 条；同 URL 只保留最新一次；
- **衰减/淘汰**：>90 天权重压到 0.2，>180 天淘汰；
- **存储字段**：title / author / tags(≤3) / take(≤40 字) / watchedSeconds / canonicalUrl hash / watchedAt，
  不存正文、图片 URL、评论；
- **注入**：与当前用户消息做关键词匹配（英文按词、中文 2-gram），命中 top-3 才注入，
  格式「前几天看过《X》，我当时的想法是：…」；watch 部分 ≤30 token、总量预算不变；
- **隐私**：设置页可关闭「把看过的视频写进记忆」（默认开），「清空记忆」同时清 `watch[]`；
- 单测：`tests/pet-watch-memory.test.mjs`（门槛、每日 20 条、LRU/衰减、关键词 top-3、预算、开关、清空）。

### 视频口味技能（video_taste）触发与回复

- **关键词快速通道**：消息命中 多刷|少刷|多看|少看|不想看|别看|口味|刷点|来点|推荐…区|(音乐|经济|财经|科技|游戏|纪录|美食|…)区
  时**跳过模型决策**，直接执行 video_taste；未命中才走模型判断。
- 触发日志：console.info([SKILL_MATCH], {name, via:keyword|model, confidence})，
  同时写入 localStorage[maltese-skill-debug] 便于取证（区分「没触发」与「触发了但解析失败」）。
- **回复落地**：技能返回的 
eply 直接作为聊天确认（由 Rust video_update_taste 生成，含实际生效标签），
  不再让模型自由改写；执行后派发 video-taste-changed 刷新面板口味卡片。
- 老用户迁移：VIDEO_TASTE_MIGRATION_KEY = maltese-skills-migrated-20261119-video-taste，
  首次加载自动把 video_taste 补进启用列表，之后仍可手动关闭。

### 抖音只读 / 提案技能（T-61，2.1.1）

- 技能：`douyin_ops_read`（看作品或评论，只读）、`douyin_reply_propose`（为某条评论起草回复
  提案，绝不直接发送）；实现拆在 `src/douyinAiSkill.ts`，避免撑大 `petSkills.ts`。
- 协议：每次调用走 Tauri 命令 `douyin_ops_ai_command`，固定 `maltese.douyin-ops/1` 信封 +
  `pet-chat` ingress（`PetChat.tsx` 生成 `chat-<时间戳>-<随机>` requestId）；只发白名单字段，
  不携带 confirmed / autoSubmit 等写开关。
- 回复口径：技能返回「待确认提案……请到『抖音运营』面板核对并点确认，我没有直接发送」；
  **绝不能对主人说已经发送**。确认与提交只能由主人在面板确认卡里操作。
- 老用户迁移：`maltese-skills-migrated-20261222-douyin-ops` 自动把两个技能补进启用列表，
  之后仍可手动关闭。详细设计见 [t61-douyin-ops-mvp.md](t61-douyin-ops-mvp.md)。


## 环回代理绕过、输入聚焦与思考流保活（2026-11-27）

- **环回/内网直连 `.no_proxy()`**：实机开启系统代理（如 Clash `127.0.0.1:7897`）时，Windows WinInet 的 `127.*` 例外规则不会被 `reqwest` 自动识别，导致 `http://127.0.0.1:8080/v1/*` 经代理转发并返回 `502 Bad Gateway`（`Strata` 收不到任何请求）。`src-tauri/src/local_chat.rs` 现统一通过 `build_http_client()` 对 `localhost` / `127.*` / `::1` / 私有网段自动 `.no_proxy()`；`src-tauri/src/video/cdp.rs` 的本机 CDP 客户端同样默认 `.no_proxy()`。
- **输入框焦点与中文 IME 防误触**：从气泡/右键切到聊天页时解除浮层拦截、主动 `setFocus()` 并聚焦 `textarea`；`onKeyDown` 跳过 `isComposing || keyCode === 229`，避免中文输入法回车上屏时误发送或读到空串；`send()` 读取 `draft || textareaRef.current?.value`，并兼容纯图片发送。
- **system turn 与 reasoning 保活**：`build_messages` 将前端传入的 `"system"` 上下文条目并入根 `system` prompt 而非丢弃；`stream_once` 收到 `reasoning` 增量时同样刷新 `first_token_at`，防止思考过程超过 12s 被首字超时误杀。

## 聊天气泡串行队列（T-34，2026-12-03）

- **聊天回复必弹**：主动聊天的流式回复统一走 `src/petBubbleQueue.ts`。首个 ≥6 字 delta 用 `streamId` 建一条气泡，后续 delta 原地更新正文并重置 TTL，最终文本 `streamEnd` 落回同一条；面板打开或手动缩边时不再直接 `return` 丢掉，而是排队等门控放开后播完。
- **严格串行**：同一时刻只显示 1 条云朵气泡，前一条 TTL 结束或原生关闭后再播下一条；连续通知、TTL 内二次触发不会覆盖前一条。
- **高优不吞普通**：审批/系统提示可传 `priority:"high"` 插到队头；只有显式 `interrupt:true` 才打断当前普通气泡，被打断的那条按剩余 TTL 回队重播。
- 设计细节、门控策略与诊断日志字段见 [t34-bubble-queue-design.md](t34-bubble-queue-design.md)。

## Proactive chat self-test

Both settings surfaces send one request to the main window. The main window collapses the island and waits for the collapsed state before starting the existing forced tick; a bounded timeout reports failure, and concurrent requests are suppressed. The normal hourly limit, zero-level restriction and independent recording switches still apply.

全部权限的确认仅接受设置窗口发起的请求；电脑操控在生产环境固定关闭。

Read-root expansion shares the audit writer with tier and tool events. Audit failure blocks expansion while narrowing remains available. When the top-level tool kind is absent, only unambiguous compatibility declarations are accepted; ordinary `name` arguments are not tool kinds.
