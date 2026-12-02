/**
 * dsh-same-origin-proxy —— 把「酒馆」和「DSH 桥接」摆到同一个源上的极简反代。
 *
 * 【为什么需要它】
 * DSH 的 Web 服务器有一道同源围栏（packages/client/connection/src/api-request-trust.ts）：
 * Host 必须是它自己，浏览器带了 Origin 时那个 Origin 必须与本机 authority **完全相同**,
 * `sec-fetch-site: cross-site` 直接拒。实测：
 *
 *     Host: 192.168.100.204:3080   Origin: http://192.168.100.204:8000  → 403
 *     Host: 192.168.100.204:3080   Origin: http://192.168.100.204:3080  → 200
 *
 * 也就是说：酒馆开在 :8000、桥接在 :3080 时，**浏览器里的柏宝绘根本发不出去请求**
 * （端口不同就是两个源），令牌、Cookie、CORS 头怎么配都改变不了这一点，
 * 因为拦住它的是浏览器安全机制，不是配置项。
 *
 * 【它做什么】
 * 在一个端口上同时提供两侧：
 *   /story-image-bridge/*  → DSH（原样转发，Host 头保持原样，围栏才认）
 *   /?token=...            → DSH（DSH 只在这个形状上把令牌换成登录 Cookie）
 *   其余一切                → 酒馆
 * 于是浏览器眼里只有一个源：Cookie 能存、能带，Origin 与 Host 一致，围栏自然通过。
 *
 * 用法（本机已有 Node，无需装任何东西）：
 *
 *     node tools/dsh-same-origin-proxy.mjs
 *     # 然后用 http://<本机IP>:8080 打开酒馆；柏宝绘「桥接地址」填
 *     # http://<本机IP>:8080/story-image-bridge（也接受整条 .../?token=… 自动拆）
 *
 * 可用环境变量：
 *   BBI_PROXY_PORT   本代理端口（默认 8080）
 *   BBI_PROXY_HOST   监听地址（默认 0.0.0.0，局域网可访问）
 *   BBI_ST_ORIGIN    酒馆地址（默认 http://127.0.0.1:8000）
*   BBI_DSH_ORIGIN   DSH 地址（默认 http://127.0.0.1:3080）
*
 * 【两个必须知道的约束】
 * ① **它必须跑在 DSH 那台机器上**：DSH 的 Host 围栏只认回环 / 自己的绑定地址 / trustedHosts，
 *    反代跑在别处时转发出去的 Host 是那台的地址，桥接直接 403。
 * ② 酒馆可以在另一台机器（实测部署：酒馆 192.168.100.2、DSH 192.168.100.204）——
 *    用 BBI_ST_ORIGIN 指过去；浏览器从此用反代地址打开酒馆，两端就同源了。
 *
* 它只做转发，不写盘、不读配置、不缓存，也**不碰** Cookie 与任何鉴权头 ——
 * 登录态始终是 DSH 自己签发、浏览器自己保存的那一份。
 */
import http from 'node:http';
import https from 'node:https';
import process from 'node:process';

const PORT = Number(process.env.BBI_PROXY_PORT || 8080);
const HOST = process.env.BBI_PROXY_HOST || '0.0.0.0';
const ST = new URL(process.env.BBI_ST_ORIGIN || 'http://127.0.0.1:8000');
const DSH = new URL(process.env.BBI_DSH_ORIGIN || 'http://127.0.0.1:3080');
const BRIDGE_PREFIX = '/story-image-bridge';

/** 逐跳头：只能在这一跳用，不能转发出去（RFC 7230 §6.1）。 */
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

/** 目标是不是 TLS。两侧默认都是 http，留着这一层只是别让 BBI_ST_ORIGIN=https://… 变成硬伤。 */
const moduleFor = (target) => (target.protocol === 'https:' ? https : http);

/**
 * 这一单该去 DSH 还是酒馆。
 *
 * 只有两个形状去 DSH：桥接路由，以及「站点根 + 带 token」的那次登录握手（DSH 的握手路由
 * 写死了 pathname === '/'，所以不能改写成别的路径，也不能加前缀）。
 */
function upstreamFor(url) {
  if (url.pathname === BRIDGE_PREFIX || url.pathname.startsWith(BRIDGE_PREFIX + '/')) return DSH;
  if (url.pathname === '/' && url.searchParams.has('token')) return DSH;
  return ST;
}

/** 去掉逐跳头，其余原样带走（Host / Cookie / Origin / Authorization 一个都不动）。 */
function forwardHeaders(headers) {
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    if (HOP_BY_HOP.has(name.toLowerCase())) continue;
    if (value !== undefined) out[name] = value;
  }
  return out;
}

/**
 * 把一条请求转给上游，响应原样流回去。
 *
 * 刻意**不缓冲**：酒馆的流式输出与 DSH 的轮询都是长响应，攒完再发等于把流式变成阻塞。
 */
function proxy(request, response, target) {
  const options = {
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port || (target.protocol === 'https:' ? 443 : 80),
    method: request.method,
    path: request.url,
    // Host 必须是浏览器看到的那个 authority：DSH 的围栏比的就是它，改写了就 403。
    headers: forwardHeaders(request.headers),
  };
  const upstream = moduleFor(target).request(options, (reply) => {
    response.writeHead(reply.statusCode || 502, forwardHeaders(reply.headers));
    reply.pipe(response);
  });
  upstream.on('error', (error) => {
    // 上游挂了要给出人话，而不是让浏览器看到一个悬空的连接
    if (response.headersSent) { response.destroy(); return; }
    response.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
    response.end(`反代连不上 ${target.origin}：${error.message}\n`);
  });
  request.pipe(upstream);
}

const server = http.createServer((request, response) => {
  const url = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
  proxy(request, response, upstreamFor(url));
});

/**
 * WebSocket / 升级请求原样穿过去（酒馆未来若改用 WS，这条也还通）。
 * 升级**只往酒馆方向**转：DSH 的 WS 需要它自己的登录 Cookie，而柏宝绘走的是 REST。
 */
server.on('upgrade', (request, socket, head) => {
  const target = ST;
  const upstream = moduleFor(target).request({
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port || (target.protocol === 'https:' ? 443 : 80),
    method: request.method,
    path: request.url,
    headers: { ...forwardHeaders(request.headers), connection: 'Upgrade', upgrade: request.headers.upgrade },
  });
  upstream.on('upgrade', (reply, upstreamSocket, upstreamHead) => {
    const lines = [`HTTP/1.1 ${reply.statusCode} ${reply.statusMessage || ''}`];
    for (let i = 0; i < reply.rawHeaders.length; i += 2) lines.push(`${reply.rawHeaders[i]}: ${reply.rawHeaders[i + 1]}`);
    socket.write(lines.join('\r\n') + '\r\n\r\n');
    if (upstreamHead.length) socket.write(upstreamHead);
    upstreamSocket.pipe(socket);
    socket.pipe(upstreamSocket);
    upstreamSocket.on('error', () => socket.destroy());
    socket.on('error', () => upstreamSocket.destroy());
  });
  upstream.on('error', () => socket.destroy());
  upstream.end();
});

server.listen(PORT, HOST, () => {
  process.stdout.write(`酒馆+DSH 同源反代：http://${HOST}:${PORT}\n`);
  process.stdout.write(`  ${BRIDGE_PREFIX}/* → ${DSH.origin}\n`);
  process.stdout.write(`  /?token=…      → ${DSH.origin}（换登录 Cookie）\n`);
  process.stdout.write(`  其余          → ${ST.origin}\n`);
  process.stdout.write('柏宝绘「桥接地址」填 http://<本机IP>:' + PORT + BRIDGE_PREFIX + '，或用 http://<本机IP>:' + PORT + ' 打开酒馆后填相对同源的那个地址。\n');
});
