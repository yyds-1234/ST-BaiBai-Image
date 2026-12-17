import { describe, expect, it } from 'vitest';

import { redoPlan } from './redoPlan';

/** 「重新生图」给 generate() 的选项：与阅读器同口径的 regenerate 判定。 */
describe('redoPlan：重绘口径', () => {
  it('同一帧重绘（有图、提示词没改）→ regenerate:true，意见 trim 后带上', () => {
    expect(redoPlan('  把灯光换成夜晚  ', false)).toEqual({ revision: '把灯光换成夜晚', regenerate: true });
  });

  it('留空 = 原样重出：regenerate:true，revision 不发', () => {
    expect(redoPlan('   ', false)).toEqual({ revision: undefined, regenerate: true });
  });

  it('卡片显示的是旧提示词的图（stale）→ 不发 regenerate（拿新占位画第一张）', () => {
    expect(redoPlan('镜头拉近', true)).toEqual({ revision: '镜头拉近', regenerate: false });
    expect(redoPlan('', true)).toEqual({ revision: undefined, regenerate: false });
  });
});
