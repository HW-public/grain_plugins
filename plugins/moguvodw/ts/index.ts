// 蘑菇影视（moguvodw.com）插件 —— maccms 海螺模板（hl-* 主题）。
//
// 链路：
//   - latest   ：GET /index.php/ajax/data?mid=1&page=<n>&limit=20 （列表 JSON，
//                字段含 vod_name/vod_pic/vod_remarks/detail_link；tid 参数被
//                服务端忽略，接口恒为全站最新，不能用于分类）。
//   - category ：HTML /vodtype/<tid>-<page>.html（电影=1，综艺=3），
//                li.hl-list-item 卡片 → 详情链接 /voddetail/<id>.html。
//   - search   ：HTML /vodsearch/<urlencode(kw)>-------------.html，卡片同构。
//   - detail   ：HTML /voddetail/<id>.html，标题 h2.hl-dc-title、封面首个
//                data-original、简介 span.hl-content-text、线路
//                .hl-plays-from 的 a.hl-tabs-btn[alt] 与 .hl-tabs-box 按序配对
//                （实测 tab 与 box 顺序一致，但下载 tab 无 /vodplay/ 链接，跳过）。
//   - watch    ：GET /vodplay/<id>-<sid>-<nid>.html，取 player_aaaa；
//                encrypt=2 为 base64 → %XX urldecode（encrypt=0 明文）。
//                若解出的不是媒体直链（如「腾讯视频-vip解析」线路给出
//                v.qq.com 网页），按同集 nid 尝试其它 sid（1..8）取第一条直链。
//                站点仍有部分非 m3u8 线路（分享页/网页播放器），解不出直链会
//                逐个回退；全部失败才报 plugin 错误。
//
// wasm 内无正则，解析全部用 indexOf 线性扫描；大页面走轻量信封扫描器，
// 不整页 parseJson（16 MiB 内存上限下避免对象树顶爆）。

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

// ABI v1：宿主对 abiVersion >= 1 的插件 fail-closed。只请求 BASE
// （https://moguvodw.com，443）；封面图与 m3u8 由宿主播放器自行拉取，
// 不经过插件 HTTP 能力，故 net 只列本站。
setMeta(
  '{"name":"蘑菇影视","version":"v0.1.0","type":"bangumi","package":"moguvodw.com","author":"grain-engine","lang":"zh-cn","webSite":"https://moguvodw.com","icon":"https://moguvodw.com/upload/site/20250719-1/huangsetubiao.png","nsfw":false,' +
    '"abiVersion":1,' +
    '"capabilities":["http","log","xpath","crypto"],' +
    '"permissions":{"net":["https://moguvodw.com:443"],' +
    '"log":true,"crypto":["md5","base64"]}}',
);

const BASE: string = "https://moguvodw.com";
const UA: string =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const REQ_HEADERS: string =
  '{"User-Agent":"' + UA + '","Referer":"' + BASE + '/"}';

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

/// maccms 播放串解码：encrypt 2 = base64 → %XX urldecode；0 = 明文；3 等不支持。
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

/// 站点播放页偶发以 JSON 字符串包裹整页 HTML（`"<!DOCTYPE html>..."`）。
function unwrapJsonString(body: string): string {
  const t = trimWs(body);
  if (t.length >= 2 && t.charCodeAt(0) == 34 && t.charCodeAt(t.length - 1) == 34) {
    const v = parseJson(t);
    if (v != null && v.isString()) return v.asString();
  }
  return body;
}

/// 截取 `player_aaaa={` 的 JSON 对象（花括号配平，感知字符串/转义）。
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
// 列表 / 搜索页解析
// ---------------------------------------------------------------------------

/// 列表页（/vodtype/<tid>-<n>.html）与搜索页同构：`li.hl-list-item` 卡片，
/// 首个 /voddetail/ 锚点的 href 与 title 属性、data-original 封面、
/// span.remarks 更新状态。按 url 去重。
function parseListHtml(html: string): string {
  let out = "[";
  let first = true;
  const seen: string[] = [];
  let pos = html.indexOf("hl-list-item");
  while (pos >= 0) {
    let start = html.lastIndexOf("<li", pos);
    if (start < 0) start = pos;
    const next = html.indexOf("hl-list-item", pos + 12);
    let end = next >= 0 ? html.lastIndexOf("<li", next) : html.length;
    if (end < 0 || end <= start) end = next >= 0 ? next : html.length;
    if (end - start > 4000) end = start + 4000;
    const block = html.substring(start, end);
    pos = next;

    const h = block.indexOf('href="/voddetail/');
    if (h < 0) continue;
    const q = block.indexOf('"', h + 6);
    if (q < 0) continue;
    const href = block.substring(h + 6, q);
    const url = absolutize(href);
    if (url.length == 0) continue;

    let title = trimWs(decodeEntities(attrValueFrom(block, h, "title")));
    if (title.length == 0) {
      title = trimWs(decodeEntities(attrValueFrom(block, 0, "title")));
    }
    if (title.length == 0) {
      const t = block.indexOf("hl-item-title");
      if (t >= 0) {
        const a = block.indexOf("<a", t);
        if (a >= 0) {
          const gt = block.indexOf(">", a);
          const close = block.indexOf("</a>", gt);
          if (gt >= 0 && close > gt) title = cleanText(block.substring(gt + 1, close));
        }
      }
    }
    if (title.length == 0) continue;

    let cover = "";
    const di = block.indexOf('data-original="');
    if (di >= 0) {
      const s = di + 15;
      const e = block.indexOf('"', s);
      if (e > s) cover = absolutize(block.substring(s, e));
    }

    let update = "";
    const rm = block.indexOf('remarks">');
    if (rm >= 0) {
      const e = block.indexOf("<", rm + 9);
      if (e > rm) update = cleanText(block.substring(rm + 9, e));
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
  const i = html.indexOf("hl-dc-title");
  if (i >= 0) {
    const gt = html.indexOf(">", i);
    const close = html.indexOf("</h2>", gt);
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
      const dash = t.indexOf("-");
      if (dash > 0) t = trimWs(t.substring(0, dash));
      return t;
    }
  }
  return "";
}

function firstCover(html: string): string {
  const b = html.indexOf("<body");
  const i = html.indexOf('data-original="', b >= 0 ? b : 0);
  if (i < 0) return "";
  const start = i + 15;
  const end = html.indexOf('"', start);
  if (end < 0) return "";
  return absolutize(html.substring(start, end));
}

function parseDescription(html: string): string {
  const i = html.indexOf("hl-content-text");
  if (i < 0) return "";
  const gt = html.indexOf(">", i);
  if (gt < 0) return "";
  const close = html.indexOf("</span>", gt);
  const raw = html.substring(gt + 1, close < 0 ? gt + 4000 : close);
  return cleanText(raw);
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

/// 在 [from, end) 内扫描 /vodplay/ 链接，返回剧集 JSON 数组片段。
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

/// 线路：`hl-play-source` 区块内，tab（a.hl-tabs-btn[alt]）与下方
/// `div.hl-tabs-box` 按出现顺序配对；无 /vodplay/ 链接的 box（如下载 tab）跳过。
/// 该区块到第二个 hl-play-source（下载区）或剧情简介块为止。
function parsePlayLines(html: string): PlayLinesResult {
  let start = html.indexOf("hl-play-source hl-hidden");
  if (start < 0) start = html.indexOf("hl-play-source");
  if (start < 0) return new PlayLinesResult("[]", "[]", 0);
  let end = html.length;
  const second = html.indexOf("hl-play-source", start + 10);
  if (second >= 0) end = second;
  const rb = html.indexOf("hl-row-box hl-rb-content", start);
  if (rb >= 0 && rb < end) end = rb;

  // tab 名
  const names: string[] = [];
  const tabsAt = html.indexOf("hl-plays-from", start);
  if (tabsAt >= 0 && tabsAt < end) {
    const tabsEnd = html.indexOf("</div>", tabsAt);
    const tEnd = tabsEnd < 0 || tabsEnd > end ? end : tabsEnd;
    let p = tabsAt;
    while (p < tEnd) {
      const a = html.indexOf("hl-tabs-btn", p);
      if (a < 0 || a >= tEnd) break;
      const alt = attrValueFrom(html, a, "alt");
      if (alt.length > 0) names.push(trimWs(decodeEntities(alt)));
      p = a + 10;
    }
  }

  let out = "[";
  let firstLine = true;
  let count = 0;
  let firstEpisodes = "[]";
  let p = start;
  let boxIdx = 0;
  while (p < end) {
    const b = html.indexOf('class="hl-tabs-box ', p);
    if (b < 0 || b >= end) break;
    let nb = html.indexOf('class="hl-tabs-box ', b + 15);
    if (nb < 0 || nb > end) nb = end;
    const eps = episodesInRange(html, b, nb);
    p = nb;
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

/// 单次 HTTP GET + 解析。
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

class LatestTask extends PageTask {
  constructor(page: i32) {
    const p = page < 1 ? 1 : page;
    // ajax/data 的 limit 只接受 10/20/30（其余回落到 10）。
    super(BASE + "/index.php/ajax/data?mid=1&page=" + p.toString() + "&limit=20");
  }

  onBody(body: string): string | null {
    const v = parseJson(body);
    if (v == null) return this.fail("plugin", "invalid ajax/data response", this.url);
    const list = v.get("list");
    if (list == null || !list.isArray()) {
      return this.fail("plugin", "ajax/data list missing", this.url);
    }
    let out = "[";
    let first = true;
    for (let i = 0; i < list.length; i++) {
      const e = list.at(i);
      if (e == null) continue;
      const nameV = e.get("vod_name");
      if (nameV == null || !nameV.isString()) continue;
      const idV = e.get("vod_id");
      let id = "";
      if (idV != null && idV.isNumber()) id = idV.numRaw.length > 0 ? idV.numRaw : idV.asNumber().toString();
      else if (idV != null && idV.isString()) id = idV.asString();
      const linkV = e.get("detail_link");
      let link = linkV != null && linkV.isString() ? linkV.asString() : "";
      if (link.length == 0 && id.length > 0) link = "/voddetail/" + id + ".html";
      if (link.length == 0) continue;
      const picV = e.get("vod_pic");
      const remV = e.get("vod_remarks");
      const cover = picV != null && picV.isString() ? absolutize(picV.asString()) : "";
      const update = remV != null && remV.isString() ? remV.asString() : "";
      if (!first) out += ",";
      first = false;
      out +=
        '{"title":' + jsonQuote(nameV.asString()) +
        ',"url":' + jsonQuote(absolutize(link)) +
        ',"cover":' + jsonQuote(cover) +
        ',"update":' + jsonQuote(update) + "}";
    }
    return out + "]";
  }
}

/// 分类：/vodtype/<tid>-<page>.html（电影=1，综艺=3）。
class CategoryTask extends PageTask {
  cat: string;
  constructor(cat0: string, page: i32) {
    const cat = trimWs(cat0);
    const p = page < 1 ? 1 : page;
    let tid = "";
    if (cat == "电影") tid = "1";
    else if (cat == "综艺") tid = "3";
    super(
      tid.length == 0
        ? ""
        : BASE + "/vodtype/" + tid + "-" + p.toString() + ".html",
    );
    this.cat = cat;
  }

  step(): string | null {
    if (this.url.length == 0) return this.fail("plugin", "unknown category: " + this.cat);
    return super.step();
  }

  onBody(body: string): string | null {
    return parseListHtml(body);
  }
}

class SearchTask extends PageTask {
  constructor(kw0: string) {
    const kw = trimWs(kw0);
    super(
      kw.length == 0
        ? BASE + "/index.php/ajax/data?mid=1&page=1&limit=20"
        : BASE + "/vodsearch/" + urlencode(kw) + "-------------.html",
    );
  }

  onBody(body: string): string | null {
    const t = trimWs(body);
    if (t.charCodeAt(0) == 123) return new LatestTask(1).onBody(body); // 空关键词走列表 JSON
    return parseListHtml(body);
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
      log(2, "[moguvodw] no playable source for " + this.url);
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
          log(2, "[moguvodw] non-media player url (" + cur + "): " + real);
        }
      } else {
        log(2, "[moguvodw] player_aaaa not found (" + cur + ")");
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
  return spawn(new SearchTask(readCstr(kwPtr)));
}

export function detail(urlPtr: i32): i32 {
  return spawn(new DetailTask(readCstr(urlPtr)));
}

export function watch(urlPtr: i32): i32 {
  return spawn(new WatchTask(readCstr(urlPtr)));
}
