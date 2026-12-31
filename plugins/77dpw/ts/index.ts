// 66大片网（www.77dpw.vip）插件 —— maccms10 `mxpro` 模板。
//
// 链路（2026-12-31 实测）：
//   latest   GET /index.php/ajax/data?mid=1&page=<p>&limit=20[&tid=]
//            → {code:1,list:[{vod_id,vod_name,vod_pic,vod_remarks,detail_link,...}]}
//            limit 只认 10/20/30；list 无 vod_play_url，播放直链仍走播放页。
//   category GET 同上，带 tid（电影=1、综艺=5；父分类直接生效）。
//   search   GET /vodsearch/<urlencode(kw)>-------------.html（HTML 卡片
//            module-card-item：标题 module-card-item-title strong、封面
//            module-item-pic img[data-original]、更新 module-item-note）。
//   detail   GET /voddetail/<id>.html（h1 标题、module-info-poster 封面、
//            module-info-introduction-content 简介；线路 tab 与下方
//            module-play-list-content 按出现顺序一一对应，剧集
//            a.module-play-list-link → /vodplay/<id>-<sid>-<nid>.html）。
//   watch    GET /vodplay/<id>-<sid>-<nid>.html → player_aaaa.encrypt=2
//            （base64 → URL %XX decode → m3u8 直链）；部分线路（优酷）解出
//            的是 youku 网页地址而非媒体流，此时按同集换 sid（1..8）找媒体直链。
//
// 注意：watch 的候选 sid 换源依赖详情页给的 sid 顺序语义——同集 nid 不变、
// 只换 sid 段；找不到媒体直链才报 plugin 错误。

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

// ABI v1 fail-closed：permissions.net 覆盖插件实际请求的全部 host。
// 封面图床（ykimg.com / jisuimage.com 等）由宿主 UI 拉取，不经插件 HTTP。
// capabilities 覆盖 PDK 产物里实际保留的 grain import（export * 让
// http/log/xpath/crypto 六个 import 全部留在 wasm 里，与其它 TS 插件一致）。
setMeta(
  '{"name":"66大片网","version":"v0.0.1","type":"bangumi","package":"77dpw.vip","author":"grain-engine","lang":"zh-cn","webSite":"https://www.77dpw.vip","icon":"","nsfw":false,' +
    '"abiVersion":1,' +
    '"capabilities":["http","log","xpath","crypto"],' +
    '"permissions":{"net":["https://www.77dpw.vip:443"],"log":true,"crypto":["md5","base64"]}}',
);

const BASE: string = "https://www.77dpw.vip";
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

/// 在 s 中从 from 起查找 `name="..."` 的属性值。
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

/// base64 解码（标准字母表，容忍 URL 字母表 -_ 与缺失填充）。
const B64CHARS: string = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function b64Val(c: i32): i32 {
  if (c >= 65 && c <= 90) return c - 65;
  if (c >= 97 && c <= 122) return c - 71;
  if (c >= 48 && c <= 57) return c + 4;
  if (c == 43 || c == 45) return 62;
  if (c == 47 || c == 95) return 63;
  return -1;
}

/// 标准 base64（按字节）→ 原始字符（每个字符一个码元，文件为 ASCII 的
/// player url 串足够；非 ASCII 走 UTF-8 字节不重要，这里的编码是 ASCII）。
function base64DecodeAscii(s: string): string {
  let out = "";
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < s.length; i++) {
    const v = b64Val(s.charCodeAt(i));
    if (v < 0) continue;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out += String.fromCharCode((acc >> bits) & 0xff);
    }
  }
  return out;
}

/// encrypt=2 解码：base64 → URL percent decode（`%XX` → 字节）。
/// 站点里 percent 编码的是 URL 字符，逐字符解即可。
function percentDecodeAscii(s: string): string {
  if (s.indexOf("%") < 0) return s;
  let out = "";
  let i = 0;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c == 37 && i + 2 < s.length) {
      const h = hexDigit(s.charCodeAt(i + 1));
      const l = hexDigit(s.charCodeAt(i + 2));
      if (h >= 0 && l >= 0) {
        out += String.fromCharCode((h << 4) | l);
        i += 3;
        continue;
      }
    }
    out += String.fromCharCode(c);
    i++;
  }
  return out;
}

function isMediaUrl(u: string): bool {
  const s = u.toLowerCase();
  return s.indexOf(".m3u8") >= 0 || s.indexOf(".mp4") >= 0;
}

// ---------------------------------------------------------------------------
// 列表（JSON ajax/data）
// ---------------------------------------------------------------------------

/// ajax/data 响应体（JsonValue）→ `[{"title","url","cover","update"}]`。
function mapListJson(body: string): string | null {
  const v = parseJson(body);
  if (v == null || !v.isObject()) return null;
  const codeV = v.get("code");
  if (codeV != null && codeV.isNumber() && <i32>codeV.asNumber() != 1) return null;
  const list = v.get("list");
  let out = "[";
  let first = true;
  if (list != null && list.isArray()) {
    for (let i = 0; i < list.length; i++) {
      const e = list.at(i);
      if (e == null) continue;
      const nameV = e.get("vod_name");
      if (nameV == null || !nameV.isString()) continue;
      const idV = e.get("vod_id");
      let id = "";
      if (idV != null && idV.isNumber()) {
        id = idV.numRaw.length > 0 ? idV.numRaw : idV.asNumber().toString();
      } else if (idV != null && idV.isString()) {
        id = idV.asString();
      }
      if (id.length == 0) continue;
      let link = "";
      const linkV = e.get("detail_link");
      if (linkV != null && linkV.isString()) link = linkV.asString();
      if (link.length == 0) link = "/voddetail/" + id + ".html";
      const picV = e.get("vod_pic");
      const remV = e.get("vod_remarks");
      const cover = picV != null && picV.isString() ? picV.asString() : "";
      const update = remV != null && remV.isString() ? remV.asString() : "";
      if (!first) out += ",";
      first = false;
      out +=
        '{"title":' + jsonQuote(nameV.asString()) +
        ',"url":' + jsonQuote(absolutize(link)) +
        ',"cover":' + jsonQuote(cover) +
        ',"update":' + jsonQuote(update) + "}";
    }
  }
  return out + "]";
}

// ---------------------------------------------------------------------------
// 搜索页解析（module-card-item 卡片）
// ---------------------------------------------------------------------------

function parseSearchCards(html: string): string {
  const marker = 'class="module-card-item ';
  const anchors: i32[] = [];
  let pos = html.indexOf(marker);
  while (pos >= 0) {
    const lt = html.lastIndexOf("<", pos);
    anchors.push(lt >= 0 ? lt : pos);
    pos = html.indexOf(marker, pos + marker.length);
  }

  let out = "[";
  let first = true;
  for (let a = 0; a < anchors.length; a++) {
    const start = anchors[a];
    let end = a + 1 < anchors.length ? anchors[a + 1] : html.length;
    if (end - start > 4000) end = start + 4000;
    const block = html.substring(start, end);

    let href = "";
    const hAt = block.indexOf('href="/voddetail/');
    if (hAt >= 0) {
      const s = hAt + 6;
      const e = block.indexOf('"', s);
      if (e > s) href = block.substring(s, e);
    }
    if (href.length == 0) continue;
    const url = absolutize(href);

    // 标题：module-card-item-title 内 <strong>…</strong>（缺失回退锚点 title）
    let title = "";
    const tAt = block.indexOf("module-card-item-title");
    if (tAt >= 0) {
      const st = block.indexOf("<strong>", tAt);
      if (st >= 0) {
        const se = block.indexOf("</strong>", st);
        if (se > st) title = cleanText(block.substring(st + 8, se));
      }
    }
    if (title.length == 0) title = cleanText(attrValueFrom(block, 0, "title"));
    if (title.length == 0) continue;

    let cover = "";
    const imgAt = block.indexOf("<img");
    if (imgAt >= 0) {
      cover = attrValueFrom(block, imgAt, "data-original");
      if (cover.length == 0) cover = attrValueFrom(block, imgAt, "src");
      if (cover.indexOf("/mxtheme/") >= 0) cover = "";
    }

    let update = "";
    const nAt = block.indexOf("module-item-note");
    if (nAt >= 0) {
      const gt = block.indexOf(">", nAt);
      if (gt >= 0) {
        const close = block.indexOf("</div>", gt);
        update = cleanText(block.substring(gt + 1, close < 0 ? gt + 60 : close));
      }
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

function parseDetailTitle(html: string): string {
  const h = html.indexOf("<h1");
  if (h >= 0) {
    const gt = html.indexOf(">", h);
    const close = html.indexOf("</h1>", gt);
    if (gt >= 0 && close > gt) {
      const t = cleanText(html.substring(gt + 1, close));
      if (t.length > 0) return t;
    }
  }
  const tAt = html.indexOf("<title>");
  if (tAt >= 0) {
    const end = html.indexOf("</title>", tAt);
    if (end > tAt) {
      let t = cleanText(html.substring(tAt + 7, end));
      const dash = t.indexOf(" - ");
      if (dash > 0) t = t.substring(0, dash);
      return trimWs(t);
    }
  }
  return "";
}

/// 详情页封面：module-info-poster 块内第一个 data-original。
function parseDetailCover(html: string): string {
  const pAt = html.indexOf("module-info-poster");
  const region = pAt >= 0 ? html.substring(pAt, pAt + 2500) : html;
  const imgAt = region.indexOf("<img");
  if (imgAt < 0) return "";
  let cover = attrValueFrom(region, imgAt, "data-original");
  if (cover.length == 0) cover = attrValueFrom(region, imgAt, "src");
  return absolutize(cover);
}

function parseDescription(html: string): string {
  const at = html.indexOf("module-info-introduction-content");
  if (at < 0) return "";
  const gt = html.indexOf(">", at);
  if (gt < 0) return "";
  const end = html.indexOf("</div>", gt);
  return cleanText(html.substring(gt + 1, end < 0 ? gt + 2000 : end));
}

/// 线路名：module-tab-item tab-item 的 data-dropdown-value（按出现顺序）。
function collectLineNames(html: string): string[] {
  const out: string[] = [];
  const marker = 'class="module-tab-item tab-item"';
  let pos = html.indexOf(marker);
  while (pos >= 0) {
    const v = attrValueFrom(html, pos, "data-dropdown-value");
    if (v.length > 0) out.push(trimWs(decodeEntities(v)));
    pos = html.indexOf(marker, pos + marker.length);
  }
  return out;
}

/// 线路解析结果：episodes 为首条线路（向后兼容字段），playlines 为全部。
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

/// 详情页所有 `module-play-list-content` 块，每块是一个线路的剧集列表。
/// 直接拼字符串，不为每集建 JsonValue 对象树（超大详情页在 1 MiB ABI 堆
/// 上限下会分配失败）；块内按 `href="/vodplay/` 顺序扫，标题取之后第一个
/// `<span>…</span>`。
function parsePlayLines(html: string): PlayLinesResult {
  const names = collectLineNames(html);
  let out = "[";
  let firstLine = true;
  let count = 0;
  let firstEps = "[]";

  const blockMarker = "module-play-list-content";
  const starts: i32[] = [];
  let scan = html.indexOf(blockMarker);
  while (scan >= 0) {
    starts.push(scan);
    scan = html.indexOf(blockMarker, scan + blockMarker.length);
  }
  for (let b = 0; b < starts.length; b++) {
    const pos = starts[b];
    // 块终点：下一个 blockMarker 或 html 末尾（每块是一个线路的剧集列表）。
    let end = b + 1 < starts.length ? starts[b + 1] : html.length;
    if (end - pos > 40000) end = pos + 40000;

    const parts: string[] = [];
    let k = pos;
    while (k < end) {
      const hAt = html.indexOf('href="/vodplay/', k);
      if (hAt < 0 || hAt >= end) break;
      const vStart = hAt + 6;
      let vEnd = html.indexOf('"', vStart);
      if (vEnd < 0 || vEnd > end) vEnd = end;
      const href = html.substring(vStart, vEnd);
      let title = "";
      const sp = html.indexOf("<span>", vEnd);
      if (sp >= 0 && sp < end) {
        const spe = html.indexOf("</span>", sp);
        if (spe > sp && spe <= end) title = cleanText(html.substring(sp + 6, spe));
      }
      if (title.length == 0) title = "第" + (parts.length + 1).toString() + "集";
      parts.push('{"title":' + jsonQuote(title) + ',"url":' + jsonQuote(absolutize(href)) + "}");
      k = vEnd + 1;
    }
    let name = count < names.length ? names[count] : "";
    if (name.length == 0) name = "线路" + (count + 1).toString();
    out += (firstLine ? "" : ",") + '{"name":' + jsonQuote(name) +
      ',"episodes":[' + parts.join(",") + "]}";
    if (count == 0) firstEps = "[" + parts.join(",") + "]";
    firstLine = false;
    count++;
  }
  out += "]";
  return new PlayLinesResult(firstEps, out, count);
}

/// 取 <script> 内 `player_aaaa=` 的 JSON（花括号配平，感知字符串/转义）。
function extractPlayerJson(html: string): string {
  const at = html.indexOf("player_aaaa");
  if (at < 0) return "";
  let eq = html.indexOf("=", at);
  if (eq < 0) return "";
  const b = html.indexOf("{", eq);
  if (b < 0) return "";
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = b; i < html.length; i++) {
    const c = html.charCodeAt(i);
    if (inStr) {
      if (esc) esc = false;
      else if (c == 92) esc = true;
      else if (c == 34) inStr = false;
      continue;
    }
    if (c == 34) inStr = true;
    else if (c == 123) depth++;
    else if (c == 125) {
      depth--;
      if (depth == 0) return html.substring(b, i + 1);
    }
  }
  return "";
}

/// 播放页 → 直链（encrypt=2：base64 → percent decode；encrypt=0：明文）。
function decodePlayerUrl(pj: string): string {
  const v = parseJson(pj);
  if (v == null) return "";
  const urlV = v.get("url");
  if (urlV == null || !urlV.isString()) return "";
  const raw = trimWs(urlV.asString());
  if (raw.length == 0) return "";
  const encV = v.get("encrypt");
  const enc = encV != null && encV.isNumber() ? <i32>encV.asNumber() : 0;
  if (enc == 2) {
    return trimWs(percentDecodeAscii(base64DecodeAscii(raw)));
  }
  return raw;
}

function normalizeDetailUrl(u0: string): string {
  const u = trimWs(u0);
  if (u.length == 0) return "";
  if (u.startsWith("http://") || u.startsWith("https://")) return u;
  if (u.startsWith("//")) return "https:" + u;
  if (u.startsWith("/")) return BASE + u;
  if (u.length > 0) {
    for (let i = 0; i < u.length; i++) {
      const c = u.charCodeAt(i);
      if (c < 48 || c > 57) return BASE + "/" + u;
    }
    return BASE + "/voddetail/" + u + ".html";
  }
  return "";
}

// ---------------------------------------------------------------------------
// 宿主信封（轻量解析，避免为整页 HTML 建 JsonValue 树）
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

/// 单次 HTTP GET → 页面解析。每次 step 最多推进一个宿主调用。
abstract class PageTask extends Task {
  url: string;
  call: HostCall | null = null;

  constructor(url: string) {
    super();
    this.url = url;
  }

  abstract onBody(body: string): string | null;

  step(): string | null {
    if (this.url.length == 0) return this.fail("plugin", "detail url (vod_id) required");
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

/// latest：ajax/data JSON（limit=20，tid 可选）。
class LatestTask extends PageTask {
  constructor(page: i32) {
    const p = page < 1 ? 1 : page;
    super(BASE + "/index.php/ajax/data?mid=1&page=" + p.toString() + "&limit=20");
  }
  onBody(body: string): string | null {
    const out = mapListJson(body);
    if (out == null) return this.fail("plugin", "invalid ajax/data response", this.url);
    return out;
  }
}

/// category：同 ajax/data，带 tid（电影=1、综艺=5）。
class CategoryTask extends PageTask {
  cat: string;
  constructor(cat0: string, page: i32) {
    const cat = trimWs(cat0);
    const p = page < 1 ? 1 : page;
    let tid = "";
    if (cat == "电影") tid = "1";
    else if (cat == "综艺") tid = "5";
    super(
      tid.length == 0
        ? ""
        : BASE + "/index.php/ajax/data?mid=1&tid=" + tid +
          "&page=" + p.toString() + "&limit=20",
    );
    this.cat = cat;
  }
  step(): string | null {
    if (this.url.length == 0) return this.fail("plugin", "unknown category: " + this.cat);
    return super.step();
  }
  onBody(body: string): string | null {
    const out = mapListJson(body);
    if (out == null) return this.fail("plugin", "invalid ajax/data response", this.url);
    return out;
  }
}

/// search：/vodsearch/<urlencode(kw)>-------------.html
class SearchTask extends PageTask {
  kw: string;
  constructor(kw0: string) {
    const kw = trimWs(kw0);
    super(
      kw.length == 0
        ? ""
        : BASE + "/vodsearch/" + urlencode(kw) + "-------------.html",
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
  onBody(body: string): string | null {
    const title = parseDetailTitle(body);
    const cover = parseDetailCover(body);
    const description = parseDescription(body);
    const pl = parsePlayLines(body);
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

/// watch 状态机：
///  0 发请求（候选 0 = 原链接）  1 等响应 → 成功/换下一个候选
/// 候选：原 play 页 + 同 id/nid 换 sid（1..8）的 play 页；只接受媒体直链。
/// 某些线路（如优酷）解出的是网页地址而非 m3u8，需要换线路。
/// 失败转移与 360zy 的 VodFetchTask 同型：在同一个 step 里同步发起下一个
/// 候选请求，避免「返回 null 但没登记宿主调用」被宿主判成卡死。
class WatchTask extends Task {
  url: string;
  ids: string[] = [];
  idx: i32 = 0;
  call: HostCall | null = null;
  lastErr: string = "";

  constructor(url: string) {
    super();
    this.url = absolutize(url);
    // 解析 /vodplay/<id>-<sid>-<nid>.html 生成换 sid 候选。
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
        const id = rest.substring(0, p1);
        const nid = rest.substring(p2 + 1);
        if (id.length > 0 && nid.length > 0) {
          this.ids.push(this.url);
          for (let s = 1; s <= 8; s++) {
            const cand = BASE + "/vodplay/" + id + "-" + s.toString() + "-" + nid + ".html";
            if (cand != this.url) this.ids.push(cand);
          }
        }
      }
    }
    if (this.ids.length == 0) this.ids.push(this.url);
  }

  /// 发起当前候选；候选耗尽则进入错误终态。
  startNext(): string | null {
    if (this.idx >= this.ids.length) {
      log(2, "[77dpw] no media source: " + this.lastErr);
      return this.fail(
        "plugin",
        this.lastErr.length > 0 ? this.lastErr : "no playable source found",
        this.url,
      );
    }
    this.call = httpGet(this.ids[this.idx], REQ_HEADERS);
    return null;
  }

  step(): string | null {
    if (this.url.length == 0) return this.fail("plugin", "watch url required");
    if (this.call == null) return this.startNext();

    const resp = this.call!.poll();
    if (resp == null) return null;
    this.call = null;
    const env = parseHostEnvelope(resp);
    if (env.valid && env.hasStatus && env.status >= 200 && env.status < 400) {
      const pj = extractPlayerJson(env.body);
      if (pj.length > 0) {
        const direct = decodePlayerUrl(pj);
        if (direct.length > 0 && isMediaUrl(direct)) {
          return '{"url":' + jsonQuote(direct) + ',"headers":' + REQ_HEADERS + "}";
        }
        if (direct.length > 0) this.lastErr = "non-media url: " + direct;
      }
    } else if (env.valid && env.hasStatus) {
      this.lastErr = "HTTP " + env.status.toString();
    }
    this.idx++;
    return this.startNext();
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
