// 通用活体探针：在 Node 的 WebAssembly 沙箱里驱动真实插件，并把插件的
// grain_http_request 真正发到线上（Node 原生 fetch），用来验证新插件
// 选择器/接口是否对得上当前站点。
//
// 用法：
//   node scripts/probe_live.mjs <plugin.wasm> latest [page]
//   node scripts/probe_live.mjs <plugin.wasm> category <分类名> [page]
//   node scripts/probe_live.mjs <plugin.wasm> search <关键词>
//   node scripts/probe_live.mjs <plugin.wasm> detail <url>
//   node scripts/probe_live.mjs <plugin.wasm> watch <url>
//
// 输出：每次 HTTP 请求的 method/url/status，以及插件最终结果（或错误信封）。
import { readFileSync } from 'node:fs';

const [wasmPath, cmd, ...rest] = process.argv.slice(2);
if (!wasmPath || !cmd) {
  console.error(
    'usage: node scripts/probe_live.mjs <plugin.wasm> <latest|category|search|detail|watch> [args...]',
  );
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

function readMemoryString(memory, ptr, len) {
  return utf8.decode(new Uint8Array(memory.buffer, ptr, len));
}

let nextHostHandle = 1;
const calls = new Map();
let memory = null;
const requested = [];

async function doFetch(request) {
  const headers = request.headers ?? {};
  try {
    const res = await fetch(request.url, {
      method: request.method ?? 'GET',
      headers,
      body: request.body && request.body.length > 0 ? request.body : undefined,
      redirect: 'manual',
    });
    const buf = new Uint8Array(await res.arrayBuffer());
    const hdrs = {};
    for (const [k, v] of res.headers) hdrs[k] = v;
    if (!hdrs.date && !hdrs.Date) hdrs.Date = new Date().toUTCString();
    const body = new TextDecoder('utf-8').decode(buf);
    return {
      status: res.status,
      headers: hdrs,
      body,
    };
  } catch (e) {
    return { code: 'http', message: String(e && e.message ? e.message : e) };
  }
}

const imports = {
  grain: {
    grain_http_request(ptr, len) {
      const request = JSON.parse(readMemoryString(memory, ptr, len));
      const handle = nextHostHandle++;
      requested.push(request);
      const entry = { pending: true, response: null };
      calls.set(handle, entry);
      doFetch(request).then((r) => {
        entry.response = r;
      });
      return handle;
    },
    grain_event_wait(handle, bufPtr, bufCap) {
      const call = calls.get(handle);
      if (!call) return -2;
      if (call.response == null) return 0;
      const response = encoder.encode(JSON.stringify(call.response));
      if (response.length > bufCap) return -1;
      new Uint8Array(memory.buffer, bufPtr, response.length).set(response);
      return response.length;
    },
    grain_log(level, ptr, len) {
      const msg = readMemoryString(memory, ptr, len);
      console.error(`[log ${level}] ${msg}`);
    },
    grain_xpath_query: () => 0,
    grain_crypto_md5: () => 0,
    grain_crypto_base64_encode: () => 0,
  },
};

const { instance } = await WebAssembly.instantiate(bytes, imports);
const api = instance.exports;
memory = api.memory;

function allocCstr(s) {
  const b = encoder.encode(s + '\0');
  const p = api.alloc(b.length);
  if (!p) throw new Error('alloc failed');
  new Uint8Array(api.memory.buffer, p, b.length).set(b);
  return { p, len: b.length };
}

let task;
if (cmd === 'latest') {
  task = api.latest(Number(rest[0] ?? 1));
} else if (cmd === 'category') {
  const a = allocCstr(rest[0] ?? '电影');
  task = api.category(a.p, Number(rest[1] ?? 1));
  api.dealloc(a.p, a.len);
} else if (cmd === 'search') {
  const a = allocCstr(rest[0] ?? '');
  task = api.search(a.p);
  api.dealloc(a.p, a.len);
} else if (cmd === 'detail') {
  const a = allocCstr(rest[0] ?? '');
  task = api.detail(a.p);
  api.dealloc(a.p, a.len);
} else if (cmd === 'watch') {
  const a = allocCstr(rest[0] ?? '');
  task = api.watch(a.p);
  api.dealloc(a.p, a.len);
} else {
  console.error('unknown command: ' + cmd);
  process.exit(2);
}
if (!task) {
  console.error('task handle is 0');
  process.exit(1);
}

let result = '';
let error = '';
const deadline = Date.now() + 120000;
while (Date.now() < deadline) {
  const resultPtr = api.take_result(task);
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
  await new Promise((r) => setTimeout(r, 10));
}

for (const r of requested) {
  console.error(`HTTP ${r.method ?? 'GET'} ${r.url}`);
}
if (error) {
  console.log('ERROR: ' + error);
  process.exit(1);
}
console.log('RESULT: ' + result);
