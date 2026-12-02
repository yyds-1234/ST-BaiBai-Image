import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  dshLoginUrl,
  dshOrigin,
  dshForbiddenHint,
  dshNetworkHint,
  dshUnauthorizedHint,
  loginDshWeb,
  parseDshBridgeInput,
  sameOriginAsPage,
  sameSiteAsPage,
} from '@/backends/dshWebAuth';

/**
 * `http://主机:3080/?token=…` 这一种认证形式的解析与握手。
 *
 * 为什么这些要逐条锁：用户手里永远不会是一条干净的桥接基址 —— 他拿到的是 DSH 控制台打印的
 * 整条带令牌地址。拆错了不是报错，而是**静默发出一个坏地址**（如 `…?token=x/health`），
 * 表现成「连不上 DSH」，比报错难查得多。
 */

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => vi.unstubAllGlobals());

describe('parseDshBridgeInput（把整条地址拆成基址 + 令牌）', () => {
  it('站点根 + ?token= → 补上桥接路径，令牌单独取出', () => {
    expect(parseDshBridgeInput('http://192.168.100.204:3080/?token=zl4szvtb-P81_lpza')).toEqual({
      url: 'http://192.168.100.204:3080/story-image-bridge',
      webToken: 'zl4szvtb-P81_lpza',
    });
  });

  it('其它查询串与锚点一律丢掉（基址里带查询串会拼出 ...?a=1/health）', () => {
    expect(parseDshBridgeInput('http://h:3080/?x=1&token=abc#frag')).toEqual({
      url: 'http://h:3080/story-image-bridge',
      webToken: 'abc',
    });
  });

  it('桥接路径上带令牌：路径原样保留', () => {
    expect(parseDshBridgeInput('http://127.0.0.1:3080/story-image-bridge?token=abc')).toEqual({
      url: 'http://127.0.0.1:3080/story-image-bridge',
      webToken: 'abc',
    });
  });

  it('尾部斜杠被吃掉（endpoint() 自己也会兜，但别让它兜）', () => {
    expect(parseDshBridgeInput('http://h:3080/story-image-bridge/').url).toBe(
      'http://h:3080/story-image-bridge',
    );
  });

  it('老配置（无令牌的桥接基址）逐字不变', () => {
    const legacy = 'http://127.0.0.1:3080/story-image-bridge';
    expect(parseDshBridgeInput(legacy)).toEqual({ url: legacy, webToken: '' });
  });

  it('反代挂载点不聪明过头：路径是什么就留什么', () => {
    expect(parseDshBridgeInput('https://gw.example.com/dsh/story-image-bridge?token=t').url).toBe(
      'https://gw.example.com/dsh/story-image-bridge',
    );
  });

  it('没写协议也认（localhost:3080 这类写法会被 URL 当成协议名，得先自己判）', () => {
    expect(parseDshBridgeInput('192.168.100.204:3080/?token=abc')).toEqual({
      url: 'http://192.168.100.204:3080/story-image-bridge',
      webToken: 'abc',
    });
    expect(parseDshBridgeInput('localhost:3080/story-image-bridge').url).toBe(
      'http://localhost:3080/story-image-bridge',
    );
  });

  it('空串与非地址原样交回（让 fetch 报真实的网络错）', () => {
    expect(parseDshBridgeInput('')).toEqual({ url: '', webToken: '' });
    expect(parseDshBridgeInput('   ')).toEqual({ url: '', webToken: '' });
    expect(parseDshBridgeInput('not a url at all')).toEqual({ url: 'not a url at all', webToken: '' });
  });

  it('两个 token 参数：取第一个非空的（DSH 只认恰好一个，多的由服务端报 401）', () => {
    expect(parseDshBridgeInput('http://h:3080/?token=&token=second').webToken).toBe('second');
  });
});

describe('dshOrigin / dshLoginUrl', () => {
  it('origin 只要 scheme + host + port，路径与查询串都不带', () => {
    expect(dshOrigin('http://h:3080/story-image-bridge?x=1')).toBe('http://h:3080');
    expect(dshOrigin('垃圾')).toBe('');
  });

  it('登录地址永远是站点根 + ?token=（DSH 只在 GET / 上认这个参数）', () => {
    expect(dshLoginUrl('http://h:3080/story-image-bridge', 'a b')).toBe('http://h:3080/?token=a%20b');
    expect(dshLoginUrl('http://h:3080/story-image-bridge', '')).toBe('');
  });
});

describe('loginDshWeb（令牌换 Cookie 的那一次请求）', () => {
  it('no-cors + include：这一次只要浏览器把 Set-Cookie 收下，响应体压根不读', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 303 }));

    await expect(loginDshWeb('http://h:3080/story-image-bridge', 'abc')).resolves.toBe(true);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://h:3080/?token=abc');
    expect(init).toMatchObject({ method: 'GET', mode: 'no-cors', credentials: 'include', cache: 'no-store' });
  });

  it('没有令牌就不发请求（返回 false，调用方据此跳过重试）', async () => {
    await expect(loginDshWeb('http://h:3080/story-image-bridge', '  ')).resolves.toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('sameSiteAsPage / dshUnauthorizedHint（401 怎么跟人说）', () => {
  it('同站判定只看主机名：端口不算，localhost 与 192.168.x.x 算两站', () => {
    expect(sameSiteAsPage('http://192.168.100.204:3080/story-image-bridge', '192.168.100.204')).toBe(true);
    expect(sameSiteAsPage('http://192.168.100.204:3080/story-image-bridge', 'localhost')).toBe(false);
    expect(sameSiteAsPage('http://h:3080/story-image-bridge', '')).toBeNull();
  });

  it('没配令牌：叫他去粘那条带 ?token= 的地址', () => {
    const text = dshUnauthorizedHint({ url: 'http://h:3080/story-image-bridge', webToken: '', bridgeToken: '' });
    expect(text).toContain('粘进「桥接地址」');
  });

  it('配了令牌：三条原因（重启换令牌 / 必须同站 / 插件缺凭据头）一个都不能少', () => {
    const text = dshUnauthorizedHint({
      url: 'http://192.168.100.204:3080/story-image-bridge',
      webToken: 'abc',
      bridgeToken: '',
      pageHost: 'localhost',
    });
    expect(text).toContain('DSH 每次启动都会换一个新的启动令牌');
    expect(text).toContain('SameSite=Strict');
    expect(text).toContain('access-control-allow-credentials');
    // 不同站时把「现在两边就不一样」说出来，用户才知道该改哪边
    expect(text).toContain('现在两边主机名就不一样');
  });

  it('403 要跟 401 分开说：不是令牌问题，是 DSH 的同源围栏', () => {
    const text = dshForbiddenHint({
      url: 'http://192.168.100.204:3080/story-image-bridge',
      webToken: 'abc',
      bridgeToken: '',
      pageOrigin: 'http://192.168.100.204:8000',
    });
    expect(text).toContain('不是令牌问题');
    expect(text).toContain('同源围栏');
    // 两头的源都要摆出来：用户才知道是「端口不同」而不是「主机不同」
    expect(text).toContain('http://192.168.100.204:8000');
    expect(text).toContain('http://192.168.100.204:3080');
    // 得给出可行的下一步，而不是只说不行
    expect(text).toContain('tools/dsh-same-origin-proxy.mjs');
  });
});

describe('同源判定 / 「连响应都没拿到」的说法', () => {
  it('同源比的是 scheme+host+port：同主机不同端口就是不同源', () => {
    expect(sameOriginAsPage('http://192.168.100.204:3080/story-image-bridge', 'http://192.168.100.204:3080')).toBe(true);
    expect(sameOriginAsPage('http://192.168.100.204:3080/story-image-bridge', 'http://192.168.100.204:8000')).toBe(false);
    expect(sameOriginAsPage('http://192.168.100.204:3080/story-image-bridge', '')).toBeNull();
  });

  it('网络层失败：跨源时直接判定为围栏，不再说「超时」也不再列两种可能', () => {
    const text = dshNetworkHint({
      url: 'http://192.168.100.204:3080/story-image-bridge',
      webToken: 'abc',
      bridgeToken: '',
      pageOrigin: 'http://192.168.100.204:8000',
      transportError: 'Failed to fetch',
    });
    expect(text).toContain('没拿到 DSH 的响应');
    expect(text).toContain('Failed to fetch');
    expect(text).toContain('同源围栏');
    // 跨源时不该留活口：直接判定为围栏，不再列「两种可能」
    expect(text).not.toContain('两种可能');
    expect(text).toContain('不同源怎么配令牌都过不去');
    expect(text).toContain('tools/dsh-same-origin-proxy.mjs');
  });
});
