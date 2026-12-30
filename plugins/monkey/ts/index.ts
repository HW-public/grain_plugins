// 猴影工坊（monkey-flix.com）插件 —— Astro 服务端渲染站。
//
// 列表/搜索页是服务端渲染的卡片（<a href="/watch/<id>"> + <h4> 标题 + <img>
// 封面），可直接抓。详情在 watch 页里以 <astro-island props="{...}"> 内联，
// props 是 HTML 转义的 JSON：{"movie":[0,{field:[0,value],...}]}（Astro
// devalue 序列化，标量字段都是 [0,x]）。movie.vod_play_url 是标准 maccms
// 播放串：`集名$m3u8#集名$m3u8`（$$$ 分线路），直接就是 ffzy CDN 直链，
// 无需二次解析、无外链。
//
// wasm 内没有正则，解析用 indexOf 线性扫描。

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
import { JsonValue, parseJson, stringifyJson } from "../../../pdk-as/src/util/json";
import { urlencode } from "../../../pdk-as/src/util/urlencode";

export * from "../../../pdk-as/src/index";

setMeta(
  '{"name":"猴影工坊","version":"v0.1.3","type":"bangumi","package":"monkey-flix.com","author":"grain-engine","lang":"zh-cn","webSite":"https://monkey-flix.com","icon":"https://cdn.liumingye.cn/imgur/tFb8H0A.png","nsfw":false,' +
    '"abiVersion":1,' +
    '"capabilities":["http","log","xpath","crypto"],' +
    '"permissions":{"net":["https://monkey-flix.com:443"],' +
    '"log":true,"crypto":["md5","base64"]}}',
);

const BASE: string = "https://monkey-flix.com";
const UA: string =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const REQ_HEADERS: string =
  '{"User-Agent":"' + UA + '","Referer":"' + BASE + '/"}';

// ---------------------------------------------------------------------------
// 字符串 / 实体工具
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
  return String.fromCharCode(0xd800 + (v >> 10)) +
    String.fromCharCode(0xdc00 + (v & 0x3ff));
}

/// HTML 实体解码：命名实体 + 十进制/十六进制数字实体。
function decodeEntities(s: string): string {
  if (s.indexOf("&") < 0) return s;
  let out = "";
  let i = 0;
  while (i < s.length) {
    const amp = s.indexOf("&", i);
    if (amp < 0) {
      out += s.substring(i);
      break;
    }
    out += s.substring(i, amp);
    const semi = s.indexOf(";", amp + 1);
    if (semi < 0 || semi - amp > 12) {
      out += "&";
      i = amp + 1;
      continue;
    }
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
        let ok = ent.length > 2 && ent.length <= 8;
        if (ok) {
          for (let k = 2; k < ent.length; k++) {
            const h = hexDigit(ent.charCodeAt(k));
            if (h < 0) { ok = false; break; }
            v = (v << 4) | h;
          }
        }
        if (ok && v > 0 && v <= 0x10ffff) cp = v;
      } else {
        let v = 0;
        let ok = ent.length > 1 && ent.length <= 8;
        if (ok) {
          for (let k = 1; k < ent.length; k++) {
            const d = ent.charCodeAt(k);
            if (d < 48 || d > 57) { ok = false; break; }
            v = v * 10 + (d - 48);
          }
        }
        if (ok && v > 0 && v <= 0x10ffff) cp = v;
      }
      if (cp > 0) rep = codePointToString(cp);
    }
    if (rep == null) {
      out += "&";
      i = amp + 1;
      continue;
    }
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
    if (lt < 0) {
      out += s.substring(i);
      break;
    }
    out += s.substring(i, lt);
    const gt = s.indexOf(">", lt);
    if (gt < 0) break;
    i = gt + 1;
  }
  return out;
}

/// 显式修剪首尾空白（含 \t\r\n 与 U+3000/U+00A0）；不依赖 String.trim()。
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
  const u = u0.trim();
  if (u.length == 0) return "";
  if (u.startsWith("http://") || u.startsWith("https://")) return u;
  if (u.startsWith("//")) return "https:" + u;
  if (u.startsWith("/")) return BASE + u;
  return BASE + "/" + u;
}

// 封面图床：本站 SSR 页把封面分发在 fffgood.com / pic.feifeixiang.com /
// web.feifeiacc.vip 三个镜像域名上，前两个国内不可达（连接超时 /
// TLS 被重置），后一个可达且三者为同一套 maccms 后台（同 /upload/vod/
// 路径全量可取）。封面统一改到可达镜像域，路径与查询参数保留。
const COVER_HOST = "web.feifeiacc.vip";

function rewriteCoverHost(u0: string): string {
  const u = u0.trim();
  if (u.length == 0) return "";
  const scheme = u.indexOf("://");
  if (scheme < 0) return u;
  const hostStart = scheme + 3;
  let hostEnd = u.indexOf("/", hostStart);
  if (hostEnd < 0) hostEnd = u.length;
  const host = u.substring(hostStart, hostEnd).toLowerCase();
  if (host != "fffgood.com" && host != "pic.feifeixiang.com") return u;
  return u.substring(0, hostStart) + COVER_HOST + u.substring(hostEnd);
}

function isMediaUrl(u: string): bool {
  const lower = u.toLowerCase();
  return lower.indexOf(".m3u8") >= 0 || lower.indexOf(".mp4") >= 0;
}

// ---------------------------------------------------------------------------
// 列表 / 搜索解析（卡片：<a href="/watch/<id>"> ... <h4>标题</h4> <img>）
// ---------------------------------------------------------------------------

/// 列表/搜索页统一卡片解析。块起点 `href="/watch/<id>"`，块内取
/// <h4> 文本为标题、第一个 <img src> 为封面。跳过非数字 id（导航链接）。
function parseCards(html: string): string {
  const marker = 'href="/watch/';
  let out = "[";
  let first = true;
  let pos = html.indexOf(marker);
  while (pos >= 0) {
    // 回退到所在 <a 起始
    let aStart = html.lastIndexOf("<a", pos);
    if (aStart < 0) aStart = pos;
    // id：marker 之后到下一个 '"'
    const idStart = pos + marker.length;
    const idEnd = html.indexOf('"', idStart);
    if (idEnd < 0) break;
    const idStr = html.substring(idStart, idEnd);
    // 块终点：下一个 marker
    let next = html.indexOf(marker, idEnd);
    const blockEnd = next < 0 ? html.length : next;
    const block = html.substring(aStart, blockEnd);
    pos = next;

    // 只接受纯数字 id
    let allDigits = idStr.length > 0;
    for (let k = 0; k < idStr.length; k++) {
      const c = idStr.charCodeAt(k);
      if (c < 48 || c > 57) { allDigits = false; break; }
    }
    if (!allDigits) continue;

    const url = BASE + "/watch/" + idStr;
    // 标题：<h4 ...>文本</h4>
    let title = "";
    const h4 = block.indexOf("<h4");
    if (h4 >= 0) {
      const gt = block.indexOf(">", h4);
      const close = block.indexOf("</h4>", gt);
      if (gt >= 0 && close >= 0) title = cleanText(block.substring(gt + 1, close));
    }
    if (title.length == 0) {
      // 回退：img alt（形如 "标题 海报"，去掉尾部"海报"）
      const alt = cleanText(attrValueFrom(block, 0, "alt"));
      let t = alt;
      const sp = t.lastIndexOf(" 海报");
      if (sp >= 0) t = t.substring(0, sp);
      title = trimWs(t);
    }
    if (title.length == 0) continue;

    // 封面：第一个 <img src>
    let cover = "";
    const imgAt = block.indexOf("<img");
    if (imgAt >= 0) {
      const seg = block.substring(imgAt);
      const src = attrValueFrom(seg, 0, "src");
      if (src.length > 0 && src.indexOf("no_image") < 0) cover = absolutize(src);
      if (cover.length > 0) cover = rewriteCoverHost(cover);
    }

    // 年份：卡片里 <span class="shrink-0">2026</span> 之类，非必需，留空
    if (!first) out += ",";
    first = false;
    out +=
      '{"title":' + jsonQuote(title) +
      ',"url":' + jsonQuote(url) +
      ',"cover":' + jsonQuote(cover) +
      ',"update":""}';
  }
  return out + "]";
}

// ---------------------------------------------------------------------------
// 详情解析（astro-island props）
// ---------------------------------------------------------------------------

/// 从 `<astro-island ... props="...">` 取出 props 原始属性值（未解码）。
function extractProps(html: string): string {
  const marker = "astro-island";
  let pos = html.indexOf(marker);
  while (pos >= 0) {
    // 找该标签的结束 '>'，标签内找 props="
    const tagEnd = html.indexOf(">", pos);
    if (tagEnd < 0) return "";
    const seg = html.substring(pos, tagEnd);
    const p = seg.indexOf('props="');
    if (p >= 0) {
      const start = pos + p + 7; // 'props="'.length
      const end = html.indexOf('"', start);
      if (end > start) return html.substring(start, end);
    }
    pos = html.indexOf(marker, tagEnd);
  }
  return "";
}

/// movie 对象里取某字段的标量值（格式 [0, value]）。
/// movieV 是 `j.get("movie")` 得到的 [flag, obj] 数组，obj 是 JsonValue 对象。
function fieldVal(movieObj: JsonValue, key: string): string {
  const f = movieObj.get(key);
  if (f == null) return "";
  // f 应为 [0, value]
  if (f.isArray()) {
    const v = f.at(1);
    if (v == null) return "";
    if (v.isString()) return v.asString();
    if (v.isNumber()) return v.numRaw.length > 0 ? v.numRaw : v.asNumber().toString();
    return "";
  }
  if (f.isString()) return f.asString();
  return "";
}

/// 解析 vod_play_url → playlines。
/// 格式：`集名1$url1#集名2$url2` 多线路以 `$$$` 分隔。
function parsePlayUrl(raw: string): JsonValue[] {
  const out: JsonValue[] = [];
  if (raw.length == 0) return out;
  // 单线路（$$$ 分隔多线路；本插件按全部线路展开）
  let start = 0;
  while (start <= raw.length) {
    let srcEnd = raw.indexOf("$$$", start);
    const lastSrc = srcEnd < 0;
    if (lastSrc) srcEnd = raw.length;
    const src = raw.substring(start, srcEnd);

    const eps: JsonValue[] = [];
    const seen: string[] = [];
    let e = 0;
    while (e <= src.length) {
      let hashEnd = src.indexOf("#", e);
      const lastEp = hashEnd < 0;
      if (lastEp) hashEnd = src.length;
      const item = trimWs(src.substring(e, hashEnd));
      e = hashEnd + 1;
      if (item.length > 0) {
        const dollar = item.indexOf("$");
        let title: string;
        let url: string;
        if (dollar < 0) {
          title = "";
          url = item;
        } else {
          title = trimWs(item.substring(0, dollar));
          url = trimWs(item.substring(dollar + 1));
        }
        if (url.length > 0) {
          let dup = false;
          for (let k = 0; k < seen.length; k++) if (seen[k] == url) { dup = true; break; }
          if (!dup) {
            seen.push(url);
            if (title.length == 0) title = "第" + (eps.length + 1).toString() + "集";
            eps.push(JsonValue.ofObject(["title", "url"], [
              JsonValue.ofString(title),
              JsonValue.ofString(url),
            ]));
          }
        }
      }
      if (lastEp) break;
    }
    if (eps.length > 0) {
      const lineName = out.length == 0 ? "线路1" : "线路" + (out.length + 1).toString();
      out.push(JsonValue.ofObject(["name", "episodes"], [
        JsonValue.ofString(lineName),
        JsonValue.ofArray(eps),
      ]));
    }
    if (lastSrc) break;
    start = srcEnd + 3;
  }
  return out;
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

  abstract parse(body: string): string | null;

  step(): string | null {
    if (this.call == null) {
      this.call = httpGet(this.url, REQ_HEADERS);
      return null;
    }
    const call = this.call!;
    const resp = call.poll();
    if (resp == null) return null;
    this.call = null;

    const v = parseJson(resp);
    if (v == null) return this.fail("http", "invalid host response", this.url);

    const statusV = v.get("status");
    if (statusV == null || !statusV.isNumber()) {
      const codeV = v.get("code");
      const msgV = v.get("message");
      const code = codeV != null && codeV.isString() ? codeV.asString() : "http";
      const msg = msgV != null && msgV.isString() ? msgV.asString() : "request failed";
      return this.fail(code, msg, this.url);
    }
    const status = <i32>statusV.asNumber();
    if (status < 200 || status >= 400) {
      return this.fail("http", "HTTP " + status.toString(), this.url);
    }
    const bodyV = v.get("body");
    const body = bodyV != null && bodyV.isString() ? bodyV.asString() : "";
    if (body.length == 0) log(2, "[monkey] empty response body: " + this.url);
    return this.parse(body);
  }
}

class LatestTask extends PageTask {
  constructor(page: i32) {
    const p = page < 1 ? 1 : page;
    super(BASE + "/browse?page=" + p.toString());
  }
  parse(body: string): string | null {
    return parseCards(body);
  }
}

/// 分类入口：/browse?type=<id>&page=<p>（1=电影片，3=综艺片）。
class CategoryTask extends PageTask {
  cat: string;
  constructor(cat0: string, page: i32) {
    const cat = cat0.trim();
    const p = page < 1 ? 1 : page;
    let typeId = "";
    if (cat == "电影") typeId = "1";
    else if (cat == "综艺") typeId = "3";
    super(typeId.length == 0 ? "" : BASE + "/browse?type=" + typeId + "&page=" + p.toString());
    this.cat = cat;
  }
  step(): string | null {
    if (this.url.length == 0) {
      return this.fail("plugin", "unknown category: " + this.cat);
    }
    return super.step();
  }
  parse(body: string): string | null {
    return parseCards(body);
  }
}

class SearchTask extends PageTask {
  kw: string;
  constructor(kw0: string) {
    const kw = kw0.trim();
    super(kw.length == 0 ? BASE + "/browse?page=1" : BASE + "/search?q=" + urlencode(kw));
    this.kw = kw;
  }
  parse(body: string): string | null {
    return parseCards(body);
  }
}

/// 详情入参：绝对 URL、/watch/<id>，或裸数字 id。
function normalizeDetailUrl(u0: string): string {
  const u = u0.trim();
  if (u.length == 0) return "";
  if (u.startsWith("http://") || u.startsWith("https://")) return u;
  if (u.startsWith("//")) return "https:" + u;
  if (u.startsWith("/")) return BASE + u;
  // 纯数字 / 含 . 的路径
  let allDigits = u.length > 0;
  for (let i = 0; i < u.length; i++) {
    const c = u.charCodeAt(i);
    if (c < 48 || c > 57) { allDigits = false; break; }
  }
  if (allDigits) return BASE + "/watch/" + u;
  return BASE + "/" + u;
}

class DetailTask extends PageTask {
  constructor(url: string) {
    super(normalizeDetailUrl(url));
  }
  parse(body: string): string | null {
    const propsRaw = extractProps(body);
    if (propsRaw.length == 0) {
      log(2, "[monkey] no astro-island props: " + this.url);
      return this.fail("plugin", "detail props not found", this.url);
    }
    const decoded = decodeEntities(propsRaw);
    const j = parseJson(decoded);
    if (j == null) {
      log(2, "[monkey] props json parse failed: " + this.url);
      return this.fail("plugin", "detail props invalid", this.url);
    }
    const movieArr = j.get("movie");
    if (movieArr == null || !movieArr.isArray()) {
      return this.fail("plugin", "movie missing", this.url);
    }
    const movieObj = movieArr.at(1);
    if (movieObj == null || !movieObj.isObject()) {
      return this.fail("plugin", "movie object missing", this.url);
    }

    let title = cleanText(fieldVal(movieObj, "vod_name"));
    const cover = rewriteCoverHost(fieldVal(movieObj, "vod_pic"));
    // vod_content 数据源自带二级实体（&nbsp; 等）与可能的标签，清一次。
    const description = cleanText(fieldVal(movieObj, "vod_content"));
    const playUrlRaw = fieldVal(movieObj, "vod_play_url");
    const playlines = parsePlayUrl(playUrlRaw);

    let episodes: JsonValue[] = [];
    if (playlines.length > 0) {
      const epsV = playlines[0].get("episodes");
      if (epsV != null && epsV.isArray()) episodes = epsV.items;
    }
    if (title.length == 0) title = "monkey";
    if (title.length == 0 && cover.length == 0 && playlines.length == 0) {
      return this.fail("plugin", "detail parse failed", this.url);
    }
    return (
      '{"title":' + jsonQuote(title) +
      ',"cover":' + jsonQuote(cover) +
      ',"description":' + jsonQuote(description) +
      ',"episodes":' + stringifyJson(JsonValue.ofArray(episodes)) +
      ',"playlines":' + stringifyJson(JsonValue.ofArray(playlines)) +
      "}"
    );
  }
}

/// 播放：episodes[].url 已是 m3u8/mp4 直链，原样透传。
/// 若传入的是 /watch 页（防御），退回抓页解析首集直链。
class WatchTask extends Task {
  raw: string;
  url: string;
  call: HostCall | null = null;

  constructor(url: string) {
    super();
    this.raw = url.trim();
    this.url = "";
  }

  step(): string | null {
    if (this.raw.length == 0) return this.fail("plugin", "watch url required");
    // 已是媒体直链：透传
    if (isMediaUrl(this.raw)) {
      return '{"url":' + jsonQuote(this.raw) + ',"headers":' + REQ_HEADERS + "}";
    }
    // 否则当作 /watch 页，抓一次取首集直链
    if (this.call == null) {
      this.url = normalizeDetailUrl(this.raw);
      this.call = httpGet(this.url, REQ_HEADERS);
      return null;
    }
    const resp = this.call!.poll();
    if (resp == null) return null;
    this.call = null;

    const v = parseJson(resp);
    if (v == null) return this.fail("http", "invalid host response", this.url);
    const statusV = v.get("status");
    if (statusV == null || !statusV.isNumber()) {
      const codeV = v.get("code");
      const msgV = v.get("message");
      const code = codeV != null && codeV.isString() ? codeV.asString() : "http";
      const msg = msgV != null && msgV.isString() ? msgV.asString() : "request failed";
      return this.fail(code, msg, this.url);
    }
    const status = <i32>statusV.asNumber();
    if (status < 200 || status >= 400) {
      return this.fail("http", "HTTP " + status.toString(), this.url);
    }
    const bodyV = v.get("body");
    const body = bodyV != null && bodyV.isString() ? bodyV.asString() : "";

    const propsRaw = extractProps(body);
    if (propsRaw.length == 0) return this.fail("plugin", "no playable source", this.url);
    const j = parseJson(decodeEntities(propsRaw));
    if (j == null) return this.fail("plugin", "no playable source", this.url);
    const movieArr = j.get("movie");
    if (movieArr == null || !movieArr.isArray()) {
      return this.fail("plugin", "no playable source", this.url);
    }
    const movieObj = movieArr.at(1);
    if (movieObj == null || !movieObj.isObject()) {
      return this.fail("plugin", "no playable source", this.url);
    }
    const lines = parsePlayUrl(fieldVal(movieObj, "vod_play_url"));
    if (lines.length == 0) return this.fail("plugin", "no playable source", this.url);
    const epsV = lines[0].get("episodes");
    if (epsV == null || !epsV.isArray() || epsV.length == 0) {
      return this.fail("plugin", "no playable source", this.url);
    }
    const firstEp = epsV.at(0);
    const uV = firstEp != null ? firstEp.get("url") : null;
    const direct = uV != null && uV.isString() ? uV.asString() : "";
    if (!isMediaUrl(direct)) return this.fail("plugin", "no playable source", this.url);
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
