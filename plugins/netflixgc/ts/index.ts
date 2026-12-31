// 奈飞工厂（www.netflixgc.com）插件 —— maccms 自研 dsn2 主题。
//
// 链路：
//   - latest   ：POST /index.php/ds_api/vod（表单 page=<n>&by=time，全站最新，
//                每页 40 条）。响应 {code,page,pagecount,list:[{url:"/voddetail/<id>.html",
//                vod_name,vod_pic,vod_remarks,...}]}；url 需拼站点前缀。
//   - category ：同接口加 type=<tid>（电影=1，综艺=23；type=2 连续剧、3 动漫、
//                24 纪录片），封面/更新状态与 latest 同构。
//   - search   ：HTML /vodsearch/<urlencode(kw)>-------------.html，结果卡片
//                `vod-detail style-detail cor4 search-list`，含封面与更新状态
//                （ajax/suggest 只有 id/name/pic，无更新状态，弃用）。
//   - detail   ：HTML /voddetail/<id>.html：标题 h3.slide-info-title、
//                封面 .detail-pic img[data-src]（src 是占位 gif）、
//                简介 #height_limit、线路 .anthology-tab 的 a.swiper-slide
//                与 .anthology-list-box 按序配对（站点自身脚本也是按 eq(i) 配对），
//                剧集 a[href="/vodplay/<id>-<sid>-<nid>.html"]。
//   - watch    ：GET /vodplay/<id>-<sid>-<nid>.html，取 player_aaaa；
//                encrypt=2 为 base64 → %XX urldecode。播放页有时整页被 JSON
//                字符串包裹（Content-Type: application/json，正文是
//                "\"<!DOCTYPE html>...\""），先解包再解析。
//                解出的不是媒体直链（如 NBY 线路的 NBY-XMYAES… 或外站页）
//                时，按同集 nid 依次尝试其它 sid（1..8），全部失败报 plugin 错误。
//
// wasm 内无正则，解析全部用 indexOf 线性扫描；大页面走轻量信封扫描器，
// 不整页 parseJson。

import {
  HostCall,
  Task,
  httpGet,
  httpRequest,
  jsonQuote,
  log,
  readCstr,
  setMeta,
  spawn,
} from "../../../pdk-as/src/index";
import { JsonValue, parseJson } from "../../../pdk-as/src/util/json";
import { urlencode } from "../../../pdk-as/src/util/urlencode";

export * from "../../../pdk-as/src/index";

// ABI v1：宿主对 abiVersion >= 1 的插件 fail-closed。只请求 BASE
// （https://www.netflixgc.com，443）；封面图与 m3u8 由宿主播放器自行拉取。
setMeta(
  '{"name":"奈飞工厂","version":"v0.1.0","type":"bangumi","package":"netflixgc.com","author":"grain-engine","lang":"zh-cn","webSite":"https://www.netflixgc.com","icon":"https://www.netflixgc.com/upload/site/20241029-1/a3066e37a45ef286668060443b4de885.png","nsfw":false,' +
    '"abiVersion":1,' +
    '"capabilities":["http","log","xpath","crypto"],' +
    '"permissions":{"net":["https://www.netflixgc.com:443"],' +
    '"log":true,"crypto":["md5","base64"]}}',
);

const BASE: string = "https://www.netflixgc.com";
const UA: string =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const REQ_HEADERS: string =
  '{"User-Agent":"' + UA + '","Referer":"' + BASE + '/"}';
const POST_HEADERS: string =
  '{"User-Agent":"' + UA + '","Referer":"' + BASE + '/","Content-Type":"application/x-www-form-urlencoded","X-Requested-With":"XMLHttpRequest"}';

// ---------------------------------------------------------------------------
// HTML 工具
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

function absolutize(u0: string): string {
  const u = trimWs(decodeEntities(u0));
  if (u.length == 0) return "";
  if (u.startsWith("http://") || u.startsWith("https://")) return u;
  if (u.startsWith("//")) return "https:" + u;
  if (u.startsWith("/")) return BASE + u;
  return BASE + "/" + u;
}

/// 从 from 起取属性值（兼容双/单引号）。
function attrValueFrom(s: string, from: i32, name: string): string {
  let at = s.indexOf(name + '="', from);
  if (at >= 0) {
    const start = at + name.length + 2;
    const end = s.indexOf('"', start);
    return end < 0 ? "" : s.substring(start, end);
  }
  at = s.indexOf(name + "='", from);
  if (at >= 0) {
    const start = at + name.length + 2;
    const end = s.indexOf("'", start);
    return end < 0 ? "" : s.substring(start, end);
  }
  return "";
}

// ---------------------------------------------------------------------------
// 轻量宿主信封扫描（大页面不整页 parseJson）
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
    if (c == 92) {
      i += 2;
      continue;
    }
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
    if (c != 92) {
      i++;
      continue;
    }
    if (i > runStart) parts.push(s.substring(runStart, i));
    if (i + 1 >= s.length) break;
    const e = s.charCodeAt(i + 1);
    i += 2;
    if (e == 34) parts.push('"');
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
      if (ch == 34) {
        i = skipStringEnd(s, i);
        continue;
      }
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
    if (i >= s.length || s.charCodeAt(i) == 125) {
      env.valid = true;
      return env;
    }
    if (s.charCodeAt(i) == 44) {
      i++;
      continue;
    }
    if (s.charCodeAt(i) != 34) return env;
    const key = decodeStringAt(s, i);
    i = skipStringEnd(s, i);
    i = skipWsAt(s, i);
    if (i >= s.length || s.charCodeAt(i) != 58) return env;
    i = skipWsAt(s, i + 1);
    if (key == "status") {
      let v = 0;
      let neg = false;
      if (i < s.length && s.charCodeAt(i) == 45) {
        neg = true;
        i++;
      }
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
// player_aaaa 解码（maccms encrypt:2 = base64 → %XX urldecode）
// ---------------------------------------------------------------------------

function b64Value(c: i32): i32 {
  if (c >= 65 && c <= 90) return c - 65;
  if (c >= 97 && c <= 122) return c - 71;
  if (c >= 48 && c <= 57) return c + 4;
  if (c == 43) return 62;
  if (c == 47) return 63;
  return -1;
}

function bytesToString(bytes: u8[], len: i32): string {
  if (len <= 0) return "";
  const buf = new ArrayBuffer(len);
  const view = Uint8Array.wrap(buf);
  for (let i = 0; i < len; i++) view[i] = bytes[i];
  return String.UTF8.decodeUnsafe(changetype<usize>(buf), len, false);
}

function base64DecodeToString(s: string): string {
  let acc: i32 = 0;
  let bits: i32 = 0;
  const bytes: u8[] = [];
  for (let i = 0; i < s.length; i++) {
    const v = b64Value(s.charCodeAt(i));
    if (v < 0) continue;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push(<u8>((acc >> bits) & 0xff));
    }
  }
  return bytesToString(bytes, bytes.length);
}

function percentDecode(s: string): string {
  const bytes: u8[] = [];
  let i = 0;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c == 37 && i + 2 < s.length) {
      const h1 = hexDigit(s.charCodeAt(i + 1));
      const h2 = hexDigit(s.charCodeAt(i + 2));
      if (h1 >= 0 && h2 >= 0) {
        bytes.push(<u8>((h1 << 4) | h2));
        i += 3;
        continue;
      }
    }
    if (c < 0x80) {
      bytes.push(<u8>c);
      i++;
    } else {
      const enc = String.UTF8.encode(s.substring(i, i + 1), false);
      const v = Uint8Array.wrap(enc);
      for (let k = 0; k < v.length; k++) bytes.push(v[k]);
      i++;
    }
  }
  return bytesToString(bytes, bytes.length);
}

/// maccms 播放串解码：encrypt 2 = base64 → %XX urldecode；0 = 明文；其余不支持。
function decodePlayerUrl(enc: i32, raw: string): string {
  const t = trimWs(raw);
  if (t.length == 0) return "";
  if (enc == 0) return t;
  if (enc == 2) return percentDecode(base64DecodeToString(t));
  return "";
}

function isMediaUrl(u: string): bool {
  const s = u.toLowerCase();
  return s.indexOf(".m3u8") >= 0 || s.indexOf(".mp4") >= 0 ||
    s.indexOf(".flv") >= 0;
}

/// 播放页偶发整页被 JSON 字符串包裹（正文是 "\"<!DOCTYPE html>...\""）。
function unwrapJsonString(body: string): string {
  const t = trimWs(body);
  if (t.length >= 2 && t.charCodeAt(0) == 34 && t.charCodeAt(t.length - 1) == 34) {
    const v = parseJson(t);
    if (v != null && v.isString()) return v.asString();
  }
  return body;
}

function extractPlayerJson(html: string): string {
  const at = html.indexOf("player_aaaa");
  if (at < 0) return "";
  const eq = html.indexOf("{", at);
  if (eq < 0) return "";
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = eq; i < html.length; i++) {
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
      if (depth == 0) return html.substring(eq, i + 1);
    }
  }
  return "";
}

/// 同集替换 sid（sid 1..8），用于非直链线路的自动回退。
function buildCandidates(url: string): string[] {
  const out: string[] = [];
  if (url.length > 0) out.push(url);
  const vp = url.indexOf("/vodplay/");
  if (vp < 0) return out;
  const rest = url.substring(vp + 9);
  const dash1 = rest.indexOf("-");
  if (dash1 < 0) return out;
  const dash2 = rest.indexOf("-", dash1 + 1);
  if (dash2 < 0) return out;
  const dot = rest.indexOf(".html", dash2 + 1);
  if (dot < 0) return out;
  const id = rest.substring(0, dash1);
  const sid = rest.substring(dash1 + 1, dash2);
  const nid = rest.substring(dash2 + 1, dot);
  const suffix = rest.substring(dot);
  for (let s = 1; s <= 8; s++) {
    if (s.toString() == sid) continue;
    out.push(BASE + "/vodplay/" + id + "-" + s.toString() + "-" + nid + suffix);
  }
  return out;
}

// ---------------------------------------------------------------------------
// ds_api/vod 列表 JSON → [{"title","url","cover","update"}]
// ---------------------------------------------------------------------------

function mapVodList(v: JsonValue): string | null {
  const list = v.get("list");
  if (list == null || !list.isArray()) return null;
  let out = "[";
  let first = true;
  for (let i = 0; i < list.length; i++) {
    const e = list.at(i);
    if (e == null) continue;
    const nameV = e.get("vod_name");
    if (nameV == null || !nameV.isString()) continue;
    const urlV = e.get("url");
    let url = urlV != null && urlV.isString() ? urlV.asString() : "";
    if (url.length == 0) {
      const idV = e.get("vod_id");
      if (idV != null && idV.isNumber()) {
        const idRaw = idV.numRaw.length > 0 ? idV.numRaw : idV.asNumber().toString();
        url = "/voddetail/" + idRaw + ".html";
      }
    }
    if (url.length == 0) continue;
    const picV = e.get("vod_pic");
    const remV = e.get("vod_remarks");
    const cover = picV != null && picV.isString() ? picV.asString() : "";
    const update = remV != null && remV.isString() ? remV.asString() : "";
    if (!first) out += ",";
    first = false;
    out +=
      '{"title":' + jsonQuote(nameV.asString()) +
      ',"url":' + jsonQuote(absolutize(url)) +
      ',"cover":' + jsonQuote(cover) +
      ',"update":' + jsonQuote(update) + "}";
  }
  return out + "]";
}

// ---------------------------------------------------------------------------
// 搜索页解析
// ---------------------------------------------------------------------------

/// 搜索结果块：`vod-detail style-detail cor4 search-list` 逐个切块；
/// 块内 `/voddetail/<id>.html`、h3.slide-info-title、data-src 封面、
/// slide-info-remarks cor5 更新状态。
function parseSearchHtml(html: string): string {
  const marker = "vod-detail style-detail cor4 search-list";
  let out = "[";
  let first = true;
  const seen: string[] = [];
  let pos = html.indexOf(marker);
  while (pos >= 0) {
    const next = html.indexOf(marker, pos + marker.length);
    const block = next < 0 ? html.substring(pos) : html.substring(pos, next);
    pos = next;

    const h = block.indexOf('href="/voddetail/');
    if (h < 0) continue;
    const q = block.indexOf('"', h + 6);
    if (q < 0) continue;
    const url = absolutize(block.substring(h + 6, q));
    if (url.length == 0) continue;

    let title = "";
    const ti = block.indexOf("slide-info-title");
    if (ti >= 0) {
      const gt = block.indexOf(">", ti);
      const close = block.indexOf("</h3>", gt);
      if (gt >= 0 && close > gt) title = cleanText(block.substring(gt + 1, close));
    }
    if (title.length == 0) title = trimWs(decodeEntities(attrValueFrom(block, 0, "title")));
    if (title.length == 0) continue;

    let cover = "";
    const ds = block.indexOf('data-src="');
    if (ds >= 0) {
      const s = ds + 10;
      const e = block.indexOf('"', s);
      if (e > s) cover = absolutize(block.substring(s, e));
    }

    let update = "";
    const rm = block.indexOf("slide-info-remarks cor5");
    if (rm >= 0) {
      const gt = block.indexOf(">", rm);
      const close = block.indexOf("<", gt);
      if (gt >= 0 && close > gt) update = cleanText(block.substring(gt + 1, close));
    }

    let dup = false;
    for (let k = 0; k < seen.length; k++) {
      if (seen[k] == url) {
        dup = true;
        break;
      }
    }
    if (dup) continue;
    seen.push(url);

    if (!first) out += ",";
    first = false;
    out +=
      '{"title":' + jsonQuote(title) +
      ',"url":' + jsonQuote(url) +
      ',"cover":' + jsonQuote(cover) +
      ',"update":' + jsonQuote(update) +
      "}";
  }
  return out + "]";
}

// ---------------------------------------------------------------------------
// 详情页解析
// ---------------------------------------------------------------------------

function parseDetailTitle(html: string): string {
  const i = html.indexOf("slide-info-title");
  if (i >= 0) {
    const gt = html.indexOf(">", i);
    const close = html.indexOf("</h3>", gt);
    if (gt >= 0 && close > gt) {
      const t = cleanText(html.substring(gt + 1, close));
      if (t.length > 0) return t;
    }
  }
  const ti = html.indexOf("<title>");
  if (ti >= 0) {
    const end = html.indexOf("</title>", ti);
    if (end > ti) {
      let t = cleanText(html.substring(ti + 7, end));
      const sep = t.indexOf("_");
      if (sep > 0) t = t.substring(0, sep);
      return trimWs(t);
    }
  }
  return "";
}

function firstCover(html: string): string {
  const dp = html.indexOf("detail-pic");
  if (dp < 0) return "";
  const img = html.indexOf("<img", dp);
  if (img < 0) return "";
  let cover = attrValueFrom(html, img, "data-src");
  if (cover.length == 0) cover = attrValueFrom(html, img, "src");
  if (cover.indexOf("data:image") == 0) return "";
  return absolutize(cover);
}

function parseDescription(html: string): string {
  const i = html.indexOf("height_limit");
  if (i < 0) return "";
  const gt = html.indexOf(">", i);
  if (gt < 0) return "";
  const close = html.indexOf("</div>", gt);
  return cleanText(html.substring(gt + 1, close < 0 ? gt + 4000 : close));
}

class PlayLinesResult {
  json: string;
  firstEpisodes: string;
  count: i32;
  constructor(json: string, firstEpisodes: string, count: i32) {
    this.json = json;
    this.firstEpisodes = firstEpisodes;
    this.count = count;
  }
}

function episodesInRange(html: string, from: i32, end: i32): string {
  const parts: string[] = [];
  let k = from;
  let n = 0;
  while (k < end) {
    const h = html.indexOf('href="/vodplay/', k);
    if (h < 0 || h >= end) break;
    const q = html.indexOf('"', h + 6);
    if (q < 0 || q > end) break;
    const href = html.substring(h + 6, q);
    const gt = html.indexOf(">", q);
    let title = "";
    if (gt >= 0 && gt < end) {
      const close = html.indexOf("</a>", gt);
      if (close > gt && close <= end) title = cleanText(html.substring(gt + 1, close));
    }
    if (title.length == 0) title = "第" + (n + 1).toString() + "集";
    parts.push(
      '{"title":' + jsonQuote(title) + ',"url":' + jsonQuote(absolutize(href)) + "}",
    );
    n++;
    k = q + 1;
  }
  return "[" + parts.join(",") + "]";
}

/// 线路：`.anthology-tab` 内的 a.swiper-slide（文字去掉 span.badge 集数）
/// 与 `.anthology-list-box` 按出现顺序配对（站点脚本 `.eq(i)` 同理）。
function parsePlayLines(html: string): PlayLinesResult {
  const tabAt = html.indexOf("anthology-tab");
  if (tabAt < 0) return new PlayLinesResult("[]", "[]", 0);
  const listAt = html.indexOf("anthology-list", tabAt);
  const listEnd = listAt < 0 ? html.length : listAt;

  // tab 名：<a class="swiper-slide">...</a>
  const names: string[] = [];
  let p = tabAt;
  while (p < listEnd) {
    const a = html.indexOf('<a class="swiper-slide"', p);
    if (a < 0 || a >= listEnd) break;
    const gt = html.indexOf(">", a);
    const close = html.indexOf("</a>", gt);
    if (gt < 0 || close < 0 || close > listEnd) break;
    let inner = html.substring(gt + 1, close);
    // 去掉 <span class="badge">N</span> 集数徽标
    let bi = inner.indexOf('<span class="badge"');
    while (bi >= 0) {
      const be = inner.indexOf("</span>", bi);
      if (be < 0) break;
      inner = inner.substring(0, bi) + inner.substring(be + 7);
      bi = inner.indexOf('<span class="badge"');
    }
    names.push(trimWs(decodeEntities(stripTags(inner))));
    p = close + 4;
  }

  let out = "[";
  let firstLine = true;
  let count = 0;
  let firstEpisodes = "[]";
  let q = listAt;
  let boxIdx = 0;
  while (q >= 0 && q < html.length) {
    const b = html.indexOf('class="anthology-list-box', q);
    if (b < 0) break;
    let nb = html.indexOf('class="anthology-list-box', b + 25);
    if (nb < 0) nb = html.length;
    const eps = episodesInRange(html, b, nb);
    q = nb;
    if (eps.length <= 2) {
      boxIdx++;
      continue;
    }
    let name = boxIdx < names.length ? names[boxIdx] : "";
    if (name.length == 0) name = "线路" + (count + 1).toString();
    boxIdx++;
    if (!firstLine) out += ",";
    firstLine = false;
    out += '{"name":' + jsonQuote(name) + ',"episodes":' + eps + "}";
    if (count == 0) firstEpisodes = eps;
    count++;
  }
  out += "]";
  return new PlayLinesResult(out, firstEpisodes, count);
}

function normalizeDetailUrl(u0: string): string {
  const u = trimWs(u0);
  if (u.length == 0) return "";
  if (u.startsWith("http://") || u.startsWith("https://")) return u;
  if (u.startsWith("//")) return "https:" + u;
  if (u.startsWith("/")) return BASE + u;
  if (u.indexOf("voddetail") >= 0) return BASE + "/" + u;
  if (u.indexOf(".") >= 0) return BASE + "/" + u;
  return BASE + "/voddetail/" + u + ".html";
}

// ---------------------------------------------------------------------------
// 任务：每次 step 最多推进一个宿主调用
// ---------------------------------------------------------------------------

/// 单次 GET 页面 + 解析。
abstract class PageTask extends Task {
  url: string;
  call: HostCall | null = null;

  constructor(url: string) {
    super();
    this.url = url;
  }

  abstract onBody(body: string): string | null;

  step(): string | null {
    if (this.url.length == 0) return this.fail("plugin", "url required");
    if (this.call == null) {
      this.call = httpGet(this.url, REQ_HEADERS);
      return null;
    }
    const call = this.call!;
    const resp = call.poll();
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
    return this.onBody(unwrapJsonString(env.body));
  }
}

/// ds_api/vod 列表（POST 表单）：latest 与 category 共用；type 为空表示全站最新。
class VodListTask extends Task {
  page: i32;
  typeId: string;
  cat: string;
  call: HostCall | null = null;
  url: string = BASE + "/index.php/ds_api/vod";

  constructor(page: i32, typeId: string, cat: string) {
    super();
    this.page = page < 1 ? 1 : page;
    this.typeId = typeId;
    this.cat = cat;
  }

  step(): string | null {
    if (this.cat.length > 0 && this.typeId.length == 0) {
      return this.fail("plugin", "unknown category: " + this.cat);
    }
    if (this.call == null) {
      let body = "page=" + this.page.toString() + "&by=time";
      if (this.typeId.length > 0) body += "&type=" + this.typeId;
      this.call = httpRequest("POST", this.url, POST_HEADERS, body);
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
    const v = parseJson(env.body);
    if (v == null) return this.fail("plugin", "invalid ds_api response", this.url);
    const codeV = v.get("code");
    if (codeV != null && codeV.isNumber() && <i32>codeV.asNumber() != 1) {
      const msgV = v.get("msg");
      return this.fail(
        "plugin",
        "ds_api error: " +
          (msgV != null && msgV.isString() ? msgV.asString() : codeV.asString()),
        this.url,
      );
    }
    const out = mapVodList(v);
    if (out == null) return this.fail("plugin", "ds_api list missing", this.url);
    return out;
  }
}

class LatestTask extends VodListTask {
  constructor(page: i32) {
    super(page, "", "");
  }
}

/// 分类：ds_api/vod 的 type=<tid> 实测生效（电影=1，综艺=23）。
class CategoryTask extends VodListTask {
  constructor(cat0: string, page: i32) {
    const cat = trimWs(cat0);
    let tid = "";
    if (cat == "电影") tid = "1";
    else if (cat == "综艺") tid = "23";
    super(page, tid, cat);
  }
}

/// 搜索：HTML 搜索页。空关键词由导出入口改为走 latest 第 1 页。
class SearchTask extends PageTask {
  constructor(kw: string) {
    super(BASE + "/vodsearch/" + urlencode(kw) + "-------------.html");
  }

  onBody(body: string): string | null {
    return parseSearchHtml(body);
  }
}

class DetailTask extends PageTask {
  constructor(url: string) {
    super(normalizeDetailUrl(url));
  }

  onBody(body: string): string | null {
    const title = parseDetailTitle(body);
    const cover = firstCover(body);
    const description = parseDescription(body);
    const playlines = parsePlayLines(body);
    if (title.length == 0 && cover.length == 0 && playlines.count == 0) {
      return this.fail("plugin", "detail page parse failed", this.url);
    }
    return (
      '{"title":' + jsonQuote(title) +
      ',"cover":' + jsonQuote(cover) +
      ',"description":' + jsonQuote(description) +
      ',"episodes":' + playlines.firstEpisodes +
      ',"playlines":' + playlines.json +
      "}"
    );
  }
}

/// watch：媒体直链透传；否则抓播放页 → player_aaaa 解码 → 必须为媒体直链。
/// 解不出（非直链线路/解密失败）时按同集 nid 依次尝试其它 sid（1..8）。
class WatchTask extends Task {
  url: string;
  candidates: string[];
  idx: i32 = 0;
  call: HostCall | null = null;

  constructor(url0: string) {
    super();
    const u = absolutize(url0);
    this.url = u;
    this.candidates = buildCandidates(u);
  }

  startNext(): string | null {
    if (this.idx >= this.candidates.length) {
      log(2, "[netflixgc] no playable source for " + this.url);
      return this.fail("plugin", "no playable source found", this.url);
    }
    this.call = httpGet(this.candidates[this.idx], REQ_HEADERS);
    this.idx++;
    return null;
  }

  step(): string | null {
    if (this.url.length == 0) return this.fail("plugin", "watch url required");
    if (isMediaUrl(this.url)) {
      return '{"url":' + jsonQuote(this.url) + ',"headers":' + REQ_HEADERS + "}";
    }
    // 失败转移必须在同一 step 内同步发起下一个请求：poll 已把宿主结果
    // 消费掉，此时返回 null 且无在途调用会被宿主泵判成「无宿主工作挂起」。
    if (this.call == null) return this.startNext();

    const resp = this.call!.poll();
    if (resp == null) return null;
    this.call = null;
    const cur = this.candidates[this.idx - 1];

    const env = parseHostEnvelope(resp);
    if (env.valid && env.hasStatus && env.status >= 200 && env.status < 400) {
      const body = unwrapJsonString(env.body);
      const pj = extractPlayerJson(body);
      if (pj.length > 0) {
        const v = parseJson(pj);
        if (v != null) {
          const urlV = v.get("url");
          const encV = v.get("encrypt");
          const raw = urlV != null && urlV.isString() ? urlV.asString() : "";
          const enc = encV != null && encV.isNumber() ? <i32>encV.asNumber() : 0;
          const real = decodePlayerUrl(enc, raw);
          if (real.length > 0 && isMediaUrl(real)) {
            return '{"url":' + jsonQuote(real) + ',"headers":' + REQ_HEADERS + "}";
          }
          log(2, "[netflixgc] non-media player url (" + cur + "): " + real);
        }
      } else {
        log(2, "[netflixgc] player_aaaa not found (" + cur + ")");
      }
    }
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
  const kw = trimWs(readCstr(kwPtr));
  // 空关键词按最新列表处理（ABI v0 的 search 没有 page 参数）。
  if (kw.length == 0) return spawn(new LatestTask(1));
  return spawn(new SearchTask(kw));
}

export function detail(urlPtr: i32): i32 {
  return spawn(new DetailTask(readCstr(urlPtr)));
}

export function watch(urlPtr: i32): i32 {
  return spawn(new WatchTask(readCstr(urlPtr)));
}
