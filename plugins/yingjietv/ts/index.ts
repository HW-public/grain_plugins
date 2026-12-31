// 映界（yingjietv.com）插件 —— maccms10 自研 `yingjie` 主题。
//
// 链路（2026-12-31 实测）：
//   latest   GET /map.html（第 1 页）或 /map-<page>.html（第 2 页起）——
//            “最近更新” 列表，卡片 a.poster-card[href="/voddetail/<id>.html"]：
//            data-original 封面、badge 更新状态、poster-title 片名。
//            （站点 /rss.xml 也是 RSS2，但 30 条里没有封面，列表 UI 需要封面，
//            故 latest 走这份带封面的 HTML 列表。）
//   category GET /vodtype/<id>.html（第 1 页）/ /vodtype/<id>-<page>.html。
//            电影=1、连续剧=2、综艺=3、动漫=4（导航实测）。卡片同 latest。
//   search   GET /vodsearch/<urlencode(kw)>-------------.html
//            → a.search-item 卡片：h3 标题、img 封面、p 元信息（第二段以
//              “更新状态 · 简介” 开头）。
//   detail   GET /voddetail/<id>.html：h1 片名、cover img src（og:image 同值）、
//            div.desc 简介；线路是 <section class="section"> 里
//            section-head h2（线路名）+ episode-grid 的 a[href="/vodplay/…"]。
//   watch    GET /vodplay/<id>-<sid>-<n>.html → player_aaaa.encrypt=0（url 明文）。
//            多数线路 url 就是 m3u8 直链；U酷云播/厂长网页/巨量播放器/西瓜资源
//            等线路 url 是分享页，非媒体直链。非媒体时用播放页列出的其它线路
//            同集链接（sid 不同、nid 不变）依次再试，优先 M3U8 线路。
//
// wasm 内没有正则，解析全部 indexOf 线性扫描。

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
import { parseJson } from "../../../pdk-as/src/util/json";
import { urlencode } from "../../../pdk-as/src/util/urlencode";

export * from "../../../pdk-as/src/index";

// ABI v1 fail-closed：permissions.net 覆盖插件实际请求的 host（只有本站）。
// 封面图床（zuidapic / jijizyimg / czzyplay 等）由宿主 UI 拉取，不经插件 HTTP。
// capabilities 覆盖 PDK 产物里实际保留的 grain import（export * 让
// http/log/xpath/crypto 六个 import 全部留在 wasm 里，与其它 TS 插件一致）。
setMeta(
  '{"name":"映界","version":"v0.0.1","type":"bangumi","package":"yingjietv.com","author":"grain-engine","lang":"zh-cn","webSite":"https://yingjietv.com","icon":"","nsfw":false,' +
    '"abiVersion":1,' +
    '"capabilities":["http","log","xpath","crypto"],' +
    '"permissions":{"net":["https://yingjietv.com:443"],"log":true,"crypto":["md5","base64"]}}',
);

const BASE: string = "https://yingjietv.com";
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

function isMediaUrl(u: string): bool {
  const s = u.toLowerCase();
  return s.indexOf(".m3u8") >= 0 || s.indexOf(".mp4") >= 0;
}

// ---------------------------------------------------------------------------
// 列表 / 搜索解析
// ---------------------------------------------------------------------------

/// 列表卡片 `<a class="poster-card" href="/voddetail/<id>.html" …> … </a>`：
/// data-original 封面、badge 更新、poster-title 片名。
function parsePosterCards(html: string): string {
  const marker = 'class="poster-card"';
  let out = "[";
  let first = true;
  let pos = html.indexOf(marker);
  while (pos >= 0) {
    const lt = html.lastIndexOf("<", pos);
    const start = lt >= 0 ? lt : pos;
    let next = html.indexOf(marker, pos + marker.length);
    const blockEnd = next < 0 ? html.length : next;
    const block = html.substring(start, blockEnd);
    pos = next;

    let href = "";
    const hAt = block.indexOf('href="/voddetail/');
    if (hAt >= 0) {
      const s = hAt + 6;
      const e = block.indexOf('"', s);
      if (e > s) href = block.substring(s, e);
    }
    if (href.indexOf("/voddetail/") < 0) continue;

    let title = "";
    const tAt = block.indexOf("poster-title");
    if (tAt >= 0) {
      const gt = block.indexOf(">", tAt);
      const close = block.indexOf("</div>", gt);
      if (gt >= 0 && close > gt) title = cleanText(block.substring(gt + 1, close));
    }
    if (title.length == 0) title = cleanText(attrValueFrom(block, 0, "title"));
    if (title.length == 0) continue;

    let cover = "";
    const imgAt = block.indexOf("<img");
    if (imgAt >= 0) {
      cover = attrValueFrom(block, imgAt, "data-original");
      if (cover.length == 0) cover = attrValueFrom(block, imgAt, "src");
      if (cover.indexOf("/template/") >= 0) cover = "";
    }

    let update = "";
    const bAt = block.indexOf('class="badge"');
    if (bAt >= 0) {
      const gt = block.indexOf(">", bAt);
      const close = block.indexOf("<", gt);
      if (gt >= 0 && close > gt) update = cleanText(block.substring(gt + 1, close));
    }

    if (!first) out += ",";
    first = false;
    out +=
      '{"title":' + jsonQuote(title) +
      ',"url":' + jsonQuote(absolutize(href)) +
      ',"cover":' + jsonQuote(absolutize(cover)) +
      ',"update":' + jsonQuote(update) + "}";
  }
  return out + "]";
}

/// 搜索卡片 `<a class="search-item" href="/voddetail/<id>.html">：
/// img 封面、h3 标题、p 元信息（第二段 “更新状态 · 简介”）。
function parseSearchCards(html: string): string {
  const marker = 'class="search-item"';
  let out = "[";
  let first = true;
  let pos = html.indexOf(marker);
  while (pos >= 0) {
    const lt = html.lastIndexOf("<", pos);
    const start = lt >= 0 ? lt : pos;
    let next = html.indexOf(marker, pos + marker.length);
    let blockEnd = next < 0 ? html.length : next;
    // 卡片以 </a> 收尾；截到下一个 marker 后再按 </a> 收缩（避免把下一张卡
    // 的首部也吃进来）。
    const closeA = html.indexOf("</a>", pos + marker.length);
    if (closeA >= 0 && closeA + 4 < blockEnd) blockEnd = closeA + 4;
    const block = html.substring(start, blockEnd);
    pos = next;

    let href = "";
    const hAt = block.indexOf('href="/voddetail/');
    if (hAt >= 0) {
      const s = hAt + 6;
      const e = block.indexOf('"', s);
      if (e > s) href = block.substring(s, e);
    }
    if (href.indexOf("/voddetail/") < 0) continue;

    let title = "";
    const h3 = block.indexOf("<h3");
    if (h3 >= 0) {
      const gt = block.indexOf(">", h3);
      const close = block.indexOf("</h3>", gt);
      if (gt >= 0 && close > gt) title = cleanText(block.substring(gt + 1, close));
    }
    if (title.length == 0) title = cleanText(attrValueFrom(block, 0, "title"));
    if (title.length == 0) continue;

    let cover = "";
    const imgAt = block.indexOf("<img");
    if (imgAt >= 0) cover = attrValueFrom(block, imgAt, "src");

    // 第二段 <p>：`全11集 · 简介…`；取 ` · ` 之前作为更新状态。
    let update = "";
    let pPos = block.indexOf("<p");
    let pCount = 0;
    while (pPos >= 0) {
      const gt = block.indexOf(">", pPos);
      const close = block.indexOf("</p>", gt);
      if (gt < 0 || close < 0) break;
      const txt = cleanText(block.substring(gt + 1, close));
      pCount++;
      if (pCount == 2) {
        const dot = txt.indexOf(" · ");
        update = trimWs(dot > 0 ? txt.substring(0, dot) : txt);
        break;
      }
      pPos = block.indexOf("<p", close + 4);
    }

    if (!first) out += ",";
    first = false;
    out +=
      '{"title":' + jsonQuote(title) +
      ',"url":' + jsonQuote(absolutize(href)) +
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
      const sp = t.indexOf("免费");
      if (sp > 0) t = t.substring(0, sp);
      return trimWs(t);
    }
  }
  return "";
}

/// 详情页封面：`<div class="cover"><img src="…">`（og:image 同值，作兜底）。
function parseDetailCover(html: string): string {
  const cAt = html.indexOf('class="cover"');
  if (cAt >= 0) {
    const img = html.indexOf("<img", cAt);
    if (img >= 0 && img - cAt < 800) {
      const src = attrValueFrom(html, img, "src");
      if (src.length > 0) return absolutize(src);
    }
  }
  const og = html.indexOf('property="og:image"');
  if (og >= 0) {
    let tagStart = html.lastIndexOf("<meta", og);
    if (tagStart < 0) tagStart = og;
    const tag = html.substring(tagStart, html.indexOf(">", og));
    const c = tag.indexOf('content="');
    if (c >= 0) {
      const s = c + 9;
      const e = tag.indexOf('"', s);
      if (e > s) return absolutize(decodeEntities(tag.substring(s, e)));
    }
  }
  return "";
}

/// 详情页简介：`<div class="desc"> <strong>简介</strong><br /> … </div>`。
function parseDescription(html: string): string {
  const at = html.indexOf('class="desc"');
  if (at < 0) return "";
  const gt = html.indexOf(">", at);
  if (gt < 0) return "";
  // 跳过 `<strong …>简介</strong><br />` 前缀
  let p = gt + 1;
  const strong = html.indexOf("<strong", p);
  if (strong >= 0 && strong - p < 120) {
    const close = html.indexOf("</strong>", strong);
    if (close >= 0) p = close + 9;
  }
  const br = html.indexOf("<br />", p);
  if (br >= 0 && br - p < 80) p = br + 6;
  const end = html.indexOf("</div>", p);
  if (end < 0) return "";
  return cleanText(html.substring(p, end));
}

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

/// 详情页线路：`<section class="section">` 的 `<div class="section-head"><h2>线路名</h2></div>`
/// + 紧随其后的 `<div class="episode-grid">` 里的 `a[href="/vodplay/…"]`。
/// 只收有 /vodplay 链接的 section（“相关推荐” 等没有剧集链接）。
function parsePlayLines(html: string): PlayLinesResult {
  const starts: i32[] = [];
  let scan = html.indexOf('<section class="section">');
  while (scan >= 0) {
    starts.push(scan);
    scan = html.indexOf('<section class="section">', scan + 26);
  }

  let out = "[";
  let firstLine = true;
  let count = 0;
  let firstEps = "[]";
  for (let b = 0; b < starts.length; b++) {
    const start = starts[b];
    let end = b + 1 < starts.length ? starts[b + 1] : html.length;
    if (end - start > 40000) end = start + 40000;
    const block = html.substring(start, end);

    let name = "";
    const h2 = block.indexOf("<h2");
    if (h2 >= 0) {
      const gt = block.indexOf(">", h2);
      const close = block.indexOf("</h2>", gt);
      if (gt >= 0 && close > gt) name = cleanText(block.substring(gt + 1, close));
    }

    const parts: string[] = [];
    let k = 0;
    while (k < block.length) {
      const hAt = block.indexOf('href="/vodplay/', k);
      if (hAt < 0) break;
      const vStart = hAt + 6;
      let vEnd = block.indexOf('"', vStart);
      if (vEnd < 0) vEnd = block.length;
      const href = block.substring(vStart, vEnd);
      const gt = block.indexOf(">", vEnd);
      const close = block.indexOf("</a>", gt);
      let title = gt >= 0 && close > gt ? cleanText(block.substring(gt + 1, close)) : "";
      if (title.length == 0) title = "第" + (parts.length + 1).toString() + "集";
      parts.push('{"title":' + jsonQuote(title) + ',"url":' + jsonQuote(absolutize(href)) + "}");
      k = vEnd + 1;
    }
    if (parts.length == 0) continue;

    if (name.length == 0) name = "线路" + (count + 1).toString();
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
  if (u.indexOf("/voddetail/") >= 0) return BASE + "/" + u;
  return BASE + "/voddetail/" + u + ".html";
}

/// 取 `player_aaaa` 的 JSON（花括号配平，感知字符串/转义）。
function extractPlayerJson(html: string): string {
  const at = html.indexOf("player_aaaa");
  if (at < 0) return "";
  const eq = html.indexOf("=", at);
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

/// player_aaaa → 播放 url（encrypt=0 为明文；其它 encrypt 值本站未出现）。
function decodePlayerUrl(pj: string): string {
  const v = parseJson(pj);
  if (v == null) return "";
  const urlV = v.get("url");
  if (urlV == null || !urlV.isString()) return "";
  return trimWs(urlV.asString());
}

/// 解析 /vodplay/<id>-<sid>-<nid>.html，返回 [id, sid, nid]，解析失败返回空数组。
function splitPlayUrl(url: string): string[] {
  const out: string[] = [];
  const at = url.indexOf("/vodplay/");
  if (at < 0) return out;
  let rest = url.substring(at + 9);
  const q = rest.indexOf("?");
  if (q >= 0) rest = rest.substring(0, q);
  let dot = rest.indexOf(".html");
  if (dot < 0) dot = rest.length;
  rest = rest.substring(0, dot);
  const p1 = rest.indexOf("-");
  const p2 = p1 >= 0 ? rest.indexOf("-", p1 + 1) : -1;
  if (p1 <= 0 || p2 <= p1) return out;
  out.push(rest.substring(0, p1));
  out.push(rest.substring(p1 + 1, p2));
  out.push(rest.substring(p2 + 1));
  return out;
}

/// 从播放页里收集同集（同 id、同 nid）其它线路的 /vodplay 链接：
/// 优先线路名含 “M3U8” 的 section，其它 section 次之；按 sid 去重。
function collectAltPlayUrls(html: string, id: string, nid: string): string[] {
  const pref: string[] = [];
  const rest: string[] = [];
  const starts: i32[] = [];
  let scan = html.indexOf('<section class="section">');
  while (scan >= 0) {
    starts.push(scan);
    scan = html.indexOf('<section class="section">', scan + 26);
  }
  for (let b = 0; b < starts.length; b++) {
    const start = starts[b];
    let end = b + 1 < starts.length ? starts[b + 1] : html.length;
    if (end - start > 40000) end = start + 40000;
    const block = html.substring(start, end);
    let name = "";
    const h2 = block.indexOf("<h2");
    if (h2 >= 0) {
      const gt = block.indexOf(">", h2);
      const close = block.indexOf("</h2>", gt);
      if (gt >= 0 && close > gt) name = cleanText(block.substring(gt + 1, close));
    }
    const isM3u8 = name.toLowerCase().indexOf("m3u8") >= 0;
    let k = 0;
    while (k < block.length) {
      const hAt = block.indexOf('href="/vodplay/', k);
      if (hAt < 0) break;
      const vStart = hAt + 6;
      let vEnd = block.indexOf('"', vStart);
      if (vEnd < 0) vEnd = block.length;
      const href = block.substring(vStart, vEnd);
      k = vEnd + 1;
      const abs = absolutize(href);
      const parts = splitPlayUrl(abs);
      if (parts.length < 3) continue;
      if (parts[0] != id || parts[2] != nid) continue;
      const target = isM3u8 ? pref : rest;
      let dup = false;
      for (let i = 0; i < pref.length; i++) if (pref[i] == abs) { dup = true; break; }
      if (!dup) for (let i = 0; i < rest.length; i++) if (rest[i] == abs) { dup = true; break; }
      if (!dup) target.push(abs);
    }
  }
  const out: string[] = [];
  for (let i = 0; i < pref.length; i++) out.push(pref[i]);
  for (let i = 0; i < rest.length; i++) out.push(rest[i]);
  return out;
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

/// latest：/map.html（第 1 页）/ /map-<page>.html（第 2 页起）。
class LatestTask extends PageTask {
  constructor(page: i32) {
    const p = page < 1 ? 1 : page;
    super(p == 1 ? BASE + "/map.html" : BASE + "/map-" + p.toString() + ".html");
  }
  onBody(body: string): string | null {
    return parsePosterCards(body);
  }
}

/// category：/vodtype/<id>.html（第 1 页）/ /vodtype/<id>-<page>.html。
/// 电影=1、连续剧=2、综艺=3、动漫=4（导航实测）。
class CategoryTask extends PageTask {
  cat: string;
  constructor(cat0: string, page: i32) {
    const cat = trimWs(cat0);
    const p = page < 1 ? 1 : page;
    let tid = "";
    if (cat == "电影") tid = "1";
    else if (cat == "综艺") tid = "3";
    else if (cat == "连续剧" || cat == "剧集" || cat == "电视剧") tid = "2";
    else if (cat == "动漫") tid = "4";
    super(
      tid.length == 0
        ? ""
        : p == 1
          ? BASE + "/vodtype/" + tid + ".html"
          : BASE + "/vodtype/" + tid + "-" + p.toString() + ".html",
    );
    this.cat = cat;
  }
  step(): string | null {
    if (this.url.length == 0) return this.fail("plugin", "unknown category: " + this.cat);
    return super.step();
  }
  onBody(body: string): string | null {
    return parsePosterCards(body);
  }
}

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
  step(): string | null {
    if (this.url.length == 0) return this.fail("plugin", "detail url required");
    return super.step();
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

/// watch：抓播放页取 player_aaaa（encrypt=0 明文 url），只接受媒体直链；
/// 若该线路给的是分享页（U酷云播/厂长网页/…），用播放页里的同集其它线路
/// （优先 M3U8 线路）依次重试。
/// 失败转移与 360zy 的 VodFetchTask 同型：在同一个 step 里同步发起下一个
/// 候选请求，避免「返回 null 但没登记宿主调用」被宿主判成卡死。
class WatchTask extends Task {
  url: string;
  cands: string[] = [];
  idx: i32 = 0;
  call: HostCall | null = null;
  lastErr: string = "";

  constructor(url: string) {
    super();
    this.url = absolutize(url);
    this.cands.push(this.url);
  }

  /// 发起当前候选；候选耗尽则进入错误终态。
  startNext(): string | null {
    if (this.idx >= this.cands.length) {
      log(2, "[yingjietv] no media source: " + this.lastErr);
      return this.fail(
        "plugin",
        this.lastErr.length > 0 ? this.lastErr : "no playable source found",
        this.url,
      );
    }
    this.call = httpGet(this.cands[this.idx], REQ_HEADERS);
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
      const body = env.body;
      const pj = extractPlayerJson(body);
      if (pj.length > 0) {
        const direct = decodePlayerUrl(pj);
        if (direct.length > 0 && isMediaUrl(direct)) {
          return '{"url":' + jsonQuote(direct) + ',"headers":' + REQ_HEADERS + "}";
        }
        if (direct.length > 0) this.lastErr = "non-media url: " + direct;
      } else {
        this.lastErr = "player_aaaa not found";
      }
      // 播放页里有同集其它线路链接：首次响应时把候选补齐（原先只有原链接）。
      if (this.cands.length == 1 && this.idx == 0) {
        const parts = splitPlayUrl(this.url);
        if (parts.length == 3) {
          const alt = collectAltPlayUrls(body, parts[0], parts[2]);
          for (let i = 0; i < alt.length; i++) {
            if (alt[i] != this.url) this.cands.push(alt[i]);
          }
        }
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
