// 极速追剧（jisuzhuiju.com）插件 —— 自研 Thymeleaf 服务端渲染站。
//
// 链路（2026-12-31 实测）：
//   latest   GET / → HTML 卡片 a[href="/detail/<id>.html"] .vod-card
//            （.vod-title 标题、img[src] 封面、.vod-subtitle 副标题）。
//            ?page= 不存在（404），首页固定 60 条；page>1 无分页可用，返回首页。
//   category GET /filter?channel=<1|2|3|4>&page=<p>（1 电视剧 / 2 电影 /
//            3 动漫 / 4 综艺），每页 12 条，卡片同上（带 .vod-badge-episodes
//            更新状态）。备注：/type/<slug>.html 不支持分页。
//   search   GET /search?keyword=<urlencode(kw)> → .search-item 卡片
//            （.search-item-title 标题、img[src] 封面、.search-item-type 类型）。
//   detail   GET /detail/<id>.html：JSON-LD（@graph 里 TVSeries/Movie 的
//            name/description/image/episode[]）+ 线路 section：
//            button.source-tab（中文线路名，data-target="source-N"）与
//            <div class="source-panel" id="source-N"> 内的
//            a.episode-btn[href="/vodplay/<id>-<from>-<n>.html"] 配对。
//            episodes[].url 直接用 /vodplay 绝对地址（watch 从中解析 from/n）。
//   watch    GET /api/play-url?vodId=<id>&playFrom=<from>&index=<n> →
//            {"mode":"native","code":200,"url":"...m3u8"}（失败 code=500；
//            频控 429 时重试一次）。返回 headers 带 Referer。
//
// 所有页面均为 UTF-8 HTML；wasm 内没有正则，解析全部 indexOf 线性扫描。

import {
  HostCall,
  Task,
  httpGet,
  jsonQuote,
  log,
  readCstr,
  setMeta,
  spawn,
} from "../../../pdk-as/src/index";
import { JsonValue, parseJson } from "../../../pdk-as/src/util/json";
import { urlencode } from "../../../pdk-as/src/util/urlencode";

export * from "../../../pdk-as/src/index";

// ABI v1 fail-closed：permissions.net 覆盖插件实际请求的 host（只有本站）。
// 封面图床（qpic / ykimg 等）由宿主 UI 拉取，不经插件 HTTP。
// capabilities 覆盖 PDK 产物里实际保留的 grain import（export * 让
// http/log/xpath/crypto 六个 import 全部留在 wasm 里，与其它 TS 插件一致）。
setMeta(
  '{"name":"极速追剧","version":"v0.0.1","type":"bangumi","package":"jisuzhuiju.com","author":"grain-engine","lang":"zh-cn","webSite":"https://jisuzhuiju.com","icon":"","nsfw":false,' +
    '"abiVersion":1,' +
    '"capabilities":["http","log","xpath","crypto"],' +
    '"permissions":{"net":["https://jisuzhuiju.com:443"],"log":true,"crypto":["md5","base64"]}}',
);

const BASE: string = "https://jisuzhuiju.com";
const UA: string =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const REQ_HEADERS: string =
  '{"User-Agent":"' + UA + '","Referer":"' + BASE + '/"}';

// ---------------------------------------------------------------------------
// 通用字符串 / HTML 工具
// ---------------------------------------------------------------------------

function hexDigit(c: i32): i32 {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 97 && c <= 102) return c - 87;
  if (c >= 65 && c <= 70) return c - 55;
  return -1;
}

function codePointToString(cp: i32): string {
  if (cp <= 0xffff) return String.fromCharCode(cp);
  const v = cp - 0x10000;
  return String.fromCharCode(0xd800 + (v >> 10)) + String.fromCharCode(0xdc00 + (v & 0x3ff));
}

function decodeEntities(s: string): string {
  if (s.indexOf("&") < 0) return s;
  let out = "";
  let i = 0;
  while (i < s.length) {
    const amp = s.indexOf("&", i);
    if (amp < 0) { out += s.substring(i); break; }
    out += s.substring(i, amp);
    const semi = s.indexOf(";", amp + 1);
    if (semi < 0 || semi - amp > 12) { out += "&"; i = amp + 1; continue; }
    const ent = s.substring(amp + 1, semi);
    let rep: string | null = null;
    if (ent == "amp") rep = "&";
    else if (ent == "quot") rep = '"';
    else if (ent == "lt") rep = "<";
    else if (ent == "gt") rep = ">";
    else if (ent == "apos") rep = "'";
    else if (ent == "nbsp") rep = " ";
    else if (ent.length > 1 && ent.charCodeAt(0) == 35) {
      let cp = -1;
      if (ent.length > 2 && (ent.charCodeAt(1) == 120 || ent.charCodeAt(1) == 88)) {
        let v = 0;
        let ok = ent.length <= 8;
        for (let k = 2; ok && k < ent.length; k++) {
          const h = hexDigit(ent.charCodeAt(k));
          if (h < 0) ok = false;
          else v = (v << 4) | h;
        }
        if (ok && v > 0 && v <= 0x10ffff) cp = v;
      } else {
        let v = 0;
        let ok = ent.length <= 8;
        for (let k = 1; ok && k < ent.length; k++) {
          const d = ent.charCodeAt(k);
          if (d < 48 || d > 57) ok = false;
          else v = v * 10 + (d - 48);
        }
        if (ok && v > 0 && v <= 0x10ffff) cp = v;
      }
      if (cp > 0) rep = codePointToString(cp);
    }
    if (rep == null) { out += "&"; i = amp + 1; continue; }
    out += rep;
    i = semi + 1;
  }
  return out;
}

function stripTags(s: string): string {
  if (s.indexOf("<") < 0) return s;
  let out = "";
  let i = 0;
  while (i < s.length) {
    const lt = s.indexOf("<", i);
    if (lt < 0) { out += s.substring(i); break; }
    out += s.substring(i, lt);
    const gt = s.indexOf(">", lt);
    if (gt < 0) break;
    i = gt + 1;
  }
  return out;
}

function trimWs(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end) {
    const c = s.charCodeAt(start);
    if (c == 32 || c == 9 || c == 10 || c == 13 || c == 0x3000 || c == 0xa0) start++;
    else break;
  }
  while (end > start) {
    const c = s.charCodeAt(end - 1);
    if (c == 32 || c == 9 || c == 10 || c == 13 || c == 0x3000 || c == 0xa0) end--;
    else break;
  }
  return s.substring(start, end);
}

function cleanText(s: string): string {
  return trimWs(decodeEntities(stripTags(s)));
}

function attrValueFrom(s: string, from: i32, name: string): string {
  const key = name + '="';
  const i = s.indexOf(key, from);
  if (i < 0) return "";
  const start = i + key.length;
  const end = s.indexOf('"', start);
  if (end < 0) return "";
  return s.substring(start, end);
}

function absolutize(u0: string): string {
  const u = trimWs(u0);
  if (u.length == 0) return "";
  if (u.startsWith("http://") || u.startsWith("https://")) return u;
  if (u.startsWith("//")) return "https:" + u;
  if (u.startsWith("/")) return BASE + u;
  return BASE + "/" + u;
}

// ---------------------------------------------------------------------------
// 列表 / 搜索解析
// ---------------------------------------------------------------------------

/// 列表卡片解析（首页 / filter 页同构）：
/// `<a href="/detail/<id>.html" ...><div class="vod-card">…vod-title…</div></a>`。
/// 块从 `<a` 的 href 起，到下一个 /detail/ 锚点为止；块内取 title、img src、
/// .vod-subtitle（类型串）与 .vod-badge-episodes（更新状态，首页无）。
function parseCards(html: string): string {
  const marker = 'href="/detail/';
  let out = "[";
  let first = true;
  let pos = html.indexOf(marker);
  while (pos >= 0) {
    const idStart = pos + marker.length;
    const idEnd = html.indexOf(".html", idStart);
    if (idEnd < 0) break;
    const id = html.substring(idStart, idEnd);
    let next = html.indexOf(marker, idEnd);
    const blockEnd = next < 0 ? html.length : next;
    const block = html.substring(pos, blockEnd);
    pos = next;

    let allDigits = id.length > 0;
    for (let k = 0; k < id.length; k++) {
      const c = id.charCodeAt(k);
      if (c < 48 || c > 57) { allDigits = false; break; }
    }
    if (!allDigits) continue;

    let title = "";
    const tAt = block.indexOf('class="vod-title');
    if (tAt >= 0) {
      const gt = block.indexOf(">", tAt);
      const close = block.indexOf("</p>", gt);
      if (gt >= 0 && close > gt) title = cleanText(block.substring(gt + 1, close));
    }
    if (title.length == 0) {
      const alt = attrValueFrom(block, 0, "alt");
      const sp = alt.indexOf("封面");
      title = trimWs(sp > 0 ? alt.substring(0, sp) : alt);
    }
    if (title.length == 0) continue;

    let cover = "";
    const imgAt = block.indexOf("<img");
    if (imgAt >= 0) cover = attrValueFrom(block, imgAt, "src");

    let update = "";
    const bAt = block.indexOf("vod-badge-episodes");
    if (bAt >= 0) {
      const gt = block.indexOf(">", bAt);
      const close = block.indexOf("<", gt);
      if (gt >= 0 && close > gt) update = cleanText(block.substring(gt + 1, close));
    }

    if (!first) out += ",";
    first = false;
    out +=
      '{"title":' + jsonQuote(title) +
      ',"url":' + jsonQuote(BASE + "/detail/" + id + ".html") +
      ',"cover":' + jsonQuote(absolutize(cover)) +
      ',"update":' + jsonQuote(update) + "}";
  }
  return out + "]";
}

/// 搜索页卡片：`<div class="search-item">` 块内
/// `a.search-item-poster img[src]` 封面、`.search-item-title` 标题、
/// `.search-item-type` 类型。
function parseSearchCards(html: string): string {
  const marker = 'class="search-item"';
  let out = "[";
  let first = true;
  let pos = html.indexOf(marker);
  while (pos >= 0) {
    let next = html.indexOf(marker, pos + marker.length);
    const blockEnd = next < 0 ? html.length : next;
    const block = html.substring(pos, blockEnd);
    pos = next;

    let href = "";
    const hAt = block.indexOf('href="/detail/');
    if (hAt >= 0) {
      const s = hAt + 6;
      const e = block.indexOf('"', s);
      if (e > s) href = block.substring(s, e);
    }
    if (href.indexOf("/detail/") < 0) continue;
    const url = absolutize(href.substring(href.indexOf("/detail/")));

    let title = "";
    const tAt = block.indexOf("search-item-title");
    if (tAt >= 0) {
      const gt = block.indexOf(">", tAt);
      const close = block.indexOf("</a>", gt);
      if (gt >= 0 && close > gt) title = cleanText(block.substring(gt + 1, close));
    }
    if (title.length == 0) continue;

    let cover = "";
    const imgAt = block.indexOf("<img");
    if (imgAt >= 0) cover = attrValueFrom(block, imgAt, "src");

    let update = "";
    const tyAt = block.indexOf("search-item-type");
    if (tyAt >= 0) {
      const gt = block.indexOf(">", tyAt);
      const close = block.indexOf("</span>", gt);
      if (gt >= 0 && close > gt) update = cleanText(block.substring(gt + 1, close));
    }

    if (!first) out += ",";
    first = false;
    out +=
      '{"title":' + jsonQuote(title) +
      ',"url":' + jsonQuote(url) +
      ',"cover":' + jsonQuote(absolutize(cover)) +
      ',"update":' + jsonQuote(update) + "}";
  }
  return out + "]";
}

// ---------------------------------------------------------------------------
// 详情页解析
// ---------------------------------------------------------------------------

/// 取 JSON-LD（<script type="application/ld+json">）里 TVSeries/Movie 对象的
/// 字段值。返回 title/cover/description；同时返回是否有 LD。
function ldField(ld: JsonValue, key: string): string {
  const v = ld.get(key);
  if (v == null) return "";
  if (v.isString()) return v.asString();
  if (v.isNumber()) return v.numRaw.length > 0 ? v.numRaw : v.asNumber().toString();
  return "";
}

/// 提取页面里第一个 application/ld+json 脚本内容。
function extractLd(html: string): string {
  const marker = 'type="application/ld+json"';
  const at = html.indexOf(marker);
  if (at < 0) return "";
  const gt = html.indexOf(">", at);
  const end = html.indexOf("</script>", gt);
  if (gt < 0 || end < 0) return "";
  return html.substring(gt + 1, end);
}

/// 从 @graph 里找到 TVSeries/Movie（按 @type 字段）。
function pickLdNode(ldJson: string): JsonValue | null {
  const v = parseJson(ldJson);
  if (v == null || !v.isObject()) return null;
  const graph = v.get("@graph");
  if (graph != null && graph.isArray()) {
    for (let i = 0; i < graph.length; i++) {
      const n = graph.at(i);
      if (n == null || !n.isObject()) continue;
      const ty = n.get("@type");
      if (ty != null && ty.isString()) {
        const t = ty.asString();
        if (t == "TVSeries" || t == "Movie") return n;
      }
    }
  }
  return v;
}

/// 解析详情页的线路：button.source-tab（中文名 + data-target="source-N"）
/// 与 <div class="source-panel" id="source-N"> 的 a.episode-btn 配对。
/// 直接拼字符串（不为每集建 JsonValue 树）。
class PlayLinesResult {
  eps: string;
  lines: string;
  count: i32;
  constructor(eps: string, lines: string, count: i32) {
    this.eps = eps;
    this.lines = lines;
    this.count = count;
  }
}

function parsePlayLines(html: string): PlayLinesResult {
  // 线路名：data-target="source-N" 的按钮文本。
  const targetIds: string[] = [];
  const targetNames: string[] = [];
  const tabMarker = 'class="source-tab';
  let pos = html.indexOf(tabMarker);
  while (pos >= 0) {
    const target = attrValueFrom(html, pos, "data-target");
    if (target.length > 0) {
      const gt = html.indexOf(">", pos);
      const close = html.indexOf("</button>", gt);
      let name = gt >= 0 && close > gt ? cleanText(html.substring(gt + 1, close)) : "";
      targetIds.push(target);
      targetNames.push(name);
    }
    pos = html.indexOf(tabMarker, pos + tabMarker.length);
  }

  // 面板：id="source-N" 的 div。按出现顺序与 tab 名的顺序一致，但更稳妥的
  // 是按下标找 targetIds 里同一个 id 的中文名。
  let out = "[";
  let firstLine = true;
  let count = 0;
  let firstEps = "[]";

  const panelStarts: i32[] = [];
  let scan = html.indexOf('class="source-panel"');
  while (scan >= 0) {
    panelStarts.push(scan);
    scan = html.indexOf('class="source-panel"', scan + 20);
  }
  for (let b = 0; b < panelStarts.length; b++) {
    const start = panelStarts[b];
    let end = b + 1 < panelStarts.length ? panelStarts[b + 1] : html.length;
    if (end - start > 40000) end = start + 40000;
    const block = html.substring(start, end);
    const pid = attrValueFrom(block, 0, "id");
    let name = "";
    for (let i = 0; i < targetIds.length; i++) {
      if (targetIds[i] == pid) { name = targetNames[i]; break; }
    }
    if (name.length == 0) name = "线路" + (count + 1).toString();

    const parts: string[] = [];
    let k = 0;
    while (k < block.length) {
      const hAt = block.indexOf('href="/vodplay/', k);
      if (hAt < 0) break;
      const vStart = hAt + 6;
      let vEnd = block.indexOf('"', vStart);
      if (vEnd < 0) vEnd = block.length;
      const href = block.substring(vStart, vEnd);
      // 文本：>标题</a>
      const gt = block.indexOf(">", vEnd);
      const close = block.indexOf("</a>", gt);
      let title = gt >= 0 && close > gt ? cleanText(block.substring(gt + 1, close)) : "";
      if (title.length == 0) title = "第" + (parts.length + 1).toString() + "集";
      parts.push('{"title":' + jsonQuote(title) + ',"url":' + jsonQuote(absolutize(href)) + "}");
      k = vEnd + 1;
    }
    if (parts.length == 0) continue;
    const epsJson = "[" + parts.join(",") + "]";
    out += (firstLine ? "" : ",") + '{"name":' + jsonQuote(name) + ',"episodes":' + epsJson + "}";
    if (firstLine) firstEps = epsJson;
    firstLine = false;
    count++;
  }
  out += "]";
  return new PlayLinesResult(firstEps, out, count);
}

function normalizeDetailUrl(u0: string): string {
  const u = trimWs(u0);
  if (u.length == 0) return "";
  if (u.startsWith("http://") || u.startsWith("https://")) return u;
  if (u.startsWith("//")) return "https:" + u;
  if (u.startsWith("/")) return BASE + u;
  if (u.indexOf("/detail/") >= 0) return BASE + "/" + u;
  return BASE + "/detail/" + u + ".html";
}

// ---------------------------------------------------------------------------
// 宿主信封（轻量解析）
// ---------------------------------------------------------------------------

class HostEnvelope {
  hasStatus: bool = false;
  status: i32 = 0;
  body: string = "";
  code: string = "";
  message: string = "";
  valid: bool = false;
}

function skipWsAt(s: string, i: i32): i32 {
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c == 32 || c == 9 || c == 10 || c == 13) i++;
    else break;
  }
  return i;
}

function skipStringEnd(s: string, quoteAt: i32): i32 {
  let i = quoteAt + 1;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c == 92) { i += 2; continue; }
    if (c == 34) return i + 1;
    i++;
  }
  return s.length;
}

function decodeStringAt(s: string, quoteAt: i32): string {
  if (quoteAt < 0 || quoteAt >= s.length) return "";
  const parts: string[] = [];
  let runStart = quoteAt + 1;
  let i = runStart;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c == 34) {
      if (i > runStart) parts.push(s.substring(runStart, i));
      return parts.join("");
    }
    if (c != 92) { i++; continue; }
    if (i > runStart) parts.push(s.substring(runStart, i));
    if (i + 1 >= s.length) break;
    const e = s.charCodeAt(i + 1);
    i += 2;
    if (e == 34) parts.push("\"");
    else if (e == 92) parts.push("\\");
    else if (e == 47) parts.push("/");
    else if (e == 98) parts.push("\x08");
    else if (e == 102) parts.push("\x0c");
    else if (e == 110) parts.push("\n");
    else if (e == 114) parts.push("\r");
    else if (e == 116) parts.push("\t");
    else if (e == 117 && i + 4 <= s.length) {
      const h0 = hexDigit(s.charCodeAt(i));
      const h1 = hexDigit(s.charCodeAt(i + 1));
      const h2 = hexDigit(s.charCodeAt(i + 2));
      const h3 = hexDigit(s.charCodeAt(i + 3));
      if ((h0 | h1 | h2 | h3) >= 0) {
        parts.push(String.fromCharCode((h0 << 12) | (h1 << 8) | (h2 << 4) | h3));
        i += 4;
      }
    }
    runStart = i;
  }
  return parts.join("");
}

function skipValueAt(s: string, startAt: i32): i32 {
  let i = skipWsAt(s, startAt);
  if (i >= s.length) return i;
  const c = s.charCodeAt(i);
  if (c == 34) return skipStringEnd(s, i);
  if (c == 123 || c == 91) {
    let depth = 0;
    while (i < s.length) {
      const ch = s.charCodeAt(i);
      if (ch == 34) { i = skipStringEnd(s, i); continue; }
      if (ch == 123 || ch == 91) depth++;
      else if (ch == 125 || ch == 93) {
        depth--;
        if (depth == 0) return i + 1;
      }
      i++;
    }
    return i;
  }
  while (i < s.length) {
    const ch = s.charCodeAt(i);
    if (ch == 44 || ch == 125 || ch == 93) break;
    i++;
  }
  return i;
}

function parseHostEnvelope(s: string): HostEnvelope {
  const env = new HostEnvelope();
  let i = skipWsAt(s, 0);
  if (i >= s.length || s.charCodeAt(i) != 123) return env;
  i++;
  while (i < s.length) {
    i = skipWsAt(s, i);
    if (i >= s.length || s.charCodeAt(i) == 125) { env.valid = true; return env; }
    if (s.charCodeAt(i) == 44) { i++; continue; }
    if (s.charCodeAt(i) != 34) return env;
    const key = decodeStringAt(s, i);
    i = skipStringEnd(s, i);
    i = skipWsAt(s, i);
    if (i >= s.length || s.charCodeAt(i) != 58) return env;
    i = skipWsAt(s, i + 1);
    if (key == "status") {
      let v = 0;
      let neg = false;
      if (i < s.length && s.charCodeAt(i) == 45) { neg = true; i++; }
      while (i < s.length) {
        const ch = s.charCodeAt(i);
        if (ch < 48 || ch > 57) break;
        v = v * 10 + (ch - 48);
        i++;
      }
      env.status = neg ? -v : v;
      env.hasStatus = true;
      continue;
    }
    if (key == "body" && i < s.length && s.charCodeAt(i) == 34) {
      env.body = decodeStringAt(s, i);
      i = skipStringEnd(s, i);
      continue;
    }
    if ((key == "code" || key == "message") && i < s.length && s.charCodeAt(i) == 34) {
      const val = decodeStringAt(s, i);
      if (key == "code") env.code = val;
      else env.message = val;
      i = skipStringEnd(s, i);
      continue;
    }
    i = skipValueAt(s, i);
  }
  return env;
}

// ---------------------------------------------------------------------------
// 任务
// ---------------------------------------------------------------------------

abstract class PageTask extends Task {
  url: string;
  call: HostCall | null = null;

  constructor(url: string) {
    super();
    this.url = url;
  }

  abstract onBody(body: string): string | null;

  step(): string | null {
    if (this.call == null) {
      this.call = httpGet(this.url, REQ_HEADERS);
      return null;
    }
    const resp = this.call!.poll();
    if (resp == null) return null;
    this.call = null;
    const env = parseHostEnvelope(resp);
    if (!env.valid) return this.fail("http", "invalid host response", this.url);
    if (!env.hasStatus) {
      return this.fail(
        env.code.length > 0 ? env.code : "http",
        env.message.length > 0 ? env.message : "request failed",
        this.url,
      );
    }
    if (env.status < 200 || env.status >= 400) {
      return this.fail("http", "HTTP " + env.status.toString(), this.url);
    }
    return this.onBody(env.body);
  }
}

/// latest：首页 HTML（无分页参数，page>1 仍回首页）。
class LatestTask extends PageTask {
  constructor(page: i32) {
    super(BASE + "/");
  }
  onBody(body: string): string | null {
    return parseCards(body);
  }
}

/// category：/filter?channel=<1|2|3|4>&page=<p>
/// channel 1 电视剧 / 2 电影 / 3 动漫 / 4 综艺（/type/<slug>.html 不支持分页）。
class CategoryTask extends PageTask {
  cat: string;
  constructor(cat0: string, page: i32) {
    const cat = trimWs(cat0);
    const p = page < 1 ? 1 : page;
    let channel = "";
    if (cat == "电影") channel = "2";
    else if (cat == "综艺") channel = "4";
    else if (cat == "电视剧") channel = "1";
    else if (cat == "动漫") channel = "3";
    super(
      channel.length == 0
        ? ""
        : BASE + "/filter?channel=" + channel + "&page=" + p.toString(),
    );
    this.cat = cat;
  }
  step(): string | null {
    if (this.url.length == 0) return this.fail("plugin", "unknown category: " + this.cat);
    return super.step();
  }
  onBody(body: string): string | null {
    return parseCards(body);
  }
}

class SearchTask extends PageTask {
  kw: string;
  constructor(kw0: string) {
    const kw = trimWs(kw0);
    super(
      kw.length == 0
        ? ""
        : BASE + "/search?keyword=" + urlencode(kw),
    );
    this.kw = kw;
  }
  step(): string | null {
    if (this.url.length == 0) return this.fail("plugin", "search keyword required");
    return super.step();
  }
  onBody(body: string): string | null {
    return parseSearchCards(body);
  }
}

class DetailTask extends PageTask {
  constructor(url: string) {
    super(normalizeDetailUrl(url));
  }
  step(): string | null {
    if (this.url.length == 0) return this.fail("plugin", "detail url required");
    return super.step();
  }
  onBody(body: string): string | null {
    const pl = parsePlayLines(body);

    let title = "";
    let cover = "";
    let description = "";
    const ldJson = extractLd(body);
    if (ldJson.length > 0) {
      const ld = pickLdNode(ldJson);
      if (ld != null) {
        title = cleanText(ldField(ld, "name"));
        cover = absolutize(ldField(ld, "image"));
        description = cleanText(ldField(ld, "description"));
      }
    }
    // 兜底：h1.detail-title / 第一张海报图
    if (title.length == 0) {
      const hAt = body.indexOf("<h1");
      if (hAt >= 0) {
        const gt = body.indexOf(">", hAt);
        const close = body.indexOf("</h1>", gt);
        if (gt >= 0 && close > gt) title = cleanText(body.substring(gt + 1, close));
      }
    }
    if (cover.length == 0) {
      const imgAt = body.indexOf("detail-poster-wrapper");
      if (imgAt >= 0) {
        const img = body.indexOf("<img", imgAt);
        if (img >= 0) cover = absolutize(attrValueFrom(body, img, "src"));
      }
    }
    if (title.length == 0 && cover.length == 0 && pl.count == 0) {
      return this.fail("plugin", "detail page parse failed", this.url);
    }
    return (
      '{"title":' + jsonQuote(title) +
      ',"cover":' + jsonQuote(cover) +
      ',"description":' + jsonQuote(description) +
      ',"episodes":' + pl.eps +
      ',"playlines":' + pl.lines +
      "}"
    );
  }
}

/// watch：从 /vodplay/<id>-<from>-<n>.html 解析参数，调 /api/play-url。
/// 返回 JSON {code:200,url}；失败 code=500（未找到该集播放地址）；
/// 频控 429 时重试一次（换索引也无效，只重试同请求）。
class WatchTask extends Task {
  url: string;
  vodId: string = "";
  playFrom: string = "";
  index: string = "";
  call: HostCall | null = null;
  state: i32 = 0;
  retried: bool = false;
  lastErr: string = "";

  constructor(url: string) {
    super();
    this.url = absolutize(url);
    const at = this.url.indexOf("/vodplay/");
    if (at >= 0) {
      let rest = this.url.substring(at + 9);
      const q = rest.indexOf("?");
      if (q >= 0) rest = rest.substring(0, q);
      let dot = rest.indexOf(".html");
      if (dot < 0) dot = rest.length;
      rest = rest.substring(0, dot);
      const p1 = rest.indexOf("-");
      const p2 = p1 >= 0 ? rest.indexOf("-", p1 + 1) : -1;
      if (p1 > 0 && p2 > p1) {
        this.vodId = rest.substring(0, p1);
        this.playFrom = rest.substring(p1 + 1, p2);
        this.index = rest.substring(p2 + 1);
      }
    }
  }

  step(): string | null {
    if (this.url.length == 0) return this.fail("plugin", "watch url required");
    if (this.vodId.length == 0 || this.playFrom.length == 0 || this.index.length == 0) {
      return this.fail("plugin", "invalid watch url: " + this.url);
    }
    if (this.state == 0) {
      const uri = BASE + "/api/play-url?vodId=" + urlencode(this.vodId) +
        "&playFrom=" + urlencode(this.playFrom) + "&index=" + urlencode(this.index);
      this.call = httpGet(uri,
        '{"User-Agent":"' + UA + '","Referer":"' + this.url + '","Accept":"application/json"}');
      this.state = 1;
      return null;
    }

    const resp = this.call!.poll();
    if (resp == null) return null;
    this.call = null;
    const env = parseHostEnvelope(resp);
    if (env.valid && env.hasStatus && env.status == 429 && !this.retried) {
      this.retried = true;
      const uri = BASE + "/api/play-url?vodId=" + urlencode(this.vodId) +
        "&playFrom=" + urlencode(this.playFrom) + "&index=" + urlencode(this.index);
      this.call = httpGet(uri,
        '{"User-Agent":"' + UA + '","Referer":"' + this.url + '","Accept":"application/json"}');
      return null;
    }
    if (!env.valid) return this.fail("http", "invalid host response", this.url);
    if (!env.hasStatus) {
      return this.fail(
        env.code.length > 0 ? env.code : "http",
        env.message.length > 0 ? env.message : "request failed",
        this.url,
      );
    }
    if (env.status == 429) {
      return this.fail("http", "HTTP 429 rate limited", this.url);
    }
    if (env.status < 200 || env.status >= 400) {
      return this.fail("http", "HTTP " + env.status.toString(), this.url);
    }

    const v = parseJson(env.body);
    if (v == null) return this.fail("plugin", "api body not json", this.url);
    const codeV = v.get("code");
    const code = codeV != null && codeV.isNumber() ? <i32>codeV.asNumber() : 0;
    if (code != 200 && code != 0) {
      const msgV = v.get("msg");
      const msg = msgV != null && msgV.isString() ? msgV.asString() : "api error";
      return this.fail("plugin", "api error: " + msg, this.url);
    }
    const urlV = v.get("url");
    const direct = urlV != null && urlV.isString() ? trimWs(urlV.asString()) : "";
    if (direct.length == 0) return this.fail("plugin", "api url empty", this.url);
    return '{"url":' + jsonQuote(direct) + ',"headers":' + REQ_HEADERS + "}";
  }
}

// ---------------------------------------------------------------------------
// ABI 导出
// ---------------------------------------------------------------------------

export function latest(page: i32): i32 {
  return spawn(new LatestTask(page));
}

export function category(catPtr: i32, page: i32): i32 {
  return spawn(new CategoryTask(readCstr(catPtr), page));
}

export function search(kwPtr: i32): i32 {
  return spawn(new SearchTask(readCstr(kwPtr)));
}

export function detail(urlPtr: i32): i32 {
  return spawn(new DetailTask(readCstr(urlPtr)));
}

export function watch(urlPtr: i32): i32 {
  return spawn(new WatchTask(readCstr(urlPtr)));
}
