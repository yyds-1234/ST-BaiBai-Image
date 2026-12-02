/**
 * DSH Web 的登录令牌（`http://<host>:3080/?token=<令牌>`）。
 *
 * 【为什么柏宝绘要做这件事】
 * dsh-story-image 的桥接路由（`/story-image-bridge/*`）挂在 DSH 的 Web 服务器上，而 DSH Web
 * 现在对**整站**做鉴权：除了「`GET /` 且带一个合法 `?token=`」这一次握手之外，任何路径都必须带上
 * `dsh-auth-<host 的 sha256>` 这个 HttpOnly Cookie，否则一律 401 `dsh web authentication required`。
 * 于是柏宝绘即使把 `x-bbi-token` 填对也照样被挡在门外 —— 实测（2026-12-02，DSH 该版本）：
 * 不带 Cookie 时 `x-bbi-token` / `?token=` 放在桥接路径上都不认，只认 Cookie。
 *
 * 【浏览器机制决定了只有一条路】
 * 那个 Cookie 是 HttpOnly，JS 读不到、也写不进 `Cookie` 头（`Cookie` 是 forbidden header）。
 * 所以「把令牌塞进请求头」这件事在浏览器里根本做不到。可行路径只有：
 *   ① 用令牌打一次 `GET {origin}/?token=<令牌>`，让**浏览器**把 Set-Cookie 收进 cookie jar；
 *   ② 之后的每一次桥接请求都带 `credentials: 'include'`，由浏览器自动补 Cookie。
 * 这条路径还带两个硬约束，都要在报错里说清（否则用户只会看到「连不上」）：
 *   - Cookie 绑定 authority（`host:port`）：只能直连拿令牌的那个 `host:port`，经反代/中继换端口就不认；
 *   - `SameSite=Strict`：酒馆必须与 DSH **同站**（同主机名/IP，端口不算），`localhost` 与 `192.168.x.x` 是两站；
 *   - 跨源 + 带凭据时响应必须回 `access-control-allow-credentials: true`，否则浏览器连 JSON 都不给读。
 *
 * 【令牌是「进程启动令牌」】它由 `dsh web` 每次启动随机生成（服务端存在进程内存里），不是长期密钥：
 * DSH 一重启，旧令牌立刻失效，用户必须重新复制控制台打印的那条地址。Cookie 的有效期是 30 天，
 * 所以正常使用只在「重启后」与「Cookie 过期」两种情况下需要重新粘一次。
 *
 * 本模块只做三件纯事：拆地址、拼登录地址、发一次换 Cookie 的请求。判定与重试在 dshBridge.ts。
 */

/** 从一条粘贴进来的地址里拆出来的两样东西。 */
export interface DshUrlParts {
  /** 桥接基址：`origin + 路径`，**不含查询串、不含尾斜杠**（带查询串会让 endpoint() 拼出 `...?token=x/health`）。 */
  url: string;
  /** 从 `?token=` 拆出来的 DSH Web 登录令牌；地址里没带就是空串。 */
  webToken: string;
}

/** DSH 桥接路由的路径（协议 §0）。地址只给到站点根时要补的就是它。 */
export const DSH_BRIDGE_PATH = '/story-image-bridge';

/** 带协议的地址（`http://` `https://`）。 */
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
/**
 * 长得像「主机[:端口][/路径…]」的串。**必须自己判**，不能交给 `new URL`：
 * `new URL('localhost:3080')` 会把 `localhost:` 当成协议名，解析出一个没有 host 的怪地址。
 */
const HOST_LIKE = /^[A-Za-z0-9._-]+(?::\d+)?(?:[/?#]|$)/;

/** 取协议的 origin（`scheme://host:port`）。拿不到（空串 / `ftp:` 之类）回空串。 */
export function dshOrigin(url: string): string {
  try {
    const parsed = new URL(String(url ?? '').trim());
    return parsed.origin && parsed.origin !== 'null' ? parsed.origin : '';
  } catch {
    return '';
  }
}

/**
 * 解析用户粘进「桥接地址」的那一格。
 *
 * 要能吃下这几种写法（用户手里拿到的往往是第一条 —— `dsh web` / 控制台打印的那条带令牌地址）：
 *
 *     http://192.168.100.204:3080/?token=abc      → url …/story-image-bridge, webToken abc
 *     http://192.168.100.204:3080/?token=abc&x=1   → 同上（其它查询串与锚点一律丢掉）
 *     http://127.0.0.1:3080/story-image-bridge?token=abc → url 不变, webToken abc
 *     http://127.0.0.1:3080/story-image-bridge     → url 不变, 无令牌（老配置逐字不变）
 *     192.168.100.204:3080/?token=abc              → 补上 http:// 后同上
 *
 * 地址只到站点根（`/` 或空路径）时补 `/story-image-bridge`：用户从控制台抄来的永远是根地址，
 * 让他自己再拼一段路径是白送一次错误。路径已经是别的（反代挂载点）就原样保留，不聪明过头。
 */
export function parseDshBridgeInput(value: string): DshUrlParts {
  const text = String(value ?? '').trim();
  if (!text) return { url: '', webToken: '' };
  const candidate = HAS_SCHEME.test(text) ? text : HOST_LIKE.test(text) ? `http://${text}` : text;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    // 根本不是地址：原样交回去，让 fetch 给出真实的网络错误，比在这里编一条更可信
    return { url: text, webToken: '' };
  }
  const webToken = parsed.searchParams.getAll('token').map(part => part.trim()).find(Boolean) ?? '';
  const origin = dshOrigin(candidate);
  if (!origin) return { url: text, webToken };
  const path = parsed.pathname.replace(/\/+$/, '');
  return { url: path ? `${origin}${path}` : `${origin}${DSH_BRIDGE_PATH}`, webToken };
}

/** 换 Cookie 的那一个地址（`GET {origin}/?token=<令牌>`）。缺令牌 / 缺 origin 时回空串。 */
export function dshLoginUrl(url: string, webToken: string): string {
  const token = String(webToken ?? '').trim();
  const origin = dshOrigin(url);
  if (!token || !origin) return '';
  return `${origin}/?token=${encodeURIComponent(token)}`;
}

/**
 * 用令牌换一次登录 Cookie。
 *
 * `mode: 'no-cors'` 是刻意的：这一次请求**不需要读响应**（响应体是 index.html，读它毫无用处），
 * 但它需要浏览器无条件处理 `Set-Cookie` —— cors 模式下 DSH 那条 303 没有 CORS 头，浏览器会判
 * CORS 失败，Set-Cookie 收不收就变成版本相关的运气。no-cors 不做 CORS 检查，Cookie 一定进 jar。
 * 代价是拿不到状态码（opaque 响应），所以「到底成了没有」由调用方紧随其后重试的那一次请求回答。
 *
 * @returns 真的发出去了就是 true；没有令牌 / 地址不合法就是 false（调用方不必重试登录）。
 */
export async function loginDshWeb(url: string, webToken: string, signal?: AbortSignal): Promise<boolean> {
  const target = dshLoginUrl(url, webToken);
  if (!target) return false;
  await fetch(target, {
    method: 'GET',
    mode: 'no-cors',
    credentials: 'include',
    cache: 'no-store',
    redirect: 'follow',
    ...(signal ? { signal } : {}),
  });
  return true;
}

/** 拼诊断文案要用的几样事实（都从连接与浏览器现场取，不在本模块里猜）。 */
export interface DshAuthFacts {
  /** 桥接基址。 */
  url: string;
  /** Web 登录令牌（`?token=` 拆来的）。 */
  webToken: string;
  /** 桥接自己的令牌（`x-bbi-token`）。 */
  bridgeToken: string;
  /** 酒馆当前页面的主机名（`location.hostname`）；非浏览器环境留空。 */
  pageHost?: string;
  /** 酒馆当前页面的源（`location.origin`，含端口）；非浏览器环境留空。 */
  pageOrigin?: string;
}

/** 目标主机与酒馆主机是不是同一个（SameSite=Strict 的 Cookie 只认这个）。 */
export function sameSiteAsPage(url: string, pageHost?: string): boolean | null {
  const host = String(pageHost ?? '').trim().toLowerCase();
  if (!host) return null;
  let target = '';
  try {
    target = new URL(String(url ?? '').trim()).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (!target) return null;
  return target === host;
}

/**
 * 目标与酒馆是不是**同源**（scheme + host + port 全等）。
 *
 * 与上面的「同站」是两个判据，别混：
 *   - Cookie 的 `SameSite=Strict` 只认**站**（同 hostname 即可，端口不算）；
 *   - DSH 的**同源围栏**认的是**源**：`Origin` 必须与它自己的 authority 完全一致，端口不同就是两个源。
 * 面板要警告的是后者 —— 同站但不同端口的部署，令牌能换到 Cookie，请求照样被挡回来。
 */
export function sameOriginAsPage(url: string, pageOrigin?: string): boolean | null {
  const page = String(pageOrigin ?? '').trim().toLowerCase();
  if (!page) return null;
  let target = '';
  try {
    target = new URL(String(url ?? '').trim()).origin.toLowerCase();
  } catch {
    return null;
  }
  if (!target || target === 'null') return null;
  return target === page;
}

/**
 * 401 时给人看的那段话。
 *
 * 分两种：带令牌（已经试过换 Cookie）与没带令牌（压根没配）。**必须写清「怎么改」** ——
 * 这条链路上 401 的原因全在浏览器与 DSH 的鉴权细节里，只说「令牌不对」会让人一直重填同一个令牌。
 */
export function dshUnauthorizedHint(facts: DshAuthFacts): string {
  const token = String(facts.webToken ?? '').trim();
  const site = sameSiteAsPage(facts.url, facts.pageHost);
  const head = 'DSH 拒绝了请求（401）：它现在要求 Web 登录态。';
  if (!token) {
    return head
      + '把 `dsh web` 打印的那条 http://<主机>:<端口>/?token=<令牌> 整条地址粘进「桥接地址」，'
      + '柏宝绘会用令牌换一次登录 Cookie。';
  }
  const reasons = [
    '① 令牌过期：DSH 每次启动都会换一个新的启动令牌，请重新复制 `dsh web` 打印的整条地址粘回来；',
    `② 酒馆与 DSH 不同站：登录 Cookie 是 SameSite=Strict，酒馆必须用同一个主机名/IP 打开（端口不影响；`
    + `${site === false ? '现在两边主机名就不一样，' : ''}localhost 与 192.168.x.x 算两站）；`,
    '③ DSH 侧 dsh-story-image 太旧：响应没带 access-control-allow-credentials，浏览器会拒收凭据（升级插件即可）。',
  ];
  return head + reasons.join('');
}

/**
 * 403 时给人看的那段话。
 *
 * 403 与 401 是**两件完全不同的事**，混着说会让人一直去重填令牌（实测踩过）：
 * 401 = 没有登录态；403 = 有登录态也不让进，因为 DSH 的 Web 服务器有一道**同源围栏**
 * （packages/client/connection/src/api-request-trust.ts：Host 必须是自己的，浏览器带了 Origin 时
 * 那个 Origin 必须与本机 authority 完全相同，`sec-fetch-site: cross-site` 直接拒）。
 *
 * 围栏是浏览器安全机制，不是配置项：**跨源（哪怕只是端口不同）的浏览器请求一律 403**，
 * 令牌、Cookie、CORS 头怎么调都过不去。所以这里只能给「换部署形状」的两条路。
 */
export function dshForbiddenHint(facts: DshAuthFacts): string {
  const target = dshOrigin(facts.url) || String(facts.url ?? '').trim();
  const page = String(facts.pageOrigin ?? '').trim();
  // 这段会原样出现在 toastr / 卡片里（纯文本，不解析 Markdown），所以不用 ** 加粗。
  return 'DSH 拒绝了这个来源（403）：不是令牌问题。DSH 的 Web 服务器有一道同源围栏'
    + '（Host 必须是它自己，且浏览器带来的 Origin 必须与它完全一致），'
    + `现在酒馆在 ${page || '另一个源'}、桥接在 ${target} —— 不同源怎么配令牌都过不去。`
    + '做法：① 让酒馆与 DSH 同源（tools/dsh-same-origin-proxy.mjs）；② 由酒馆服务端代发这条请求。';
}

/**
 * 浏览器**连响应都没拿到**时给人看的那段话（fetch 自己 reject，没有状态码）。
 *
 * 为什么单独一段：跨源被围栏拒掉时，那个 403 响应不带 CORS 头，浏览器不会把它交给 JS，
 * 而是抛一个 `TypeError: Failed to fetch` —— 与「DSH 没在跑」在代码里长得一模一样，
 * 也都**不是超时**。以前这里一律报「连接 DSH 超时（15s）」，用户于是去等、去重试、去重填令牌，
 * 而真相是三秒就能看出来的部署问题。
 */
export function dshNetworkHint(facts: DshAuthFacts & { transportError?: string }): string {
  const target = dshOrigin(facts.url) || String(facts.url ?? '').trim();
  const page = String(facts.pageOrigin ?? '').trim();
  const detail = String(facts.transportError ?? '').trim();
  const same = sameOriginAsPage(facts.url, facts.pageOrigin);
  const detailText = detail ? `（${detail}）` : '';
  // 同样是纯文本出口（toastr / 卡片），别用 Markdown 记号 —— 用户会看到字面的星号。
  const head = `浏览器没拿到 DSH 的响应${detailText}：请求在网络层就失败了，没有状态码。`;
  // 已经知道两边不同源时不再列「两种可能」：那种部署下只可能是围栏，说了反而分散注意力。
  if (same === false) {
    return head
      + '跨源被 DSH 的同源围栏拒了——被拒的响应不带 CORS 头，浏览器干脆不把状态码交给 JS；'
      + `现在酒馆在 ${page}、桥接在 ${target}，不同源怎么配令牌都过不去。`
      + '用 tools/dsh-same-origin-proxy.mjs 把两边摆到同一个源上，或由酒馆服务端代发这条请求。';
  }
  return head
    + '两种可能：① 跨源被同源围栏拒（被拒响应不带 CORS 头，浏览器只给 Failed to fetch）；'
    + '② DSH 没在跑，或地址/端口不对（默认只绑回环，绑局域网要 --host）。'
    + '若是 ①：用 tools/dsh-same-origin-proxy.mjs 让两边同源。';
}
