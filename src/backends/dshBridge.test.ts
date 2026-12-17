import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { detectDshCast, generateDshImage, getDshIdentity, listDshIdentities, probeDshBridge, reloginDshWeb, saveDshIdentity, searchDshCatalog, type DshBridgeConn } from '@/backends/dshBridge';

/**
 * DSH 桥接后端的契约（见 docs/DSH-BRIDGE-PROTOCOL.md v2）：
 *
 * - 出图是**异步任务**：POST 回 202 + jobId，结果靠 GET /job/{id} 轮询取；
 * - 成功 → dataURL；LINT_BLOCKED → 带 code 的错（不回落）；超时 → COMFY_UNAVAILABLE；
 * - images 为空 → NO_IMAGE；任务不存在 → NO_SUCH_JOB。
 *
 * 为什么这些必须逐条测：每一种失败在卡片上是**不同的一句话**，混了就等于骗用户
 * （「DSH 连不上 ComfyUI」与「DSH 自查没通过」是完全不同的处置）。
 */

function conn(overrides: Partial<DshBridgeConn> = {}): DshBridgeConn {
  return {
    url: 'http://127.0.0.1:3080/story-image-bridge',
    token: '',
    timeoutMs: 180000,
    configSet: '',
    count: 1,
    ...overrides,
  };
}

const VALUES = { scene: '傍晚的天台，林夏靠着栏杆回头', size: 'portrait' as const, seed: 12345 };

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** 一次成功的 202 入队回包。 */
function accepted(jobId = 'sj-0123456789ab'): Response {
  return jsonResponse(202, { ok: true, jobId, status: 'queued', pollAfterMs: 300 });
}

/** 一份 done 的结果体（协议 §4）。 */
function doneResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: true,
    jobId: 'sj-0123456789ab',
    status: 'done',
    elapsedMs: 47300,
    requestId: 'sj-0123456789ab',
    result: {
      prompt: 'masterpiece, 1girl, rooftop, backlight',
      negative: 'blurry',
      scene: '傍晚的天台，林夏靠着栏杆回头',
      configSet: 'anime-ob',
      line: 'anime',
      characters: ['linxia'],
      characterSource: 'auto',
      lint: { warns: [], infos: [], skipped: null },
      images: [{ base64: 'iVBORw0KGgo=', mediaType: 'image/png', width: 832, height: 1216, seed: 999 }],
      requestId: 'sj-0123456789ab',
      ...overrides,
    },
  };
}

/**
 * 按调用顺序排好的 fetch 假实现：
 * 第一次 POST /generate，之后每次 GET /job/{id}。
 */
function respondWith(...responses: Response[]): void {
  for (const response of responses) fetchMock.mockResolvedValueOnce(response);
}

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => vi.unstubAllGlobals());

describe('generateDshImage（协议 v2：入队 + 轮询）', () => {
  it('POST 回 202 后轮询到 done，把纯 base64 拼成 dataURL', async () => {
    respondWith(accepted(), jsonResponse(200, doneResult()));

    const result = await generateDshImage(conn(), VALUES);

    expect(result.url).toBe('data:image/png;base64,iVBORw0KGgo=');
    expect(result.format).toBe('png');
    // 文件名用 jobId：同一次任务重试时不会撞名，也便于回头查 DSH 的 runs。
    expect(result.filename).toBe('dsh-sj-0123456789ab.png');
    expect(() => result.revoke()).not.toThrow();
    expect(result).toMatchObject({
      width: 832,
      height: 1216,
      prompt: 'masterpiece, 1girl, rooftop, backlight',
      negative: 'blurry',
      scene: '傍晚的天台，林夏靠着栏杆回头',
      requestId: 'sj-0123456789ab',
    });
  });

  it('请求体走协议字段，空配置集/空负面不发（发空串会被当成显式要求）', async () => {
    respondWith(accepted(), jsonResponse(200, doneResult()));

    await generateDshImage(conn({ token: 'secret' }), {
      ...VALUES,
      roles: [{ name: '林夏', charBlock: '1girl, long black hair' }],
      source: { chatId: 'st-abc', messageId: 42, slot: 0 },
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:3080/story-image-bridge/generate');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['x-bbi-token']).toBe('secret');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      scene: VALUES.scene,
      size: 'portrait',
      seed: 12345,
      count: 1,
      roles: [{ name: '林夏', charBlock: '1girl, long black hair' }],
      source: { chatId: 'st-abc', messageId: 42, slot: 0 },
    });
    expect(body.configSet).toBeUndefined();
    expect(body.negative).toBeUndefined();
    // 只给块时**不发** characters：空数组等于声明「这单没有要查档案的人」，
    // 老 DSH 收到它会走「零个角色」那条路（图里就没脸了）。
    expect(body.characters).toBeUndefined();
  });

  it('剧情上下文按 story 发；空串整个不发（老插件忽略未知字段，行为不变）', async () => {
    respondWith(accepted(), jsonResponse(200, doneResult()));

    await generateDshImage(conn(), { ...VALUES, story: '  她推门进去，暖气涌上来。  ' });
    const withStory = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)) as Record<string, unknown>;
    expect(withStory.story).toBe('她推门进去，暖气涌上来。');

    fetchMock.mockClear();
    respondWith(accepted(), jsonResponse(200, doneResult()));
    await generateDshImage(conn(), { ...VALUES, story: '   ' });
    const without = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)) as Record<string, unknown>;
    expect(without.story).toBeUndefined();
  });

  it('档案映射与角色块同时发（协议 §3.1 两条通道并行）', async () => {
    respondWith(accepted(), jsonResponse(200, doneResult()));

    await generateDshImage(conn({ configSet: 'moss-real' }), {
      ...VALUES,
      characters: ['林夏：26-小静'],
      roles: [{ name: '许梨', charBlock: '1girl, silver hair' }],
    });

    const body = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)) as Record<string, unknown>;
    expect(body.characters).toEqual(['林夏：26-小静']);
    expect(body.roles).toEqual([{ name: '许梨', charBlock: '1girl, silver hair' }]);
    expect(body.configSet).toBe('moss-real');
  });

  it('轮询打到 /job/{jobId} 上，方法 GET', async () => {
    respondWith(accepted('sj-aaaaaaaaaaaa'), jsonResponse(200, doneResult()));

    await generateDshImage(conn(), VALUES);

    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:3080/story-image-bridge/job/sj-aaaaaaaaaaaa');
    expect(init.method).toBe('GET');
  });

  it('中间态会继续轮询（queued → writing → rendering → done）', async () => {
    respondWith(
      accepted(),
      jsonResponse(200, { ok: true, jobId: 'sj-0123456789ab', status: 'queued', elapsedMs: 100 }),
      jsonResponse(200, { ok: true, jobId: 'sj-0123456789ab', status: 'writing', requestId: 'sj-0123456789ab', elapsedMs: 2000 }),
      jsonResponse(200, { ok: true, jobId: 'sj-0123456789ab', status: 'rendering', elapsedMs: 30000 }),
      jsonResponse(200, doneResult()),
    );

    const stages: string[] = [];
    const result = await generateDshImage(conn(), VALUES, undefined, {
      onStage: stage => stages.push(stage),
    });

    expect(result.url).toContain('data:image/png;base64,');
    // 入队一次 + 三个中间态 + done
    expect(stages).toEqual(['queue', 'queued', 'writing', 'rendering', 'done']);
  });

  it('onProgress 每次轮询都带上 status / requestId / elapsedMs', async () => {
    respondWith(
      accepted(),
      jsonResponse(200, { ok: true, status: 'writing', stage: 'writing', progress: '写串中', requestId: 'sj-0123456789ab', elapsedMs: 5000 }),
      jsonResponse(200, doneResult()),
    );

    const seen: { status: string; requestId: string }[] = [];
    await generateDshImage(conn(), VALUES, undefined, {
      onProgress: info => seen.push({ status: info.status, requestId: info.requestId }),
    });

    expect(seen[0]).toEqual({ status: 'writing', requestId: 'sj-0123456789ab' });
    expect(seen[seen.length - 1]?.status).toBe('done');
  });

  it('基址带尾斜杠也能拼出同一个路径', async () => {
    respondWith(accepted(), jsonResponse(200, doneResult()));
    await generateDshImage(conn({ url: 'http://127.0.0.1:3080/story-image-bridge/' }), VALUES);
    expect((fetchMock.mock.calls[0] as [string])[0]).toBe(
      'http://127.0.0.1:3080/story-image-bridge/generate',
    );
  });

  it('入队被 LINT_BLOCKED 拒（422）：code 挂到 error 上，文案用服务端的人话', async () => {
    respondWith(
      jsonResponse(422, {
        ok: false,
        code: 'LINT_BLOCKED',
        error: '自查未通过：size-conflict（同一张图两个互斥景别）',
      }),
    );

    const error = (await generateDshImage(conn(), VALUES).catch(e => e)) as Error & { code?: string };
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe('LINT_BLOCKED');
    expect(error.message).toBe('自查未通过：size-conflict（同一张图两个互斥景别）');
  });

  it('任务跑起来之后失败（status:failed）→ 带服务端的 code 与原因', async () => {
    respondWith(
      accepted(),
      jsonResponse(200, {
        ok: true,
        jobId: 'sj-0123456789ab',
        status: 'failed',
        code: 'LINT_BLOCKED',
        error: '自查未通过：跨层复述',
        elapsedMs: 30000,
      }),
    );

    const error = (await generateDshImage(conn(), VALUES).catch(e => e)) as Error & { code?: string };
    expect(error.code).toBe('LINT_BLOCKED');
    expect(error.message).toBe('自查未通过：跨层复述');
  });

  it('认不出的失败 code 收敛成 INTERNAL（不让第三方 error.code 冒充协议码）', async () => {
    respondWith(
      accepted(),
      jsonResponse(200, { ok: true, status: 'failed', code: 'EPIPE', error: '管道断了' }),
    );
    const error = (await generateDshImage(conn(), VALUES).catch(e => e)) as Error & { code?: string };
    expect(error.code).toBe('INTERNAL');
    expect(error.message).toBe('管道断了');
  });

  it('job 超过保留期（404）→ NO_SUCH_JOB，并停止轮询', async () => {
    respondWith(accepted(), jsonResponse(404, { ok: false, code: 'NO_SUCH_JOB', error: '没有这个任务' }));
    const error = (await generateDshImage(conn(), VALUES).catch(e => e)) as Error & { code?: string };
    expect(error.code).toBe('NO_SUCH_JOB');
    // 一次 POST + 一次 GET（404 那下），没有继续打
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('认证失败按 HTTP 401 兜底成 UNAUTHORIZED', async () => {
    respondWith(new Response('', { status: 401 }));
    const error = (await generateDshImage(conn(), VALUES).catch(e => e)) as Error & { code?: string };
    expect(error.code).toBe('UNAUTHORIZED');
  });

  it('超时按 COMFY_UNAVAILABLE 处理（POST 挂住不返回）', async () => {
    fetchMock.mockImplementationOnce(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
    );

    const error = (await generateDshImage(conn({ timeoutMs: 1000 }), VALUES).catch(e => e)) as
      & Error & { code?: string };
    expect(error.code).toBe('COMFY_UNAVAILABLE');
    expect(error.message).toContain('超时');
  }, 10000);

  it('轮询阶段的超时也会停下来（不会永远轮）', async () => {
    // 入队成功，之后每次都回 writing —— 靠 timeoutMs 收口。
    fetchMock.mockResolvedValueOnce(accepted());
    fetchMock.mockImplementation(() =>
      Promise.resolve(jsonResponse(200, { ok: true, status: 'writing', elapsedMs: 1 })),
    );

    const error = (await generateDshImage(conn({ timeoutMs: 1200 }), VALUES).catch(e => e)) as
      & Error & { code?: string };
    expect(error.code).toBe('COMFY_UNAVAILABLE');
    expect(error.message).toContain('超时');
    // 报错里要带上最后停在哪个状态，否则运维只知道「超时」不知道卡在哪。
    expect(error.message).toContain('writing');
  }, 15000);

  it('外部取消原样抛出，不伪装成超时', async () => {
    fetchMock.mockImplementationOnce(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
    );
    const controller = new AbortController();
    const pending = generateDshImage(conn(), VALUES, controller.signal);
    controller.abort();
    const error = (await pending.catch(e => e)) as Error & { code?: string };
    expect(error.name).toBe('AbortError');
    // 不能被伪装成 DSH 的任何一个错误码：DOMException 自带的数字 code(20) 不算
    expect(typeof error.code).not.toBe('string');
  });

  it('done 但 images 为空 → NO_IMAGE（不能落一张空卡片）', async () => {
    respondWith(accepted(), jsonResponse(200, { ok: true, status: 'done', result: { images: [] } }));
    const error = (await generateDshImage(conn(), VALUES).catch(e => e)) as Error & { code?: string };
    expect(error.code).toBe('NO_IMAGE');
  });

  it('多张时只取第一张，不把候选塞进同一个槽位', async () => {
    respondWith(
      accepted(),
      jsonResponse(200, {
        ok: true,
        status: 'done',
        result: {
          images: [
            { base64: 'FIRST', mediaType: 'image/png' },
            { base64: 'SECOND', mediaType: 'image/png' },
          ],
        },
      }),
    );
    const result = await generateDshImage(conn(), VALUES);
    expect(result.url).toBe('data:image/png;base64,FIRST');
  });

  it('没填地址 / 空画面描述立刻报错，不发请求', async () => {
    await expect(generateDshImage(conn({ url: '' }), VALUES)).rejects.toThrow('DSH 桥接地址');
    await expect(generateDshImage(conn(), { ...VALUES, scene: '   ' })).rejects.toThrow(
      '画面描述不能为空',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('重绘（regenerate:true）允许不带 scene：只发 regenerate + revision（与阅读器同字段）', async () => {
    respondWith(accepted(), jsonResponse(200, doneResult()));
    await generateDshImage(conn(), { ...VALUES, scene: '', revision: '换成雨夜', regenerate: true });
    const body = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)) as Record<string, unknown>;
    expect(body.regenerate).toBe(true);
    expect(body.revision).toBe('换成雨夜');
    expect(body.scene).toBeUndefined();
  });

  it('重绘时即使调用方带了 scene / story 也不发：会话消息只留改稿要求 / 原样重出', async () => {
    respondWith(accepted(), jsonResponse(200, doneResult()));
    await generateDshImage(conn(), { ...VALUES, story: '前情', regenerate: true });
    const body = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)) as Record<string, unknown>;
    expect(body.regenerate).toBe(true);
    expect(body.scene).toBeUndefined();
    expect(body.story).toBeUndefined();
  });

  it('首发（不带 regenerate）照旧带 scene，且不发 regenerate 字段', async () => {
    respondWith(accepted(), jsonResponse(200, doneResult()));
    await generateDshImage(conn(), VALUES);
    const body = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)) as Record<string, unknown>;
    expect(body.regenerate).toBeUndefined();
    expect(body.scene).toBe(VALUES.scene);
  });
});

describe('autoCast（自动认角色，协议 §3.1 / 2.14.0）', () => {
  it('开关原样发出去：false 也要发，不能被当成「没填」', async () => {
    respondWith(accepted(), jsonResponse(200, doneResult()));
    await generateDshImage(conn(), { ...VALUES, autoCast: false });
    const body = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)) as Record<string, unknown>;
    // 不发 = 按 DSH 配置走（默认 smart）。用户关掉却仍被认人，是最难解释的一种行为。
    expect(body.autoCast).toBe(false);
  });

  it('没填就不发（老插件收到未知字段没问题，但也别多发）', async () => {
    respondWith(accepted(), jsonResponse(200, doneResult()));
    await generateDshImage(conn(), VALUES);
    const body = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)) as Record<string, unknown>;
    expect(body.autoCast).toBeUndefined();
  });

  it('修改意见（2.26.0）：有字才发，留空就整个字段不出现', async () => {
    // 有字：原样发 —— 写手的 `## 修改要求` 就是照着这一句写的。
    respondWith(accepted(), jsonResponse(200, doneResult()));
    await generateDshImage(conn(), { ...VALUES, revision: '  换成夜晚的灯光  ' });
    const sent = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)) as Record<string, unknown>;
    expect(sent.revision).toBe('换成夜晚的灯光');

    // 留空：不发。发空串等于声明「这一单有修改意见但内容是空的」，写手会多读一个空小标题。
    fetchMock.mockClear();
    respondWith(accepted(), jsonResponse(200, doneResult()));
    await generateDshImage(conn(), { ...VALUES, revision: '   ' });
    const blank = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)) as Record<string, unknown>;
    expect(blank.revision).toBeUndefined();
  });

  it('回包里的 autoCast 与 catalogCharacters 折出来（谁认出来的、谁是动漫表来的）', async () => {
    respondWith(accepted(), jsonResponse(200, doneResult({
      characters: [],
      characterSource: 'none',
      catalogCharacters: ['胡桃：hu tao (genshin impact)'],
      autoCast: {
        source: 'smart',
        characters: ['胡桃：hu tao (genshin impact)'],
        notes: ['自动认角色：正文里出现「胡桃」→ 动漫表 hu tao (genshin impact)'],
      },
    })));
    const result = await generateDshImage(conn(), VALUES);
    expect(result.autoCast).toEqual({
      source: 'smart',
      characters: ['胡桃：hu tao (genshin impact)'],
      picks: [],
      notes: ['自动认角色：正文里出现「胡桃」→ 动漫表 hu tao (genshin impact)'],
    });
    expect(result.catalogCharacters).toEqual(['胡桃：hu tao (genshin impact)']);
  });

  it('picks（2.15.0 / 2.16.0 带 line）折出「中文名 + 查表引用 + 该绑的线」，形状坏的项丢掉', async () => {
    respondWith(accepted(), jsonResponse(200, doneResult({
      line: 'moss-anime',
      autoCast: {
        source: 'smart',
        characters: ['胡桃：hu tao (genshin impact)'],
        picks: [
          { label: '胡桃', ref: 'hu tao (genshin impact)', kind: 'catalog', source: 'smart', line: 'moss-anime' },
          // 通用档案：DSH 回的 line 是空串（哪条线都能用），客户端要照抄、别自己绑线。
          { label: '小静', ref: '26-小静', kind: 'archive', source: 'mechanical', line: '' },
          // 缺 kind / 缺 ref 的坏项：客户端拿去建档会建出一条指向空串的映射。
          { label: '无主', ref: '', kind: 'catalog' },
          { label: '无类别', ref: 'someone', kind: 'nonsense' },
          'junk',
        ],
        notes: [],
      },
    })));
    const result = await generateDshImage(conn(), VALUES);
    expect(result.autoCast?.picks).toEqual([
      { label: '胡桃', ref: 'hu tao (genshin impact)', kind: 'catalog', source: 'smart', line: 'moss-anime' },
      { label: '小静', ref: '26-小静', kind: 'archive', source: 'mechanical', line: '' },
    ]);
    // 自动建档的兜底线必须是真正生效的那条：请求里的 configSet 可能只是空串（跟随 DSH 默认集）。
    expect(result.line).toBe('moss-anime');
  });

  it('老插件（2.15.0，picks 不带 line）→ line 归一成空串，不编一条线出来', async () => {
    respondWith(accepted(), jsonResponse(200, doneResult({
      line: 'moss-anime',
      autoCast: {
        source: 'mechanical',
        characters: ['胡桃：hu tao (genshin impact)'],
        picks: [{ label: '胡桃', ref: 'hu tao (genshin impact)', kind: 'catalog', source: 'mechanical' }],
        notes: [],
      },
    })));
    const result = await generateDshImage(conn(), VALUES);
    expect(result.autoCast?.picks).toEqual([
      { label: '胡桃', ref: 'hu tao (genshin impact)', kind: 'catalog', source: 'mechanical', line: '' },
    ]);
  });

  it('autoCast 形状坏了当没有（一份坏账不该让整张图失败）', async () => {
    respondWith(accepted(), jsonResponse(200, doneResult({
      autoCast: { source: 'smart', characters: [], notes: 'oops' },
      catalogCharacters: ['', '  '],
    })));
    const result = await generateDshImage(conn(), VALUES);
    expect(result.autoCast).toBeUndefined();
    expect(result.catalogCharacters).toEqual([]);
  });
});

describe('detectDshCast（试跑自动认角色，POST /cast/detect）', () => {
  it('POST 正文与线，把认出来的人与说明原样带回来', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, {
      ok: true,
      line: 'moss-anime',
      mode: 'smart',
      source: 'smart',
      characters: ['胡桃：hu tao (genshin impact)'],
      picks: [
        { label: '胡桃', ref: 'hu tao (genshin impact)', kind: 'catalog', source: 'smart', line: 'moss-anime' },
        // 缺 kind 的坏项要被丢掉：面板不能显示一条「胡桃 → 空」的映射。
        { label: '坏项', ref: 'x', kind: 'nonsense' },
      ],
      notes: ['自动认角色：正文里出现「胡桃」→ 动漫表 hu tao (genshin impact)'],
      catalog: true,
    }));

    const result = await detectDshCast(conn({ configSet: 'moss-anime' }), {
      scene: '胡桃靠在柱子上打哈欠。',
      configSet: 'moss-anime',
      autoCast: true,
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:3080/story-image-bridge/cast/detect');
    expect(init.method).toBe('POST');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.scene).toBe('胡桃靠在柱子上打哈欠。');
    expect(body.configSet).toBe('moss-anime');
    expect(body.autoCast).toBe(true);
    expect(result).toEqual({
      line: 'moss-anime',
      mode: 'smart',
      source: 'smart',
      characters: ['胡桃：hu tao (genshin impact)'],
      picks: [{ label: '胡桃', ref: 'hu tao (genshin impact)', kind: 'catalog', source: 'smart', line: 'moss-anime' }],
      notes: ['自动认角色：正文里出现「胡桃」→ 动漫表 hu tao (genshin impact)'],
      catalog: true,
    });
  });

  it('空正文立刻报错，不发请求（试跑按钮置灰之后的第一道闸）', async () => {
    await expect(detectDshCast(conn(), { scene: '   ' })).rejects.toThrow('先给一段正文');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('404 = 对面插件太旧，说清要 2.14.0，而不是「网络不通」', async () => {
    fetchMock.mockResolvedValueOnce(new Response('', { status: 404 }));
    const error = (await detectDshCast(conn(), { scene: '胡桃在窗边' }).catch(e => e)) as Error & { code?: string };
    expect(error.code).toBe('BAD_REQUEST');
    expect(error.message).toContain('2.14.0');
  });

  it('服务端的 400 原样透传（比如那条线被停用）', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(400, {
      ok: false,
      code: 'BAD_REQUEST',
      error: '配置集 "moss-anime" 已被停用：先在配置台打开它的开关',
    }));
    const error = (await detectDshCast(conn(), { scene: '胡桃在窗边' }).catch(e => e)) as Error & { code?: string };
    expect(error.code).toBe('BAD_REQUEST');
    expect(error.message).toContain('已被停用');
  });
});

describe('probeDshBridge', () => {
  it('回传版本、协议号、llm 可用性与配置集清单', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        ok: true,
        protocol: 2,
        version: '1.0.0',
        llm: { available: true, provider: 'deepseek-official', model: 'deepseek-v4.1-flash', mode: 'session' },
        configSets: ['anime-ob', 'moss-real'],
        defaultConfigSet: 'anime-ob',
        promptMaxChars: 4000,
      }),
    );
    const health = await probeDshBridge(conn());
    expect(health).toEqual({
      ok: true,
      protocol: 2,
      version: '1.0.0',
      llmAvailable: true,
      configSets: ['anime-ob', 'moss-real'],
      defaultConfigSet: 'anime-ob',
      // 老插件没有这个字段 → 空数组（面板据此把「动漫角色」那半边说清楚，而不是让人选完才发现发不出去）
      catalogLines: [],
      // 老插件也没有自动认角色（2.14.0）→ 空串；面板据此提示「升级才有」，而不是给一个假的开关
      autoCast: '',
      promptMaxChars: 4000,
    });
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toBe('http://127.0.0.1:3080/story-image-bridge/health');
  });

  it('查动漫表的线随探活回来（面板据此提示哪条线能映射动漫角色）', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        ok: true,
        protocol: 2,
        version: '1.0.0',
        llm: { available: true },
        configSets: ['moss-anime', 'moss-real'],
        defaultConfigSet: 'moss-real',
        catalogLines: ['moss-anime'],
        autoCast: 'smart',
      }),
    );
    const health = await probeDshBridge(conn());
    expect(health.catalogLines).toEqual(['moss-anime']);
    // 自动认角色的默认档位（2.14.0）：面板要能说出「现在这条线认到什么程度」。
    expect(health.autoCast).toBe('smart');
  });

  it('老版本（没有 protocol 字段）按 1 处理，面板据此提示升级', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { ok: true, version: '0.9.0', llm: { available: true }, configSets: [] }),
    );
    const health = await probeDshBridge(conn());
    expect(health.protocol).toBe(1);
  });

  it('llm.available=false 仍是 200 —— 通道通但写不了串，面板要能分开说', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { ok: true, protocol: 2, version: '1.0.0', llm: { available: false }, configSets: [] }),
    );
    const health = await probeDshBridge(conn());
    expect(health.ok).toBe(true);
    expect(health.llmAvailable).toBe(false);
  });

  it('连不上时抛 COMFY_UNAVAILABLE，但说的是「没拿到响应」而不是「超时」', async () => {
    // 浏览器里「跨源被围栏拒」与「DSH 没在跑」都长成这个 TypeError。以前一律报
    // 「连接 DSH 超时（15s）」，用户就去等 —— 而它压根不是超时，等多久都不会好。
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const error = (await probeDshBridge(conn()).catch(e => e)) as Error & { code?: string };
    expect(error.code).toBe('COMFY_UNAVAILABLE');
    expect(error.message).toContain('没拿到 DSH 的响应');
    expect(error.message).toContain('同源围栏');
    expect(error.message).toContain('Failed to fetch');
    expect(error.message).not.toContain('连接 DSH 超时');
  });
});

describe('listDshIdentities（档案清单，面板的「拉取」）', () => {
  it('GET /identities 并把摘要洗干净（缺字段的行不要）', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        ok: true,
        identities: [
          { charId: '26-小静', name: '小静', line: 'moss-real', aliases: ['瑶瑶', ''], blockChars: 1365 },
          { charId: '', name: '空 id', line: 'moss-real' },
          'junk',
        ],
      }),
    );
    const list = await listDshIdentities(conn());
    expect(list).toEqual([{ charId: '26-小静', name: '小静', line: 'moss-real', aliases: ['瑶瑶'], blockChars: 1365 }]);
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toBe('http://127.0.0.1:3080/story-image-bridge/identities');
  });

  it('404 = 对面插件太旧，给的是「去升级」而不是「网络不通」', async () => {
    fetchMock.mockResolvedValueOnce(new Response('', { status: 404 }));
    const error = (await listDshIdentities(conn()).catch(e => e)) as Error & { code?: string };
    expect(error.code).toBe('BAD_REQUEST');
    expect(error.message).toContain('2.7.0');
  });

  it('服务端的 500 原样透传它的原因（档案目录读不了要让人知道是目录问题）', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(500, { ok: false, code: 'INTERNAL', error: '角色档案目录读不了：EACCES' }),
    );
    const error = (await listDshIdentities(conn()).catch(e => e)) as Error & { code?: string };
    expect(error.code).toBe('INTERNAL');
    expect(error.message).toContain('EACCES');
  });
});


describe('getDshIdentity / saveDshIdentity（编辑一份档案，桥接 2.28.1）', () => {
  it('GET /identity?id= 把全文读回来（含 char_block 与别名）', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        ok: true,
        charId: '35-砚青',
        name: '砚青',
        aliases: ['Yanqing', ''],
        line: '',
        auto: true,
        inject: 'verbatim',
        source: 'auto',
        block: 'Yanqing. A male character.',
        blockChars: 26,
      }),
    );
    const full = await getDshIdentity(conn(), '35-砚青');
    expect(full).toEqual({
      charId: '35-砚青',
      name: '砚青',
      aliases: ['Yanqing'],
      line: '',
      auto: true,
      inject: 'verbatim',
      source: 'auto',
      block: 'Yanqing. A male character.',
      blockChars: 26,
    });
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toBe(
      'http://127.0.0.1:3080/story-image-bridge/identity?id=' + encodeURIComponent('35-砚青'),
    );
  });

  it('保存按 charId 定位 + overwrite（改名才不会迷路）', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { ok: true, action: 'overwritten', charId: '35-砚青', name: 'Yanqing', aliases: ['砚青', 'Yanqing'] }),
    );
    const result = await saveDshIdentity(conn(), { charId: '35-砚青', name: 'Yanqing', aliases: ['砚青', 'Yanqing'] });
    expect(result).toEqual({ action: 'overwritten', charId: '35-砚青', name: 'Yanqing', aliases: ['砚青', 'Yanqing'] });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:3080/story-image-bridge/identity');
    expect(JSON.parse(String(init.body))).toEqual({
      charId: '35-砚青',
      overwrite: true,
      name: 'Yanqing',
      aliases: ['砚青', 'Yanqing'],
    });
  });

  it('只改别名时不把 charBlock 也塞进请求（块由服务端保留）', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { ok: true, action: 'overwritten', charId: '35-砚青', name: '砚青', aliases: ['甲'] }),
    );
    await saveDshIdentity(conn(), { charId: '35-砚青', aliases: ['甲'] });
    const payload = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body));
    expect(payload).toEqual({ charId: '35-砚青', overwrite: true, aliases: ['甲'] });
    expect('charBlock' in payload).toBe(false);
  });

  it('改成通用档：line 空串要原样发出去（「不动」与「改成通用」是两件事）', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { ok: true, action: 'overwritten', charId: '26-小静', name: '小静', aliases: [], line: '' }),
    );
    await saveDshIdentity(conn(), { charId: '26-小静', line: '' });
    const payload = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body));
    expect(payload).toEqual({ charId: '26-小静', overwrite: true, line: '' });
  });

  it('404 原样透出「没有这份档案」（不是「插件太旧」）', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(404, { ok: false, code: 'NOT_FOUND', error: '没有这份档案：99-不存在' }),
    );
    const error = (await getDshIdentity(conn(), '99-不存在').catch(e => e)) as Error & { code?: string };
    expect(error.code).toBe('NOT_FOUND');
    expect(error.message).toContain('99-不存在');
  });
});
describe('searchDshCatalog（动漫表检索，动漫线的映射来源）', () => {
  it('带 line 与 q 打 /catalog，回 entries 与 total', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        ok: true,
        line: 'moss-anime',
        query: 'hu tao',
        total: 3,
        entries: [
          { name: 'hu tao (genshin impact)', copyright: 'genshin impact', kind: 'character' },
          { name: '', copyright: 'x', kind: 'character' },
        ],
      }),
    );
    const result = await searchDshCatalog(conn(), { line: 'moss-anime', q: 'hu tao', limit: 5 });
    expect(result).toEqual({
      line: 'moss-anime',
      total: 3,
      entries: [{ name: 'hu tao (genshin impact)', copyright: 'genshin impact', kind: 'character' }],
    });
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toBe('http://127.0.0.1:3080/story-image-bridge/catalog?line=moss-anime&q=hu+tao&limit=5');
  });

  it('那条线不查表时把 400 的说明原样给用户（本地不再猜一遍）', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(400, {
        ok: false,
        code: 'BAD_REQUEST',
        error: '配置集 "moss-real" 不查动漫表（frontmatter 没有 catalogFile）：这条线只能选档案，不能映射动漫角色名',
      }),
    );
    const error = (await searchDshCatalog(conn(), { line: 'moss-real', q: 'hu tao' }).catch(e => e)) as
      & Error & { code?: string };
    expect(error.code).toBe('BAD_REQUEST');
    expect(error.message).toContain('只能选档案');
  });
});

/**
 * DSH Web 整站鉴权（`http://主机:3080/?token=…`）：桥接路由被 DSH 的登录 Cookie 挡在后面。
 *
 * 这一组测的是「柏宝绘怎么过那道门」——四条契约，少一条用户就只能看到「连不上」：
 * ① 有 Web 令牌 → 请求带 credentials:'include'（浏览器才会补 Cookie）；
 * ② 401 → 用令牌换一次 Cookie，再重试同一条请求；
 * ③ 没有令牌 → 不带凭据（老 DSH 没这道门，凭空加凭据会被浏览器判成 CORS 失败）；
 * ④ 换完仍 401 → 报错必须说清「令牌随重启变 / 必须同站 / 插件要有 allow-credentials」。
 */
describe('DSH Web 登录令牌（?token= 换 Cookie）', () => {
  const authenticated = (): Response => new Response('dsh web authentication required', { status: 401 });
  const handshake = (): Response => new Response(null, { status: 303 });
  const health = (): Response =>
    jsonResponse(200, {
      ok: true,
      protocol: 2,
      version: '2.36.0',
      llm: { available: true },
      configSets: ['moss-real'],
      defaultConfigSet: 'moss-real',
    });

  it('401 后拿令牌换 Cookie，再带凭据重试同一条请求', async () => {
    fetchMock.mockResolvedValueOnce(authenticated()).mockResolvedValueOnce(handshake()).mockResolvedValueOnce(health());

    const result = await probeDshBridge(conn({ webToken: 'wt-retry' }));

    expect(result.ok).toBe(true);
    const calls = fetchMock.mock.calls as [string, RequestInit][];
    expect(calls[0][0]).toBe('http://127.0.0.1:3080/story-image-bridge/health');
    expect(calls[0][1].credentials).toBe('include');
    // 换 Cookie 走站点根 + ?token=（DSH 只在 GET / 上认这个参数）
    expect(calls[1][0]).toBe('http://127.0.0.1:3080/?token=wt-retry');
    expect(calls[1][1]).toMatchObject({ mode: 'no-cors', credentials: 'include' });
    // 重试仍是原来那条桥接请求
    expect(calls[2][0]).toBe('http://127.0.0.1:3080/story-image-bridge/health');
    expect(calls[2][1].credentials).toBe('include');
  });

  it('没配 Web 令牌时不带凭据，也不去换 Cookie', async () => {
    fetchMock.mockResolvedValue(authenticated());

    const error = (await probeDshBridge(conn()).catch(e => e)) as Error & { code?: string };

    expect(error.code).toBe('UNAUTHORIZED');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = (fetchMock.mock.calls[0] as [string, RequestInit])[1];
    expect(init.credentials).toBeUndefined();
    // 没令牌时的处置：告诉他去粘那条带 ?token= 的地址
    expect(error.message).toContain('粘进「桥接地址」');
  });

  it('换完仍 401：报错说清三条原因，且冷却期内不再重复握手', async () => {
    fetchMock.mockResolvedValue(authenticated());
    const token = 'wt-stale-9f2c';
    const stale = conn({ webToken: token });

    const error = (await probeDshBridge(stale).catch(e => e)) as Error & { code?: string };
    expect(error.code).toBe('UNAUTHORIZED');
    expect(error.message).toContain('DSH 每次启动都会换一个新的启动令牌');
    expect(error.message).toContain('SameSite=Strict');
    expect(error.message).toContain('access-control-allow-credentials');
    expect(fetchMock.mock.calls.filter(call => String(call[0]).includes('?token=')).length).toBe(1);

    // 同一份令牌第二次探活：401 直接报错，不再打一次握手（否则轮询会变成握手风暴）
    const before = fetchMock.mock.calls.length;
    await probeDshBridge(stale).catch(() => undefined);
    expect(fetchMock.mock.calls.length - before).toBe(1);
  });

  it('403 = 同源围栏：报「来源被拒」而不是「内部异常」，且不去换 Cookie', async () => {
    fetchMock.mockResolvedValue(new Response('forbidden', { status: 403 }));

    const error = (await probeDshBridge(conn({ webToken: 'wt-403' })).catch(e => e)) as
      & Error & { code?: string };

    expect(error.code).toBe('UNAUTHORIZED');
    expect(error.message).toContain('同源围栏');
    expect(error.message).not.toContain('内部异常');
    // 围栏不是鉴权：换 Cookie 毫无用处，别白打一次握手
    expect(fetchMock.mock.calls.filter(call => String(call[0]).includes('?token=')).length).toBe(0);
  });
  it('reloginDshWeb：没有 401 也强制换一次（面板的「重新登录」）', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 303 }));

    await expect(reloginDshWeb(conn({ webToken: 'wt-relogin' }))).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0] as [string, RequestInit])[0]).toBe('http://127.0.0.1:3080/?token=wt-relogin');

    // 没令牌就什么也做不了（Cookie 本身也删不掉，只能覆盖）
    await expect(reloginDshWeb(conn())).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reloginDshWeb 会清掉握手冷却（否则点了按钮像没反应）', async () => {
    fetchMock.mockResolvedValue(new Response('dsh web authentication required', { status: 401 }));
    const target = conn({ webToken: 'wt-cool' });

    await probeDshBridge(target).catch(() => undefined); // 401 → 握手一次，冷却记上
    const before = fetchMock.mock.calls.length;

    await reloginDshWeb(target);
    const calls = fetchMock.mock.calls as [string, RequestInit][];
    expect(calls.length - before).toBe(1);
    expect(calls[calls.length - 1][0]).toBe('http://127.0.0.1:3080/?token=wt-cool');
  });
});
