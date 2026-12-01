// V动漫 watch 状态机探针：在 Node 的 WebAssembly 沙箱里驱动真实插件，
// 用假宿主响应验证「每次 take_result 最多发起一次 HTTP」，防止 while(true)
// 连续收割/发起请求再次把 fuel 跑光。
//
// 用法：node scripts/probe_vdm8_watch.mjs plugins/vdm8/ts/build/plugin_vdm8_ts.wasm
import { readFileSync } from 'node:fs';

const wasmPath = process.argv[2];
if (!wasmPath) {
  console.error('usage: node scripts/probe_vdm8_watch.mjs <plugin_vdm8_ts.wasm>');
  process.exit(2);
}
const bytes = readFileSync(wasmPath);
const utf8 = new TextDecoder('utf-8');
const encoder = new TextEncoder();

function readMemoryString(memory, ptr, len) {
  return utf8.decode(new Uint8Array(memory.buffer, ptr, len));
}

function readCstr(memory, ptr) {
  const view = new Uint8Array(memory.buffer);
  let end = ptr;
  while (end < view.length && view[end] !== 0) end++;
  return utf8.decode(view.subarray(ptr, end));
}

async function runScenario({ mediaAtSid = 0 } = {}) {
  let nextHostHandle = 1;
  const calls = new Map();
  const requestedUrls = [];
  let newRequestsThisStep = 0;

  const imports = {
    grain: {
      grain_http_request(ptr, len) {
        // 由 run() 在每轮前安装，拿到当前实例的 memory。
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
        const sid = Number(call.url.match(/\/sid\/(\d+)\//)?.[1] ?? 0);
        const direct = sid === mediaAtSid
          ? `https://media.example.test/sid-${sid}/index.m3u8`
          : `https://share.example.test/video/${sid}`;
        const body = `<html><script>player_aaaa={"url":"${direct}"}</script></html>`;
        const response = encoder.encode(JSON.stringify({
          status: 200,
          headers: {},
          body,
        }));
        if (response.length > bufCap) return -1;
        new Uint8Array(imports.grain._memory.buffer, bufPtr, response.length)
          .set(response);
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
  for (const name of ['watch', 'take_result', 'last_error', 'free_result', 'alloc', 'dealloc']) {
    if (typeof api[name] !== 'function') {
      throw new Error(`missing wasm export: ${name}`);
    }
  }

  const input = encoder.encode(
    'https://www.vdm8.com/vod/play/id/123/sid/1/nid/1.html\0',
  );
  const inputPtr = api.alloc(input.length);
  if (!inputPtr) throw new Error('input allocation failed');
  new Uint8Array(api.memory.buffer, inputPtr, input.length).set(input);
  const task = api.watch(inputPtr);
  api.dealloc(inputPtr, input.length);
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

// 全部线路均为分享页：逐步走完候选，最后进入明确错误终态。
const failed = await runScenario();
if (!failed.error.includes('no playable source found')) {
  throw new Error(`expected terminal watch error, got: ${failed.error}`);
}
if (failed.requestedUrls.length !== 8) {
  throw new Error(
    `expected 8 distinct sid requests, got ${failed.requestedUrls.length}`,
  );
}

// 第三条线路给出直链：立即停止，不继续请求后续线路。
const succeeded = await runScenario({ mediaAtSid: 3 });
const parsed = JSON.parse(succeeded.result);
if (parsed.url !== 'https://media.example.test/sid-3/index.m3u8') {
  throw new Error(`unexpected direct url: ${succeeded.result}`);
}
if (succeeded.requestedUrls.length !== 3) {
  throw new Error(
    `expected to stop after sid=3, got ${succeeded.requestedUrls.length} requests`,
  );
}

console.log(
  `vdm8 watch probe ok: failure=${failed.steps} steps/${failed.requestedUrls.length} requests; ` +
    `success=${succeeded.steps} steps/${succeeded.requestedUrls.length} requests; ` +
    'max 1 new HTTP request per step',
);
