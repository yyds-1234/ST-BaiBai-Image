import type { ComfyImageResult } from '@/backends/comfyui';
import type { Orientation } from '@/backends/size';
import { dshForbiddenHint, dshNetworkHint, dshOrigin, dshUnauthorizedHint, loginDshWeb } from '@/backends/dshWebAuth';

/**
 * DSH 写手后端:把画面占位交给本机 DSH 的 dsh-story-image 插件,由它写成品画面串并出图。
 *
 * 契约真源是 `docs/DSH-BRIDGE-PROTOCOL.md`(两侧共用;改字段先改那份文档)。
 * 本模块做四件事:入队、轮询、把失败翻成带 code 的人话、把回包折成 ComfyImageResult。
 *
 * 【协议 v2 起是异步的】POST /generate 只回 202 + jobId,结果靠 GET /job/{id} 轮询。
 * 这么改的唯一原因是**跨局域网**:柏宝绘常装在另一台机器上,中间那层中继的 upstream
 * 超时往往写死几十秒,而一次出图 45～60 秒 —— 同步长连接必被掐断,症状是「明明出图了
 * 却报连不上 ComfyUI」。改成客户端主动来取之后,每一跳都是短请求,谁的超时都不再相关。
 *
 * 【为什么返回值还是 ComfyImageResult】
 * 柏宝绘的落盘链路(storage.ts)、卡片、公开接口、请求历史全都只认这一个形状。
 * DSH 回的是纯 base64(§3.2 明确不带 data: 前缀),这里拼成 dataURL —— storage.ts
 * 的 resultToBase64 对 data: 开头的 url 直接切逗号取字节,零改动即可落盘。
 * 反过来给一个自定义类型,就得在 storage / Card / public 三处加分支,那是把新后端的
 * 复杂度摊到所有老链路上。
 *
 * 【为什么取第一张就够】
 * 协议允许 images 多张(§3.1 的 count),但柏宝绘的一个槽位 = 一张图:
 * promptHash 桶里多塞几张会让卡片翻页器把「同一次请求的多个候选」当成「同一提示词的历史」,
 * 删除一张就把整条记录的语义弄乱。故 count 交给 DSH 决定,这里只取第 0 张。
 */

export interface DshBridgeConn {
  /** 桥接基址,如 http://127.0.0.1:3080/story-image-bridge(不带尾部斜杠也能用)。 */
  url: string;
  /** 可选令牌,非空时随请求发 x-bbi-token(DSH 侧启用令牌校验时必填)。 */
  token: string;
  /**
   * DSH Web 的登录令牌 —— 从 `http://<host>:3080/?token=<令牌>` 里拆出来的那一段。
   *
   * 与上面的 `token` 是**两种完全不同的凭据**:`token` 是桥接自己的 `x-bbi-token`(可选,
   * 由插件的 bridge.token 决定);这一格是 DSH Web 整站鉴权用的**进程启动令牌**,它不能当请求头发,
   * 只能拿去换一次登录 Cookie(HttpOnly,浏览器代发)。
   *
   * 非空即视为「这条连接需要 DSH 的登录态」:所有请求带 `credentials:'include'`,
   * 401 时先用它换 Cookie 再重试。机制与限制见 backends/dshWebAuth.ts 的模块注释。
   */
  webToken?: string;
  /** 单次请求超时。ComfyUI 出图本身几十秒,给足;超时按 COMFY_UNAVAILABLE 处理。 */
  timeoutMs: number;
  /** 配置集 id;空串 = 用 DSH 侧的默认配置集。 */
  configSet: string;
  /** 请求张数(1..8)。本后端只用第一张,但仍要把选择权传给 DSH。 */
  count: number;
}

/** GET /health 的自述能力。面板的「测试连接」用它,也用来给配置集下拉填候选。 */
export interface DshHealth {
  ok: boolean;
  /** 协议版本。**必须是 2**:v1(v3 之前的同步长连接)在跨局域网经中继时必被掐断。 */
  protocol: number;
  version: string;
  /** DSH 侧是否拿得到 agents 服务(写串会话能力)。false 时通道通但出不了图。 */
  llmAvailable: boolean;
  configSets: string[];
  defaultConfigSet: string;
  /** 查动漫表的线(frontmatter 有 catalogFile 的):这些线上「选角色」选的是表里的角色名,不是档案 id。 */
  catalogLines: string[];
  /**
   * DSH 侧「自动认角色」的默认档位(协议 §2,桥接 2.14.0):`off` / `mechanical` / `smart`。
   * 老插件没有这个字段 → 空串(= 不支持,发 `autoCast` 也只当没看见)。
   */
  autoCast: string;
  /** 场景串长度上限(协议 §3.1 说请求上限是它的两倍)。 */
  promptMaxChars: number;
}

/**
 * 一份角色档案的选择器摘要(`GET /identities` 的一项)。
 *
 * 只有挑人需要的字段 —— **没有 char_block 原文**(十几份档案加起来几十 KB,选择器一个字都用不上,
 * 真正的块由 DSH 在出图时自己读)。
 */
export interface DshIdentitySummary {
  /** 档案 id(如 `26-小静`):出图时 `characters` 里冒号后面那一段就是它。 */
  charId: string;
  /** 显示名(`小静`)。 */
  name: string;
  /** 档案绑定的配置集;空串 = 通用(哪条线都能用)。 */
  line: string;
  /** 别名(`瑶瑶` / `yao yao`):占位里用别名写的名字也能对它。 */
  aliases: string[];
  /** 形象块字数;0 = 这份档案没有长相(选了也只会挂 LoRA)。 */
  blockChars: number;
}

/** 动漫表的一条(`GET /catalog`):`copy_prompt` 不出网,出图时按名字再查一次。 */
export interface DshCatalogEntry {
  /** 表里的角色名,如 `hu tao (genshin impact)` —— 映射时冒号后面写这个。 */
  name: string;
  /** 作品名(如 `genshin impact`),只用于选择器分组/辨识。 */
  copyright: string;
  /** `character` / `style` 之类;柏宝绘只放角色进来。 */
  kind: string;
}

/** 一次动漫表检索的结果。 */
export interface DshCatalogResult {
  /** 这次查的是哪条线的表(GET /catalog 的 line)。 */
  line: string;
  entries: DshCatalogEntry[];
  total: number;
}


/** 本端支持的协议版本。对不上就直接报错,不静默降级 —— 降级会让人以为「能用但慢」。 */
export const DSH_PROTOCOL_VERSION = 2;

/**
 * 柏宝绘默认走的 DSH 配置集：moss 真人线（`moss-real`）。
 *
 * 【为什么不留空、「用 DSH 侧的默认集」】
 * 默认集在 DSH 配置台里是可以被改的（本机从 `anime-ob` 改到 `moss-real` 只改了一行
 * `settings.yaml`），留空就等于「柏宝绘出什么风格取决于另一台机器上某个下拉框」。
 * 占位是世界书约束出来的三行中文，它喂给哪条线应当是可预期的：点名 moss 真人线，
 * 与阅读器**随请求发 configSet** 是同一个字段、同一种请求形状（协议 §3.1）。
 *
 * 【填错会怎样】DSH 侧按配置集 id 读 `configs/<id>.md`，不存在就返回 400 并说明；
 * 面板里随时可以换成 `moss-anime` 或别的线，这里只是**默认值**。
 */
export const DSH_DEFAULT_CONFIG_SET = 'moss-real';

/** 任务状态(协议 §4)。终态是 done / failed,其余都要继续轮询。 */
export type DshJobStatus = 'queued' | 'writing' | 'rendering' | 'done' | 'failed';

/**
 * 一次 DSH 出图的结果。
 *
 * 在 ComfyImageResult 之上多带三个「只有 DSH 知道」的字段:成品提示词、实际像素。
 * 它们要随图落盘进 meta(generate.ts 组装),而 ComfyImageResult 是三个后端共用的
 * 最小契约,不该为了一个后端往里加可选字段——那会让另两条链路的读者以为它们也有。
 */
export interface DshImageResult extends ComfyImageResult {
  /** DSH 侧最终提交的完整正向串(协议 §4 的 result.prompt)。 */
  prompt: string;
  /** 同一份负面串(可能含配置集 negativeHint 的合并结果)。 */
  negative: string;
  /** 写手的原样产出(未经拼层的 scene 串):卡片要展示「DSH 写了什么」。 */
  scene: string;
  /** DSH 侧的请求历史记录 id(= jobId):拿它去配置台 /story-image-admin 的「请求历史」页看当次上下文。 */
  requestId: string;
  /** 实际出图像素;DSH 没回报时为 0。 */
  width: number;
  height: number;
  /**
   * 自动认角色的账（协议 §4，桥接 2.14.0）：这一单 DSH 自己从正文里认出了谁。
   * 没认到（或调用方点名了角色 / 关掉了）就不出现。
   */
  autoCast?: DshAutoCast;
  /**
   * 动漫表命中的人（`显示名：动漫表角色名`）。它们没有档案，所以 `characters` 里看不到，
   * 但 `copy_prompt` 是真的原样注入进去了 —— 分开报才知道「这张图里的动漫角色是谁」。
   */
  catalogCharacters: string[];
  /**
   * 这一单**最终解析出来**的角色清单（协议 §4 的 `result.characters`，形如
   * `涛：34-涛` / `安柏：amber (genshin impact)`）。
   *
   * 与 `autoCast.picks` 的区别是这道口子覆盖**调用方点过名的人**：点名的人不参与自动识别，
   * 所以永远不会出现在 picks 里 —— 但「我点名了涛、DSH 说他是 34-涛」正是要写进档案映射的那条账。
   * 只看 picks 的话，柏宝绘自己点名的人在映射表里永远补不上（实测：34-涛 一直看不到）。
   */
  characters: string[];
  /**
   * DSH 这次实际用的配置集 id（`result.line`，2.15.0 起随回包折出来）。
   *
   * 自动建档要把映射绑到**真正生效的那条线**上：目录里可能配了默认集，调用方也可能没传
   * `configSet` —— 拿请求参数去绑会绑错线（动漫映射线不符时下一单会被静默跳过）。
   */
  line: string;
}

/** DSH 自动认角色的结果形状（协议 §4 的 `result.autoCast`）。 */
export interface DshAutoCast {
  /** `mechanical` = 只按档案 / 别名 / 表里字面名认；`smart` = 还问过模型（名字经机械核对）。 */
  source: string;
  /** `显示名：引用`（档案 id 或动漫表角色名），与 `characters` 同形。 */
  characters: string[];
  /**
   * 结构化的一份（协议 §4，桥接 2.15.0）：`label` 是正文里那个名字，`ref` 是查表用的英文名
   * （`kind: 'catalog'`）或档案 id（`kind: 'archive'`）。
   *
   * 客户端拿这一对**自动建档**，下一单直接当 `characters` 发回来 —— 走的正是正常的机械查表，
   * 不必再跑识别模型。老插件（2.14.0）没有这个字段 → 空数组，调用方据此跳过自动建档。
   */
  picks: DshAutoCastPick[];
  /** 每一步的说明：谁、认成哪一条、哪条因为歧义被跳过。 */
  notes: string[];
  /**
   * 这一单**新建的**档案（桥接 2.24.0）：动漫表里查不到的人，DSH 按正文起草一块外貌、
   * 写进它自己的 `identities/<id>.md`，再回给这里。
   *
   * 客户端要做两件事：① 把 `label → charId` 落进档案映射（下一单直接机械命中，不再起草）；
   * ② 在卡片上说一句「已自动建档 X」—— 那块是模型起草的，人得知道去哪改（DSH 配置台「角色」页）。
   * 老插件没有这个字段 → undefined。
   */
  created?: DshCreatedIdentity[];
}

/** 一条自动建档结果（`result.autoCast.created[]`，桥接 2.24.0）。 */
export interface DshCreatedIdentity {
  /** 正文里的名字（= picks 里那一项的 label）。 */
  label: string;
  /** DSH 侧档案 id（`34-漩涡鸣人`），下一单当 `characters` 的引用发回去。 */
  charId: string;
  /** 档案显示名。 */
  name: string;
  /** 档案文件路径（DSH 那台机器上的，只用来排障）。 */
  file: string;
  /** 起草出来的形象块长度（字符）。 */
  blockChars: number;
}

/** 一条结构化的认人结果（`result.autoCast.picks[]`）。 */
export interface DshAutoCastPick {
  /** 正文里的名字（写手看到的那个，可能是中文）。 */
  label: string;
  /** 查表用的英文名（`hu tao (genshin impact)`）或档案 id（`26-小静`）。 */
  ref: string;
  kind: 'archive' | 'catalog';
  /** 这一条是机械层认到的，还是模型提议后核对通过的。 */
  source: string;
  /**
   * 这一条自动建档时该绑的配置集（桥接 2.16.0）。
   *
   * 档案 = 档案自己的线（通用档是空串，哪条线都能用）；动漫角色 = 本单生效的线。
   * 客户端照抄，别自己猜：绑错线在下一单会被 DSH 的 lineGate 静默跳过。
   * 老插件（2.15.0）没有这个字段 → 空串（动漫角色退回本单的 result.line）。
   */
  line: string;
  /** 这一条是不是本单刚自动建档出来的（桥接 2.24.0）。 */
  created?: boolean;
}

/** `POST /cast/detect` 的结果（协议 §4.6）：只认人，不出图、不写串。 */
export interface DshCastDetectResult {
  /** 这次按哪条线认的（配置集 id）。 */
  line: string;
  /** `off` / `mechanical` / `smart`。 */
  mode: string;
  /** `none` / `mechanical` / `smart`。 */
  source: string;
  characters: string[];
  /** 结构化版本（2.15.0），与 `autoCast.picks` 同形。 */
  picks: DshAutoCastPick[];
  notes: string[];
  /** 这条线有没有动漫表：false = 只可能认档案（面板据此换提示文案）。 */
  catalog: boolean;
  /** 这一趟新建的档案（桥接 2.24.0；只有请求里带 create: true 才可能非空）。 */
  created?: DshCreatedIdentity[];
}

/** 轮询进度(卡片用它换阶段文案;不关心就整个不传)。 */
export interface DshProgress {
  /** 阶段变化时调一次:queue / queued / writing / rendering / done / failed。 */
  onStage?: (stage: string, label: string) => void;
  /** 每次轮询都调一次(用于显示「已等 12s」与写手会话 id)。 */
  onProgress?: (info: {
    status: DshJobStatus;
    stage: string;
    detail: string;
    /** 请求历史记录 id:有它就能去 DSH 配置台的「请求历史」页翻这次的完整上下文。 */
    requestId: string;
    elapsedMs: number;
  }) => void;
}

/** 一个要拼进画面的角色：名字 + 外貌串。 */
export interface DshRole {
  /** 角色名。只用于回执与日志（DSH 不拿它查档案）。 */
  name: string;
  /**
   * 外貌串，原样拼进正向。
   *
   * **两种写法都合法**：一句连贯英文描述（角色库的「自然语言外貌」），或者一串
   * danbooru 短 tag。DSH 不做判别、不做转换——它该按散文读还是按 tag 读，由配置集决定，
   * 插件只管把这段原样拼进去。角色库那边 nl 优先、没填才回落到 tag（state/charTags 的 charBlockOf）。
   */
  charBlock: string;
}

export interface DshGenerateValues {
  /** 画面占位散文。`regenerate: true`（重绘）时可缺省 —— 上一版就在会话历史里。 */
  scene?: string;
  /**
   * 固定提示词（DSH 渠道的“固定正面”）：DSH 会把它拼在成品串最前面
   * （风格档之前）。空串/缺省 = 不发，老 DSH 插件会忽略这个未知字段。
   */
  fixedPrompt?: string;
  /**
   * 剧情上下文（协议 §3.1，桥接 2.23.0）：从**上一条占位**到这一条之间的正文，≤500 字。
   *
   * 【为什么占位之外还要给剧情】三行委托单只交代这一帧长什么样，「人为什么在这儿、刚才发生了什么」
   * 全靠写手猜 —— 猜错的表现不是报错，而是图和正文对不上。这段只作理解用：
   * DSH 侧把它放在写手的 `## 剧情` 段，明确「不要写进画面串」，也不参与自动认角色、
   * 第一人称判据与最终拼装（见 docs/DSH-BRIDGE-PROTOCOL.md §3.1）。
   *
   * 取窗口的规则在 `autoTag/dshStory.ts`（`collectDshStory`）：上界是上一条占位，超过 500 字砍头留尾。
   */
  story?: string;
  /**
   * 名字 → DSH 档案（或动漫表角色名）的映射清单，每项写 `名字：引用`。
   *
   * 【为什么是拼好的字符串，而不是 `{ name, ref }`】
   * 协议 §3.1 的 `characters` 本来就是「字符串数组，冒号前是显示名、冒号后是去档案里查的
   * 引用」—— 阅读器发的是同一个形状。柏宝绘跟着用同一种表示，DSH 侧就只有一套解析
   * （`parseCharacterRef`），不必为第二个调用方多写一条分支。
   *
   * 【与 roles 的关系】两条通道**语义不同、可以同时给**：
   *   characters → 名字，DSH 去自己的 identities/ 查形象块、挂 LoRA、过 line 门禁；
   *   roles      → 块，调用方自带（柏宝绘角色库），DSH 拿来直接用。
   * 给了 characters 的那些人**不要**再进 roles：同一个人两套长相会在串里打架。
   */
  characters?: string[];
  /**
   * 角色块（旁路通道）：调用方自带的 { name, charBlock }，按出场顺序，第一位站主角位。
   *
   * 与 characters 是两条并行通道（见上）。只给 roles 时 DSH 整条走旁路——不读 identities、
   * 不查 LoRA、不过 line 门禁。柏宝绘在「这单没有任何档案映射命中」时走这条。
   */
  roles?: DshRole[];
  /**
   * 自动认角色（协议 §3.1，桥接 2.14.0）：这一单没点名角色时，让 DSH 自己从 `scene` 里认人。
   *
   * 与 `characters` 的分工：`characters` 是「用户说这是谁」，`autoCast` 是「DSH 自己看正文认」——
   * 两者同时给时**点名优先**（DSH 侧 `autoCastPlan()` 直接把自动认关掉），不会出现两套答案。
   * 不传 = 按 DSH 侧 `bridge.autoCast` 的配置（默认 smart）。
   */
  autoCast?: boolean;
  /**
   * 修改意见（桥接 2.26.0）：用户看过上一张图之后提的「这次要改什么」。
   *
   * 与 `story` 相反 —— story 是前因（只读、不许写进画面），revision 是**命令**（写手必须照做）。
   * DSH 把它放进写手 user 侧的 `## 修改要求`，并附三条纪律（只改点到的、不抄否定词、照旧回写状态）。
   * 空串不发：老插件忽略未知字段，新插件则会把空串当成「有这一项但没内容」。
   */
  revision?: string;
  /**
   * 同一帧再出一张（桥接 3.0.0 / 协议 3.2.0 的 `regenerate`）：重绘时发 `true`。
   *
   * 会话里留着上一版那一帧，所以**不再重发 scene** —— 只带这一个布尔 +（可选）revision：
   * 有 revision → 【改稿要求】（以会话里上一版为底，只改点到的地方）；
   * 没有 revision → 【原样重出】（上一版逐字再交一次，换 seed 由 DSH 侧负责）。
   * 不传 = 正常画一帧新的（首发）。与阅读器的重绘口径一致（2026-12-17）。
   */
  regenerate?: boolean;
  size: Orientation;
  /** 追加负向串;DSH 侧与配置集 negativeHint 合并,不替换。 */
  negative?: string;
  /** 0 = 让 DSH 随机。 */
  seed: number;
  /** 纯诊断用坐标 { chatId, messageId, slot };DSH 只写进 runs.jsonl,不进提示词。 */
  source?: Record<string, unknown>;
}

/** 协议 §4 的错误码。 */
export type DshErrorCode =
  | 'BAD_REQUEST'
  | 'UNAUTHORIZED'
  | 'LLM_UNAVAILABLE'
  | 'LLM_EMPTY'
  | 'LINT_BLOCKED'
  | 'COMFY_UNAVAILABLE'
  | 'NO_IMAGE'
  | 'TOO_BUSY'
  | 'NO_SUCH_JOB'
  // 档案编辑（2.28.1）：按 charId 改一份不存在的档案时，服务端回 NOT_FOUND ——
  // 它是「这份档案没了」（可恢复：刷新清单重选），不是 INTERNAL。
  | 'NOT_FOUND'
  | 'INTERNAL';

/**
 * 带 code 的错误。
 *
 * 刻意**不派生 Error 子类**:与 public/api.ts 的 publicError 同一条理由——
 * 子类的 instanceof 跨 bundle 必然失效,真正有用的是挂在实例上的 code。
 * 调用方(卡片 / 公开接口)按 code 决定文案与是否值得重试,不靠类型。
 */
function dshError(code: DshErrorCode, message: string): Error {
  const error = new Error(message);
  (error as Error & { code?: DshErrorCode }).code = code;
  return error;
}

/** 超时按协议 §5 归类为 COMFY_UNAVAILABLE(它的处置就是「等会儿再来 / 回落本地」)。 */
const TIMEOUT_CODE: DshErrorCode = 'COMFY_UNAVAILABLE';

const DEFAULT_ERRORS: Record<string, string> = {
  BAD_REQUEST: 'DSH 拒绝了这个请求(缺少画面描述或字段非法)',
  UNAUTHORIZED: 'DSH 令牌不对,请检查柏宝绘「渠道 → DSH 写手」里的令牌',
  LLM_UNAVAILABLE: 'DSH 拿不到写串用的模型,或写串超时',
  LLM_EMPTY: 'DSH 的模型返回了空串',
  LINT_BLOCKED: 'DSH 自查未通过,拒绝出图(不回落)',
  COMFY_UNAVAILABLE: 'DSH 连不上 ComfyUI,或出图超时',
  NO_IMAGE: 'DSH 提交成功但一张图都没取回',
  TOO_BUSY: 'DSH 桥接排队已满，请稍后再试',
  NO_SUCH_JOB: 'DSH 找不到这个任务（可能已过保留期，或 DSH 重启了）',
  NOT_FOUND: 'DSH 找不到这份档案（可能已被删或改了名）：刷新档案清单再试',
  INTERNAL: 'DSH 内部异常',
};

function endpoint(base: string, path: string): string {
  return `${base.trim().replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
}

function headers(conn: DshBridgeConn): Record<string, string> {
  const out: Record<string, string> = { 'content-type': 'application/json' };
  // 空令牌不发头:DSH 侧未启用令牌时带了反而是噪声,且会让日志里多一条空值
  if (conn.token.trim()) out['x-bbi-token'] = conn.token.trim();
  return out;
}

/** 登录尝试的冷却:同一条连接 30s 内只换一次 Cookie,免得 401 时每次轮询都打一次握手。 */
const loginAttempts = new Map<string, number>();
const LOGIN_COOLDOWN_MS = 30_000;

/**
 * 所有桥接请求的唯一出口。做两件 fetch 本身不做的事:
 *
 * 1. **带凭据**:配了 Web 登录令牌(`webToken`)的连接一律 `credentials:'include'`,
 *    由浏览器自动补 DSH 的登录 Cookie —— 那个 Cookie 是 HttpOnly 的,JS 读不到,
 *    也写不进 `Cookie` 头(forbidden header),只能让浏览器代发。
 *    没配令牌时保持默认(same-origin):没有整站鉴权的 DSH 平白加凭据,只会让那些
 *    没回 `access-control-allow-credentials` 的老插件被浏览器判成 CORS 失败。
 *
 * 2. **401 自愈**:Cookie 过期(30 天)或 DSH 重启换了启动令牌之后,第一次请求会 401;
 *    此时拿手里的令牌换一次 Cookie 再重试一次 —— 用户不必知道「Cookie 过期」这回事。
 *    重试仍 401 就把响应原样交回,由 failureFrom 拼出「怎么改」的话(见 dshUnauthorizedHint)。
 */
async function dshFetch(
  conn: DshBridgeConn,
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
): Promise<Response> {
  const webToken = (conn.webToken ?? '').trim();
  const send = (): Promise<Response> =>
    fetch(url, {
      ...init,
      // 取消/超时要真的断到 fetch 上:少了这一句,上面 linkSignals 的超时只会让调用方提前报错,
      // 底层请求还会一直挂着(测试里的「POST 挂住不返回」与用户点的取消都靠它)。
      ...(signal ? { signal } : {}),
      ...(webToken ? { credentials: 'include' as RequestCredentials } : {}),
    });
  const first = await send();
  if (first.status !== 401 || !webToken) return first;
  const key = `${dshOrigin(conn.url)}|${webToken}`;
  if (Date.now() - (loginAttempts.get(key) ?? 0) < LOGIN_COOLDOWN_MS) return first;
  loginAttempts.set(key, Date.now());
  try {
    await loginDshWeb(conn.url, webToken, signal);
  } catch (error) {
    // 取消要原样抛(调用方靠 name 分辨「用户点了取消」);握手失败本身不在这里报 ——
    // 重试那一次请求的 401 才是准确答案(no-cors 的响应是 opaque,读不到成败)。
    if ((error as { name?: string } | null)?.name === 'AbortError') throw error;
  }
  return send();
}

/**
 * 强制用当前令牌重新换一次 Cookie（面板的「重新登录」）。
 *
 * 为什么是「覆盖」而不是「删除」：那个 Cookie 是 HttpOnly，页面 JS **删不掉**它 ——
 * `document.cookie` 看不见它，写同名只会多出一个非 HttpOnly 的同名 cookie（更糟：服务端会读到两个值）。
 * 能做的只有再走一次 `GET /?token=`：DSH 用同一个名字、同一个 path 重新签发，旧的自然被顶掉。
 *
 * 顺带清掉 30s 冷却 —— 否则用户点了按钮会被冷却静默挡回，看起来像「按钮没反应」。
 *
 * @returns 真的发出了握手请求就是 true；没配令牌就是 false。成没成由调用方随后的探活回答。
 */
export async function reloginDshWeb(conn: DshBridgeConn, signal?: AbortSignal): Promise<boolean> {
  const webToken = (conn.webToken ?? '').trim();
  if (!webToken) return false;
  loginAttempts.delete(`${dshOrigin(conn.url)}|${webToken}`);
  return loginDshWeb(conn.url, webToken, signal);
}

/** 是不是我们自己抛的协议错误（带 code）。用来把「fetch 在网络层就失败」与「业务失败」分开。 */
function isDshError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code in DEFAULT_ERRORS;
}

/**
 * 浏览器**连响应都没拿到**（fetch 自己 reject）。
 *
 * 这不是超时：跨源被 DSH 的同源围栏拒掉、DSH 没在跑、地址写错都长成同一个 `TypeError`。
 * 以前这里一律报「连接 DSH 超时（15s）」，于是用户去等、去重试、去重填令牌 —— 而问题其实
 * 三秒就能看出来（实测：酒馆 :8000 打桥接 :3080，浏览器直接 Failed to fetch）。
 */
function networkFailure(conn: DshBridgeConn, error: unknown, url: string): Error {
  return dshError(
    TIMEOUT_CODE,
    dshNetworkHint({
      url: conn.url,
      webToken: conn.webToken ?? '',
      bridgeToken: conn.token,
      pageOrigin: typeof location === 'undefined' ? '' : location.origin,
      pageHost: typeof location === 'undefined' ? '' : location.hostname,
      transportError: error instanceof Error ? error.message : String(error ?? ''),
    }) + `（${url}）`,
  );
}

/**
 * 合并「外部取消」与「本次超时」。
 *
 * 为什么用 AbortSignal.timeout(而不是自己 setTimeout + abort):超时后必须让 fetch 真的
 * 断开,自己实现的版本容易漏掉 clearTimeout,或把「超时」与「用户取消」混成同一个错误。
 * 两者仍要**分得清**——取消不该被报成 COMFY_UNAVAILABLE(那会让卡片显示「ComfyUI 连不上」,
 * 而用户明明刚点了取消)。故用一个内部 controller,并记下它是被谁中止的。
 */
function linkSignals(
  timeoutMs: number,
  external?: AbortSignal,
): { signal: AbortSignal; peek: () => 'timeout' | 'abort' | null; reason: () => 'timeout' | 'abort' | null } {
  const controller = new AbortController();
  let reason: 'timeout' | 'abort' | null = null;
  const timeout = Math.max(1000, Math.floor(timeoutMs) || 180000);
  const timer = setTimeout(() => {
    reason = 'timeout';
    controller.abort();
  }, timeout);
  const onAbort = () => {
    reason = 'abort';
    controller.abort();
  };
  if (external) {
    if (external.aborted) onAbort();
    else external.addEventListener('abort', onAbort, { once: true });
  }
  return {
    signal: controller.signal,
    /**
     * 只读当前原因，**不动计时器**。
     *
     * 原来的 reason() 顺手 clearTimeout —— 放在轮询循环里每圈调一次，等于第一圈就把
     * 超时计时器清掉，整个请求再也超不了时。查询与释放必须是两件事。
     */
    peek: () => reason,
    /** 清理计时器与监听（结束时要调，但仍把原因读回来给调用方分类）。 */
    reason: () => {
      clearTimeout(timer);
      external?.removeEventListener('abort', onAbort);
      return reason;
    },
  };
}

/**
 * 把一次失败响应折成带 code 的 Error。body 不是 JSON 时按 HTTP 状态兜底。
 *
 * `conn` 只给 401 用:DSH Web 那层拦下来时回的是 text/plain(读不出 code / error),
 * 这种情况下唯一有用的是「令牌怎么换 Cookie、为什么换不到」那段话。
 */
function failureFrom(status: number, body: unknown, conn?: DshBridgeConn): Error {
  const raw = (body ?? {}) as { code?: unknown; error?: unknown };
  const code =
    typeof raw.code === 'string' && raw.code in DEFAULT_ERRORS
      ? (raw.code as DshErrorCode)
      : status === 401 || status === 403
        ? 'UNAUTHORIZED'
        : 'INTERNAL';
  const detail = typeof raw.error === 'string' ? raw.error.trim() : '';
  const pageOrigin = typeof location === 'undefined' ? '' : location.origin;
  const pageHost = typeof location === 'undefined' ? '' : location.hostname;
  const fallback =
    // 403 是「同源围栏」拒的（有登录态也不让进），401 是「没有登录态」—— 两句话必须分开，
    // 否则用户会一直去重填令牌（实测踩过：403 被报成「令牌不对」）。
    status === 403 && conn
      ? dshForbiddenHint({ url: conn.url, webToken: conn.webToken ?? '', bridgeToken: conn.token, pageOrigin, pageHost })
      : code === 'UNAUTHORIZED' && status === 401 && conn
        ? dshUnauthorizedHint({ url: conn.url, webToken: conn.webToken ?? '', bridgeToken: conn.token, pageOrigin, pageHost })
        : `${DEFAULT_ERRORS[code]} (HTTP ${status})`;
  // 服务端给了人话就用它(它比本地的通用文案清楚得多),否则用本地兜底文案
  return dshError(code, detail || fallback);
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/** 探活 + 拉能力自述。面板的「测试连接」与配置集下拉共用。 */
export async function probeDshBridge(conn: DshBridgeConn, signal?: AbortSignal): Promise<DshHealth> {
  if (!conn.url.trim()) throw dshError('BAD_REQUEST', '请先填写 DSH 桥接地址');
  // 探活不需要等一次出图那么久:连不上就是连不上,180s 的等待只会让面板像卡死
  const probeTimeout = Math.min(conn.timeoutMs || 180000, 15000);
  const linked = linkSignals(probeTimeout, signal);
  let response: Response;
  try {
    response = await dshFetch(conn, endpoint(conn.url, 'health'), { method: 'GET', headers: headers(conn) }, linked.signal);
  } catch (error) {
    const why = linked.reason();
    if (why === 'abort') throw error;
    // 计时器没响 = fetch 自己在网络层失败了（跨源被拒 / DSH 没在跑），那不是超时。
    if (why === null) throw networkFailure(conn, error, endpoint(conn.url, 'health'));
    throw dshError(TIMEOUT_CODE, `连接 DSH 超时(${Math.round(probeTimeout / 1000)}s):${conn.url.trim()}`);
  }
  linked.reason();
  const body = (await readJson(response)) as Record<string, unknown> | null;
  if (!response.ok || !body || body.ok === false) throw failureFrom(response.status, body, conn);
  const llm = (body.llm ?? {}) as { available?: unknown };
  const configSets = Array.isArray(body.configSets)
    ? body.configSets.filter((x): x is string => typeof x === 'string')
    : [];
  return {
    ok: true,
    version: typeof body.version === 'string' ? body.version : '',
    // llm.available=false 仍是 200(协议 §2):通道通、只是写不了串
    protocol: typeof body.protocol === 'number' ? body.protocol : 1,
    llmAvailable: llm.available === true,
    configSets,
    defaultConfigSet: typeof body.defaultConfigSet === 'string' ? body.defaultConfigSet : '',
    // 查动漫表的线（有 catalogFile 的）。老插件没有这个字段 → 空数组 = 「哪条线都不查表」，
    // 面板据此把「动漫角色」那半边置灰，而不是让人选完才发现发不出去。
    catalogLines: Array.isArray(body.catalogLines)
      ? body.catalogLines.filter((x): x is string => typeof x === 'string')
      : [],
    // 自动认角色的默认档位（2.14.0）。老插件没有这个字段 → 空串，面板据此提示「升级才有」。
    autoCast: typeof body.autoCast === 'string' ? body.autoCast : '',
    promptMaxChars:
      typeof body.promptMaxChars === 'number' && Number.isFinite(body.promptMaxChars)
        ? body.promptMaxChars
        : 4000,
  };
}

/**
 * 选择器类请求（`/identities`、`/catalog`）的公共 GET：短超时 + 统一翻错。
 *
 * 与出图分开的理由：这两条是**人在面板上等**的请求，用 180s 的出图超时等于卡死面板；
 * 而它们的失败处置也和出图不同（重试就是再点一次按钮），故超时归 COMFY_UNAVAILABLE
 * 那条「等会儿再来」的话术，不新开错误码。
 */
async function getSelectorJson(
  conn: DshBridgeConn,
  path: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  if (!conn.url.trim()) throw dshError('BAD_REQUEST', '请先填写 DSH 桥接地址');
  const timeout = Math.min(conn.timeoutMs || 180000, 15000);
  const linked = linkSignals(timeout, signal);
  let response: Response;
  try {
    response = await dshFetch(conn, endpoint(conn.url, path), { method: 'GET', headers: headers(conn) }, linked.signal);
  } catch (error) {
    const why = linked.reason();
    if (why === 'abort') throw error;
    if (why === null) throw networkFailure(conn, error, endpoint(conn.url, path));
    throw dshError(TIMEOUT_CODE, `请求 DSH 超时（${Math.round(timeout / 1000)}s）：${conn.url.trim()}`);
  }
  linked.reason();
  // 404 在桥接里只有一个含义：对面那版插件没这条路由（路由表是写死的）。
  if (response.status === 404) {
    throw dshError(
      'BAD_REQUEST',
      'DSH 侧没有这条路由（/identities、/catalog 要 dsh-story-image 2.7.0+）：'
      + '先把插件升级到新版，再回来点刷新',
    );
  }
  const body = (await readJson(response)) as Record<string, unknown> | null;
  if (!response.ok || !body || body.ok === false) throw failureFrom(response.status, body, conn);
  return body;
}

/**
 * 拉 DSH 侧的角色档案清单（`GET /identities`，桥接 2.7.0）。
 *
 * 为什么柏宝绘要自己拉：**档案在 DSH 那台机器的磁盘上**，浏览器读不到；而「把占位里的人
 * 映射到哪份档案」这件事只能由看得见档案名的这一侧来问。只读，不改 DSH 任何东西。
 */
export async function listDshIdentities(
  conn: DshBridgeConn,
  signal?: AbortSignal,
): Promise<DshIdentitySummary[]> {
  const body = await getSelectorJson(conn, 'identities', signal);
  const list = Array.isArray(body.identities) ? body.identities : [];
  return list
    .map((raw): DshIdentitySummary | null => {
      const item = (raw ?? {}) as Record<string, unknown>;
      const charId = typeof item.charId === 'string' ? item.charId.trim() : '';
      if (!charId) return null;
      return {
        charId,
        name: typeof item.name === 'string' ? item.name : charId,
        line: typeof item.line === 'string' ? item.line : '',
        aliases: Array.isArray(item.aliases)
          ? item.aliases.filter((x): x is string => typeof x === 'string' && !!x)
          : [],
        blockChars: typeof item.blockChars === 'number' ? item.blockChars : 0,
      };
    })
    .filter((x): x is DshIdentitySummary => x !== null);
}

/**
 * 一份档案的**全文**(`GET /identity`,桥接 2.28.1)。
 *
 * 面板的「编辑档案」用它填表单:`GET /identities` 只回摘要(故意不带 char_block ——
 * 十几份加起来几十 KB,选择器一个字都用不上),而改名字 / 加别名 / 改块必须有原文,
 * 否则保存时只能把形象块清空 —— 那等于把这份长相弄丢。
 */
export interface DshIdentityFull {
  charId: string;
  name: string;
  aliases: string[];
  /** 档案绑的线;空串 = 通用。 */
  line: string;
  /** 自动建档的标记;**保存一次就清掉**(服务端 overwrite 会写 auto: false)。 */
  auto: boolean;
  /** `verbatim` = 块逐字进画面串(动漫线)。 */
  inject: string;
  source: string;
  block: string;
  blockChars: number;
}

/**
 * 面板侧的短请求(人在面板上等,不能用出图那 180s 超时):
 * 超时归 COMFY_UNAVAILABLE 那套「等会儿再来」的话术,失败统一翻成协议错误码。
 */
async function shortRequest(
  conn: DshBridgeConn,
  path: string,
  init: { method: 'GET' | 'POST'; body?: unknown },
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  if (!conn.url.trim()) throw dshError('BAD_REQUEST', '请先填写 DSH 桥接地址');
  const timeout = Math.min(conn.timeoutMs || 180000, 15000);
  const linked = linkSignals(timeout, signal);
  let result: { status: number; json?: Record<string, unknown> };
  try {
    result = init.method === 'GET'
      ? await getJson(endpoint(conn.url, path), linked.signal, conn)
      : await postJson(endpoint(conn.url, path), init.body ?? {}, linked.signal, conn);
  } catch (error) {
    const why = linked.reason();
    if (why === 'abort') throw error;
    if (why === null) throw networkFailure(conn, error, endpoint(conn.url, path));
    throw dshError(TIMEOUT_CODE, `请求 DSH 超时(${Math.round(timeout / 1000)}s):${conn.url.trim()}`);
  }
  linked.reason();
  const body = result.json;
  // 404 在这里的含义是「没有这份档案」(路由本身是有的),原样翻错,别套用「插件太旧」那句话。
  if (result.status >= 400 || !body || body.ok === false) throw failureFrom(result.status, body, conn);
  return body;
}

/** 读一份档案的全文(`GET /identity`)。 */
export async function getDshIdentity(
  conn: DshBridgeConn,
  charId: string,
  signal?: AbortSignal,
): Promise<DshIdentityFull> {
  const id = String(charId ?? '').trim();
  if (!id) throw dshError('BAD_REQUEST', '没有指定档案 id');
  const body = await shortRequest(conn, `identity?id=${encodeURIComponent(id)}`, { method: 'GET' }, signal);
  const block = typeof body.block === 'string' ? body.block : '';
  return {
    charId: typeof body.charId === 'string' && body.charId ? body.charId : id,
    name: typeof body.name === 'string' ? body.name : id,
    aliases: Array.isArray(body.aliases)
      ? body.aliases.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : [],
    line: typeof body.line === 'string' ? body.line : '',
    auto: body.auto === true,
    inject: typeof body.inject === 'string' ? body.inject : '',
    source: typeof body.source === 'string' ? body.source : '',
    block,
    blockChars: typeof body.blockChars === 'number' && Number.isFinite(body.blockChars) ? body.blockChars : block.length,
  };
}

/** 一次档案编辑要改什么:只传要改的字段(不传 = 不动)。 */
export interface DshIdentityPatch {
  charId: string;
  /** 显示名:可以改成英文名。不传 = 不改。 */
  name?: string;
  /** 别名**整体替换**(空数组 = 清空别名)。不传 = 不改。 */
  aliases?: string[];
  /** 形象块。不传 = 不改(只改名字时不必把块搬一遍)。 */
  charBlock?: string;
  /** 绑哪条配置集;**传空串 = 改成通用档**(哪条线都能用)。不传 = 不改。 */
  line?: string;
}

/** 保存一次档案编辑(`POST /identity` + `charId` + `overwrite`)。 */
export async function saveDshIdentity(
  conn: DshBridgeConn,
  patch: DshIdentityPatch,
  signal?: AbortSignal,
): Promise<{ action: string; charId: string; name: string; aliases: string[] }> {
  const id = String(patch?.charId ?? '').trim();
  if (!id) throw dshError('BAD_REQUEST', '没有指定档案 id');
  const payload: Record<string, unknown> = { charId: id, overwrite: true };
  if (patch.name !== undefined) payload.name = patch.name.trim();
  if (patch.aliases !== undefined) payload.aliases = patch.aliases;
  if (patch.charBlock !== undefined) payload.charBlock = patch.charBlock;
  // 空串也是值:服务端靠「这个键在不在」区分「不动」与「改成通用」(2.28.3)。
  if (patch.line !== undefined) payload.line = patch.line;
  const body = await shortRequest(conn, 'identity', { method: 'POST', body: payload }, signal);
  return {
    action: typeof body.action === 'string' ? body.action : '',
    charId: typeof body.charId === 'string' && body.charId ? body.charId : id,
    name: typeof body.name === 'string' ? body.name : (patch.name ?? id),
    aliases: Array.isArray(body.aliases)
      ? body.aliases.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : (patch.aliases ?? []),
  };
}

/**
 * 搜动漫表（`GET /catalog`，桥接 2.9.0）。
 *
 * 动漫线的角色映射**映射的不是档案，而是表里的角色名**（`hu tao (genshin impact)`），
 * 所以选择器得能按关键词把表里的名字翻出来。表可能有几万条，故必须带 `q`（服务端按关键词过滤）。
 *
 * `line` 不传则用 DSH 的默认集；那条线没配 `catalogFile` 时服务端回 400 并在消息里说清
 * 「这条线只能选档案」—— 原样透给用户（比本地再猜一遍准确）。
 */
export async function searchDshCatalog(
  conn: DshBridgeConn,
  query: { line?: string; q: string; limit?: number },
  signal?: AbortSignal,
): Promise<DshCatalogResult> {
  const params = new URLSearchParams();
  if (query.line?.trim()) params.set('line', query.line.trim());
  if (query.q.trim()) params.set('q', query.q.trim());
  params.set('limit', String(Math.min(50, Math.max(1, Math.floor(query.limit ?? 20)))));
  const body = await getSelectorJson(conn, `catalog?${params.toString()}`, signal);
  const entries = Array.isArray(body.entries) ? body.entries : [];
  return {
    line: typeof body.line === 'string' ? body.line : '',
    total: typeof body.total === 'number' ? body.total : entries.length,
    entries: entries
      .map((raw): DshCatalogEntry | null => {
        const item = (raw ?? {}) as Record<string, unknown>;
        const name = typeof item.name === 'string' ? item.name.trim() : '';
        if (!name) return null;
        return {
          name,
          copyright: typeof item.copyright === 'string' ? item.copyright : '',
          kind: typeof item.kind === 'string' ? item.kind : '',
        };
      })
      .filter((x): x is DshCatalogEntry => x !== null),
  };
}

/**
 * 试跑「自动认角色」（`POST /cast/detect`，桥接 2.14.0）：给一段正文，回 DSH 会认成谁。
 *
 * 为什么值得单独一条调用：平时认人藏在 `/generate` 里，要等一整张图（40～90s）才知道它认成了谁，
 * 认错了才发现已经浪费了一张。面板里点一下就能看清「机械层认到谁、模型层又补了谁」，
 * 要改映射、要关开关当场就能定。
 *
 * 它**不出图**，但动漫线上会走一趟 DSH 的识别模型（几秒），所以超时给 30s 而不是选择器的 15s。
 */
export async function detectDshCast(
  conn: DshBridgeConn,
  values: { scene: string; configSet?: string; autoCast?: boolean; create?: boolean },
  signal?: AbortSignal,
): Promise<DshCastDetectResult> {
  const scene = (values.scene ?? '').trim();
  if (!scene) throw dshError('BAD_REQUEST', '先给一段正文 —— 就是出图时交给 DSH 的那段画面描述');
  const body = await postShortJson(conn, 'cast/detect', {
    scene,
    ...values.configSet?.trim() ? { configSet: values.configSet.trim() } : {},
    ...values.autoCast === undefined ? {} : { autoCast: values.autoCast },
    // 查表 miss 时顺带建档（2.24.0）：面板「试跑」默认不带，避免点一下看一眼就往磁盘写文件。
    ...values.create === true ? { create: true } : {},
  }, signal);
  return {
    line: typeof body.line === 'string' ? body.line : '',
    mode: typeof body.mode === 'string' ? body.mode : '',
    source: typeof body.source === 'string' ? body.source : 'none',
    characters: Array.isArray(body.characters)
      ? body.characters.filter((x): x is string => typeof x === 'string' && !!x.trim())
      : [],
    picks: autoCastPicksOf(body.picks),
    notes: Array.isArray(body.notes)
      ? body.notes.filter((x): x is string => typeof x === 'string' && !!x.trim())
      : [],
    catalog: body.catalog === true,
    // 试跑也带了「创建档案」开关（桥接 2.24.0）；没开 / 老插件时这里是空数组。
    ...createdIdentitiesOf(body.created).length > 0 ? { created: createdIdentitiesOf(body.created) } : {},
  };
}

/**
 * 「人在面板上等」的 POST（`/cast/detect`）：短超时 + 与选择器同一套翻错口径。
 * 与 `getSelectorJson` 的区别只有方法与超时上限（那边 15s 足够，这边要等一趟模型）。
 */
async function postShortJson(
  conn: DshBridgeConn,
  path: string,
  payload: unknown,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  if (!conn.url.trim()) throw dshError('BAD_REQUEST', '请先填写 DSH 桥接地址');
  const timeout = Math.min(conn.timeoutMs || 180000, 30000);
  const linked = linkSignals(timeout, signal);
  let response: Response;
  try {
    response = await dshFetch(
      conn,
      endpoint(conn.url, path),
      { method: 'POST', headers: headers(conn), body: JSON.stringify(payload) },
      linked.signal,
    );
  } catch (error) {
    const why = linked.reason();
    if (why === 'abort') throw error;
    if (why === null) throw networkFailure(conn, error, endpoint(conn.url, path));
    throw dshError(TIMEOUT_CODE, `请求 DSH 超时（${Math.round(timeout / 1000)}s）：${conn.url.trim()}`);
  }
  linked.reason();
  // 404 只可能是「对面那版插件没这条路由」（路由表是写死的）。
  if (response.status === 404) {
    throw dshError(
      'BAD_REQUEST',
      'DSH 侧没有这条路由（/cast/detect 要 dsh-story-image 2.14.0+）：先把插件升级到新版，再回来试',
    );
  }
  const body = (await readJson(response)) as Record<string, unknown> | null;
  if (!response.ok || !body || body.ok === false) throw failureFrom(response.status, body, conn);
  return body;
}

/**
 * 出图（协议 v2：**入队 + 轮询**）。返回的 ComfyImageResult.url 是 dataURL —— 落盘链路直接认它。
 *
 * 为什么不是一次长连接：柏宝绘常装在另一台机器上，中间可能夹一层反向代理/中继，
 * 而这类中继的 upstream 超时多是硬编码的几十秒，一次出图 45～60 秒必被掐断。
 * 改成「POST 拿 jobId → GET 轮询」后，每一跳都是短请求，中继超时不再是问题。
 *
 * 不在这里做重试：失败码已经分好类（LINT_BLOCKED 重试也没用，LLM_UNAVAILABLE 该等模型），
 * 重试决策留给调用方；何况一次请求可能已经出过一张图，无脑重发等于让用户多等一倍。
 */
export async function generateDshImage(
  conn: DshBridgeConn,
  values: DshGenerateValues,
  signal?: AbortSignal,
  progress: DshProgress = {},
): Promise<DshImageResult> {
  if (!conn.url.trim()) throw dshError('BAD_REQUEST', '请先填写 DSH 桥接地址');
  const regenerate = values.regenerate === true;
  const scene = (values.scene ?? '').trim();
  // 重绘（regenerate）只带改稿要求：上一版在会话历史里，正文与剧情都不再重发。
  if (!scene && !regenerate) throw dshError('BAD_REQUEST', '画面描述不能为空');

  const payload: Record<string, unknown> = {
    size: values.size ?? 'portrait',
    seed: Number.isFinite(values.seed) && values.seed > 0 ? Math.floor(values.seed) : 0,
  };
  if (regenerate) payload.regenerate = true;
  // 重绘时即使调用方带了 scene 也不发 —— 会话消息只该有【改稿要求】/【原样重出】
  if (!regenerate) payload.scene = scene;
  // 可选字段一律「有才发」：发空串会让 DSH 侧把「没填」当成「显式要求空」，
  // 例如 configSet 空串本应表示「用默认集」，发过去可能被当成一个不存在的集 id。
  // characters 与 roles 是两条并行通道（名字查档案 / 自带块），可以同时发：
  // DSH 会把映射过的人按档案解析、其余人用块，见协议 §3.1。
  if (values.characters?.length) payload.characters = values.characters.filter(text => text.trim());
  if (values.roles?.length) payload.roles = values.roles;
  // 自动认角色（2.14.0）：布尔三态才发 —— `false`（这一单别认）与「没填」（按 DSH 配置走）是两件事。
  // 老插件忽略未知字段，所以对新旧两边都安全。
  if (values.autoCast !== undefined) payload.autoCast = values.autoCast;
  if (conn.configSet?.trim()) payload.configSet = conn.configSet.trim();
  if (values.negative?.trim()) payload.negative = values.negative.trim();
  // 固定提示词：空串不发（老插件忽略未知字段；发空串等于声明“有这一项但没内容”）。
  if (values.fixedPrompt?.trim()) payload.fixedPrompt = values.fixedPrompt.trim();
  // 剧情上下文（2.23.0）：空串不发 —— 老插件会忽略这个未知字段，新插件会把它排进写手的 `## 剧情`；
  // 发空串则等于声明「这一单有剧情字段但内容是空的」，白让写手多读一个小标题。
  // 剧情上下文只在首发发；重绘的会话消息本来就不带【剧情】段。
  if (!regenerate && values.story?.trim()) payload.story = values.story.trim();
  // 修改意见（2.26.0）：重画时用户写的「哪里不对」。有才发 —— 空串等于声明「有这一项但没内容」。
  if (values.revision?.trim()) payload.revision = values.revision.trim();
  if (conn.count > 0) payload.count = Math.min(8, Math.max(1, Math.floor(conn.count)));
  if (values.source) payload.source = values.source;

  const totalTimeout = Math.max(1000, Math.floor(conn.timeoutMs) || 180000);
  const linked = linkSignals(totalTimeout, signal);
  // 这两个要在 try 外声明：超时是从外面抛的，报错里得说清「停在哪个状态、哪个任务」。
  let jobId = '';
  let lastStatus: DshJobStatus | undefined;
  try {
    // ── 1. 入队 ──
    progress.onStage?.('queue', 'DSH 入队');
    const accepted = await postJson(endpoint(conn.url, 'generate'), payload, linked.signal, conn);
    if (accepted.status !== 202 && accepted.status !== 200) {
      throw failureFrom(accepted.status, accepted.json, conn);
    }
    jobId = typeof accepted.json?.jobId === 'string' ? accepted.json.jobId : '';
    if (!jobId) throw dshError('INTERNAL', 'DSH 没有回 jobId（协议 v2 要求 202 带 jobId）');

    // ── 2. 轮询 ──
    let waitMs = Number.isFinite(accepted.json?.pollAfterMs) ? Math.max(300, Number(accepted.json?.pollAfterMs)) : 1500;
    const started = Date.now();
    for (;;) {
      if (linked.peek() === 'timeout') {
        throw dshError(TIMEOUT_CODE, `DSH 出图超时（${Math.round(totalTimeout / 1000)}s，任务 ${jobId} 停在 ${lastStatus ?? 'queued'}），可到「渠道 → DSH 写手」调大超时`);
      }
      await sleep(waitMs, linked.signal);
      const polled = await getJson(endpoint(conn.url, `job/${jobId}`), linked.signal, conn);
      if (polled.status === 404) {
        throw dshError('NO_SUCH_JOB', 'DSH 找不到这个任务（可能已过保留期，或 DSH 重启了）');
      }
      if (polled.status !== 200 || polled.json?.ok !== true) {
        throw failureFrom(polled.status, polled.json, conn);
      }
      const status = polled.json.status as DshJobStatus;
      if (status !== lastStatus) {
        lastStatus = status;
        progress.onStage?.(status, progressOf(status, polled.json.progress));
      }
      progress.onProgress?.({
        status,
        stage: typeof polled.json.stage === 'string' ? polled.json.stage : '',
        detail: typeof polled.json.progress === 'string' ? polled.json.progress : '',
        requestId: typeof polled.json.requestId === 'string' ? polled.json.requestId : '',
        elapsedMs: typeof polled.json.elapsedMs === 'number' ? polled.json.elapsedMs : Date.now() - started,
      });
      if (status === 'failed') {
        const code = typeof polled.json.code === 'string' ? polled.json.code : 'INTERNAL';
        const message = typeof polled.json.error === 'string' ? polled.json.error : 'DSH 出图失败（没有原因）';
        throw dshError(isDshErrorCode(code) ? code : 'INTERNAL', message);
      }
      if (status === 'done') {
        const result = polled.json.result;
        return toImageResult(
          result !== null && typeof result === 'object' && !Array.isArray(result)
            ? (result as Record<string, unknown>)
            : undefined,
          jobId,
        );
      }
      // 轮询间隔沿用服务端给的 pollAfterMs（有上限）：它比本端更清楚自己那套队列的节奏，
      // 本端擅自改成固定值只会在「刚入队就狂刷」和「出图时半天不刷新」之间反复横跳。
      waitMs = Math.min(Math.max(waitMs, 300), 3000);
    }
  } catch (error) {
    const why = linked.reason();
    // 自己触发的超时：fetch 抛的是 DOMException('AbortError')，它的 code 是数字 20 ——
    // 原样抛出去会让卡片显示「未知错误」。这里按协议统一翻成 COMFY_UNAVAILABLE。
    if (why === 'timeout') {
      throw dshError(
        TIMEOUT_CODE,
        `DSH 出图超时（${Math.round(totalTimeout / 1000)}s，任务 ${jobId || '未入队'}`
        + `停在 ${lastStatus ?? 'queued'}）：它可能还在 DSH 里跑，`
        + '可到「渠道 → DSH 写手」调大超时，或稍后重试',
      );
    }
    // 网络层失败（不是我们掐的、也不是协议错误）→ 说清「可能在同源围栏上」。
    if (why === null && !isDshError(error)) throw networkFailure(conn, error, endpoint(conn.url, 'generate'));
    // 外部取消：原样抛（调用方靠 name === 'AbortError' 区分「用户点了取消」）。
    throw error;
  } finally {
    linked.reason();
  }
}

/** 状态 → 给卡片看的阶段文案（写在 progress.onStage 里，卡片据此换字）。 */
function progressOf(status: DshJobStatus, detail: unknown): string {
  const suffix = typeof detail === 'string' && detail ? `（${detail}）` : '';
  switch (status) {
    case 'queued': return `DSH 排队中${suffix}`;
    case 'writing': return `DSH 写串中${suffix}`;
    case 'rendering': return `DSH 出图中${suffix}`;
    case 'done': return '完成';
    case 'failed': return '失败';
    default: return status;
  }
}

/** 把协议 §4 的 result 折成 DshImageResult。 */
function toImageResult(result: Record<string, unknown> | undefined, jobId: string): DshImageResult {
  const images = Array.isArray(result?.images) ? result.images : [];
  const first = images[0] as Record<string, unknown> | undefined;
  const base64 = typeof first?.base64 === 'string' ? first.base64.trim() : '';
  // 协议 §4 明说 images 不允许为空：一张都没出就是失败，不能落一张空卡片。
  if (!base64) throw dshError('NO_IMAGE', `DSH 任务 ${jobId} 报成功但一张图都没取回`);
  if (images.length > 1) {
    // 本槽位只认一张（见文件头）。多出来的不静默吞掉——留在日志里，便于日后要改成分格时有个依据。
    console.log(`[柏宝绘] DSH 回了 ${images.length} 张图，本槽位只落第一张`);
  }
  const mediaType = typeof first?.mediaType === 'string' && first.mediaType ? first.mediaType : 'image/png';
  const format = mediaType.split('/').pop()?.toLowerCase() || 'png';
  const normalized = format === 'jpeg' ? 'jpg' : format;
  return {
    url: `data:${mediaType};base64,${base64}`,
    filename: `dsh-${jobId}.${normalized}`,
    format: normalized,
    revoke() {
      // dataURL 无需释放资源（同 comfyui.ts 的 server 分支）；空实现是为了让调用方的
      // result.revoke() 在所有后端上都成立。
    },
    prompt: typeof result?.prompt === 'string' ? result.prompt : '',
    negative: typeof result?.negative === 'string' ? result.negative : '',
    // 写手会话的原样产出：卡片要展示「DSH 写了什么」。
    scene: typeof result?.scene === 'string' ? result.scene : '',
    // 写手会话 id：点开 DSH 侧栏就能看那次写串的完整过程。
    requestId: typeof result?.requestId === 'string' ? result.requestId : '',
    width: typeof first?.width === 'number' ? first.width : 0,
    height: typeof first?.height === 'number' ? first.height : 0,
    // 自动认角色 + 动漫表命中的账（2.14.0；picks 与 line 是 2.15.0）。老插件没有这些块 → 空，
    // 调用方据空/非空决定要不要提示、要不要自动建档。
    ...autoCastOf(result?.autoCast) === undefined ? {} : { autoCast: autoCastOf(result?.autoCast)! },
    // 最终解析清单（2.26.1 起给卡片用）：含**调用方点过名**的人，`autoCast.picks` 里没有他们。
    characters: Array.isArray(result?.characters)
      ? (result.characters as unknown[]).filter((x): x is string => typeof x === 'string' && !!x.trim())
      : [],
    catalogCharacters: Array.isArray(result?.catalogCharacters)
      ? result.catalogCharacters.filter((x): x is string => typeof x === 'string' && !!x.trim())
      : [],
    // 实际生效的配置集：自动建档要按它绑线，不能拿请求参数猜（没传 configSet 时尤其会错）。
    line: typeof result?.line === 'string' ? result.line : '',
  };
}

/** 归一 `result.autoCast.picks` / `/cast/detect` 的 `picks`：形状不对的项直接丢。 */
function autoCastPicksOf(raw: unknown): DshAutoCastPick[] {
  if (!Array.isArray(raw)) return [];
  const out: DshAutoCastPick[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    const label = typeof o.label === 'string' ? o.label.trim() : '';
    const ref = typeof o.ref === 'string' ? o.ref.trim() : '';
    const kind = o.kind === 'archive' ? 'archive' : o.kind === 'catalog' ? 'catalog' : '';
    if (!label || !ref || !kind) continue;
    out.push({
      label,
      ref,
      kind,
      source: typeof o.source === 'string' ? o.source : '',
      // 老插件不带 line：留空串，由调用方按「动漫 ↔ result.line、档案 ↔ 通用」兜底。
      line: typeof o.line === 'string' ? o.line.trim() : '',
      ...o.created === true ? { created: true } : {},
    });
  }
  return out;
}

/** 归一 `result.autoCast`：形状不对就当没有（一份坏账不该让整张图的回包失败）。 */
function autoCastOf(raw: unknown): DshAutoCast | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const item = raw as Record<string, unknown>;
  const characters = Array.isArray(item.characters)
    ? item.characters.filter((x): x is string => typeof x === 'string' && !!x.trim())
    : [];
  const created = createdIdentitiesOf(item.created);
  // characters 为空但有新建档案时也要保留：那种单子认到的人已经全进了档案，账不能丢。
  if (characters.length === 0 && created.length === 0) return undefined;
  return {
    source: typeof item.source === 'string' ? item.source : '',
    characters,
    picks: autoCastPicksOf(item.picks),
    notes: Array.isArray(item.notes)
      ? item.notes.filter((x): x is string => typeof x === 'string' && !!x.trim())
      : [],
    ...created.length > 0 ? { created } : {},
  };
}

/** 归一 `result.autoCast.created`（桥接 2.24.0）：形状不对的项直接丢。 */
function createdIdentitiesOf(raw: unknown): DshCreatedIdentity[] {
  if (!Array.isArray(raw)) return [];
  const out: DshCreatedIdentity[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    const label = typeof o.label === 'string' ? o.label.trim() : '';
    const charId = typeof o.charId === 'string' ? o.charId.trim() : '';
    if (!label || !charId) continue;
    out.push({
      label,
      charId,
      name: typeof o.name === 'string' ? o.name.trim() : label,
      file: typeof o.file === 'string' ? o.file : '',
      blockChars: Number.isFinite(Number(o.blockChars)) ? Number(o.blockChars) : 0,
    });
  }
  return out;
}

/** 简单 sleep（可被 signal 打断）。 */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(Object.assign(new Error('已取消'), { name: 'AbortError' }));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error('已取消'), { name: 'AbortError' }));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** POST JSON，永不自己抛网络错误（统一折成 { status:0 }，由调用方判超时/失败）。 */
async function postJson(url: string, body: unknown, signal: AbortSignal, conn: DshBridgeConn): Promise<{ status: number; json?: Record<string, unknown> }> {
  const response = await dshFetch(conn, url, {
    method: 'POST',
    headers: headers(conn),
    body: JSON.stringify(body),
  }, signal);
  const parsed = await readJson(response);
  return { status: response.status, json: (parsed ?? undefined) as Record<string, unknown> | undefined };
}

/** GET JSON（同上）。 */
async function getJson(url: string, signal: AbortSignal, conn: DshBridgeConn): Promise<{ status: number; json?: Record<string, unknown> }> {
  const response = await dshFetch(conn, url, { method: 'GET', headers: headers(conn) }, signal);
  const parsed = await readJson(response);
  return { status: response.status, json: (parsed ?? undefined) as Record<string, unknown> | undefined };
}

/** 是不是协议表里的错误码（防止把第三方库的 error.code 当协议码）。 */
function isDshErrorCode(value: string): value is DshErrorCode {
  return value in DEFAULT_ERRORS;
}
