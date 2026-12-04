// bili-wbi watch 状态机探针：在 Node 的 WebAssembly 沙箱里驱动真实插件，
// 用假宿主响应验证多阶段流程（nav → 签名 → playurl）每次 take_result
// 最多发起一次 HTTP，避免同类 fuel 耗尽回归进入 Release。
//
// 用法：node scripts/probe_bili_wbi_watch.mjs plugins/bili-wbi/ts/build/plugin_bili_wbi_ts.wasm
import { readFileSync } from 'node:fs';

const wasmPath = process.argv[2];
if (!wasmPath) {
  console.error(
    'usage: node scripts/probe_bili_wbi_watch.mjs <plugin_bili_wbi_ts.wasm>',
  );
  process.exit(2);
}
const bytes = readFileSync(wasmPath);
const utf8 = new TextDecoder('utf-8');
const encoder = new TextEncoder();

const IMG_KEY = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SUB_KEY = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const NAV_BODY = JSON.stringify({
  // 匿名访问固定 -101，但 data.wbi_img 完整可用；插件应继续执行。
  code: -101,
  message: '账号未登录',
  data: {
    wbi_img: {
      img_url: `https://i0.hdslb.com/bfs/wbi/${IMG_KEY}.png`,
      sub_url: `https://i0.hdslb.com/bfs/wbi/${SUB_KEY}.png`,
    },
  },
});
const PLAYURL_OK_BODY = JSON.stringify({
  code: 0,
  data: {
    dash: {
      video: [
        { bandwidth: 900000, baseUrl: 'https://media.example.test/low.m4s' },
        { bandwidth: 1200000, baseUrl: 'https://media.example.test/high.m4s' },
      ],
    },
  },
});
const PLAYURL_REJECTED_BODY = JSON.stringify({
  code: -412,
  message: '请求被拦截',
});

function readCstr(memory, ptr) {
  const view = new Uint8Array(memory.buffer);
  let end = ptr;
  while (end < view.length && view[end] !== 0) end++;
  return utf8.decode(view.subarray(ptr, end));
}

function parseJsonOrThrow(raw, what) {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`${what} is not valid JSON: ${raw}`);
  }
}

async function runScenario({ input, navDate = 'Wed, 19 Nov 2025 08:00:00 GMT', playurlBody = PLAYURL_OK_BODY } = {}) {
  let nextHostHandle = 1;
  const calls = new Map();
  const requestedUrls = [];
  let newRequestsThisStep = 0;

  const imports = {
    grain: {
      grain_http_request(ptr, len) {
        // 由 run() 在每轮前安装，拿到当前实例的 memory。
        const memory = imports.grain._memory;
        const request = parseJsonOrThrow(
          utf8.decode(new Uint8Array(memory.buffer, ptr, len)),
          'host http request',
        );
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

        let response;
        if (call.url.indexOf('/x/web-interface/nav') >= 0) {
          const headers = {};
          if (navDate.length > 0) headers.Date = navDate;
          response = JSON.stringify({ status: 200, headers, body: NAV_BODY });
        } else if (call.url.indexOf('/x/player/wbi/playurl?') >= 0) {
          response = JSON.stringify({
            status: 200,
            headers: {},
            body: playurlBody,
          });
        } else {
          return -2;
        }

        const encoded = encoder.encode(response);
        if (encoded.length > bufCap) return -1;
        new Uint8Array(imports.grain._memory.buffer, bufPtr, encoded.length)
          .set(encoded);
        return encoded.length;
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
  for (const name of ['watch', 'take_result', 'last_error', 'free_result', 'alloc', 'dealloc']) {
    if (typeof api[name] !== 'function') {
      throw new Error(`missing wasm export: ${name}`);
    }
  }

  const inputBytes = encoder.encode(input + '\0');
  const inputPtr = api.alloc(inputBytes.length);
  if (!inputPtr) throw new Error('input allocation failed');
  new Uint8Array(api.memory.buffer, inputPtr, inputBytes.length).set(inputBytes);
  const task = api.watch(inputPtr);
  api.dealloc(inputPtr, inputBytes.length);
  if (!task) throw new Error('watch returned no task handle');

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
  if (steps >= 100) throw new Error('watch did not finish within 100 steps');
  return { requestedUrls, result, error, steps: steps + 1 };
}

// 正常路径：nav → 签名 playurl → dash 最高带宽直链。
const ok = await runScenario({ input: 'BV1gcs469Ecu|43723197779|1' });
if (ok.requestedUrls.length !== 2) {
  throw new Error(`expected 2 requests, got ${ok.requestedUrls.length}`);
}
if (ok.requestedUrls[0].indexOf('/x/web-interface/nav') < 0) {
  throw new Error(`first request should be nav, got ${ok.requestedUrls[0]}`);
}
const playurl = ok.requestedUrls[1];
if (playurl.indexOf('/x/player/wbi/playurl?') < 0) {
  throw new Error(`second request should be playurl, got ${playurl}`);
}
if (playurl.indexOf('bvid=BV1gcs469Ecu') < 0 || playurl.indexOf('cid=43723197779') < 0) {
  throw new Error(`playurl missing bvid/cid: ${playurl}`);
}
if (playurl.indexOf('&w_rid=') < 0) {
  throw new Error(`playurl is not wbi-signed: ${playurl}`);
}
const parsed = parseJsonOrThrow(ok.result, 'watch result');
if (parsed.url !== 'https://media.example.test/high.m4s') {
  throw new Error(`expected highest-bandwidth dash url, got: ${ok.result}`);
}
if (!parsed.headers || parsed.headers.Referer !== 'https://www.bilibili.com') {
  throw new Error(`watch result missing Referer header: ${ok.result}`);
}

// 源站风控：错误信封透传，且不再发起额外请求。
const rejected = await runScenario({
  input: 'BV1gcs469Ecu|43723197779|1',
  playurlBody: PLAYURL_REJECTED_BODY,
});
if (!rejected.error.includes('bili playurl rejected (code -412)')) {
  throw new Error(`expected playurl rejection error, got: ${rejected.error}`);
}
if (rejected.requestedUrls.length !== 2) {
  throw new Error(
    `expected 2 requests on rejection, got ${rejected.requestedUrls.length}`,
  );
}

// nav 缺 Date 头：立即进入错误终态，不重试、不发起 playurl。
const noDate = await runScenario({
  input: 'BV1gcs469Ecu|43723197779|1',
  navDate: '',
});
if (!noDate.error.includes('nav response missing Date header')) {
  throw new Error(`expected missing Date error, got: ${noDate.error}`);
}
if (noDate.requestedUrls.length !== 1) {
  throw new Error(
    `expected only the nav request, got ${noDate.requestedUrls.length}`,
  );
}

// 非法输入：phase 0 直接报错，零 HTTP。
const badInput = await runScenario({ input: 'not-a-bvid' });
if (!badInput.error.includes('bili watch expects bvid|cid|page')) {
  throw new Error(`expected protocol error, got: ${badInput.error}`);
}
if (badInput.requestedUrls.length !== 0) {
  throw new Error(
    `expected no HTTP for invalid input, got ${badInput.requestedUrls.length}`,
  );
}

console.log(
  `bili-wbi watch probe ok: success=${ok.steps} steps/2 requests; ` +
    `rejected=${rejected.steps} steps/2 requests; ` +
    `no-date=${noDate.steps} steps/1 request; bad-input=${badInput.steps} steps/0 requests; ` +
    'max 1 new HTTP request per step',
);
