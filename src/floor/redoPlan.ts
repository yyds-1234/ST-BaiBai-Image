/**
 * 「重新生图」弹框提交时给 generate() 的选项（DSH 渠道的 regenerate 口径）。
 *
 * 与阅读器一致：同一帧再出一张 = `regenerate: true`（+ 修改意见 `revision`）。
 * 但柏宝绘的卡片在**提示词已改**时会继续显示旧提示词的图（Card.vue 的 isStale）——
 * 这时点重绘是拿新占位画第一张：必须发 scene、**不发** regenerate，
 * 否则会话会按上一版改，新占位永远不生效。
 *
 * 抽成纯函数是为了把这条判据钉在单测里（Card.vue 自己没有单测）。
 *
 * @param text 修改意见原文（这里 trim；留空 = 原样重出）
 * @param stale 当前展示的图是否属于旧提示词（Card.vue 的 isStale）
 */
export function redoPlan(text: string, stale: boolean): { revision?: string; regenerate: boolean } {
  const revision = String(text ?? '').trim() || undefined;
  return { revision, regenerate: !stale };
}
