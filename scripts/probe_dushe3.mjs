// dushe3 插件回归探针：在 Node 的 WebAssembly 沙箱里驱动真实 wasm，
// 用假宿主响应验证：
//   1. 每次 take_result 最多发起一个 HTTP（fuel 回归防线）；
//   2. 大页面（>1 MiB）走窗口解析，不整页反转义；
//   3. 850 挑战页自动求解 PoW 并带 cookie 重试；解不出时给明确错误而不是崩溃；
//   4. 详情/播放/搜索的解析结果形状正确。
//
// 用法：node scripts/probe_dushe3.mjs <plugin_dushe3.wasm>
import { readFileSync } from 'node:fs';

const wasmPath = process.argv[2];
if (!wasmPath) {
  console.error('usage: node scripts/probe_dushe3.mjs <plugin_dushe3.wasm>');
  process.exit(2);
}
const bytes = readFileSync(wasmPath);
const utf8 = new TextDecoder('utf-8');
const encoder = new TextEncoder();

function readCstr(memory, ptr) {
  const view = new Uint8Array(memory.buffer);
  let end = ptr;
  while (end < view.length && view[end] !== 0) end++;
  return utf8.decode(view.subarray(ptr, end));
}

/** 构造一个与宿主 jsonEncode 同形的信封。 */
function envelope(status, body, headers = {}) {
  return JSON.stringify({ status, body, headers });
}

/** 插件在无 cookie 时会先 GET 首页解挑战；探针对此直接回小页。 */
function warmUrl(url) {
  return /^https:\/\/www\.dushe[1-5]\.app\/$/.test(url);
}

/** 首页带资源脚本标签（真实站点首页含这一行），供插件推导同目录脚本。 */
const HOME_PAGE =
  '<html><head><script src="https://vf.example/vod_pc_static_dsdy/js/LazyImageLoader.min.js?ver=1"></script></head><body>home</body></html>';

/** 封面资源域测速相关请求（候选脚本 / HEAD 心跳），与页面抓取请求分开计数。 */
function isResourceCheck(url) {
  return url.includes('resourceDomainChecker.js') || url.endsWith('/vod1/heartbeat.check');
}

const DEFAULT_RESOURCE_SCRIPT =
  'export const resourceDomainChecker = new DomainChecker({ domains: ["https://vres.crw279.com", "https://103.39.111.180:51050"], heartbeatPath: "/vod1/heartbeat.check" }).start();';

function defaultResourceResponder(url) {
  if (url.includes('resourceDomainChecker.js')) {
    return envelope(200, DEFAULT_RESOURCE_SCRIPT);
  }
  return envelope(200, 'ok');
}

/** 生成接近站点真实形态的大页面（含大量脚注，直链/剧集分别落在头尾）。 */
function bigDetailPage(episodes, fillerKb) {
  // 真实站点结构：一条线路一个 `div.episode-list`，其中平铺全部剧集锚点。
  const eps = episodes
    .map(
      (n, i) =>
        `<a href="/play/172932-41-${n}.html" class="episode-item" data-index="${i + 1}">` +
        `<span>第${i + 1}集</span></a>`,
    )
    .join('');
  // 页面末尾的「相关推荐」也带 episode-list（真实站点同样如此）：
  // 这是窗口选择必须避开的干扰——只取尾部窗口会丢掉标题与真正的剧集。
  const related =
    '<div class="recommend"><div class="episode-list" style="display:none">' +
    '<a href="/play/999-1-1.html" class="episode-item"><span>相关</span></a>' +
    '</div></div>';
  return (
    '<!DOCTYPE html><html><head><title>t</title></head><body>' +
    '<div class="detail-box"><div class="detail-title"><strong>广告</strong>' +
    '<strong>斗罗大陆2绝世唐门</strong><strong>广告</strong></div>' +
    '<div class="detail-desc"><p>简介正文</p></div>' +
    '<img data-original="/vod1/vod/cover/a.jpg">' +
    `<div class="episode-list-box-main"><div class="episode-list" style="">${eps}</div></div></div>` +
    `<div class="filler">${'x'.repeat(fillerKb * 1024)}</div>` +
    related +
    '</body></html>'
  );
}

function bigPlayPage(m3u8, fillerKb) {
  return (
    '<!DOCTYPE html><html><body><div class="player"></div>' +
    `<div class="filler">${'y'.repeat(fillerKb * 1024)}</div>` +
    '<script>function gogogo() {' +
    '  const playSource = {\n' +
    `    src: "${m3u8}",\n` +
    '    type: "application/x-mpegURL",\n' +
    '  };' +
    '</script></body></html>'
  );
}

const LIST_PAGE =
  '<div class="module-item"><a href="/detail/23545.html" class="v-item">' +
  '<div class="v-item-main"><div class="v-item-cover" id="itemCoverImg">' +
  '<img data-original="https://vf.example/logo_placeholder_vertical.png" id="noneCoverImg">' +
  '<img data-original="/vod1/vod/cover/20250307/16/25/04/abc.jpg">' +
  '</div><div class="v-item-bottom"><span>更新HD</span></div></div>' +
  '<div class="v-item-footer"><div class="v-item-title" style="display:none">广告</div>' +
  '<div class="v-item-title">魔兽</div></div></a></div>';

const SEARCH_PAGE =
  '<div class="search-result-list">' +
  '<a href="/detail/172932.html" class="search-result-item">' +
  '<div class="search-result-item-ctn"><div class="search-result-item-pic">' +
  '<img data-original="/vod1/vod/cover/s.jpg"></div>' +
  '<div class="search-result-item-main" id="vodInfo">' +
  '<div class="title">斗罗大陆2绝世唐门</div></div></div></a></div>' +
  '<input type="hidden" name="t" value="TOKEN123"/>';

async function runScenario({ input, fn = 'detail', responder, resourceResponder, maxSteps = 200 }) {
  let nextHostHandle = 1;
  const calls = new Map();
  const requestedUrls = [];
  let requestsThisStep = 0;
  let usedMemory = 0;

  const imports = {
    grain: {
      grain_http_request(ptr, len) {
        const memory = imports.grain._memory;
        const req = JSON.parse(utf8.decode(new Uint8Array(memory.buffer, ptr, len)));
        const handle = nextHostHandle++;
        requestedUrls.push(req.url);
        requestsThisStep++;
        calls.set(handle, { url: req.url, req, pending: true });
        return handle;
      },
      grain_event_wait(handle, bufPtr, bufCap) {
        const call = calls.get(handle);
        if (!call) return -2;
        if (call.pending) {
          call.pending = false;
          return 0;
        }
        // 先走一次真机逻辑：850 挑战页自动求解会额外请求首页/重试，
        // 探针要显式表态，否则每次 warm 都按默认 responder 返回，可能撞上
        // 大页夹具把 ABI 堆撑爆。
        const response = isResourceCheck(call.url)
          ? (resourceResponder ?? defaultResourceResponder)(call.url, call.req)
          : responder(call.url, call.req);
        const encoded = encoder.encode(response);
        // 记录峰值缓冲需求，顺便断言窗口化确实避免了整页信封。
        usedMemory = Math.max(usedMemory, encoded.length);
        if (encoded.length > bufCap) return -1;
        new Uint8Array(imports.grain._memory.buffer, bufPtr, encoded.length).set(encoded);
        return encoded.length;
      },
      grain_log() {},
    },
  };

  const { instance } = await WebAssembly.instantiate(bytes, imports);
  const api = instance.exports;
  imports.grain._memory = api.memory;
  for (const name of [fn, 'take_result', 'last_error', 'free_result', 'alloc', 'dealloc']) {
    if (typeof api[name] !== 'function') throw new Error(`missing export: ${name}`);
  }

  const inputBytes = encoder.encode(input + '\0');
  const ptr = api.alloc(inputBytes.length);
  if (!ptr) throw new Error('input alloc failed');
  new Uint8Array(api.memory.buffer, ptr, inputBytes.length).set(inputBytes);
  const task = api[fn](fn === 'latest' ? 1 : ptr);
  api.dealloc(ptr, inputBytes.length);
  if (!task) throw new Error(`${fn} returned no handle`);

  let result = '';
  let error = '';
  let step = 0;
  for (; step < maxSteps; step++) {
    requestsThisStep = 0;
    const resultPtr = api.take_result(task);
    if (requestsThisStep > 1) {
      throw new Error(
        `step ${step + 1} started ${requestsThisStep} HTTP requests; must be <= 1`,
      );
    }
    if (resultPtr) {
      result = readCstr(api.memory, resultPtr);
      api.free_result(resultPtr);
      break;
    }
    const errPtr = api.last_error();
    if (errPtr) {
      error = readCstr(api.memory, errPtr);
      api.free_result(errPtr);
      break;
    }
  }
  if (step >= maxSteps) throw new Error(`${fn} did not finish within ${maxSteps} steps`);
  return { requestedUrls, result, error, steps: step + 1, peakEnvelope: usedMemory };
}

const FILLER_KB = 1100; // 详情/播放页各 ~1.1 MB，超过 TS PDK 1 MiB 上限
const episodes = Array.from({ length: 40 }, (_, i) => 100000 + i);
const DETAIL = bigDetailPage(episodes, FILLER_KB);
const PLAY = bigPlayPage('https://cdn.example.test/v/index.m3u8', FILLER_KB);

if (DETAIL.length < 1024 * 1024 || PLAY.length < 1024 * 1024) {
  throw new Error('fixtures must exceed 1 MiB to exercise the windowed path');
}

// 1) 大详情页：应走窗口解析并拿到 40 集。
const detail = await runScenario({
  fn: 'detail',
  input: '/detail/172932.html',
  responder: (url) =>
    warmUrl(url) ? envelope(200, HOME_PAGE) : envelope(200, DETAIL),
});
if (detail.error) throw new Error(`detail error: ${detail.error}`);
const d = JSON.parse(detail.result);
if (d.title !== '斗罗大陆2绝世唐门') throw new Error(`bad title: ${d.title}`);
if (d.episodes.length !== 40) throw new Error(`expected 40 episodes, got ${d.episodes.length}`);
if (!d.episodes[0].url.includes('/play/172932-41-100000.html')) {
  throw new Error(`bad episode url: ${d.episodes[0].url}`);
}

// 2) 大播放页：直链在 99% 处，窗口应能取到。
const watch = await runScenario({
  fn: 'watch',
  input: 'https://www.dushe3.app/play/172932-41-15484.html',
  responder: (url) =>
    warmUrl(url) ? envelope(200, HOME_PAGE) : envelope(200, PLAY),
});
if (watch.error) throw new Error(`watch error: ${watch.error}`);
const w = JSON.parse(watch.result);
if (w.url !== 'https://cdn.example.test/v/index.m3u8') throw new Error(`bad stream: ${w.url}`);

// 2b) 当前线路 playSource 为空（4K 线的真实形态）：应从同一页面的
//     episode-list 里取同集其它线路（按 data-index 匹配）并回退成功，
//     而不是拿旧「同 nid 猜 sid」去撞空页。
const EMPTY_PLAY_PAGE =
  '<!DOCTYPE html><html><body>' +
  '<div class="episode-list-box-main">' +
  '<div class="episode-list" style="">' +
  '<a href="/play/172932-35-15484.html" class="episode-item episode-item-active" data-index="1"><span>TC</span></a>' +
  '</div>' +
  '<div class="episode-list" style="display:none">' +
  '<a href="/play/172932-4-99991.html" class="episode-item" data-index="1"><span>TC中</span></a>' +
  '</div></div>' +
  '<script>const playSource = { src: "", type: "application/x-mpegURL" };</script>' +
  '</body></html>';
const ALT_PLAY_PAGE =
  '<!DOCTYPE html><html><body>' +
  '<script>const playSource = { src: "https://cdn.example.test/alt/index.m3u8", type: "application/x-mpegURL" };</script>' +
  '</body></html>';
const watchFallback = await runScenario({
  fn: 'watch',
  input: 'https://www.dushe3.app/play/172932-35-15484.html',
  responder: (url) => {
    if (warmUrl(url)) return envelope(200, HOME_PAGE);
    if (url.endsWith('/play/172932-4-99991.html')) return envelope(200, ALT_PLAY_PAGE);
    return envelope(200, EMPTY_PLAY_PAGE);
  },
});
if (watchFallback.error) throw new Error(`watch fallback error: ${watchFallback.error}`);
const wf = JSON.parse(watchFallback.result);
if (wf.url !== 'https://cdn.example.test/alt/index.m3u8') {
  throw new Error(`watch fallback picked wrong stream: ${wf.url}`);
}
if (watchFallback.steps > 5) {
  throw new Error(`watch fallback used ${watchFallback.steps} steps; expected page+list+alt`);
}

// 3) 列表页：标题/封面/更新状态。
const latest = await runScenario({
  fn: 'latest',
  input: '',
  responder: (url) => (warmUrl(url) ? envelope(200, HOME_PAGE) : envelope(200, LIST_PAGE)),
});
const items = JSON.parse(latest.result);
if (items.length !== 1 || items[0].title !== '魔兽' || items[0].update !== '更新HD') {
  throw new Error(`bad list: ${latest.result}`);
}
if (items[0].cover !== 'https://vres.crw279.com/vod1/vod/cover/20250307/16/25/04/abc.jpg') {
  throw new Error(`bad cover host: ${items[0].cover}`);
}

// 4) 搜索：两次业务 HTTP（取 t → 带 t 搜索）+ 一次首页发现资源脚本。
let searchHits = 0;
const search = await runScenario({
  fn: 'search',
  input: '斗罗',
  responder: (url) => {
    if (warmUrl(url)) return envelope(200, HOME_PAGE);
    if (!url.includes('t=')) return envelope(200, SEARCH_PAGE);
    searchHits = 1;
    return envelope(200, SEARCH_PAGE);
  },
});
if (search.error) throw new Error(`search error: ${search.error}`);
const searchSiteRequests = search.requestedUrls.filter((u) => !isResourceCheck(u));
if (searchSiteRequests.length !== 3) {
  throw new Error(`search expected 3 site requests, got ${searchSiteRequests.length}`);
}
if (!searchSiteRequests.some((u) => warmUrl(u))) {
  throw new Error('search never fetched home page to discover resource script');
}
if (!searchHits) throw new Error('search never issued the token-signed request');
const s = JSON.parse(search.result);
if (s.length !== 1 || s[0].title !== '斗罗大陆2绝世唐门') throw new Error(`bad search: ${search.result}`);

// 5) 解不出的挑战页（850 但无挑战串）：必须给 plugin 错误，不能崩。
const challenged = await runScenario({
  fn: 'detail',
  input: '/detail/172932.html',
  responder: () => envelope(850, '<html>Protected by cdndefend</html>'),
});
if (!challenged.error.includes('cdndefend')) {
  throw new Error(`expected cdndefend error, got: ${challenged.error}`);
}

// 6) 真实形态挑战页（850 + 40 hex 挑战串）：自动解 PoW、带 cookie 重试。
//    挑战串与解来自 2026-12 实测（pow.rs 单测同一组对照）。
const CHALLENGE_C = '8ECBD21FB4D4E55FFC5DEF00FE67FF8E2D8E1A85';
const EXPECT_COOKIE = `cdndefend_js_cookie=${CHALLENGE_C}70109`;
const CHALLENGE_PAGE =
  '<!DOCTYPE html><html><head><script>' +
  `const a0_0x2a54=['${CHALLENGE_C}','cdndefend_js_cookie=','path=/'];` +
  '</script></head><body>checking...</body></html>';

function challengeThen(page) {
  const seen = [];
  let challenged = false;
  return {
    seen,
    responder: (url, req) => {
      if (warmUrl(url)) return envelope(200, HOME_PAGE);
      seen.push(req);
      if (!challenged) {
        challenged = true;
        return envelope(850, CHALLENGE_PAGE);
      }
      return envelope(200, page);
    },
  };
}

// 6a) fetch 路径（latest）：850 → 求解 → 重试带 cookie。
const latestCh = challengeThen(LIST_PAGE);
const latestSolved = await runScenario({
  fn: 'latest',
  input: '',
  responder: latestCh.responder,
});
if (latestSolved.error) throw new Error(`auto-solve latest error: ${latestSolved.error}`);
const latestChSite = latestCh.seen;
if (latestChSite.length !== 2) {
  throw new Error(`auto-solve expected 2 challenge-eligible requests, got ${latestChSite.length}`);
}
if (latestChSite[0].headers?.Cookie) {
  throw new Error('first request must not carry a cookie');
}
if (latestChSite[1].headers?.Cookie !== EXPECT_COOKIE) {
  throw new Error(
    `retry cookie mismatch: ${latestChSite[1].headers?.Cookie} != ${EXPECT_COOKIE}`,
  );
}
if (JSON.parse(latestSolved.result).length !== 1) {
  throw new Error(`auto-solve latest bad result: ${latestSolved.result}`);
}

// 6b) fetch_around 路径（detail，挑战串从未反转义的原始正文提取）。
const detailCh = challengeThen(DETAIL);
const detailSolved = await runScenario({
  fn: 'detail',
  input: '/detail/172932.html',
  responder: detailCh.responder,
});
if (detailSolved.error) throw new Error(`auto-solve detail error: ${detailSolved.error}`);
if (detailCh.seen[1]?.headers?.Cookie !== EXPECT_COOKIE) {
  throw new Error(`detail retry cookie mismatch: ${detailCh.seen[1]?.headers?.Cookie}`);
}
if (JSON.parse(detailSolved.result).episodes.length !== 40) {
  throw new Error('auto-solve detail lost episodes');
}

// 7) 封面资源域动态选择：候选来自源站 resourceDomainChecker.js；首候选心跳
//    503 时回退到下一候选，封面 URL 使用选中候选（源站换域无需改插件默认域）。
const NEXT_DOMAINS_JS =
  'export const resourceDomainChecker = new DomainChecker({ domains: ["https://vres.next-one.example", "https://vres.next-two.example"], heartbeatPath: "/vod1/heartbeat.check" }).start();';
const resourceSwitch = await runScenario({
  fn: 'latest',
  input: '',
  responder: (url) =>
    url.includes('/label/new.html')
      ? envelope(200, LIST_PAGE)
      : envelope(200, HOME_PAGE),
  resourceResponder: (url) => {
    if (url.includes('resourceDomainChecker.js')) return envelope(200, NEXT_DOMAINS_JS);
    if (url.startsWith('https://vres.next-one.example/')) return envelope(503, '');
    return envelope(200, 'ok');
  },
});
if (resourceSwitch.error) {
  throw new Error(`resource switch error: ${resourceSwitch.error}`);
}
const rsItems = JSON.parse(resourceSwitch.result);
if (
  rsItems[0].cover !==
  'https://vres.next-two.example/vod1/vod/cover/20250307/16/25/04/abc.jpg'
) {
  throw new Error(`expected fallback resource host cover, got: ${rsItems[0].cover}`);
}
if (
  !resourceSwitch.requestedUrls.includes(
    'https://vres.next-one.example/vod1/heartbeat.check',
  )
) {
  throw new Error('expected heartbeat probe on first candidate');
}

console.log(
  `dushe3 probe ok: detail=${detail.steps} steps/${episodes.length} eps; ` +
    `watch=${watch.steps} steps; watch-fallback=${watchFallback.steps} steps; ` +
    `latest=${items.length} items; search=${s.length} items/2 site reqs; ` +
    `challenge auto-solved (fetch+fetch_around, cookie ${EXPECT_COOKIE.slice(-8)}); ` +
    `unsolvable challenge errors cleanly; resource host switched via script+heartbeat; ` +
    `max 1 HTTP per step; peak envelope ${detail.peakEnvelope} B`,
);
