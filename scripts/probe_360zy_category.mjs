// 360资源 category 状态机探针：在 Node 的 WebAssembly 沙箱里驱动真实插件，
// 用假宿主响应验证 category 走 ajax/data JSON 接口：
//   - 只发起 1 次 HTTP 请求，URL 为 /index.php/ajax/data?mid=1&tid=..&page=..&limit=20
//   - 正确映射 title/url/cover/update
//   - 域名失败时故障转移到下一个域名
//   - 未知分类报 plugin 错误
//
// 用法：node scripts/probe_360zy_category.mjs [plugin_360zy_ts.wasm]
import { readFileSync } from 'node:fs';

const wasmPath =
  process.argv[2] ?? 'plugins/360zy/ts/build/plugin_360zy_ts.wasm';
const bytes = readFileSync(wasmPath);
const utf8 = new TextDecoder('utf-8');
const encoder = new TextEncoder();

function readCstr(memory, ptr) {
  const view = new Uint8Array(memory.buffer);
  let end = ptr;
  while (end < view.length && view[end] !== 0) end++;
  return utf8.decode(view.subarray(ptr, end));
}

function readMemoryString(memory, ptr, len) {
  return utf8.decode(new Uint8Array(memory.buffer, ptr, len));
}

function ajaxBody(ids) {
  return JSON.stringify({
    code: 1,
    msg: '数据列表',
    page: 1,
    pagecount: 1554,
    limit: 20,
    total: 31071,
    list: ids.map((id) => ({
      vod_id: id,
      vod_name: '片' + id,
      vod_pic: 'https://img.example.test/' + id + '.jpg',
      vod_remarks: '更新至' + (id % 10) + '集',
    })),
  });
}

async function runScenario({
  cat = '电影',
  page = 1,
  failFirstDomain = false,
  responseFn = null,
} = {}) {
  let nextHostHandle = 1;
  const calls = new Map();
  const requestedUrls = [];
  let newRequestsThisStep = 0;

  const imports = {
    grain: {
      grain_http_request(ptr, len) {
        const memory = imports.grain._memory;
        const request = JSON.parse(readMemoryString(memory, ptr, len));
        const handle = nextHostHandle++;
        requestedUrls.push(request.url);
        newRequestsThisStep++;
        calls.set(handle, { url: request.url, pending: true });
        return handle;
      },
      grain_event_wait(handle, bufPtr, bufCap) {
        const call = calls.get(handle);
        if (!call) return -2;
        if (call.pending) {
          call.pending = false;
          return 0;
        }
        const isFirst = requestedUrls[0] === call.url;
        const fail = failFirstDomain && isFirst;
        const body = fail
          ? '<html>not json</html>'
          : (responseFn ? responseFn(call.url) : ajaxBody([113090, 112407]));
        const response = encoder.encode(
          JSON.stringify({
            status: fail ? 502 : 200,
            headers: {},
            body,
          }),
        );
        if (response.length > bufCap) return -1;
        new Uint8Array(imports.grain._memory.buffer, bufPtr, response.length).set(
          response,
        );
        return response.length;
      },
      grain_log() {},
      grain_xpath_query: () => 0,
      grain_crypto_md5: () => 0,
      grain_crypto_base64_encode: () => 0,
    },
  };

  const { instance } = await WebAssembly.instantiate(bytes, imports);
  const api = instance.exports;
  imports.grain._memory = api.memory;
  for (const name of [
    'category',
    'take_result',
    'last_error',
    'free_result',
    'alloc',
    'dealloc',
  ]) {
    if (typeof api[name] !== 'function') {
      throw new Error(`missing wasm export: ${name}`);
    }
  }

  const input = encoder.encode(cat + '\0');
  const inputPtr = api.alloc(input.length);
  if (!inputPtr) throw new Error('input allocation failed');
  new Uint8Array(api.memory.buffer, inputPtr, input.length).set(input);
  const task = api.category(inputPtr, page);
  api.dealloc(inputPtr, input.length);
  if (!task) throw new Error('category returned no task handle');

  let result = '';
  let error = '';
  let steps = 0;
  for (; steps < 100; steps++) {
    newRequestsThisStep = 0;
    const resultPtr = api.take_result(task);
    if (newRequestsThisStep > 1) {
      throw new Error(
        `step ${steps + 1} started ${newRequestsThisStep} HTTP requests; ` +
          'a single step must start at most one',
      );
    }
    if (resultPtr) {
      result = readCstr(api.memory, resultPtr);
      api.free_result(resultPtr);
      break;
    }
    const errorPtr = api.last_error();
    if (errorPtr) {
      error = readCstr(api.memory, errorPtr);
      api.free_result(errorPtr);
      break;
    }
  }
  if (steps >= 100) throw new Error('category did not finish within 100 steps');
  return { requestedUrls, result, error, steps: steps + 1 };
}

// 电影：单次 ajax/data 请求，映射正确
const movie = await runScenario();
if (movie.error) throw new Error(`movie category failed: ${movie.error}`);
if (movie.requestedUrls.length !== 1) {
  throw new Error(
    `expected 1 ajax/data request, got ${movie.requestedUrls.length}: ` +
      JSON.stringify(movie.requestedUrls),
  );
}
const wantUrl =
  'https://360zy.com/index.php/ajax/data?mid=1&tid=1&page=1&limit=20';
if (movie.requestedUrls[0] !== wantUrl) {
  throw new Error(`unexpected request url: ${movie.requestedUrls[0]}`);
}
const movieItems = JSON.parse(movie.result);
if (movieItems.length !== 2) throw new Error('expected 2 items');
if (
  movieItems[0].title !== '片113090' ||
  movieItems[0].url !== '113090' ||
  movieItems[0].cover !== 'https://img.example.test/113090.jpg' ||
  movieItems[0].update !== '更新至0集'
) {
  throw new Error(`unexpected first item: ${JSON.stringify(movieItems[0])}`);
}

// 综艺：tid=3，page=2
const variety = await runScenario({ cat: '综艺', page: 2 });
if (variety.error) throw new Error(`variety category failed: ${variety.error}`);
const wantVarietyUrl =
  'https://360zy.com/index.php/ajax/data?mid=1&tid=3&page=2&limit=20';
if (variety.requestedUrls.length !== 1 || variety.requestedUrls[0] !== wantVarietyUrl) {
  throw new Error(
    `unexpected variety requests: ${JSON.stringify(variety.requestedUrls)}`,
  );
}

// 首个域名失败 → 故障转移到第二个域名
const failover = await runScenario({ failFirstDomain: true });
if (failover.error) throw new Error(`failover category failed: ${failover.error}`);
if (failover.requestedUrls.length !== 2) {
  throw new Error(
    `expected 2 requests on failover, got ${failover.requestedUrls.length}`,
  );
}
if (!failover.requestedUrls[1].startsWith('https://360zy.net/index.php/ajax/data?')) {
  throw new Error(`unexpected failover url: ${failover.requestedUrls[1]}`);
}

// 未知分类 → plugin 错误
const unknown = await runScenario({ cat: '纪录片' });
if (!unknown.error.includes('unknown category')) {
  throw new Error(`expected unknown category error, got: ${unknown.error}`);
}
if (unknown.requestedUrls.length !== 0) {
  throw new Error('unknown category should not make HTTP requests');
}

console.log(
  `360zy category probe ok: movie=${movie.steps} steps/1 request; ` +
    `variety tid=3 page=2; failover=${failover.requestedUrls.length} requests; ` +
    'unknown category -> plugin error',
);
