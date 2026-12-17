# DSH 桥接协议 v2（柏宝绘 ⇄ dsh-story-image）

> 本文是**两侧共用的唯一契约**。改字段先改这里，再同批改两边实现。
> 柏宝绘侧实现：`src/backends/dshBridge.ts`；DSH 侧实现：`lib/bridge.js`（dsh-story-image 插件）。
> 传输：HTTP，JSON，UTF-8。
>
> **DSH 侧实现版本 = 桥接 `3.2.0`（2026-12-02 晚）**：写串改由 **DSH 会话**完成（见 §0.1），
> 一次性补全的「写手」（`lib/writer-direct.js`）已删除。`GET /health` 的 `bridge.version`
> 自述的就是这个版本号，`llm.mode` 恒为 `'session'`。
> 3.2.0 = **消息瘦身**：会话消息分「固定设定（只注入一次）」与「每单消息」两档，
> 改图那一单只发【改稿要求】；新增请求字段 `fixedRules`（窗口权重 + 「沿用上一轮」），**删除 `reference` 字段**，`regenerate: true` 时 `scene` 可缺省
> （见 §3.1 与 §9）。
>
> **柏宝绘侧 2026-12-17**：重绘已与阅读器同口径 —— 发 `regenerate: true`（有意见时加 `revision`），
> 不再重发 `scene` / `story`。会话归属仍是「一个 `chatId` 一个会话」（`chat:<chatId>`）。

## v1 → v2 改了什么（两个都要，一起改）

1. **出图改成异步任务**：`POST /generate` 立即回 `202 { jobId }`，结果靠 `GET /job/{jobId}` 轮询取。
   起因：跨局域网时中间常夹一层反向代理/中继（本机是 `dsh-pair-gateway` relay :18900），
   它们的 upstream 超时是硬编码的几十秒，而一次出图实测 45～60 秒 —— **同步长连接必然被中继掐断**。
   改成「客户端主动来取」后，任何中继都只承载短请求，超时不再是问题。
2. **写串从直连 LLM 改成 DSH 会话**：v1 用 `ctx.get('llm').stream()` 一次性补全，过程不可见。
   v2 起写串在 DSH 里跑在一个**真实会话**中（GUI 侧栏可见、可点进去看完整对话）——
   但 2.x 中段曾退回「一次性直连补全」（`lib/writer-direct.js`），**3.0.0（2026-12-02）起定稿为会话**：
   **一本小说 = 一个会话**、柏宝绘**一个 `chatId` = 一个会话**，会话里由 agent 自己选线、写画面串、
   调 `generate_story_image`。好处：过程可追溯、可复现、可接管（用户能直接在那个会话里继续问）。
   一次性补全那个「写手」已删除，别按它实现。

## 0. 部署形态（先确认在哪一侧）

| 形态 | 柏宝绘填的 base | 说明 |
|---|---|---|
| 同机直连 | `http://127.0.0.1:3080/story-image-bridge` | DSH 默认只绑回环。 |
| 同机经中继 | `http://127.0.0.1:18900/story-image-bridge` | relay 绑 `0.0.0.0`，转发到 127.0.0.1:3080。 |
| **跨局域网经中继** | `http://<DSH主机局域网IP>:18900/story-image-bridge` | 最常见。DSH 的 3080 不对局域网开，18900 才开。 |
| 跨局域网直连 | `http://<DSH主机局域网IP>:3080/story-image-bridge` | 需 `dsh web --host <该IP>` 启动，DSH 会警告「plain HTTP 暴露在网络上」。 |

**v2 的异步化就是为了让前三种（尤其第三种）都能稳定工作。**

> **2026-12-02 起多了一条例：DSH Web 对整站做鉴权，且有一道同源围栏。**
> 浏览器里的柏宝绘**不能**直连另一个端口的 DSH（哪怕 Cookie、CORS 都配好）——
> `packages/client/connection/src/api-request-trust.ts` 要求 `Origin` 与本机 authority 完全相同，
> 端口不同就是两个源，直接 403。可行的部署只有两种：**同源反代**（仓库 `tools/dsh-same-origin-proxy.mjs`）
> 或**由酒馆服务端代发**。详见 §1.1。

## 0.1 写串由 DSH 会话完成（3.0.0，2026-12-02）

```
柏宝绘 / 阅读器 ──POST /generate（scene, bookId? …）──▶ 桥接（lib/bridge.js）
                                                          │ 消息拆两段：
                                                          │  · init（固定设定：委托说明 / 怎么交 / 配置集 /
                                                          │    固定要求 / 固定规则 / 长相归谁 / 画幅 auto 策略 /
                                                          │    默认 1 张 / 纪律）
                                                          │    —— 只在会话开头或它变了时拼在正文消息前面投一次
                                                          │  · frame（每帧：首发 = 正文 / 在场角色 / 角色设定 /
                                                          │    画幅 / 剧情 / 本次要求 —— 改图那一单
                                                          │    只有【改稿要求】或【原样重出】一段）
                                                          ▼
                                              DSH 会话（cwd = bridge.session.cwd）
                                                          │ agent 自己 get_image_guide → 写画面串
                                                          │ → 调 generate_story_image（工具路径）
                                                          ▼
                                              deliverables/presented（图片绝对路径）
                                                          │ 桥接读文件 → base64
                                                          ▼
                                         GET /job/{id} → result.images[0].base64
```

**会话归属（定死，别自己另立规则）**：

| 调用方给的 | 会话键 | 会话标题 |
|---|---|---|
| `bookId`（阅读器） | `book:<bookId>` | 书名（`bookTitle`，截 60 字） |
| `source.chatId`（柏宝绘） | `chat:<chatId>` | `柏宝绘 · <chatId 前 8 位>` |
| 两个都没有 | `default` | `阅读器 · 默认` |

- 会话工作目录 = `bridge.session.cwd`（默认 `D:/DSHWORKSPACE/小说阅读和生图`）：那个工作区的
  `AGENTS.md` 就是写串经验，会话 agent 一进来就读得到。**改 cwd = 下次生成重建会话**。
- 键 → 会话 id 的映射持久化在插件目录 `.state/session-map.json`（原子写）；会话被手动删除 / 归档后，
  下一次生成**自动重建**（旧历史断档，属预期）。
- **同一个会话串行**（同一本书连点三次会排队、不串图），不同书 / 不同 chat 并行。
- **固定设定只注入一次（2026-12-02 用户口径）**：`【固定设定】`（委托说明 / **怎么交** / 配置集 / 固定要求 /
  **固定规则** / 长相归谁 / 画幅 auto 策略 / 默认 1 张 / 纪律）只在
  ①会话刚建 ②这些内容变了时，拼在正文消息**前面**一起投；之后每条只发这一帧的关键信息
  （头里有一句「常驻设定见会话开头」）。判据是 `sha1(initText)` 前 16 位存在
  `.state/session-map.json` 的 `initHash` 里 —— 见 §3.1「常驻设定」与插件的 INTERFACES §13.8。
- **每单消息只带这一帧（3.2.0）**：首发 = 正文 + 在场角色 +（可选）剧情 / 本次要求 / 显式画幅；
  改图（`regenerate: true`）= **只有【改稿要求】**（约 1672 字符 → 约 250 字符）；原样重出 = **只有【原样重出】一句**。
- **兜底（3.2.0）**：会话被宿主重建（自愈重试）时，桥接从 `.state/session-map.json` 里记的上一单正文 /
  上一版画面串补送一份，避免新会话没上下文就改图。
- 图片路径来自会话事件 `deliverables/presented` 的 `files[].path`（**绝对路径**）；该事件缺失时
  （`result.deliverCard: false` 或宿主没有会话投影服务），桥接按会话 id 从 `.state/requests.jsonl`
  的 `source: 'tool'` 记录里兜底取 `savedFiles`。

**3.0.0 删掉的东西（历史，别按它们实现）**：`lib/writer-direct.js`（一次性直连补全写串，已退役成
`.bak-20261202-session-writer`）、`buildWriterSystem()`、`buildWriterInstruction()`、
破限段（`bridge.systemPrelude` / `systemPreludeFile` 与 `loadPrelude()`）、写手路由
`bridge.provider` / `model` / `reasoningEffort`、写手侧 lint 重写环 `bridge.layoutAttempts`、
以及「给 `prompt` 就跳过写手」的 bypassWriter 分支。老配置里留着这些键**一律忽略、不报错**。

> **首次真机验证：已验证（2026-12-02）。** 一本《娇妻清禾》= 一个会话
> `session-dbb2a3fc-3804-4ee1-9ff9-b5fe4647dd8f`：**22:02:59 出图成功**，同一时刻桥接回 `ok`
> （建会话 → 投递 → 会话写串 → 出图 → 收图 → 回 base64 全链路跑通）。
> 会话按 `cwd` 归到工作区（侧栏里分组到「小说阅读和生图」）—— 此前「会话未分组」的问题已修。

## 1. 通用

- 请求头：`content-type: application/json`；若启用了令牌，另带 `x-bbi-token: <token>`。
- 若这条 DSH 开了 Web 整站鉴权，还要先拿登录令牌换一次 **Cookie**（§1.1）——`x-bbi-token` 与它是两回事。
- 跨源：DSH 侧每条响应都带 CORS（`access-control-allow-origin` 回显 `Origin`，`vary: origin`，
  允许 `content-type, x-bbi-token`，方法 `GET, POST, OPTIONS`），`OPTIONS` 直接 204 空体。
- 所有响应都是 JSON 对象，顶层必有 `ok` 布尔。
- 失败：非 2xx + `{ ok: false, code, error }`。`code` 见 §5。

### 1.1 认证（Web 登录令牌 `?token=`）

DSH Web 现在对**整站**做鉴权：除「`GET /` 且带一个合法 `?token=`」这一次握手外，
任何路径都必须带 `dsh-auth-<authority 的 sha256>` 这个 HttpOnly Cookie，
否则 401 `dsh web authentication required`。桥接路由也在这道门后面。

柏宝绘的做法（代码：`src/backends/dshWebAuth.ts`）：

1. **地址就是一整条**。用户把 `dsh web` 打印的 `http://<主机>:<端口>/?token=<令牌>`
   整条粘进「桥接地址」，柏宝绘自动拆成「基址（补 `/story-image-bridge`）+ 令牌」。
   面板里另有一格「Web 登录令牌」，两者等价（显式填的优先）。
2. **令牌换 Cookie**：请求 401 且手里有令牌时，先 `GET {origin}/?token=<令牌>`（`mode: no-cors`、
   `credentials: include`）让浏览器把 `Set-Cookie` 收进 jar，然后**重试原请求一次**。
   同一条连接 30s 内只换一次，避免轮询变成握手风暴。
3. **之后每次请求都带 `credentials: include`**（只在配了令牌时）：Cookie 是 HttpOnly 的，
   JS 读不到也写不进 `Cookie` 头，只能让浏览器代发。

三个硬约束（都不是「再配一个字段」能绕开的）：

> **想重来一次**（换了 DSH、换了反代地址、或就是想清掉）：那个 Cookie 是 HttpOnly，页面 JS **删不掉**，
> 只能**覆盖** —— 面板的「重新登录」= 用当前令牌再换一次（顺带清掉 30s 冷却）；也可以在地址栏
> 直接开一遍 `http://<同一个源>/?token=<令牌>`，或在浏览器 DevTools → Application → Cookies 里删掉
> `dsh-auth-*`。柏宝绘没有、也不该有「删除 Cookie」的能力。

| 约束 | 后果 | 处置 |
|---|---|---|
| 令牌是**进程启动令牌**：DSH 每次重启换新 | 401 | 重新粘一次控制台打印的那条地址 |
| Cookie 是 `SameSite=Strict` 且绑定 authority 的 `host:port` | 401（跨站时不带） | 酒馆必须与 DSH **同站**（同 hostname，端口不影响）；`localhost` 与 `192.168.x.x` 算两站 |
| DSH 的**同源围栏**：`Origin` 必须与本机 authority 完全相同 | **403** | 改部署形状：同源反代，或由酒馆服务端代发 |

> **401 与 403 必须分开报。** 401 = 没有登录态（去换令牌/换 Cookie）；403 = 有登录态也不让进，
> 是浏览器安全围栏拒的。混成一句话的后果很具体：用户会一直重填同一个令牌，而这条路怎么填都不通。
> 柏宝绘的 `dshUnauthorizedHint` / `dshForbiddenHint` 就是这两句话。
>
> **浏览器里多半看不到那个 403。** 被围栏拒掉的响应不带 CORS 头，浏览器不会把状态码交给 JS，
> 而是抛一个 `TypeError: Failed to fetch` —— 与「DSH 没在跑」长得一模一样。柏宝绘把这种情况报成
> 「浏览器没拿到 DSH 的响应」并直接点出「同源」那一条（`dshNetworkHint`），**不再报成「连接 DSH 超时」**；
> 以前那样子，用户只会去等和重试，而它等多久都不会好。

**同源反代**（`tools/dsh-same-origin-proxy.mjs`，零依赖）：

```
node tools/dsh-same-origin-proxy.mjs        # 默认 :8080 → 酒馆 :8000，/story-image-bridge → DSH :3080
BBI_DSH_ORIGIN=http://192.168.100.204:3080 node tools/dsh-same-origin-proxy.mjs

# 酒馆在另一台机器时（实测部署：酒馆 192.168.100.2、DSH 192.168.100.204）：
# 反代**必须跑在 DSH 那台** —— 它的 Host 围栏只认自己的绑定地址，跑在别处 Host 就过不去。
BBI_ST_ORIGIN=http://192.168.100.2:8000 BBI_DSH_ORIGIN=http://192.168.100.204:3080 node tools/dsh-same-origin-proxy.mjs
```
```

它在一个端口上同时供两侧：`/story-image-bridge/*` 与 `/?token=…` 转给 DSH（**Host 原样转发**，
否则围栏不认），其余转给酒馆。浏览器眼里只有一个源：Cookie 能存能带、Origin 与 Host 一致。
实测：`Origin=http://127.0.0.1:8080` → 200；`Origin=http://127.0.0.1:8000` → 403。

换源之后要改的东西只有两样：**用反代地址打开酒馆**（例如 `http://192.168.100.204:8080`），
柏宝绘的「桥接地址」也填同一个源（`http://192.168.100.204:8080/story-image-bridge`，
或整条 `http://192.168.100.204:8080/?token=…` 让它自己拆）。两端不同源就还是 403。

## 2. `GET {base}/health`

探活 + 自述能力，柏宝绘面板的「测试连接」用它。

```json
{
  "ok": true,
  "protocol": 2,
  "version": "1.1.0",
  "llm": { "available": true, "mode": "session", "cwd": "D:/DSHWORKSPACE/小说阅读和生图", "sessions": 2 },
  "configSets": ["moss-real", "moss-anime"],
  "defaultConfigSet": "moss-real",
  "catalogLines": ["moss-anime"],
  "autoCast": "smart",
  "promptMaxChars": 4000,
  "bridge": { "version": "3.2.0", "concurrency": 2, "active": 0, "queued": 0, "tokenRequired": false }
}
```

- `protocol: 2` 是**能力判据**：柏宝绘发现协议版本 < 2 就说明对端还是 v1，直接报错提示升级，不静默降级。
- `llm.available=false` 时仍返回 200（通道通、写串能力不可用）。
- `llm.mode`：**3.0.0 起恒为 `'session'`**（写串走 DSH 会话）。老客户端用它判断对端是不是会话写串版；
  `'direct'`（直连补全）那一版随写手一起删除，不会再出现。
- `llm.cwd` / `llm.sessions`（3.0.0）：会话工作目录、已经在用的会话数（即 `.state/session-map.json` 的条数）。
- `llm.available` 的真实语义（3.0.0）：**宿主有没有可用的 `sessionController`**（没有它就投不了委托）。
  它不再代表 provider / model 路由 —— 那套写手配置已删除，`/health` 也不再上报 `provider` / `model`。
- `bridge.version` = **3.2.0**（2026-12-02 晚起）：客户端可以按它判断对端会不会收 `fixedRules`、
  以及 `regenerate: true` 时能不能省掉 `scene`（< 3.2.0 会当缺 `scene` 报 400）。
- `catalogLines`：**查动漫表的线**（配置集 frontmatter 有 `catalogFile` 的）。面板用它说清
  「哪条线能映射动漫角色」；老插件没有这个字段 → 柏宝绘按空数组处理（= 哪条线都不查表）。
- `autoCast`（**2.14.0**）：DSH 侧「自动认角色」的默认档位 —— `off` / `mechanical`（只认档案）/
  `smart`（还会让模型报名字，再由动漫表核对）。老插件没有这个字段 → 空串，面板据此提示「升级才有」。
  它只是**默认值**：请求里给 `autoCast: false` 可以单次关掉（见 §3.1）。

## 3. `POST {base}/generate` —— 只入队

### 3.1 请求体

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `scene` | string | 是（`regenerate: true` 时可缺省） | **画面占位原文**：v2.0 的三行中文（人物名称 / 人物服装 / 场景描述）；旧版一段散文照样收。**只放正文**——固定提示词走 `fixedPrompt`、窗口规则走 `fixedRules`，都不拼进这里（3.0.0 起）。上限 `promptMaxChars × 2`。**3.2.0 起**：`regenerate: true` 时可以整个不发（改图那一单只发【改稿要求】/【原样重出】，正文在会话历史里）。 |
| `previousPrompt` | string | 否 | **可选兼容字段**（3.0.0；2026-12-02 晚起因 `regenerate` 上线而**降级**）。老语义是「跳过写手、原串直出」，3.0.0 中段变成「会话改稿的底」；现在**阅读器不再发它**（会话自己留着上一版那一帧）；**柏宝绘 2026-12-17 起也改发 `regenerate: true`**，不再带它。只有老调用方带上时照旧用：写进会话消息的【上一轮的画面串】。别名 `prompt` / `rawPrompt` 仍认。上限 `promptMaxChars × 2`；只发它、不发 `scene` 时，这一串被当成正文（老的「原串再出一张」仍能跑）。**3.2.0 起**：`regenerate: true` 且 `scene` 缺省时，**桥接不再把它当正文**（改图只靠会话历史里的上一版）。 |
| `story` | string | 否 | **剧情上下文**（2.23.0）：从**上一张图**到这一帧之间的正文。柏宝绘截在 500 字（超了砍头留尾），服务端再兜到 2000。只进投给会话那条消息的【剧情】段，明确「只作理解、不要写进画面串」；**不进**最终画面串、**不进**自动认角色、**不碰**第一人称判据与画幅判定。不传 = 这一段整段不出现（老行为不变）。 |
| `revision` | string | 否 | **要求 / 修改意见**（2.26.0；3.0.0 起重出只靠它）：用户点「重新生图」时写的「这次要改什么」，柏宝绘截在 300 字、服务端兜到 600。进会话消息，**口吻按是不是重出分两种**（2026-12-02 晚）：带 `regenerate:true` → 【改稿要求】（「**这一帧是重出**：以你会话里上一版这一帧为底，只改这里点到的」）；不带 `regenerate` → 【本次要求】（「这一帧是**第一次画**，按正文挑最有张力的那一帧；这条要求与它冲突时以它为准」）。两种都带三条纪律（只改点到的部分 / 与占位冲突时以它为准 / **不抄否定词**）。与 `story` 正好相反：story 是**前因**（只读、不许写进画面），revision 是**命令**（必须照做）。**不进**画面占位、**不进**最终画面串、**不进**自动认角色。不传 = 这一段整段不出现。 |
| `regenerate` | boolean | 否 | **同一帧再出一张**（3.0.0，2026-12-02 新增）：重画 / 留空回车换 seed 时发 `true`。会话有这本书的历史，所以**不用再把上一轮的画面串带过来**，一个布尔就够。两种组合：① `true` + 有 `revision` → 只写【改稿要求】（以会话里上一版那一帧为底，只改点到的地方）；② `true` 且没有 `revision` → 写【原样重出】（把上一版**逐字再交一次**，构图与用词一个字都不改；**换 seed 由插件负责**）。不传 = 正常画一张新的。**3.2.0 起**：`true` 时**不收正文也不收角色数组** —— `scene` / `characters` 都可以不发，整条会话消息就只有【改稿要求】或【原样重出】一段（实测约 1672 字符 → 约 250 字符）；`story` 只有调用方愿意给才带。 |
| `roles` | `{name,charBlock}[]` | 否 | 角色块旁路：DSH 不查档案、不过 line 门禁、不套用 LoRA / 风格档，`charBlock` 由会话**原样**回传给 `generate_story_image` 的 `roles` 参数，插件拼进正向（第一个站主角位）。`charBlock` **两种写法都合法**：一句连贯英文描述（推荐，贴散文流底模）或一串 danbooru 短 tag；DSH 不判别、不转换。柏宝绘用它送**没做档案映射**的人。 |
| `characters` | string[] | 否 | 名字数组，走 DSH 自己的档案：拿名字去 identities/*.md 认人、挂 LoRA、过 line 门禁。每项可写 `显示名：引用`（冒号前是会话 agent 与回执看到的名字，冒号后是去档案查的 id / 动漫表角色名）；不带冒号时整串当引用。柏宝绘用它送**档案映射命中**的人；**2.25.0 起还用它送「占位里点名、但既没映射也没角色库块」的人（裸名字）** —— DSH 依次查档案 → 动漫表 → 自动建档，建好的档案回在 `autoCast.created` 里。 |
| `autoCast` | boolean | 否 | **自动认角色**（2.14.0）：没点名角色时，让 DSH 自己从 `scene` 里认人（档案名 / 别名；动漫线上还会让模型报名字，再由动漫表核对）。不传 = 按 DSH 的 `bridge.autoCast`（默认 `smart`）；`false` = 这一单别认。**逐人补认**（2.17.0）：`characters` 里已给英文对照的人不参与识别，DSH 只认剩下没给对照的名字；要整单关掉请发 `autoCast: false`。 |
| `bookId` | string | 否 | **会话归属（3.0.0）**：一本小说 = 一个会话，`bookId` 决定这一单进哪个会话（键 `book:<bookId>`）。阅读器每单都发；不发就沿旧行为（见 `source.chatId` / default 会话）。上限 80 字符。 |
| `bookTitle` | string | 否 | **会话标题（3.0.0）**：只用来给会话起名字（侧栏里看得懂），不进画面串。截 120 字符，建会话时再截到 60。 |
| `size` | `'portrait'` \| `'landscape'` \| `'auto'` | 否 | 默认 `portrait`（老调用方行为不变）。DSH 会按它摆正宽高（对调，像素总数不变）。**`'auto'`（2.19.0，3.0.0 起由会话判）**：消息里写「这一张由你定」，由会话 agent 挑最有张力的构图；结果按**回图像素**回真实方向（`result.size` + `result.sizeAuto`）。 |
| `configSet` | string | 否 | 配置集 id。柏宝绘把空串收口成 **`moss-real`**（moss 真人线）再发，与阅读器发配置集同字段；DSH 侧仍按原语义「留空用默认集」。 |
| `negative` | string | 否 | 追加负向串；与配置集 `negativeHint` **合并**，不替换。 |
| `fixedPrompt` | string | 否 | **固定提示词 / 固定要求**（这本书每张图都要的常驻正面；阅读器 2026-12-02 起每单都带上（配了才发），`scene` 里只放正文）。3.0.0 起它进**固定设定（init）**段的【固定要求】，**只在会话开头或它变了时注入一次**，之后靠会话记忆；它**不进**自动认角色、不进 `scene` 预算。`layoutMode` 下同理（由会话写串时遵守）。上限 `promptMaxChars`（阅读器自己截到 600 字）。 |
| `fixedRules` | string | 否 | **固定规则 / 本书常驻规则**（**3.2.0 新增**）：阅读器把窗口规则（`RULE_HEADER` + `WEIGHT_RULE`：正文是连续窗口、越靠末尾那一幕才是要画的那一帧、更早段落只作背景与因果、前后不一致时以靠后那句为准）从 `scene` 里挪到这里，**再带一句延续性规则**：「人物、环境、服装沿用上一轮那张图（正文提到变化就按正文写；会话历史里没有上一张时，按正文自己定）」—— 删掉 `reference` 字段之后，连续性就由这一句承担。桥接把它摆进**固定设定（init）**段，**只在会话开头或它变了时注入一次**，之后靠会话记忆；它**不进** `scene` 预算、不进自动认角色、不进最终画面串。上限 `promptMaxChars`。不传 = 这一段整段不出现（老调用方行为不变）。 |
| `reference` | object | ⛔ 已废弃 | **⛔ 3.2.0 起无效**：原来的 `{ clothing, environment, action }` 参考状态字段（服装 / 环境 / 行为），**已删除**（2026-12-02 晚用户口径）。老调用方传了也**不进会话消息**、不报错（静默忽略）；阅读器不再发它。连续性改由 `fixedRules` 里那句「人物、环境、服装沿用上一轮那张图」承担。 |
| `count` | integer | 否 | 1..8，默认 1。柏宝绘只落第一张。 |
| `seed` | integer | 否 | 复现种子；0/缺省 = 随机。 |
| `source` | object | 否 | `{ chatId, messageId, slot }`。**3.0.0 起 `chatId` 决定会话归属**（柏宝绘：一个 `chatId` = 一个会话，键 `chat:<chatId>`）；`messageId` / `slot` 仍只进日志，不进提示词。 |

> **常驻设定（init）与每帧消息（frame）—— 2026-12-02 起**
>
> 桥接把投给会话的内容拆成两段，按需拼成一条 user 消息：
>
> | 段 | 内容 | 什么时候发 |
> |---|---|---|
> | **init（【固定设定】）** | 标题行 + 委托说明 + **【怎么交】**（写好后直接调 `generate_story_image`、`prompt` = 画面串、`characters` 原样传、画风 / 采样不写进 prompt）+ 【配置集】 + 【固定要求】（`fixedPrompt`）+ 【固定规则】（`fixedRules`，**3.2.0**）+ 【长相归谁】+ 【画幅 auto 策略】+ 【默认 1 张】+ 【纪律】 | **只在** ①会话刚建 ②这几段内容变了（`sha1(init)` 前 16 位 ≠ `.state/session-map.json` 里的 `initHash`）时，拼在正文消息**前面**一起投 |
> | **frame（每帧）** | 【本单任务】两行 + 一行「常驻设定见会话开头那条【固定设定】」指针 + 「这一单几张」→ 按投递顺序，**首发**：【画幅】/【在场角色】/【角色设定】/【旁路角色块】/【剧情】/【本次要求】/【正文】/【纪律】；**改图（`regenerate: true`）只有一段**：【改稿要求】或【原样重出】 | **每单都发**（改图也只发这一段） |
>
> - 为什么拆：会话有记忆，把「怎么交 / 配置集 / 固定要求 / 固定规则 / 长相归谁 / 画幅 auto 策略 / 纪律」每单重发一遍 = 每张图都付一次相同的 token；
> - 注入成功后桥接才把 `initHash` 写回映射文件（**投递失败不写**，下一单会再试一次）；命中「变更重注入」时
>   `result.warnings` 里会记一条「固定设定有变更，已重注入」；
> - 会话被删 / 重建 → `created: true`，固定设定重新注入一次；
> - 改配置集、改这一本的固定提示词、或换到另一条线（长相规则变了）都会让 `initHash` 变 → 下一次生成自动重注入。

> **为什么占位之外还要给剧情（2.23.0，柏宝绘侧由 `src/autoTag/dshStory.ts` 取窗口）**
>
> 三行委托单只交代这一帧长什么样，「人为什么在这儿、刚才发生了什么」全靠会话 agent 猜 —— 猜错不报错，
> 只表现为图与正文对不上。故柏宝绘把「**上一条占位 → 这一条**」之间的正文一并发来（默认 500 字，
> 超长砍头留尾、开头加 `（前略）`）。上界是上一条占位而不是固定 N 楼：再往前的剧情已经由那张图负责了。
> DSH 只把 `story` 交给会话当**前因**，既不改画面串，也不参与认人 —— 所以它对成图的影响是
> 「让会话知道这是哪一场戏」，而不是「往画面里加东西」。

> **重画的两个入口：`revision`（改）与 `regenerate`（原样重出）**
>
> 3.0.0（2026-12-02 晚）起，重出**不再需要调用方把上一轮的画面串搬过来** ——
> 一本小说一个会话，会话自己就留着上一版那一帧，所以只要告诉它「这是重出」：
>
> | 用户想要的 | 调用方发 | 会话消息里出现 |
> |---|---|---|
> | 看着上一张提意见（「换成雨夜」「近一点」） | `revision` + `regenerate: true` | 【改稿要求】（以会话里上一版那一帧为底，只改点到的地方） |
> | 什么都没说、就想再抽一张（留空回车换 seed） | `regenerate: true` | 【原样重出】（上一版逐字再交一次；换 seed 由插件负责） |
> | 这一帧**第一次画**、画之前写了要求 | `revision`（**不带** `regenerate`） | 【本次要求】（「这一帧是第一次画，按正文挑最有张力的那一帧；这条要求与它冲突时以这条为准」） |
> | 新的一段正文、没有要求 | 都不发（或只发 `scene`） | 两者都不出现 |
>
> `previousPrompt` 仍收（老调用方带上就照旧写进【上一轮的画面串】）；**阅读器与柏宝绘（2026-12-17 起）都不再发它** —— 重绘改发 `regenerate: true`。
>
> **3.2.0 起，改图那一单不再带正文 / 角色**（用户 2026-12-02 口径）：`regenerate: true` 时
> `scene`、`characters` 都可以不发，桥接也不会拿 `previousPrompt` 当正文 ——
> 整条会话消息就只有【改稿要求】或【原样重出】一段。真机实测：改图一单 **1672 字符 → 约 250 字符**，
> 其中真正的新信息只有用户那句改稿要求。首次画一帧仍然照旧带正文 + 在场角色。
>
> 为什么 `revision` 值得单开一段（2.26.0 起）：用户看到一张不理想的图时，只有两条旧路 ——
> 手改占位文本（改完这张卡就永久变了）或原样再画一张（同样的串、同样的错）。
> 而「这一张脸太凶、光线换成夜晚」这类要求本质是**只对这一张生效的修订**，不该写回占位。
>
> 三条纪律写进投给会话的那条消息里，是因为它们各自对应一个真实翻车方式：
> ① **只改点到的** —— 不写就会顺手换脸/换衣服，用户会发现「让他改光，他把人换了」；
> ② **冲突时以它为准** —— 占位和意见打架时若让会话自己折中，出来的是既不像 A 也不像 B 的图；
> ③ **不抄否定词** —— 用户说「脸太凶」，很容易写成 `not fierce`，而底模把 `no / not` 当字面词，
> 反而会把「凶」画得更实。

> **`regenerate: true` 为什么是布尔而不是再传一次串**
>
> 传串有三个具体坏处：① 占 `promptMaxChars × 2` 的预算（成品串动辄几千字符）；
> ② 会漂 —— 调用方存的是**当时回包里的串**，会话里那一版可能已经被后续改稿更新过；
> ③ 会话被重建 / 换书时，串对不上就会拿别的一帧当底。布尔没有这三问题：
> 会话自己知道「上一版这一帧是哪一条」，插件只负责换 seed 与记账。

> **为什么裸名字也要发（2.25.0，柏宝绘侧由 src/state/dshCharMap.ts 决定）**
>
> 实测事故：「人物名称：安柏、涛」，只有映射过的 安柏 进了 `characters` —— 涛 从头到尾没进过管道，
> 没档案、没形象块，图里就是个没有脸的路人。修法是：占位里点名的每个人都要么进 `characters`
> （映射命中）、要么进 `roles`（角色库有块）、要么**以裸名字发 `characters`**，让 DSH 自己决定他是谁
> （档案 → 动漫表 → 自动建档）。三条纪律：映射表里出现过的名字不发裸名字（含因线不符被跳过的）、
> 角色库有块的不发、空镜 / 指代词（`无` `我` `她` …）不发，总数 ≤ 4。

> **角色来源（v2 起的定死口径）：两条通道，可以同时给**>
> | | `roles`（旁路块） | `characters`（名字 → 档案/表） |
> |---|---|---|
> | 谁管长相 | **柏宝绘角色库** | DSH 插件（`identities/*.md` 或动漫表） |
> | 形象块从哪来 | 请求里的 `charBlock`，由会话原样回传工具 | 档案的 `char_block` / 动漫表的 `copy_prompt` |
> | LoRA | 不挂 | 按档案挂 |
> | 风格档 / 剖面档 | 不套用 | 按档案 |
> | `line` 门禁 | **不参与** | 参与（跨线默认整单报错） |
> | 两边名字要对上吗 | **不需要** | 必须对得上（或由调用方映射） |
>
> 合并规则（2026-11-14 起）：`characters` 里的人**先入位**（第一位站主角位、按档案挂 LoRA），
> `roles` 里的块**追加在后面**（没有 LoRA / 风格档）。只给 `roles` 时整条走老旁路、一个词都不从
> identities 拿 —— 与升级前逐字一致。
>
> 为什么允许并存：柏宝绘这两条都要 —— 用户在「档案映射」里把「林夏」指到 DSH 的 `26-小静`（走
> `characters`，能用档案的长相与 LoRA），同一张图里的旁人仍可能只在他自己的角色库里（走 `roles`）。
> 二选一会让人被迫在「这张图少一个人的长相」和「那张图挂不上 LoRA」之间挑。

### 3.2 立即响应（202）

```json
{ "ok": true, "jobId": "sj-1a2b3c4d5e6f", "status": "queued", "pollAfterMs": 2000 }
```

- `jobId`：`sj-` + 12 位十六进制。
- `pollAfterMs`：客户端首次轮询前建议等多久（3.0.0 起恒 2000ms：会话要先接手、写串，才会动图）。
- **入队即返回，不等出图**。入队失败（并发满 / 令牌不对 / 参数非法）仍是 4xx/5xx + `{ok:false}`。

## 4. `GET {base}/job/{jobId}`

轮询任务状态。**幂等、无副作用**，可以随便重试。

```json
{
  "ok": true,
  "jobId": "sj-1a2b3c4d5e6f",
  "status": "rendering",
  "stage": "comfy",
  "progress": "会话出图中",
  "sessionId": "s-7f3a1c2e",
  "requestId": "sj-bcdecb6bc55e",
  "elapsedMs": 21300
}
```

`status` 取值：

| status | 含义 | 柏宝绘侧 |
|---|---|---|
| `queued` | 已入队，等并发槽 | 继续轮询 |
| `writing` | 会话已接手：正在写画面串 / 等会话回合结束（还没调出图工具） | 继续轮询（卡片显示「DSH 写串中」） |
| `rendering` | 会话已开始调 `generate_story_image` 出图，或图已出、正在收图（读文件、回 base64） | 继续轮询（卡片显示「DSH 出图中」） |
| `done` | 成功，带 `result` | 取图、落盘 |
| `failed` | 失败，带 `code` + `error` | 按 §5 处置 |

> **注意**：`status` 与 `stage` 由同一次状态推进一起更新（不是两个独立轴）。
> 实测踩过的坑：只改 `stage` 会让客户端一直读到 `status:'writing'` 而 `stage:'rendering'`，
> 卡片于是永远显示「写串中」，而实际上它已经在出图了。

`stage`（**3.0.0 新增**）是同一件事的新口径：客户端可以只认它，老客户端继续读 `status` 也不受影响。

| stage | 同时写的 status | 含义 |
|---|---|---|
| `queued` | `queued` | 已入队，等并发槽 |
| `session` | `writing` | 准备上下文（配置集 / 自动认角色 / 自动建档 / 角色设定）、投递委托、会话写串中、等会话回合结束 |
| `comfy` | `rendering` | 会话已开始调工具出图（progress「会话出图中」）→ 会话已出图 → 收图（读会话落盘的图片、组 base64、组装 result） |
| `done` | `done` | 成功 |
| `failed` | `failed` | 失败 |

`progress` 是给人看的一行人话（「排队等会话接手」「会话已接手，写串中」「会话出图中」「收图」…）。
客户端**优先**读 `progress`，没有才回落 `stage`，再没有才回落 `status` —— 三种口径都在同一个响应里。
顶层 `sessionId`（3.0.0）是这一单落到哪个 DSH 会话，**成功 / 失败都带**，用来去会话里翻现场。

`done` 时多一个 `result` 字段：

```json
{
  "ok": true, "jobId": "sj-...", "status": "done", "elapsedMs": 47300,
  "result": {
    "prompt": "moodyrealism, ... （最终提交的完整正向串）",
    "scene": "（会话写出来、并真的出了图的那条画面串）",
    "configSet": "moss-real", "line": "moss",
    "characters": ["linxia"],
    "writeMs": 41200,
    "autoCast": {
      "source": "smart",
      "characters": ["胡桃：hu tao (genshin impact)"],
      "picks": [{ "label": "胡桃", "ref": "hu tao (genshin impact)", "kind": "catalog", "source": "smart", "line": "moss-anime" }],
      "notes": ["自动认角色：正文里出现「胡桃」→ 动漫表 hu tao (genshin impact)"]
    },
    "warnings": ["会话出了图但结尾仍在等输入：已按出图这一单收卷"],
    "lint": { "warns": [], "infos": [], "skipped": null },
    "images": [{ "base64": "iVBOR...", "mediaType": "image/png", "width": 912, "height": 1216, "seed": 1234 }],
    "sessionId": "s-7f3a1c2e",
    "requestId": "sj-bcdecb6bc55e"
  }
}
```

- `images[].base64`：**纯 base64，不带 `data:` 前缀**。
- `images` 为空数组 = 失败（`NO_IMAGE`），正常不会出现在 `done` 里。
- `prompt` / `scene`（3.0.0 起同源）：**会话里 `generate_story_image` 的 `tool/call` 参数 `prompt`**，
  也就是真正交给 pipeline 的那条画面串。桥接按 `callId` 与 `deliverables/presented` **配对**取 ——
  会话被 lint 拦一次再改一版成功时，取的是**真出了图那一版**，不是最后一条调用。
- `configSet` / `line`（3.0.0）：以**会话实际用的那套**为准（从 `.state/requests.jsonl` 里那一单的
  `source: 'tool'` 记录读回来）。会话换了线时，回包与请求点名的不同会进 `result.warnings`。
- `warnings`（**3.0.0**）：桥接自己攒的说明 —— 自动认角色的 notes、会话写串器的 notes
  （取消回合、改名失败、会话事件里没有 deliverables 而按请求历史兜底取图、
  **「已注入固定设定（新会话）」/「固定设定有变更，已重注入」**…）、
  「会话实际用的是配置集 X（请求点名的是 Y）」。没有就整段不出现。
- `writeMs`（3.0.0）：**会话那一趟的墙钟时间**（写串与出图合成了一步，桥接拆不开）。
- `sessionId`（**3.0.0**）：这一单是哪个 DSH 会话出的图（阅读器存进图注，方便回去翻现场）。
- `lint`：3.0.0 起桥接自己不再跑 lint（闸门在会话里的工具那一侧），这里恒为空数组框架 ——
  **形状不能少**（客户端按数组渲染）。真正的 lint 明细在请求历史里那条 `source: 'tool'` 记录上。
- `negative` / `characterSource` / `catalogCharacters`：**2.x 的字段，3.0.0 不再回**（实测回包里没有这三个键）。
  负向串由会话里的 `generate_story_image` 按配置集决定，桥接这一层拿不到；动漫表命中的人要看
  `autoCast` 与配置台「请求历史」里那一单的 `scene` / `characters`。
- `catalogCharacters`（2.14.0）：动漫表命中的人（`显示名：动漫表角色名`）。它们没有档案，
  所以 `characters` 里看不到，但 `copy_prompt` 是真的原样注入了 —— 分开报才说得清「这张图里是谁」。
- `autoCast`（2.14.0）：**这一单 DSH 自己认出了谁**。`source` 是 `mechanical`（只按档案 / 别名 /
  表里字面名）或 `smart`（还问过模型，名字经机械核对）；`notes` 是逐条说明（认成哪一条、哪条因
  歧义被跳过）。没认到人时整个字段不出现 —— 客户端据「有没有这个字段」决定要不要提示，不必判空数组。
- `autoCast.picks`（**2.15.0**；`line` 自 **2.16.0**）：同一批人的结构化版本 ——
  `{ label, ref, kind, source, line }`。
  `label` 是**正文里那个中文名**，`ref` 是**查表用的英文名**（`kind: 'catalog'`，如
  `hu tao (genshin impact)`）或档案 id（`kind: 'archive'`）。客户端拿这一对**自动建档**
  （柏宝绘存进「档案映射」），下单一开头就把 `label：ref` 放进 `characters` 发回来 ——
  那一步是正常的机械查表（`lookupCatalog` 精确命中），不用再跑识别模型，也不会这次认成 A、下次认成 B。
  `line` 是这一条建档时**该绑的配置集**，客户端照抄：档案用自己的线（通用档 = 空串，哪条线都能用），
  动漫角色用本单生效的线。绑错线下一单会被 lineGate 静默跳过，所以别让客户端自己猜。
  `characters`（`显示名：引用`）写法一字未改，老客户端照旧可用；**要建档请用 `picks`**，
  不要去拆 `characters` 的冒号（名字里理论上可以出现冒号）。
- `autoCast.created`（**2.24.0**）：这一单**新建了哪些档案**。
  `[{ label, charId, name, file, blockChars }]`，对应的 `picks` 项会带 `"created": true`
  且 `source: "auto"`、`ref` = 档案 id（如 `34-漩涡鸣人`）。

  > **查表查不到就建档**：动漫表只有 3 万条罗马字，中文名 / 冷门角色常常查不到 —— 以前那种人
  > 这一帧就没有脸（写手时代：写手没设定、插件没块）。2.24.0 起，DSH 会按这一单的正文起草一块英文外貌，
  > 写进它自己的 `identities/<id>.md`（带 `auto: true` 标记与 `alias: <罗马字>`），再把
  > 「显示名：档案 id」并进本单 —— 会话消息与出图两侧当**普通档案**用。
  >
  > 客户端要做的：① 把**带 `created: true` 的 `picks`** 落进档案映射（下一单直接命中，不再起草）——
  > 还有**客户端自己点过名的人**（`characters` 里发的裸名字，回包是一条 `created` 缺席的机械命中）
  > 也要落：档案往往是**上一单**就建好的，这一单 DSH 只会认成既有档案 ——
  > 只有把「我亲手发出去的裸名字」算进去，那次建档才不会因为错过当单而永远补不上
  > （2.25.1 实测：34-涛 建好了，柏宝绘的映射表却一直是空的）。
  > 只落这两种，DSH 纯靠正文认出来的**既有档案**仍然不落（那是用户显式配的，2026-11-14 口径）；
  > ② 告诉用户「这块是模型按正文起的稿、去哪改」（DSH 配置台「角色」页，`POST /identity`
  > 带 `overwrite: true` 走同一套改写，改完 `auto` 标记会被清掉）。
  > 「查不到」的门槛很严（2.24.0）：查表本身对写法有兜底 —— 中文别名表（`鸣人` / `漩涡鸣人` →
  > `uzumaki naruto`）+ **词序/括注重排比对**（`naruto uzumaki (naruto)` → `uzumaki naruto`）。
  > 所以自动建档只在「别名、词序、识别器写法三样全对不上」时才触发，也就是表里**真的没有**这个人；
  > 表里有的角色永远走 `copy_prompt`，不会被起草块顶替。
  >
  > **已有档案永不覆盖**；写的块**不带** `inject: verbatim` —— 逐字注入是校验过的
  > `copy_prompt` 的待遇，起草的块交给会话 agent 消化。开关：配置集 `bridge.autoIdentity`（`smart` / `off`）。
  >
  > **自动建的档案存成通用档**（`line` 空，2.25.0 起）：查表查不到的人基本都是这本书的原创角色，
  > 不是某条线的专属；绑死在某条线上，换个配置集就被 lineGate 当成「跨线档案」（strict 是整单报错）。
  > 通用档在动漫线上照样逐字注入（`inject: verbatim` 只认配置集，不认档案的 `line`），
  > 在真人线上则交给会话 agent 消化（会有一条「本配置集不是查动漫表的线」的 warning，不拦单）。
  > 客户端建映射行时照抄 `picks[].line`（空 = 通用，别用本单的线兜底）。
- `requestId` 与 `jobId` 相同：拿它去配置台 `/story-image-admin` 的「请求历史」页，
  就能看到这一次请求完整的上下文（投给会话的那条消息、画面占位、会话写出来的串、会话 id、耗时、报错）。
- **侧栏里的会话就是这本书的会话**（3.0.0）：不再有 `bridge-writer-*`，也没有临时会话 ——
  一本小说 / 一个 chat 会话常驻，名字就是书名 / `柏宝绘 · <chatId 前 8 位>`。
  想复现某张图，直接点进 `sessionId` 那个会话往上翻即可。

未知 `jobId` → 404 `{ ok:false, code:'NO_SUCH_JOB' }`。任务默认保留 **30 分钟**（`bridge.jobTtlMs`）后回收。

## 4.5 选择器接口（只读，给面板挑人用）

「把占位里的人名映射到 DSH 的角色」这件事只能由看得见档案的那一侧回答 —— 档案在 DSH 那台
机器的磁盘上，浏览器读不到。故有两条只读接口，都**不产生任务、不写任何东西**。

### `GET {base}/identities`

```json
{
  "ok": true,
  "identities": [
    { "charId": "26-小静", "name": "小静", "line": "moss-real", "aliases": ["瑶瑶", "yao yao"], "blockChars": 1365 }
  ]
}
```

- 只回选择器需要的字段，**不回 `char_block` 原文**（十几份档案加起来几十 KB，挑人一个字都用不上）。
- `line` 是档案绑的配置集；空串 = 通用（哪条线都能用）。
- `blockChars = 0` = 这份档案没有形象块（选了也只会挂 LoRA），面板会标注。

### `GET {base}/catalog?line=<配置集>&q=<关键词>&limit=<n>`

```json
{
  "ok": true,
  "line": "moss-anime",
  "query": "hu tao",
  "total": 3,
  "entries": [{ "name": "hu tao (genshin impact)", "copyright": "genshin impact", "kind": "character" }]
}
```

- 动漫线的映射**映射的不是档案，而是表里的角色名**（`hu tao (genshin impact)`），
  所以必须能按关键词把表搜出来；`copy_prompt` 不出网（出图时 DSH 按名字再查一次）。
- `line` 不传 = 用默认配置集；那条线没配 `catalogFile` → **400** + 一句人话
  （「这条线只能选档案，不能映射动漫角色名」），面板原样展示。

## 4.6 `POST {base}/cast/detect` —— 试跑自动认角色（不出图）

给一段正文，回「这一单自动认角色会认出谁」。**不写串、不出图、不产生任务**，几秒内返回。

```json
POST { "scene": "芙宁娜坐在歌剧院高台上，胡桃靠在柱子旁打哈欠。", "configSet": "moss-anime", "autoCast": true }

→ 200
{
  "ok": true,
  "line": "moss-anime",
  "mode": "smart",
  "source": "smart",
  "characters": ["芙宁娜：furina (genshin impact)", "胡桃：hu tao (genshin impact)"],
  "picks": [
    { "label": "芙宁娜", "ref": "furina (genshin impact)", "kind": "catalog", "source": "smart", "line": "moss-anime" },
    { "label": "胡桃", "ref": "hu tao (genshin impact)", "kind": "catalog", "source": "mechanical", "line": "moss-anime" }
  ],
  "notes": [
    "自动认角色：正文里出现「胡桃」→ 动漫表 hu tao (genshin impact)",
    "自动认角色：模型认出正文里的「芙宁娜」→ 动漫表 furina (genshin impact)（名字在正文里核对过、表里也确有名）"
  ],
  "catalog": true
}
```

- 入参：`scene`（必填）、`configSet`（也认 `line`）、`autoCast`（`false` / `true` / `'mechanical'`）。
  不传 `autoCast` 就按 `bridge.autoCast`（默认 `smart`）；真人线一律降到 `mechanical`（没有表可查）。
- `create`（**2.24.0**，默认 `false`）：试跑时**顺带建档** —— 查表 miss 的人按这个接口的
  `scene` 起草档案写进磁盘，回包里多一份 `created`（与 `/generate` 的
  `autoCast.created` 同形），`picks` 也多出那几条（`created: true`）。
  默认关：这个接口是诊断用的，点开看一眼不该往磁盘写文件 —— 面板「试跑」要用才带。
- `characters` 与 `/generate` 的 `characters` **同形**（`显示名：引用`）：客户端可以直接把它塞回请求。
- `picks`（2.15.0；`line` 自 2.16.0）与 `/generate` 的 `autoCast.picks` 同形
  （`{ label, ref, kind, source, line }`）：柏宝绘面板的「试跑」用它当场显示
  「正文里的名字 → 查表引用」，也可以据此先建好映射。
- `catalog` = 这条线有没有动漫表（`false` 表示只可能认档案）。
- `created`（2.24.0）：这一趟新建的档案（只在 `create: true` 时可能出现），与
  `/generate` 的 `autoCast.created` 同形。
- 为什么单开一条：平时认人藏在 `/generate` 里，要等一整张图（40～90s）才知道认成了谁；
  面板的「试跑自动认角色」用它当场看清「机械层认到谁、模型层又补了谁」——认错了立刻改映射或关开关。
- 动漫线上会走一趟识别模型（几秒）；那一趟失败只影响这次预览，理由进 DSH 日志，不影响出图。

## 5. 错误码

| code | HTTP | 含义 / 柏宝绘侧处置 |
|---|---|---|
| `BAD_REQUEST` | 400 | 缺 `scene`（**3.2.0 起仅当不是 `regenerate: true`**；改图可以不发正文）或字段非法。卡片显示原文。 |
| `UNAUTHORIZED` | 401 | 令牌不对。 |
| `TOO_BUSY` | 429 | 队列已满（`bridge.queueLimit`）。按 `retryAfterMs` 重试。 |
| `NO_SUCH_JOB` | 404 | jobId 不存在/已回收。放弃轮询并报错。 |
| `SESSION_TIMEOUT` | 504 | **（3.0.0）** 会话没在时限内出图（`bridge.session.timeoutMs`，默认 300s），或整单上限（`bridge.timeoutMs`，默认 600s）到点。`error` 里带会话 id 与建议。**先重试一次**；仍失败就去那个会话看现场，或把 `bridge.session.timeoutMs` 调大。 |
| `SESSION_NEEDS_INPUT` | 409 | **（3.0.0）** 会话里的 agent 反问了一句（信息不够、要人拍板），这一单不能再自动往下走。`error` 里是**反问原文** —— 必须原样给用户看，别吞掉。 |
| `SESSION_ERROR` | 502 | **（3.0.0）** 会话这一轮报错 / 被中断 / 会话里的 `generate_story_image` 失败 / 宿主没有 `sessionController`。`error` 带原因与会话 id。 |
| `LLM_UNAVAILABLE` | 503 | 辅助的一次性补全不可用（**只剩自动认角色 / 自动建档**这两处小调用用它；写手路由那套 3.0.0 已删除）。可回落本地后端。 |
| `LLM_EMPTY` | 502 | 辅助补全回了空串（历史码，3.0.0 正常不会出现）。可回落。 |
| `LINT_BLOCKED` | 422 | 历史码：写手侧的机械自查（3.0.0 起桥接自己不再跑 lint，闸门在会话里的工具那一侧）。旧日志里可能还有。 |
| `COMFY_UNAVAILABLE` | 503 | ComfyUI 连不上/超时。可回落。 |
| `NO_IMAGE` | 502 | **（沿用）** 会话跑完了却没有出图：没有 `generate_story_image` 的成品、或图出了但读不回文件、或 `deliverables` 缺失且兜底也取不到路径。`error` 会带会话 id 与「会话最后说的是什么」。可回落。 |
| `INTERNAL` | 500 | 其它异常。 |

**注意**：入队阶段的失败用 HTTP 状态码 + `{ok:false,code}`；任务跑起来之后的失败放在 `GET /job` 的 `status:'failed'` 里（HTTP 仍 200），同一个 `code` 词表。

**3.0.0 的失败码怎么读**：`SESSION_*` 三个码是「会话这条链」的失败，它们与 ComfyUI 无关 ——
看到 `SESSION_TIMEOUT` 别去查 ComfyUI，先看那个会话；看到 `SESSION_NEEDS_INPUT` 是要人补一句话。
失败回包也带 `sessionId`（顶层），所以任何时候都能定位到会话。

**403 不是协议码**：它由 DSH 的 Web 服务器在到达桥接之前返回（同源围栏 / 来源不可信），
body 是纯文本 `forbidden`。柏宝绘把它折成 `UNAUTHORIZED`，但文案走「同源」那一条（§1.1），
**不要**按「令牌不对」处置 —— 重填令牌不会让 403 变成 200。

## 6. 时序

```
柏宝绘                                    DSH
  │  POST /generate                        │
  │ ──────────────────────────────────────> │ 校验 → 入队 → 返回
  │  202 { jobId, pollAfterMs: 2000 }       │
  │ <────────────────────────────────────── │
  │  （立即释放连接，中继不再承担长等待）      │
  │                                         │  后台：会话归属 → 投一条 user 消息
  │  GET /job/{id}   （2s 后）               │  → 会话写串 + 调 generate_story_image
  │ ──────────────────────────────────────> │
  │  200 { status:'writing', stage:'session' } │
  │ <────────────────────────────────────── │
  │  ...每 2s 轮询一次...                     │
  │  GET /job/{id}                          │
  │ ──────────────────────────────────────> │
  │  200 { status:'rendering', stage:'comfy'} │  ← 会话已出图，桥接收图
  │ <────────────────────────────────────── │
  │  GET /job/{id}                          │
  │ ──────────────────────────────────────> │
  │  200 { status:'done', result:{..., sessionId} } │
  │ <────────────────────────────────────── │
  │  落盘 → dataURL → saveImageResult       │
```

轮询间隔建议：首次 ≥ `pollAfterMs`，之后 2s，接近超时（剩 10%）时降到 1s。
**超时三层，别混**（3.0.0）：

| 层 | 默认 | 谁控制 | 到点后 |
|---|---|---|---|
| 会话一趟 | `bridge.session.timeoutMs` = 300s | DSH 桥接配置（夹到 30s..25min） | `SESSION_TIMEOUT`（504） |
| 整单 | `bridge.timeoutMs` = 600s（运行时再取 `max(本值, session.timeoutMs + 60s)`） | DSH 桥接配置 | `SESSION_TIMEOUT` / `COMFY_UNAVAILABLE`，`error` 写明卡在哪个 stage |
| 客户端轮询 | 柏宝绘 / 阅读器自己的上限（阅读器 `WAIT_MAX_MS` = 12 分钟） | 客户端 | 客户端停轮询并报「等太久了」 |

客户端上限要**比整单上限大**，它才能看到桥接真正回的失败码；阅读器 12 分钟 > 整单默认 10 分钟，就是这个关系。

## 7. 占位格式（柏宝绘 → 主模型）

```
<bbi_image><dsh>人物名称：林夏
人物服装：米色长风衣，右手收着黑伞
场景描述：傍晚的天台，她侧身回头，逆光把发梢照透
</dsh><size>portrait</size></bbi_image>
```

- 沿用 `<bbi_image>` 外壳 + `<dsh>` 子标签（没有 `<tag>`/`<nl>`，那是 autoTag 线路的写法）。
- **`<dsh>` 固定三行**（v2.1 起）：人物名称 / 人物服装 / 场景描述，顺序固定、标签固定。
  三行缺一不可；旧版「一段中文散文」的占位原样照发，不做强制迁移。
- **场景描述写「人物正在做什么」**（v2.2）：一句话，在哪 + 正在做什么；写动作本身与身体的着力点
  （手往哪伸、身体朝哪转、做到哪一步），不是摆好姿势的定格。光 / 景别 / 机位可选。
  世界书是弱约束（只是每轮拼进提示词的一段话），条目故意只钉格式、不钉颗粒度；
  容错放在插件侧：标签顺序写歪、半角冒号、行被折成一行、整段散文，都能收。
- 三行**一起**进 §3.1 的 `scene` 字段：插件在发请求前按标签把顺序与全角冒号拉直
  （`dshSceneForBridge`），DSH 侧看到的形状因此与阅读器送正文时完全一致——
  两边用的都是 `scene`，不是各自一套自定义字段。
- `configSet` 随请求发 **moss 真人线 `moss-real`**（面板留空时由 `effectiveDshBridge` 收口），
  与阅读器把配置集随请求发是同一个字段、同一种语义。
- **占位出现在正文的那个位置，图就落在那个位置**（锚点在 tag 的行内位置，水合按 DOM 顺序配对）。
  世界书要求模型把它插在所描述的那一段之后，而不是全文末尾——压尾写法会让图和情节错位。
- 占位由柏宝绘的托管正则换成空锚点，**永不进 DOM、永不进提示词**。
- 世界书条目正文见柏宝绘仓库 `src/autoTag/dshPlaceholder.ts` 的 `DSH_WORLDBOOK_ENTRY`；
  `docs/worldbook/01-柏宝绘-DSH画面占位.json` 的 uid 1 与它逐字相同（单测锁着）。
  正文可编辑：「渠道 → DSH 写手 → 世界书条目」改完保存，存 `settings.dshBridge.worldbookEntry`
  （空串 = 内置），「复制世界书条目」复制的是框里那一份；委托单规范的内置默认跟着它走。

### 7.1 档案映射（名字 → DSH 档案 / 动漫角色）

占位里的名字是**这本书里的人**（林夏），DSH 的档案是**插件那侧的角色**（`26-小静`），两边不必同名。
柏宝绘面板的「渠道 → DSH 写手 → 档案映射」把两者对上：

| 面板列 | 写什么 | 存成 |
|---|---|---|
| 名字 | 占位「人物名称：」里那一行写的那串，**一字不差** | `charMappings[].name` |
| 映射到 | 从 `GET /identities` 的档案 / `GET /catalog` 的动漫角色里选一项 | `kind`（`archive` / `catalog`）+ `ref` + `line` |

出图时的机械规则（`state/dshCharMap.ts` 的 `planDshCharacters`，纯函数）：

1. 只有名字**字面出现在这一条的占位里**才发（映射不是「每单都注入」）；长名优先（「雪」不会吃掉「小雪」）；
   命中项按首次出现位置排序 —— **第一位站主角位**（与阅读器同一口径）。
2. 命中的写进 `characters: ['林夏：26-小静']`；**同一个人不再进 `roles`**（两套长相会打架）。
3. `line` 不符的映射**不发**：`archive` 要求「同线或通用（`line` 留空）」，`catalog` 要求线与当前
   配置集完全一致（每条线查各自的表）。DSH 的 `lineGate` 默认 `strict`，跨线会让**整单报错**，
   所以柏宝绘先自己滤掉，并在出图前弹一句提醒（静默跳过只会留下「这张脸不对」）。
4. 没被映射的人照旧走 `roles`（柏宝绘角色库的块）。两路并存见 §3.1 的合并规则。

> 为什么映射只存 id 与线、不存外貌：长相的真源在 DSH 的档案里。DSH 改了 `char_block` / LoRA，
> 下一单自动跟着变 —— 柏宝绘存一份快照就等于让同一件事有两个真源。

### 7.2 自动认角色（没配映射的人由 DSH 自己认，2.14.0；2.17.0 起逐人补认）

「映射」是**用户说**「这个人是 DSH 的谁」；「自动认角色」是**DSH 自己看**占位正文认。
两者在同一单里**可以并存**（逐人补认）：`characters` 里已经给了英文对照的人交给 `roleNames` 挡掉，
DSH 只认**剩下那些没给对照**的名字 —— 于是「A 已映射、B 没映射」的一单里，B 也能被认出来。
要整单关掉（比如你只想按映射出图）就发 `autoCast: false`。

启用条件：`autoCast` 不是 `false` + 配置集**是动漫线**（有 `catalogFile`）+ DSH 侧 `bridge.autoCast` 不是 `off`。
**真人线不做自动识别**（2.17.0）：没有表可查，认出来的只会是既有档案，而把档案名字自动写成映射行是错误行为。
总上限 **3 人**，三层按成本从低到高，前一层的收获会挤掉后一层的名额：

| 层 | 认什么 | 判据 | 在哪些线生效 |
|---|---|---|---|
| ① 档案 | 正文里字面出现的档案名 / 别名（「瑶瑶」→ `26-小静`） | `detectIdentities`，只认**本线可用**且未被停用的档案 | 只查动漫表的线 |
| ② 动漫表机械命中 | 中文别名表（`胡桃 → hu tao (genshin impact)`）+ 正文里的罗马字**多词**专名（`Hu Tao`） | `lookupCatalog` **精确命中**；同名多版本一律跳过并告警 | 只查动漫表的线 |
| ③ 模型提议 | 让识别模型读一遍正文（仍是一次性补全，**没随写手删除**），报出正在场的角色名 | **两道机械校验**：名字必须逐字在正文里、罗马字必须在表里查得到；验不过就丢 | 只查动漫表的线 |

纪律（为什么这么保守）：

- **绝不猜**：同名多版本（`asuna (sao)` / `asuna (blue archive)`）不选；查不到的名字不硬塞 ——
  塞错人比不塞更糟（画面会变成另一个人）。
- **单词罗马字不进机械层**：表里就有 `rose` / `star` / `doctor` / `king`，英文正文里随便一句
  "the rose in her hand" 都会被认成宝可梦的 Rose。单词专名交给模型那层（它看得懂语境，再由表核对）。
- **调用方已给对照的人不重复认、不重复注入**：`characters` / `cast` / `roles` 里的显示名都会进
  `roleNames` 黑名单，同一个人不会出现两套长相。
- 认出来的名字**并进** `characters`（不是覆盖）：已给的保持原位与原顺序，补认的排在后面 ——
  所以主角位（第一位）永远是调用方给的那个人。
- 认出来的名字**走正常通道**：档案那批查形象块 / 挂 LoRA；动漫表那批查
  `copy_prompt` 并**原样注入**（一字不改）。所以「自动认」不是第二条拼串路径，只是替用户填了一次
  `characters` —— 出图结果与「用户自己映射了同样几个人」逐字一致。
- 回执里单独报：`autoCast`（**只含这次补认出来的人**）以及 `warnings` 里的逐条说明
  （认成哪一条、哪条因歧义跳过）。
- **自动建档（2.15.0；2026-11-14 定稿：只建动漫角色）**：认出来之后，`autoCast.picks` 会给出
  「正文里的中文名 + 查表英文名 + 该绑的线」。柏宝绘把**动漫角色**那几条自动写进「档案映射」
  （`charMappings`，标 `auto: true`；线照抄 `picks[].line`），下一单直接当 `characters`
  发回来 —— 于是下一次是**机械查表直接命中**，不再需要模型那趟（也省掉那两三秒），
  同一个人也不会这次认成 A、下次认成 B。
  **档案那一类分两种**（2.25.1）：① `created: true` = 这一单刚起草的，要建；
  ② 调用方**自己发过裸名字**的人，也要建 —— 那份档案多半是上一单建的（`pick.line` 常为空 =
  通用档），这一单只是机械命中，不建的话客户端永远看不到它。
  只有「DSH 纯从正文里认出来的既有档案」不建：那才是把 DSH 的判断硬塞成用户的决定。
  映射行在面板里可以删；同名已有手工映射时不覆盖；行的线照抄 `pick.line`（空 = 通用）。
- **真人线不做自动识别**（2.17.0 起 `autoCastPlan()` 对没有 `catalogFile` 的线一律 `off`）：
  真人线没有表可查，认出来的只会是既有档案；`/cast/detect` 在这种线上回 `mode: "off"` 与一句解释，
  而不是硬认几个名字。要自动识别与建档，把配置集切到动漫线（如 `moss-anime`）。
- 关掉的两处：面板「渠道 → DSH 写手 → 自动认角色」（发 `autoCast: false`），
- 关掉的两处：面板「渠道 → DSH 写手 → 自动认角色」（发 `autoCast: false`），

## 8. 会话写串与请求历史（DSH 侧内部细节，不是协议字段）

写串是**一个 DSH 会话回合**（`lib/session-writer.js`，见 §0.1）：桥接把这一单拼成一条 user 消息，
投进「这本书的会话」，等回合结束，再从会话事件里收图片绝对路径（`deliverables/presented`）与
画面串（`tool/call` 的 `prompt`）。**3.2.0 起**这条消息分两档：固定设定只在新建 / 变更时随第一条
一起注入，之后每单只带这一帧；改图那一单就只有【改稿要求】（或【原样重出】）一段。

> **已删除（历史，别按它实现）**：一次性直连补全的写手 `lib/writer-direct.js`
> （退役成 `writer-direct.js.bak-20261202-session-writer`）、它配套的 `buildWriterSystem()` /
> `buildWriterInstruction()`、破限段 `bridge.systemPrelude` / `systemPreludeFile`、写手路由
> `bridge.provider` / `model` / `reasoningEffort`、写手侧 lint 重写环 `bridge.layoutAttempts`。
> 因此请求历史里也**不再有** `system` / `reasoning` / `provider` / `model` 字段 —— 会话 agent 的
> 思考过程在 GUI 会话里看，桥接这一层拿不到。

### 8.1 请求历史（`.state/requests.jsonl`）

每次写串请求追加一条（`lib/request-log.js`），在配置台 `/story-image-admin` 的
「请求历史」页里逐条展开看。字段：

| 字段 | 内容 |
|---|---|
| `id` | 与 `jobId` 相同（`sj-xxxxxxxxxxxx`）：从一张图能反查到它那次请求 |
| `status` | `ok` / `error` / `aborted` / `blocked` |
| `route` | 恒为 `'session'`：这一单走的是会话写串（3.0.0） |
| `configSet` / `size` / `characters` | 这一单用的配置集、画幅、角色 |
| `scene` | 柏宝绘给的原样画面占位 |
| `story` / `revision` | 这一单带上的剧情上下文 / 改稿要求（没带就不出现）。`regenerate` **不单独记** —— 它是布尔口令，效果看 `instruction` 里有没有【原样重出】 |
| `instruction` | **① 输入**：**这一帧**实际投进会话的那段 user 消息。首发 = 【本单任务】+ 指针 + 张数 + 画幅 / 在场角色 / 角色设定 / 剧情 / 本次要求 / 正文 / 纪律；**改图（3.2.0 起）就只有【改稿要求】或【原样重出】一段**（正文 / 角色都不在）。**不含 `init` 固定设定** —— 那段只在会话开头注入一次（要核对它就去会话里看第一条，或看配置集 / `fixedPrompt` / `fixedRules` 本身） |
| `written` / `prompt` | **② 输出**：会话写出来的画面串（两者同源；取自 `tool/call` 的 `prompt`） |
| `sessionId` | **这一单落到哪个 DSH 会话**：想复现 / 看现场，拿它去侧栏找 |
| `promptId` | ComfyUI 的 prompt id（出图成功时才有） |
| `elapsedMs` / `timings` | 总耗时 / 会话那一趟（`writeMs`，含出图） |
| `code` / `error` | 失败时的协议码与原因 |

**只出不进**：任何代码路径都不得把请求历史读回模型上下文（红线同 `runs.jsonl`）。
保留条数由 `history.requestsKeep`（默认 300）控制，超出滚动成 `requests.jsonl.1`。

### 8.2 与 `runs.jsonl` 的分工

| | `runs.jsonl` | `requests.jsonl` |
|---|---|---|
| 记什么 | 出图这一趟的**结果账**（verdict / lint / params / 图片文件） | 请求这一趟的**输入账**（投给会话的消息 / 占位 / 会话出稿 / 会话 id / 耗时 / 报错） |
| 谁写 | `pipeline.record()` | 桥接 `runJob()` |
| 页面 | 「运行历史」 | 「请求历史」 |

### 8.3 接口

`GET /story-image-admin/api/requests?limit=30[&id=sj-xxxxxxxxxxxx]` → `{ ok, dir, limit, requests: [...] }`

单独一个接口而不塞进 `/api/state`：一条请求带 system + 占位 + 出稿十几 KB，
概览/配置集那些页根本用不着；页面只在打开「请求历史」页时拉一页。

## 9. 版本变更记录

> 只记**协议面**的变化（字段 / 消息结构 / 错误码）。会话写串的内部实现见 §8。

- **3.2.0（2026-12-02 晚）· 消息瘦身**
  - 会话消息分两档：**固定设定**（委托说明 / 怎么交 / 配置集 / 固定要求 / 固定规则 / 长相归谁 /
    画幅 auto 策略 / 默认 1 张 / 纪律）只在会话新建或内容变更（`initHash`）时注入一次；
    **每单消息**只带这一帧的关键信息。
  - 新增可选请求字段 **`fixedRules`**：本书常驻规则（阅读器的窗口规则从 `scene` 挪过来，并带上「沿用上一轮那张图」的延续性一句），进固定设定。
  - **删除 `reference`（参考服装 / 参考环境 / 参考行为）字段**：阅读器不再发它，桥接收到也**不进会话消息**（静默忽略、不报错）。
    连续性改由 `fixedRules` 里一句「人物、环境、服装沿用上一轮那张图（正文提到变化就按正文写；会话历史里没有上一张时，按正文自己定）」承担：
    会话历史里就有上一版这一帧，不必再由调用方另存一份状态。设置面板的三格输入、写手回写、看图对账一并删除。
  - **`regenerate: true` 时 `scene` 可缺省**：此时桥接不再把 `previousPrompt` 当正文。
  - 改图那一单的消息**只有【改稿要求】**（原样重出只有【原样重出】一句），不带正文 / 角色数组 ——
    真机实测 **1672 字符 → 约 250 字符**，其中真正的新信息只有用户那句改稿要求。
  - 兜底：会话被宿主重建（自愈重试）时，桥接从 `.state/session-map.json` 里记的上一单正文 / 上一版画面串
    补送一份，避免新会话没上下文就改图。
- **3.0.0（2026-12-02）· 写串改由 DSH 会话完成**：`llm.mode` 恒 `'session'`；`bookId` / `bookTitle` /
  `regenerate` / `stage` / `sessionId` 上线；写手（`lib/writer-direct.js`）连同它的 provider / model 路由删除。
- 更早的 2.x：各字段旁的版本标注就是当时的变更点（`story` 2.23.0、`revision` 2.26.0、`size: 'auto'` 2.19.0 …）。
