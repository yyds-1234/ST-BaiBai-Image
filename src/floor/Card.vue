<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';

import type { ImageCharacterPrompt } from '@/autoTag/protocol';
import { cancelFloorTags } from '@/autoTag/runner';
import { effectiveOrientation, type Orientation } from '@/backends/size';
import Icon from '@/components/Icon.vue';
import { confirmDialog } from '@/components/confirm';
import { backendStatus, decideSeed, generateImage } from '@/generate';
import { consumeAutoGenerate, shouldAutoGenerate } from '@/floor/autoGenerate';
import { isCollapsed, setCollapsed } from '@/floor/collapseState';
import { imageDownloadFileName, saveImageFile } from '@/floor/download';
import {
  beginGen,
  cancelGen,
  clearGen,
  failGen,
  getGenRecord,
  isCurrentGen,
  reconcileGen,
  setGenPhase,
  setGenRetry,
  setQueueAhead,
  slotKey,
} from '@/floor/genState';
import { hydrateMessage } from '@/floor/hydrate';
import { openLightbox } from '@/floor/lightbox';
import { confirmImageMissing, isImageMissing } from '@/floor/missingImages';
import { openPromptEditor } from '@/floor/promptEditor';
import { redoPlan } from '@/floor/redoPlan';
import {
  deleteImageResult,
  promptHash,
  saveImageResult,
  type BbiImageEntry,
} from '@/floor/storage';
import { isTagPlanning } from '@/floor/tagPlanState';
import { formatGenerationMeta } from '@/generationMeta';
import { channelLabel } from '@/pages/backend/channelSwitch';
import { activeComfyPreset, activeOrientationLock, effectiveDshBridge, imageDisplayMaxHeight, settings } from '@/state/settings';
import { chineseAppearanceForText, rolesForText, rolesWithoutAppearance } from '@/state/charTags';
import { mergeAutoMappings, planDshCharacters } from '@/state/dshCharMap';
import { beginImage, failImage, finishImage, patchImagePrompt, safeHistory } from '@/state/history';
import { copyText } from '@/st/clipboard';
import { getContext } from '@/st/context';
import { formatPromptText } from '@/st/imageTagRegex';
import { describeDshPlaceholder, isDshPlaceholder } from '@/autoTag/dshPlaceholder';
import { collectDshStory } from '@/autoTag/dshStory';

/**
 * 楼层生图卡片(DESIGN-FLOOR-UI.md §8)。
 *
 * 【重要】本组件是**纯展示层**,不持有运行态。
 * 卡片的生命周期由外部水合决定:任一槽位出图成功都会 hydrateMessage 重水合,
 * 而重水合卸载**整楼**卡片;ST 重渲染楼层时锚点 DOM 也会重建。
 * 运行态(生成中/错误/在途请求)一律存 floor/genState.ts 的模块级 store,按槽位 key 认领,
 * 组件重建后立刻读回——否则会出现「一张图完成,其余卡片的『生成中…』集体消失并退回 pending」
 * (标记已消费,不会自动重跑)。改这里前先读 genState.ts 顶部注释。
 *
 * 展示态分两层:
 * - 运行态(store):queued / generating / error —— 跨重建存活;
 * - 派生态(props):ready(有本提示词历史)/ stale(仅有旧提示词结果)/ pending —— 每次由 props 算出。
 */

const props = defineProps<{
  /** tag 原文解析出的 tag 部分(danbooru 短 tag;展示与生成用)。 */
  prompt: string;
  /** tag 原文解析出的自然语言部分(无则空串;生成时写入 %nl% 占位符)。 */
  nl: string;
  /** tag 原文解析出的动态负面部分(无则空串;生成时写入 %negative_prompt% 占位符)。 */
  negative: string;
  characters: ImageCharacterPrompt[];
  /** <dsh> 画面占位散文;非空 = 这张走 DSH 写手渠道(提示词由 DSH 侧写)。 */
  dsh: string;
  /** 画幅方向(模型判定,随 tag 持久化):决定用渠道配置里的竖屏还是横屏尺寸;渠道锁了横竖时以锁为准(见 effectiveSize)。 */
  size: Orientation;
  /** tag 原文(含 <bbi_image> 壳):生成提交与 promptHash 的输入。 */
  tag: string;
  messageId: number;
  seq: number;
  swipeId: number;
  /** 当前提示词同槽位的全部历史(时间正序,最新在末尾)。 */
  history: BbiImageEntry[];
  /** 无匹配历史时,旧提示词同槽位的最新结果(stale)。 */
  staleEntry: BbiImageEntry | null;
  /** 所在聊天 id(水合时传入):槽位 key 的一部分,不再各自去 getContext 取。 */
  chatId: string;
}>();

type Phase = 'pending' | 'queued' | 'generating' | 'ready' | 'stale' | 'error';

const key = computed(() => slotKey(props.chatId, props.messageId, props.swipeId, props.seq));
const hash = computed(() => promptHash(props.tag));

/**
 * 文件仍在的那部分历史。**卡片一律用它,不用 props.history**。
 *
 * 图库现在能直接删 user/images 下的文件,而那张图的指针还留在本楼的 extra 里
 * (图库按目录列图、指针在某个聊天里,两者无反向索引,扫全库反查不可行——
 * 见 floor/missingImages.ts 顶部)。破指针不过滤掉的话:翻页器会多出翻得到却是空的格子,
 * 折叠条的「N 张」也跟着虚高。
 *
 * 过滤只看**已确认 404**的图(missingImages 册),不是猜的:没被标记的图一律当作还在。
 */
const liveHistory = computed(() => props.history.filter(entry => !isImageMissing(entry.path)));
/** 旧提示词结果同样要对账:它的文件一样可能被图库删掉。 */
const liveStale = computed(() =>
  props.staleEntry && !isImageMissing(props.staleEntry.path) ? props.staleEntry : null,
);

/** 翻页位置:默认最新一张。history 变化(新图落盘 / 删掉破指针)后自动跟到最新。 */
const index = ref(liveHistory.value.length ? liveHistory.value.length - 1 : 0);
watch(
  () => liveHistory.value.length,
  length => {
    // 删掉的若是当前这张,index 会越界 → 钳回最后一张;新图落盘则跟到最新
    index.value = length ? length - 1 : 0;
  },
);

const promptOpen = ref(false);

/**
 * 折叠态:存模块级 store 按槽位 key 认领(组件随时被水合重建,ref 会丢),
 * 未手动设置过的槽位回落到设置项「楼层图片默认折叠」。见 floor/collapseState.ts。
 */
const collapsed = computed<boolean>({
  get: () => isCollapsed(key.value, settings.ui.autoCollapseImages),
  set: value => setCollapsed(key.value, value),
});

/** 触屏收纳菜单(⋯ 钮)的展开态;桌面 hover 一排直达,不用它。 */
const menuOpen = ref(false);
/**
 * 「重新生图」的修改意见面板（DSH 写手渠道，桥接 2.26.0）。
 *
 * 为什么不在点下去就直接重画：DSH 每次重画都要跑一趟写手模型（几秒）+ 出一张图（几十秒），
 * 而用户「想改一点」和「原样再来一张」是两件事 —— 没有输入口时，前者只能靠手改占位文本，
 * 后者点一下就走。所以点重绘先把字收下来：留空 = 原样重画（老行为），有字才带 `revision`。
 */
const reviseOpen = ref(false);
/** 修改意见原文。不清空 —— 同一处要改两三遍时不用重打。 */
const reviseText = ref('');

/** 运行态记录(可能为 undefined = 无在途任务)。 */
const record = computed(() => getGenRecord(key.value));

/**
 * 「AI 重写提示词」的请求在途(模块级 store,见 floor/tagPlanState.ts)。
 * 与出图运行态刻意分开:它跑的是 LLM 请求,取消/并发语义与出图各自独立。
 */
const planning = computed(() => isTagPlanning(key.value));

const phase = computed<Phase>(() => {
  const running = record.value;
  if (running) return running.phase;
  // 用存活口径:图被图库删光后该退回 pending 给出「生成图片」入口,
  // 而不是顶着 ready 显示一张破图(那样连重新生成都点不了)。
  if (liveHistory.value.length) return 'ready';
  if (liveStale.value) return 'stale';
  return 'pending';
});

const error = computed(() => record.value?.error ?? '');
const queueAhead = computed(() => record.value?.queueAhead ?? null);
/** 限流退避中(NAI 自动重试);非 null 时状态文案优先报它。 */
const retryInfo = computed(() => record.value?.retry ?? null);

const comfyActive = computed(() => settings.defaultBackend === 'comfyui');
const naiActive = computed(() => settings.defaultBackend === 'nai');
/** DSH 写手渠道。三者互斥,判据只有 settings.defaultBackend 一处。 */
const dshActive = computed(() => settings.defaultBackend === 'dshbridge');
/** 这条 tag 是不是一条 DSH 占位(与当前选的是哪个后端无关;判据在 autoTag/dshPlaceholder.ts)。 */
const isDshSlot = computed(() => isDshPlaceholder({ dsh: props.dsh }));
/** 占位卡片副标题:告诉用户「这张不是直接出图,是交给 DSH 写串」。 */
const dshSubtitle = computed(() => (isDshSlot.value ? describeDshPlaceholder(props.dsh) : ''));
/**
 * 占位卡片 + 本地后端 = 这张图出不了。
 *
 * 占位里只有散文、没有 tag:ComfyUI/NAI 拿到的提示词会是空串,入口校验会报
 * 「正向提示词不能为空」。那句话对着一张写满画面描述的卡片毫无解释力,
 * 所以按钮干脆不给,直接告诉他该切到哪 —— 而不是让他先点一次、再读一句错话。
 */
const dshNeedsBridge = computed(() => isDshSlot.value && !dshActive.value);
/**
 * 占位卡片落在本地渠道时给的说明。
 *
 * 【为什么不只说「去渠道页切换」】那句话在这里等于一句废话:用户通常**正站在渠道页**上,
 * 点过「DSH 写手」页签,看到的就是 DSH 面板,然后回来发现卡片还是这句话。原因是页签当时
 * 只切「看哪个面板」、不切真正出图的那条(settings.defaultBackend)——现在页签已经合并成
 * 一个动作了,但文案仍要把「当前到底在走哪条」说出来,否则同一个困惑会以另一种形式复现。
 */
const DSH_NEEDS_BRIDGE_HINT = '这张是「画面占位」，需要交给 DSH 写手写成提示词。';
/** 当前渠道的中文名(说清「你现在在走 X」,而不是让用户自己猜)。 */
const activeChannelLabel = computed(() => channelLabel(settings.defaultBackend));
/** 一键切到 DSH 写手:卡片上就地解决,不必再去找哪个页签才真的改渠道。 */
function switchToDsh(): void {
  settings.defaultBackend = 'dshbridge';
}
/**
 * 后端是否已配齐(决定给「生成图片」按钮还是配置引导)。
 * 判据在 generate.ts 的 backendStatus 里,与真正出图、与公开接口同源——
 * 曾经这里自己判一套,改了 ComfyUI 简易模式的校验就得两处同步改。
 */
const configured = computed(() => backendStatus().configured);

/**
 * 实际出图方向:当前渠道锁了横竖就按锁(settings.ts 的 activeOrientationLock),否则按 tag 里记的。
 * generate.ts 出图时本就会按锁改写;这里再算一遍,是让历史记录与无图占位的比例跟真正出的图
 * 一致——否则锁了横屏,占位还按 tag 里的竖屏留出一大块。tag 原文不改(改了 promptHash 就变)。
 */
const effectiveSize = computed(() => effectiveOrientation(activeOrientationLock(), props.size));

/**
 * 设置项「楼层图片显示大小」:图片显示高度上限(px;null = 铺满楼层宽度,0.3.0 及以前的样子)。
 * 只经 data-capped + CSS 变量交给 card.css 处理,不量图片尺寸。
 */
const displayMaxHeight = computed(() => imageDisplayMaxHeight(settings.ui.imageDisplaySize));

const current = computed(() => liveHistory.value[index.value] ?? null);
/** 提示词全文:复制、灯箱、展开区共用。口径与图库同源(st/imageTagRegex.ts)。 */
const promptText = computed(() =>
  formatPromptText({
    tag: props.prompt,
    dsh: props.dsh,
    nl: props.nl,
    negative: props.negative,
    characters: props.characters,
  }),
);
/**
 * 当前展示的结果。**刻意不看运行态**:生成失败/重绘中都该继续显示上一张图,
 * 否则「有图 → 点重绘 → 失败」会让图凭空消失(只剩一行报错),看着像把图弄丢了。
 */
const shownEntry = computed(() => (liveHistory.value.length ? current.value : liveStale.value));
const imageSrc = computed(() => shownEntry.value?.path ?? '');
/**
 * 灯箱展示用:提示词 + 只读元信息(画师串/vibe/采样参数)。
 * 与卡片内可编辑的 `promptText` 分开 —— 元信息只读,绝不能混进可写回的 tag 文本。
 */
const lightboxPrompt = computed(() => {
  const meta = shownEntry.value?.meta;
  return [promptText.value, meta ? formatGenerationMeta(meta) : ''].filter(Boolean).join('\n\n');
});

/**
 * `<img>` 加载失败:确认确实是 404 再落册,让上面那些 live* 把它摘掉。
 *
 * 不一 error 就当删除——error 分不清「文件没了」和「网断了」(详见 missingImages.ts)。
 * 确认失败时什么都不做:破图占位留着,下次重挂 <img> 会自然重试。
 */
async function onImageError(): Promise<void> {
  const path = imageSrc.value;
  if (!path) return;
  await confirmImageMissing(path);
}
const downloadFileName = (entry: BbiImageEntry): string => {
  const context = getContext();
  const characterName = context?.chat[props.messageId]?.name || context?.name2 || '';
  return imageDownloadFileName(entry.path, characterName, entry.generationId);
};
/** 展示的图是否属于旧提示词(有旧结果但当前提示词还没出过图)。 */
const isStale = computed(() => !liveHistory.value.length && !!liveStale.value);
/** 生成中/排队中仍显示上一张(若有),避免卡片塌空;骨架叠在其上。 */
const busy = computed(() => phase.value === 'generating' || phase.value === 'queued');
/** 历史翻页:多于一张且不忙才给(按存活张数,破指针不占格)。 */
const pageable = computed(() => liveHistory.value.length > 1 && !busy.value && !planning.value);

/** 有过结果、但文件已被删光(通常是在图库里删的)。据此给一句说明,免得像凭空丢图。 */
const filesGone = computed(
  () =>
    !busy.value &&
    !liveHistory.value.length &&
    !liveStale.value &&
    !!(props.history.length || props.staleEntry),
);

const statusLabel = computed(() => {
  // 退避优先:请求已经失败过、正在等重试,不能继续报「生成中」骗人
  const retry = retryInfo.value;
  if (retry) return `请求受限,稍后第 ${retry.attempt}/${retry.max} 次重试…`;
  if (phase.value === 'queued') return '排队中…';
  const ahead = queueAhead.value;
  if (phase.value === 'generating' && ahead !== null && ahead > 0) return `排队中(前面 ${ahead} 个)`;
  return '生成中…';
});

/** 折叠条主文案:生成中报进度;出错报原因;有图给提示词摘要(区分同楼多图);空槽位显示待生成。 */
const barText = computed(() => {
  if (planning.value) return 'AI 重写提示词…';
  if (busy.value) return statusLabel.value;
  if (phase.value === 'error') return error.value || '生成失败';
  if (shownEntry.value) return props.prompt || props.nl || props.dsh || '图片';
  if (filesGone.value) return '图片文件已删除';
  // 占位卡片没有 tag 可显示,给副标题的那句话(「DSH 写手 · N 字画面描述」),
  // 否则折叠态一收就只剩「待生成」,看不出这张是交给 DSH 的
  return dshSubtitle.value || '待生成';
});

/** 无图且后端未就绪时,占位区中央的配置引导。 */
const pendingHint = computed(() => {
  if (!comfyActive.value && !naiActive.value && !dshActive.value)
    return '出图后端未选择,请到柏宝绘「渠道」页选择出图渠道';
  if (naiActive.value) return '未配置 NAI,请到柏宝绘「渠道」页填写 API Key';
  if (dshActive.value) return '未填写 DSH 桥接地址,请到柏宝绘「渠道」页补上';
  return '未配置 ComfyUI,请到柏宝绘「渠道」页填写工作流';
});

/**
 * 点右上角「重绘」：DSH 渠道先收修改意见，其余渠道直接重画。
 *
 * 只有 **DSH 写手渠道**弹意见框：ComfyUI / NAI 没有写手，没有人会读 `revision`，
 * 弹一个填了也没用的输入框比不弹更糟。首次生成（还没有图）也直接出图 ——
 * 那时没有「上一张」可改。
 */
function onRegenerate(): void {
  menuOpen.value = false;
  if (dshActive.value && shownEntry.value) {
    reviseOpen.value = true;
    return;
  }
  void generate();
}

/**
 * 上一次 generate() 的选项：失败后的「重试」重放同一单 —— 改稿意见与 regenerate 标志不丢。
 * 与阅读器的 retryJob（重放 job.options）同一个口径；以前重试一律 generate()，
 * 会把「按这条重画」静默变成一次首发（【本次要求】而不是【改稿要求】）。
 */
let lastOptions: { revision?: string; regenerate?: boolean } = {};

/** 失败行里的「重试」：重放上一单的选项（有改稿意见 / regenerate 时就照原样再来）。 */
function retryLast(): void {
  void generate(lastOptions);
}

/** 提交修改意见：留空 = 原样重画（老行为），有字才带上这一段。
 *  DSH 渠道一切重绘都是**同一帧再出一张**（协议 3.2.0 的 regenerate）——
 *  与阅读器的重绘同口径：只发 regenerate（+ revision），不再重发占位散文。
 *  例外：卡片正显示的是**旧提示词的图**（isStale）时，点重绘是拿新占位画第一张 ——
 *  这时必须发 scene 而不发 regenerate，否则会话会拿上一版改，新占位永远不生效。 */
function submitRevise(): void {
  const text = reviseText.value.trim();
  reviseOpen.value = false;
  void generate(redoPlan(text, isStale.value));
}

async function generate(options: { revision?: string; regenerate?: boolean } = {}): Promise<void> {
  if (busy.value || planning.value || !configured.value) return;
  lastOptions = options;
  const slot = key.value;
  const currentHash = hash.value;
  // 这一单画谁、长相从哪儿来，在**发请求前**一次算清（纯函数，见 state/dshCharMap）：
  //   - characters：映射命中的名字 → DSH 档案 / 动漫表角色名（DSH 那边查形象块、挂 LoRA、过线门禁）；
  //   - roles：没被映射的人 → 柏宝绘角色库的英文块。
  //
  // 为什么用 props.dsh 匹配而不是 props.characters：占位模式的世界书要求模型把名字写在
  // 「人物名称：」那一行（见 autoTag/dshPlaceholder 的 v2.1 协议），故 props.characters 恒空；
  // 也不该用 props.prompt（占位没有 tag）。名字在这一行里出现得最可靠，认人就靠它。
  const dshPlan = dshActive.value
    ? planDshCharacters({
      text: props.dsh,
      roles: rolesForText(props.dsh),
      mappings: settings.dshBridge.charMappings,
      // 与真正发出去的那条线对齐：面板留空时 effectiveDshBridge 已收口成 moss-real，
      // 这里必须用同一个口径，否则「映射绑在 moss-real」会被误判成跨线。
      line: effectiveDshBridge().configSet,
    })
    : { characters: [], roles: [], skipped: [] };
  // 本次任务的输入全部就地取值:请求在途时本组件很可能已被重水合销毁
  // (任一兄弟槽位出图都会触发全楼重建),销毁后再读 props 不可靠。
  const job = {
    messageId: props.messageId,
    swipeId: props.swipeId,
    seq: props.seq,
    tag: props.tag,
    prompt: props.prompt,
    nl: props.nl,
    // 中文外貌在**发请求前**从角色库现取:库可能在本楼出图之后才被手动补上,
    // 固化进 tag 原文就再也不会更新。认人靠名字在 tag+nl 里字面出现(见该函数注释)。
    appearance: chineseAppearanceForText(`${props.prompt} ${props.nl}`),
    negative: props.negative,
    characters: props.characters.map(character => ({ ...character })),
    size: effectiveSize.value,
    dsh: props.dsh,
    // 剧情传递（桥接 2.23.0）：从**上一条占位**到这一条之间的正文，≤500 字（见 autoTag/dshStory.ts）。
    // 现取自点下去这一刻的聊天，而不是占位写进正文时固化：正文可能被改过、被 swipe 过，
    // 写手该看的是用户此刻眼前那一版。取不到就发空（字段整个不发，老行为不变）。
    dshStory: dshActive.value
      ? collectDshStory(getContext()?.chat ?? [], props.messageId, props.seq, {
        stripTags: settings.excludes.customStripTags,
      }).text
      : undefined,
    // 修改意见（桥接 2.26.0）：重画时用户写的「这次要改什么」。留空就不发这个字段。
    dshRevision: options.revision?.trim() || undefined,
    // 同一帧再出一张（桥接 3.0.0 / 协议 3.2.0 的 regenerate，与阅读器同字段）：
    // 「重新生图」弹框里点下去的那一单恒为 true —— 有字是【改稿要求】，留空是【原样重出】。
    dshRegenerate: dshActive.value && options.regenerate === true ? true : undefined,
    dshCharacters: dshPlan.characters,
    dshRoles: dshPlan.roles,
    // 自动认角色（协议 §3.1，桥接 2.14.0）：这一单里没映射命中的人，让 DSH 自己从占位正文里认人。
    // 恒发布尔 —— 面板上的开关说了算；不发就等于「按 DSH 配置走」，关掉就再也关不掉了。
    dshAutoCast: settings.dshBridge.autoCast,
    // 占位里叫得出名字、但角色库里没给他写外貌的那些人。DSH 会照常出图（零个角色），
    // 图里这个人就成了没有设定的路人 —— 这件事自己不发声，故必须在这里捞出来告诉用户。
    dshRolesMissingAppearance: dshActive.value ? rolesWithoutAppearance(props.dsh) : [],
    source: { chatId: props.chatId, messageId: props.messageId, slot: props.seq },
  };
  // NAI 需要闸门排队 → 先显示「排队中」;ComfyUI 有服务端队列,直接进 generating;
  // DSH 写手要现写串再出图,耗时更像 NAI,但 DSH 侧不排队 —— 仍按 generating 起步,
  // 免得卡片先报几秒「排队中」再跳回去(用户会以为两个任务在跑)。
  const { signal, token } = beginGen(slot, currentHash, naiActive.value ? 'queued' : 'generating');
  // 历史记录 id:在 seed 确定后才登记(见下),故这里先置空,catch 里据此判断要不要收尾。
  let historyId: number | null = null;

  // 「占位里点名了角色，但 DSH 拿不到他的外貌」——这条提醒必须在**发请求前**给：
  // 出图本身会成功（DSH 收到零个角色，照常画），图里那个人就是没有设定的路人。
  // 等到看图才发现「这人怎么长得不对」时，用户没有任何线索指向「他没建档」。
  //
  // 两种人分开说（见 state/charTags 的 MissingAppearance）：整列全空是要他去补；
  // 只填了中文外貌的是「填了但这条渠道不读」，让他改英文那一栏 —— 同一句话会把后者
  // 引去补一栏他已经填过的东西。
  const missingLooks = job.dshRolesMissingAppearance ?? [];
  const blankNames = missingLooks.filter(item => !item.onlyZh).map(item => item.name);
  const zhOnlyNames = missingLooks.filter(item => item.onlyZh).map(item => item.name);
  if (blankNames.length) {
    toastr.warning(
      `角色「${blankNames.join('、')}」在角色库里没有外貌：这张图里 TA 的长相由模型随机决定。`
      + '到柏宝绘「角色管理」补一句英文描述即可（只填那一栏就够，上面七个 tag 字段可以全空）。',
      '柏宝绘',
    );
  }
  if (zhOnlyNames.length) {
    toastr.warning(
      `角色「${zhOnlyNames.join('、')}」只填了中文外貌：那一栏只给 MOSS 那条线用，`
      + 'DSH 写手这条渠道不吃它，所以这张图里 TA 的长相由模型随机决定。'
      + '要在 DSH 里固定长相，请到「角色管理」补一句英文描述（自然语言外貌）。',
      '柏宝绘',
    );
  }
  // 「映射了、但这单没生效」——同样必须出声：用户以为「我把林夏指到 26-小静 了」，
  // 结果那行映射绑的是另一条线，而画面照样出成功。不说的话，症状只是「脸不对」。
  if (dshPlan.skipped.length) {
    const line = effectiveDshBridge().configSet;
    const detail = dshPlan.skipped
      .map(item => `「${item.name} → ${item.ref}」`)
      .join('、');
    toastr.warning(
      `档案映射 ${detail} 绑的不是当前这条线（${line}），这单没有发出去：`
      + 'DSH 侧跨线注入会被整单拦下。到「渠道 → DSH 写手 → 档案映射」把这几行改成当前线'
      + '（或把配置集切到它绑的那条线）。动漫角色不受这条限制：它们按当前线查表，照常发出。',
      '柏宝绘',
    );
  }

  try {
    // 发起时就确定种子(NAI 面板种子 > 0 时用固定值;否则随机),随结果落盘进 extra
    // (entry.seed),历史翻页可查/可复用。口径在 generate.ts,与公开接口同源。
    const seed = decideSeed(settings.defaultBackend);
    // 历史埋点:seed 已定、请求将发,此刻登记。图片本身不进 store(dataURL 会爆内存,
    // 且图随后就落盘进 ST 了)——只留元信息 + 楼层坐标,够回溯「这张图是怎么来的」。
    historyId = safeHistory(() =>
      beginImage({
        backend: naiActive.value ? 'nai' : dshActive.value ? 'dshbridge' : 'comfyui',
        model: naiActive.value
          ? settings.nai.model
          : dshActive.value
            ? effectiveDshBridge().configSet
            : activeComfyPreset().name,
        prompt: job.prompt,
        nl: job.nl,
        negative: job.negative,
        characters: job.characters,
        seed,
        size: job.size,
        floor: job.messageId,
        seq: job.seq,
        // 中文外貌单独记一份:排查脸漂时要对照「用户填了什么」与「它落在串的哪儿」。
        // moss 之外它不并入正向,所以 finalPrompt 里看不到,这条是唯一痕迹。
        appearance: job.appearance,
      }),
    );
    // 闸门、后端分派都在 generateImage 里(公开接口走同一条路,见 generate.ts);
    // 本组件只把进度回调接到自己的槽位运行态上。
    const { result, meta, finalPrompt, finalNegative, dshAutoCast, dshLine, dshCharacters, dshCatalogCharacters } = await generateImage({ ...job, seed }, signal, {
      onStart: () => setGenPhase(slot, token, 'generating'),
      // 拼装完成即落账,**早于请求**:失败/被拦的请求也要能看清它本来要发什么。
      onPrompt: info => {
        if (historyId !== null) safeHistory(() => patchImagePrompt(historyId!, info.positive, info.negative));
      },
      onQueue: ahead => setQueueAhead(slot, token, ahead),
      onRetry: retry => setGenRetry(slot, token, retry),
    });
    // 图已经拿到手:此时若发现本任务已被取代(取消后重绘 / reconcile),不要落盘,
    // 否则会把旧提示词的结果写进 extra,并触发一次多余的重水合打断新任务。
    if (!isCurrentGen(slot, token)) {
      result.revoke();
      // 图出来了却被丢弃,历史里记成「已取消」——否则这条会永远停在「进行中」。
      if (historyId !== null) safeHistory(() => failImage(historyId!, '', true));
      return;
    }
    // 落盘:图片进 ST 文件系统 + extra 写指针。成功后重水合,
    // 卡片从 extra 恢复为 ready(blob/dataURL 生命周期随之结束)。
    await saveImageResult(job.messageId, job.swipeId, job.seq, job.tag, seed, result, meta);
    // 「这个人是谁认出来的」:没配档案映射、图里却有正确长相,出处只有这一句。
    // 不说的话,症状永远是「脸对了但不知道是谁定的」/「脸不对也不知道能关哪儿」。
    const autoCastNames = dshAutoCast?.characters ?? [];
    if (autoCastNames.length) {
      toastr.info(
        `这张图里的人 DSH 自己认出来了：${autoCastNames.join('、')}`
        + `（${dshAutoCast?.source === 'smart' ? '模型报名字 + 动漫表核对' : '按名字对上了档案 / 别名表'}）。`
        + '原因：占位里叫得出名字、但没配档案映射。不想这样就在「渠道 → DSH 写手」里关掉「自动认角色」。',
        '柏宝绘',
      );
    }
    // 自动建档（桥接 2.15.0）：把「正文里的名字 → 查表英文名」存进档案映射。
    // 下一单开头就是 `characters: ['胡桃：hu tao (genshin impact)']` —— DSH 走正常的机械查表，
    // 不再为同一个名字跑那趟识别模型（也避免这次认成 A、下次认成 B）。
    // **只建动漫角色 + DSH 这一单刚新建的档案**（2026-11-14 用户口径；2.25.0 修正）：
    // 「DSH 认出来的既有档案」不建（档案映射由用户显式配），但「DSH 当场给他建了一份档案」要建 ——
    // 不记成映射行，柏宝绘这边永远看不到这份档案（实测：涛 建了 34-涛，这里却什么都没有）。
    // 用户手挑的行不会被覆盖（见 state/dshCharMap 的 mergeAutoMappings）。
    let builtMappings: ReturnType<typeof mergeAutoMappings>['added'] = [];
    // 这一单柏宝绘**亲手发出去的裸名字**（`涛`，没有「：引用」）。
    const bareRequested = new Set(
      job.dshCharacters.filter(item => !/[：:]/.test(item)).map(item => item.trim()).filter(Boolean),
    );
    // 点名的人**不会进 `autoCast.picks`**（点名即不参与自动识别），所以要另外从回包的最终清单里捞：
    // `result.characters` = `['涛：34-涛', '安柏：amber (genshin impact)']` —— 那是「我点名了涛、DSH 说他是 34-涛」
    // 唯一有账的地方。只看 picks 的话，柏宝绘自己点名的人在映射表里永远补不上（实测：34-涛 一直看不到）。
    const resolvedPicks: { label: string; ref: string; kind: 'archive' | 'catalog'; line: string }[] = [];
    // 注意 `result.characters` 里是**纯引用**（`34-涛`），不是 `显示名：引用` —— 与 /cast/detect 不同。
    // 档案 id 的契约是 `数字-名字`（lib/identity-file.js 的 nextIdentityId），名字就从那里反推。
    for (const ref of dshCharacters ?? []) {
      const matched = /^\d+-(.+)$/.exec(ref);
      if (matched === null) continue;
      const label = matched[1].trim();
      if (!label || !bareRequested.has(label)) continue;
      resolvedPicks.push({ label, ref, kind: 'archive', line: '' });
    }
    // 动漫表来的人（桥接回包 `catalogCharacters`，每项 `名字：表里的英文名`）：
    // 与档案那条是同形不同源 —— 它没有档案 id，引用是表里的英文名。
    // 少了这一段，「点名 + 命中动漫表」的人就永远补不出归属行（实测：涛 有档案行、
    // 甘雨 命中动漫表却什么都没有，用户看到的就是「人物归属只写了一半」）。
    for (const item of dshCatalogCharacters ?? []) {
      const text = String(item ?? '');
      const cut = text.search(/[：:]/);
      if (cut <= 0) continue;
      const label = text.slice(0, cut).trim();
      const ref = text.slice(cut + 1).trim();
      if (!label || !ref) continue;
      // 只记「这一单柏宝绘亲手点的名」：自动认出来的那批走 picks，别在这里重复建行。
      if (!bareRequested.has(label)) continue;
      resolvedPicks.push({ label, ref, kind: 'catalog', line: '' });
    }
    const autoPicks = [...(dshAutoCast?.picks ?? []), ...resolvedPicks];
    if (settings.dshBridge.autoMap && autoPicks.length > 0) {
      // 绑线用 DSH **实际生效**的那条（result.line）：请求里的 configSet 可能只是空串。
      const usedLine = (dshLine ?? '').trim() || effectiveDshBridge().configSet;
      const merged = mergeAutoMappings(
        settings.dshBridge.charMappings,
        autoPicks,
        usedLine,
        // 这一单柏宝绘**亲手发出去的裸名字**（`涛`，没有「：引用」）。它们回来时通常只是一条
        // 机械命中的 archive、`created` 缺席 —— 因为档案是上一单就建好的。不把这些名字算进来，
        // 映射表里就永远不会有 34-涛（实测：档案存在，映射表空的）。
        { requested: job.dshCharacters.filter(item => !/[：:]/.test(item)) },
      );
      if (merged.added.length > 0 || merged.updated.length > 0) {
        settings.dshBridge.charMappings = merged.mappings;
        builtMappings = merged.added;
      }
    }
    if (builtMappings.length) {
      // 两种行说的是两件事，别用一句话糊过去：动漫行 = 以后直接查表；档案行 = DSH 刚建好的那张脸。
      const catalogRows = builtMappings.filter(row => row.kind === 'catalog');
      const archiveRows = builtMappings.filter(row => row.kind === 'archive');
      const parts: string[] = [];
      if (catalogRows.length) {
        parts.push(
          `动漫角色：${catalogRows.map(item => `${item.name} → ${item.ref}`).join('、')}`
          + `（绑定 ${catalogRows[0].line}），下次直接查表、不再重新识别`,
        );
      }
      if (archiveRows.length) {
        parts.push(
          `档案：${archiveRows.map(item => `${item.name} → ${item.ref}`).join('、')}`
          + '，已记进映射表，下次这一单直接用这份长相',
        );
      }
      toastr.success(
        `已写入档案映射 —— ${parts.join('；')}。`
        + '可在「渠道 → DSH 写手 → 档案映射」里改指向或删除。',
        '柏宝绘',
      );
    }
    // DSH 侧新建档案（桥接 2.24.0）：查表查不到的人，DSH 按正文起草了一块外貌写进自己的
    // identities/<id>.md。那不是「校验过的规范外观」，是模型起稿 —— 必须说清「去改哪里」，
    // 否则用户会以为这是官方设定，下张图继续用一块没人看过的东西。
    const createdArchives = dshAutoCast?.created ?? [];
    if (createdArchives.length) {
      toastr.info(
        `DSH 给 ${createdArchives.map(item => `${item.label}（${item.charId}）`).join('、')}`
        + ' 新建了档案：动漫表里没有这几个人，形象块是按正文起草的。'
        + '要改就打开 DSH 配置台「角色」页改 char_block（改完自动建档标记会清掉）；不想要就在那张卡上停用或删除。',
        '柏宝绘',
      );
    }
    result.revoke();
    // finalPrompt 已经通过 onPrompt 在请求前落账,这里再带一次是同源的幂等补录:
    // 万一 onPrompt 那条路径被 safeHistory 吞掉,成功路径仍能把全文补上。
    if (historyId !== null) {
      safeHistory(() => finishImage(historyId!, { finalPrompt, finalNegative }));
    }
    // 先清运行态再重水合:重水合会重建本组件,清完才不会带着 generating 复活
    clearGen(slot, token);
    const ctx = getContext();
    if (ctx) hydrateMessage(job.messageId, ctx);
  } catch (e) {
    const aborted = e instanceof DOMException && e.name === 'AbortError';
    if (historyId !== null) {
      safeHistory(() => failImage(historyId!, e instanceof Error ? e.message : String(e), aborted));
    }
    if (aborted) {
      clearGen(slot, token);
    } else {
      failGen(slot, token, e instanceof Error ? e.message : String(e));
    }
  }
}

function cancel(): void {
  cancelGen(key.value);
}

function openImage(): void {
  const entry = shownEntry.value;
  if (!entry) return;
  // 就地取值:灯箱挂在插件 shadow root,**活得比本卡片长**——任一兄弟槽位出图都会
  // 重水合销毁本组件,而灯箱还开着。回调里再读 props 就是读已销毁实例,故全部先快照。
  const at = { messageId: props.messageId, swipeId: props.swipeId };
  openLightbox({
    src: entry.path,
    prompt: lightboxPrompt.value,
    filename: downloadFileName(entry),
    onDelete: () => void removeEntry(entry, at),
  });
}

/**
 * 打开提示词编辑弹窗。与灯箱同一条纪律:弹窗挂插件 shadow root、**活得比本卡片长**,
 * 楼层坐标与内容一律先快照(任一兄弟槽位出图都会重水合销毁本组件)。
 * 提示词的真源是正文,故写回与后续重水合都在 promptEditor.ts 里做,本组件不参与。
 */
function openEditor(): void {
  openPromptEditor({
    at: {
      chatId: props.chatId,
      messageId: props.messageId,
      swipeId: props.swipeId,
      seq: props.seq,
      rawTag: props.tag,
    },
    // dsh 必须带进来:占位卡片上它才是真正决定画面的那一段(弹窗里可编辑,见 PromptEditor)。
    // 漏了它等于「打开看一眼再保存」就把这条占位降级成空 tag(promptHash 也跟着变)
    content: {
      tag: props.prompt,
      dsh: props.dsh,
      nl: props.nl,
      negative: props.negative,
      characters: props.characters.map(character => ({ ...character })),
      size: props.size,
    },
    // 存活口径:文案要许诺「改回提示词即可找回」,被图库删掉的图找不回来,不能算进去
    historyCount: liveHistory.value.length,
    configured: configured.value,
  });
}

/**
 * 取消在途的「AI 重写提示词」。
 *
 * 入口在提示词编辑弹窗里(floor/promptEditor.ts),不在卡片上 —— 手改与 AI 改是同一件事。
 * 但**请求不属于那个弹窗**:用户关掉弹窗后重写照跑,故卡片这边仍要显示进度并留取消口,
 * 否则关了窗就只剩一张悄悄变化的图、没处叫停。展示态读 tagPlanState,中止靠 runner
 * 的每楼请求锁。
 */
function cancelReplan(): void {
  cancelFloorTags(props.messageId);
}

/** 删除当前展示的这一条结果(DESIGN-FLOOR-UI.md §8.2)。 */function removeCurrent(): void {
  const target = shownEntry.value;
  if (!target) return;
  void removeEntry(target, { messageId: props.messageId, swipeId: props.swipeId });
}

/**
 * 删除一条结果。楼层坐标由调用方传入而非现场读 props:
 * 本函数可能在组件销毁后才真正执行(灯箱回调 + 确认弹窗都是异步的)。
 */
async function removeEntry(
  target: BbiImageEntry,
  at: { messageId: number; swipeId: number },
): Promise<void> {
  const ok = await confirmDialog({
    title: '删除这张图',
    text: '将删除这张图的聊天记录，无法恢复；images 中的文件会一并删除，files 中的旧图保留。同一提示词的其它历史结果不受影响。',
    confirmText: '删除',
    tone: 'danger',
  });
  if (!ok) return;
  // stale 的图存在别的 hash 桶里,删除要用它自己的 promptHash,不能用当前 tag 的
  const bucketHash = promptHash(target.prompt);
  const removed = await deleteImageResult(
    at.messageId,
    at.swipeId,
    bucketHash,
    target.generationId,
  );
  if (!removed) {
    toastr.error('删除失败,聊天记录未能保存', '柏宝绘');
    return;
  }
  const ctx = getContext();
  if (ctx) hydrateMessage(at.messageId, ctx);
}

async function copyPrompt(): Promise<void> {
  await copyText(promptText.value, '提示词已复制');
}

/** 另存当前展示的这张图(与灯箱共用 download.ts,免得两份逻辑漂移)。 */
function downloadCurrent(): void {
  const entry = shownEntry.value;
  if (!entry) return;
  saveImageFile(entry.path, downloadFileName(entry));
}

// 提示词变更对账放 watch 而非 onMounted:差分水合(hydrate.ts)下同锚点卡片是
// props patch 而非重挂,onMounted 不会再跑;tag 一变必须立刻作废旧提示词的任务。
watch(hash, current => reconcileGen(key.value, current), { immediate: true });

onMounted(() => {
  // 「写入 tag 后自动生成图片」:本槽位带着标记水合挂载 → 消费标记并直接开始生成。
  // **标记一律先消费再判断**:留着它会在日后同槽位重现(比如用户删掉旧图)时被新卡片
  // 误认领,凭空开跑一次用户没点过的生成。判定本身抽成 shouldAutoGenerate 纯函数
  // (本组件没有单测,留在这儿锁不住),口径见 floor/autoGenerate.ts。
  // 未配置后端时不跑(卡片维持 pending,显示配置引导);标记同样已消费掉。
  if (!props.chatId) return;
  const mode = consumeAutoGenerate(props.chatId, props.messageId, props.swipeId, props.seq);
  if (!mode) return;
  if (!shouldAutoGenerate(mode, phase.value)) return;
  if (!configured.value) return;
  void generate();
});
</script>

<template>
  <!-- 沉浸式设计:图即卡片。无边框/无背景面板/无品牌栏,控件悬浮在图上,
       桌面 hover 浮现、触屏常驻淡显;提示词收进悬浮按钮唤起的面板,平时零占位。 -->
  <div
    class="bbi-figure"
    :data-phase="phase"
    :data-capped="displayMaxHeight ? '1' : ''"
    :style="displayMaxHeight ? { '--bbi-figure-max-h': `${displayMaxHeight}px` } : undefined"
  >
    <!-- 折叠态:收成一条细条,职责只有「占位 + 展开」——整条点击展开,
         生成中/出错在条上给状态但不放操作按钮(要操作先展开)。 -->
    <button
      v-if="collapsed"
      class="bbi-figure__bar"
      type="button"
      title="展开图片"
      @click="collapsed = false"
    >
      <span v-if="busy || planning" class="bbi-figure__bar-spin" aria-hidden="true" />
      <Icon v-else name="generate" :size="14" class="bbi-figure__bar-icon" />
      <span class="bbi-figure__bar-text" :data-error="phase === 'error' && !busy && !planning ? '1' : ''">
        {{ barText }}
      </span>
      <span v-if="liveHistory.length > 1 && !busy" class="bbi-figure__bar-count">
        {{ liveHistory.length }} 张
      </span>
      <Icon name="chevron" :size="13" class="bbi-figure__bar-chevron" />
    </button>

    <!-- 折叠容器:常驻 DOM(grid-template-rows 1fr→0fr 过渡做高度动画),折叠时只是
         高度归零 + 淡出,<img> 不卸载——展开瞬间图就在,不会重新发起请求。 -->
    <div class="bbi-figure__collapse" :data-collapsed="collapsed ? '1' : ''">
      <div class="bbi-figure__collapse-inner">
    <div class="bbi-figure__stage" :data-size="effectiveSize" :data-placeholder="imageSrc ? '' : '1'">
      <img
        v-if="imageSrc"
        class="bbi-figure__img"
        :src="imageSrc"
        alt="生图结果"
        @click="openImage"
        @error="onImageError"
      />

      <!-- 无图时的生成中:骨架微光扫过占位底 -->
      <div v-if="busy && !imageSrc" class="bbi-figure__skeleton" />

      <!-- 生成中遮罩:绝对定位盖在整个舞台上(有图=磨砂盖住旧图,无图=压住骨架)。
           居中 spinner + 状态 + 取消,不再像旧版那样作为 flex 子项跟图片并排互挤。 -->
      <div v-if="busy" class="bbi-figure__busy">
        <span class="bbi-figure__spin" />
        <span class="bbi-figure__busy-text">{{ statusLabel }}</span>
        <button class="bbi-figure__cancel" type="button" @click="cancel">取消</button>
      </div>

      <!-- 提示词重写遮罩(AI 重写提示词):还是同一张图,只盖一层进度与取消;
           与出图遮罩互斥(replan/generate 的守卫保证两者不同时在途) -->
      <div v-else-if="planning" class="bbi-figure__busy">
        <span class="bbi-figure__spin" />
        <span class="bbi-figure__busy-text">AI 重写提示词…</span>
        <button class="bbi-figure__cancel" type="button" @click="cancelReplan">取消</button>
      </div>

      <!-- 无图且空闲:生成入口 / 配置引导 -->
      <div v-if="!imageSrc && !busy" class="bbi-figure__pending">
        <!-- 两态互斥,别把它们写成并列的 v-if / v-else-if 链:占位撞本地渠道时给的是
             「说明 + 一键切换」,其余情况给「生成按钮 或 配置引导」,两组内部结构不同。 -->
        <template v-if="dshNeedsBridge">
          <p class="bbi-figure__hint">{{ DSH_NEEDS_BRIDGE_HINT }}</p>
          <p class="bbi-figure__hint">当前出图渠道是「{{ activeChannelLabel }}」，读不懂占位。</p>
          <button class="bbi-figure__generate" type="button" @click="switchToDsh">
            <Icon name="plug" :size="15" />
            改用 DSH 写手出图
          </button>
        </template>
        <template v-else>
          <button v-if="configured" class="bbi-figure__generate" type="button" @click="generate()">
            <Icon name="palette" :size="15" />
            {{ phase === 'error' ? '重试' : isDshSlot ? '交给 DSH 出图' : '生成图片' }}
          </button>
          <p v-else class="bbi-figure__hint">{{ pendingHint }}</p>
        </template>
        <!-- 占位卡片副标题:说清这张不是直接出图,而是把散文交给 DSH 写串。
             不加这一行,用户看到一张只有「生成图片」的空白卡片会以为是坏了。 -->
        <p v-if="configured && dshSubtitle && !dshNeedsBridge" class="bbi-figure__hint">{{ dshSubtitle }}</p>
      </div>

      <!-- 提示词已改:角标提示,不再整图压暗 -->
      <span v-if="isStale && !busy && !planning" class="bbi-figure__badge">旧提示词</span>

      <!-- 悬浮操作组:⋯ 收纳钮钉在右上角常驻淡显;桌面 hover、触屏点开,菜单都在其左侧横向排开
           (窄图放不下就折行),点任意操作后自动收起(图片平时只有一颗小点) -->
      <span v-if="!busy && !planning" class="bbi-figure__actions" :data-open="menuOpen ? '1' : ''">
        <button
          class="bbi-fab bbi-figure__more"
          type="button"
          title="更多操作"
          :aria-expanded="menuOpen"
          @click="menuOpen = !menuOpen"
        >
          <Icon name="more" :size="15" />
        </button>
        <span class="bbi-figure__menu">
          <button
            class="bbi-fab"
            type="button"
            title="折叠图片"
            @click="menuOpen = false; collapsed = true"
          >
            <Icon name="chevron" :size="15" style="transform: rotate(180deg)" />
          </button>
          <button
            v-if="shownEntry"
            class="bbi-fab"
            type="button"
            :disabled="!configured"
            :title="configured ? '重绘' : '请先在柏宝绘「渠道」页完成配置'"
            @click="onRegenerate"
          >
            <Icon name="refresh" :size="15" />
          </button>
          <button
            v-if="shownEntry"
            class="bbi-fab"
            type="button"
            title="下载这张图"
            @click="menuOpen = false; downloadCurrent()"
          >
            <Icon name="download" :size="15" />
          </button>
          <button
            v-if="shownEntry"
            class="bbi-fab bbi-fab--danger"
            type="button"
            title="删除这张图"
            @click="menuOpen = false; removeCurrent()"
          >
            <Icon name="trash" :size="15" />
          </button>
          <button
            class="bbi-fab"
            type="button"
            title="编辑提示词"
            @click="menuOpen = false; openEditor()"
          >
            <Icon name="edit" :size="15" />
          </button>
          <button
            v-if="promptText"
            class="bbi-fab"
            :class="{ 'bbi-fab--on': promptOpen }"
            type="button"
            title="查看提示词"
            :aria-expanded="promptOpen"
            @click="menuOpen = false; promptOpen = !promptOpen"
          >
            <Icon name="text" :size="15" />
          </button>
        </span>
      </span>

      <!-- 翻页器:叠在图片右下角的胶囊 -->
      <span v-if="pageable" class="bbi-figure__pager">
        <button class="bbi-figure__pager-btn" type="button" :disabled="index <= 0" @click="index--">◀</button>
        <span class="bbi-figure__pager-count">{{ index + 1 }}/{{ liveHistory.length }}</span>
        <button
          class="bbi-figure__pager-btn"
          type="button"
          :disabled="index >= liveHistory.length - 1"
          @click="index++"
        >
          ▶
        </button>
      </span>
    </div>

    <!-- 状态行:仅出错 / 提示词已改时出现,平时零占位 -->
    <p v-if="phase === 'error'" class="bbi-figure__status bbi-figure__status--error">
      {{ error
      }}<button v-if="configured" class="bbi-figure__retry" type="button" @click="retryLast()">
        重试
      </button>
    </p>
    <p v-else-if="isStale && !busy && !planning" class="bbi-figure__status bbi-figure__status--warn">
      提示词已修改,上图由旧提示词生成;点右上角重绘按新提示词出图
    </p>
    <!-- 文件被删(通常是在图库里删的):记录还在但图没了,明说一句免得像凭空丢图 -->
    <p v-else-if="filesGone" class="bbi-figure__status bbi-figure__status--warn">
      图片文件已删除(在图库里删掉了);可点上方重新生成
    </p>

    <!-- 重新生图的修改意见（桥接 2.26.0）：点右上角重绘时弹出；留空 = 原样重画 -->
    <div v-if="reviseOpen" class="bbi-figure__revise">
      <div class="bbi-figure__revise-head">
        <span class="bbi-figure__revise-title">重新生图</span>
        <span class="bbi-figure__revise-sub">写要改什么；留空 = 原样重画</span>
      </div>
      <textarea
        v-model="reviseText"
        class="bbi-figure__revise-input"
        rows="2"
        placeholder="例：换成夜晚的灯光；表情再害羞一点；镜头拉近到上半身"
        @keydown.ctrl.enter.prevent="submitRevise"
      ></textarea>
      <div class="bbi-figure__revise-actions">
        <button class="bbi-figure__revise-btn" type="button" @click="reviseOpen = false">取消</button>
        <button
          class="bbi-figure__revise-btn bbi-figure__revise-btn--primary"
          type="button"
          @click="submitRevise"
        >
          {{ reviseText.trim() ? '按这条重画' : '原样重画' }}
        </button>
      </div>
    </div>

    <!-- 提示词面板:悬浮 文本按钮唤起,复制按钮跟着面板走 -->
    <div v-if="promptOpen && promptText" class="bbi-figure__prompt-box">
      <pre class="bbi-figure__prompt">{{ promptText }}</pre>
      <button class="bbi-figure__prompt-copy" type="button" title="复制提示词" @click="copyPrompt">
        <Icon name="copy" :size="14" />
      </button>
    </div>
      </div>
    </div>
  </div>
</template>
