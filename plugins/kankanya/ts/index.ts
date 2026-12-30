// 看看鸭（kankanya.me）插件 —— maccms 模板站点 + 定制播放器。
//
// 链路：
//   1) 除 /kkyplayer/api.php 外的整站都被人机验证拦着：首次请求返回验证页，
//      页内内联 `encrypt("<token>")`。把
//      `value=<encrypt(当前URL)>&token=<encrypt(token)>` 表单 POST 到
//      /robot.php 后，服务端把 PHPSESSID 记为"已通过"，之后该会话可正常访问。
//      encrypt：逐字符查 62 字符表 SC，命中则取 SC[(i+3)%62]，两侧各插一个
//      SC[0] 噪声字符，最后整体 base64。
//   2) 模板是标准 maccms：/detail/<id>.html、/play/<id>-<sid>-<nid>.html；
//      播放页内联 `var player_aaaa={...}`，其 `url` 是加密的 vid。
//   3) POST /kkyplayer/api.php（表单 `vid=<player_aaaa.url>`）返回
//      {"code":200,"data":{"url":"<密文>","type":"mp4|customHls"}}；密文用
//      站点 Decode1.get 解：customStrDecode（站点 base64 解码 + 与 md5("test")
//      逐字节 XOR，再 base64 解码）→ 按 `/` 切 3 段 → 段[0]/段[1] 各 base64
//      后是 JSON 字母表 → 段[2..] 拼回 base64 得 payload → deString 还原直链。
//
// 同一集每次请求 api.php 都会拿到新密文，但解出的直链指向同一资源；vid 有
// 时效（过期为 {"code":403,"message":"vid expire"}），过期时重抓播放页即可。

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

setMeta(
  '{"name":"看看鸭","version":"v0.1.3","type":"bangumi","package":"kankanya.me","author":"grain-engine","lang":"zh-cn","webSite":"https://www.kankanya.me","icon":"https://s3.liumingye.cn/files/2026/10/1443826252.webp","nsfw":false,' +
    '"abiVersion":1,' +
    '"capabilities":["http","log","crypto"],' +
    '"permissions":{"net":[' +
    '"https://www.kankanya.me:443",' +
    '"https://img.doubanic.com:443"' +
    '],"log":true,"crypto":["md5"]}}',
);

const BASE: string = "https://www.kankanya.me";
const UA: string =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const REQ_HEADERS: string =
  '{"User-Agent":"' + UA + '","Referer":"' + BASE + '/"}';

// robot.php 的字符表。
const SC: string = "PXhw7UT1B0a9kQDKZsjIASmOezxYG4CHo5Jyfg2b8FLpEvRr3WtVnlqMidu6cN";
const B64: string = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=";
// md5("test")：站点 customStrDecode 的固定 XOR key。
const TEST_MD5: string = "098f6bcd4621d373cade4e832627b4f6";

// ---------------------------------------------------------------------------
// base64 编码（ASCII/UTF-8 字节）
// ---------------------------------------------------------------------------

function base64EncodeStr(s: string): string {
  const bytes = String.UTF8.encode(s, false);
  const n = bytes.byteLength;
  const base = changetype<usize>(bytes);
  let out = "";
  let i = 0;
  while (i < n) {
    const b0 = <i32>load<u8>(base + <usize>i);
    const b1 = i + 1 < n ? <i32>load<u8>(base + <usize>(i + 1)) : -1;
    const b2 = i + 2 < n ? <i32>load<u8>(base + <usize>(i + 2)) : -1;
    out += B64.charAt(b0 >> 2);
    if (b1 < 0) {
      out += B64.charAt((b0 & 3) << 4);
      out += "==";
      break;
    }
    out += B64.charAt(((b0 & 3) << 4) | (b1 >> 4));
    if (b2 < 0) {
      out += B64.charAt((b1 & 15) << 2);
      out += "=";
      break;
    }
    out += B64.charAt(((b1 & 15) << 2) | (b2 >> 6));
    out += B64.charAt(b2 & 63);
    i += 3;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 人机验证
// ---------------------------------------------------------------------------

function siteEncrypt(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s.substring(i, i + 1);
    const idx = SC.indexOf(ch);
    const code = idx >= 0 ? SC.charAt((idx + 3) % 62) : ch;
    out += SC.charAt(0) + code + SC.charAt(0);
  }
  return base64EncodeStr(out);
}

function isChallenge(body: string): bool {
  return body.indexOf("robot.php") >= 0 && body.indexOf("encrypt(") >= 0;
}

/// 取验证页里 encrypt("<字面量>") 的参数。页内同时有 `function encrypt(_str)`
/// 定义，必须跳过不带引号实参的出现。
function extractToken(html: string): string {
  const key = "encrypt(";
  let from = 0;
  while (true) {
    const at = html.indexOf(key, from);
    if (at < 0) return "";
    from = at + key.length;
    let i = at + key.length;
    while (i < html.length) {
      const c = html.charCodeAt(i);
      if (c == 32 || c == 9 || c == 10 || c == 13) i++;
      else break;
    }
    if (i >= html.length) return "";
    const q = html.charCodeAt(i);
    if (q != 34 && q != 39) continue; // 函数定义或非常量实参
    i++;
    let out = "";
    while (i < html.length) {
      const c = html.charCodeAt(i);
      if (c == q) break;
      out += String.fromCharCode(c);
      i++;
    }
    if (out.length > 0) return out;
  }
  return "";
}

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
    return end < 0 ? "" : decodeEntities(s.substring(start, end));
  }
  at = s.indexOf(name + "='", from);
  if (at >= 0) {
    const start = at + name.length + 2;
    const end = s.indexOf("'", start);
    return end < 0 ? "" : decodeEntities(s.substring(start, end));
  }
  return "";
}

// ---------------------------------------------------------------------------
// 解码（Decode1.get）
// ---------------------------------------------------------------------------

function b64Value(c: i32): i32 {
  if (c >= 65 && c <= 90) return c - 65;
  if (c >= 97 && c <= 122) return c - 71;
  if (c >= 48 && c <= 57) return c + 4;
  if (c == 43) return 62;
  if (c == 47) return 63;
  return -1;
}

/// 站点 Base64.decode：过滤非法字符 → 标准解码 → webtoolkit 风格 UTF-8 解码。
function siteBase64Decode(s: string): string {
  let clean = "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) ||
        (c >= 48 && c <= 57) || c == 43 || c == 47) {
      clean += String.fromCharCode(c);
    }
  }
  let raw = "";
  let i = 0;
  while (i < clean.length) {
    const c1 = b64Value(clean.charCodeAt(i));
    i++;
    const c2 = i < clean.length ? b64Value(clean.charCodeAt(i)) : -1;
    i++;
    const c3 = i < clean.length ? b64Value(clean.charCodeAt(i)) : -1;
    i++;
    const c4 = i < clean.length ? b64Value(clean.charCodeAt(i)) : -1;
    i++;
    if (c1 < 0 || c2 < 0) continue;
    raw += String.fromCharCode((c1 << 2) | (c2 >> 4));
    if (c3 >= 0) {
      raw += String.fromCharCode(((c2 & 15) << 4) | (c3 >> 2));
      if (c4 >= 0) raw += String.fromCharCode(((c3 & 3) << 6) | c4);
    }
  }
  let out = "";
  let j = 0;
  while (j < raw.length) {
    const c = raw.charCodeAt(j);
    if (c < 128) { out += String.fromCharCode(c); j++; }
    else if (c > 191 && c < 224) {
      const c2 = raw.charCodeAt(j + 1);
      out += String.fromCharCode(((c & 31) << 6) | (c2 & 63));
      j += 2;
    } else {
      const c2 = raw.charCodeAt(j + 1);
      const c3 = raw.charCodeAt(j + 2);
      out += String.fromCharCode(((c & 15) << 12) | ((c2 & 63) << 6) | (c3 & 63));
      j += 3;
    }
  }
  return out;
}

function customStrDecode(enc: string, keyHex: string): string {
  const raw = siteBase64Decode(enc);
  let code = "";
  const len = keyHex.length;
  for (let i = 0; i < raw.length; i++) {
    const k = i % len;
    code += String.fromCharCode(raw.charCodeAt(i) ^ keyHex.charCodeAt(k));
  }
  return siteBase64Decode(code);
}

function indexOfVal(arr: string[], v: string): bool {
  for (let i = 0; i < arr.length; i++) if (arr[i] == v) return true;
  return false;
}

function deString(a: string[], b: string[], s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s.substring(i, i + 1);
    const c = s.charCodeAt(i);
    const isAlpha = (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
    if (isAlpha && indexOfVal(b, ch)) {
      const at = a.indexOf(ch);
      out += at >= 0 && at < b.length ? b[at] : ch;
    } else {
      out += ch;
    }
  }
  return out;
}

function parseStringArray(json: string): string[] {
  const out: string[] = [];
  const v = parseJson(json);
  if (v == null || !v.isArray()) return out;
  for (let i = 0; i < v.length; i++) {
    const e = v.at(i);
    if (e != null && e.isString()) out.push(e.asString());
  }
  return out;
}

/// 完整 decode：密文 + md5("test") → 真实直链（失败返回 ""）。
function decodeUrl(enc: string, keyHex: string): string {
  const plain = customStrDecode(enc, keyHex);
  if (plain.length == 0) return "";
  const parts: string[] = [];
  let start = 0;
  while (true) {
    const at = plain.indexOf("/", start);
    if (at < 0) { parts.push(plain.substring(start)); break; }
    parts.push(plain.substring(start, at));
    start = at + 1;
  }
  if (parts.length < 3) return "";
  let path = "";
  for (let i = 2; i < parts.length; i++) {
    path += parts[i];
    if (i + 1 < parts.length) path += "/";
  }
  const a = parseStringArray(siteBase64Decode(parts[1]));
  const b = parseStringArray(siteBase64Decode(parts[0]));
  if (a.length == 0 || b.length == 0) return "";
  return deString(a, b, siteBase64Decode(path));
}

// ---------------------------------------------------------------------------
// 页面解析
// ---------------------------------------------------------------------------

/// 列表/搜索页条目 → JSON 数组字符串（title/url/cover/update）。
/// 每个条目从它的锚点开始、到下一个锚点为止取窗口，窗口内只认第一个
/// <img> 与第一个 title/note，避免跨条目串数据；按 url 去重。
function parseItems(html: string): string {
  const anchors: i32[] = [];
  const cardFlags: bool[] = [];
  let i = 0;
  while (i < html.length) {
    const ap = html.indexOf('class="module-poster-item', i);
    const ac = html.indexOf('class="module-card-item ', i);
    if (ap < 0 && ac < 0) break;
    if (ac >= 0 && (ap < 0 || ac < ap)) {
      const tag = html.lastIndexOf("<", ac);
      anchors.push(tag >= 0 ? tag : ac);
      cardFlags.push(true);
      i = ac + 10;
    } else {
      const tag = html.lastIndexOf("<", ap);
      anchors.push(tag >= 0 ? tag : ap);
      cardFlags.push(false);
      i = ap + 10;
    }
  }

  let out = '[';
  let first = true;
  const seen: string[] = [];
  for (let a = 0; a < anchors.length; a++) {
    const start = anchors[a];
    let end = a + 1 < anchors.length ? anchors[a + 1] : html.length;
    // 卡片块本身不含下一条目；超长按 3500 截断
    if (end - start > 3500) end = start + 3500;
    const block = html.substring(start, end);
    const isCard = cardFlags[a];

    let href = "";
    if (!isCard) href = attrValueFrom(block, 0, "href");
    if (href.indexOf("/detail/") < 0) {
      const aAt = block.indexOf("<a ");
      if (aAt >= 0) href = attrValueFrom(block, aAt, "href");
    }
    if (href.indexOf("/detail/") < 0) continue;
    // 规范化 href 到 /detail/ 起始（防带前缀）
    const dAt = href.indexOf("/detail/");
    href = href.substring(dAt);

    let title = isCard ? "" : attrValueFrom(block, 0, "title");
    if (title.length == 0) {
      const mt = block.indexOf("module-poster-item-title");
      const mc = block.indexOf("module-card-item-title");
      const pos = mt >= 0 ? mt : mc;
      if (pos >= 0) {
        const gt = block.indexOf(">", pos);
        if (gt >= 0) {
          const close = block.indexOf("</div>", gt);
          title = cleanText(block.substring(gt + 1, close < 0 ? gt + 200 : close));
        }
      }
    }

    let cover = "";
    const imgAt = block.indexOf("<img");
    if (imgAt >= 0) {
      cover = attrValueFrom(block, imgAt, "data-original");
      if (cover.length == 0 || cover.indexOf("/mxtheme/") >= 0) {
        const alt = attrValueFrom(block, imgAt, "src");
        if (alt.length > 0 && alt.indexOf("/mxtheme/") < 0) cover = alt;
      }
    }

    let note = "";
    const nAt = block.indexOf("module-item-note");
    if (nAt >= 0) {
      const gt = block.indexOf(">", nAt);
      if (gt >= 0) {
        const close = block.indexOf("</div>", gt);
        note = cleanText(block.substring(gt + 1, close < 0 ? gt + 60 : close));
      }
    }

    let dup = false;
    for (let d = 0; d < seen.length; d++) if (seen[d] == href) { dup = true; break; }
    if (title.length == 0 || dup) continue;
    seen.push(href);
    if (!first) out += ",";
    first = false;
    out +=
      '{"title":' + jsonQuote(title) +
      ',"url":' + jsonQuote(absolutize(href)) +
      ',"cover":' + jsonQuote(absolutize(cover)) +
      ',"update":' + jsonQuote(note) +
      "}";
  }
  return out + "]";
}

function parseDetailTitle(html: string): string {
  const h1 = html.indexOf("<h1");
  if (h1 >= 0) {
    const gt = html.indexOf(">", h1);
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
      const dash = t.indexOf("详情");
      if (dash > 0) t = t.substring(0, dash);
      return trimWs(t);
    }
  }
  return "";
}

function firstCover(html: string): string {
  const at = html.indexOf("module-info-poster");
  const region = at >= 0 ? html.substring(at, at + 2000) : html;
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
  return cleanText(html.substring(gt + 1, end < 0 ? gt + 1500 : end));
}

/// 详情页线路解析结果：playlines 是完整 JSON，firstEpisodes 是首条线路
/// 的剧集 JSON（向后兼容字段）。直接拼字符串，不为每集创建 JsonValue
/// 对象树——数百集的详情页在 16 MiB 上限下，对象树 + 两次序列化会把
/// AS 堆顶爆（TLSF grow 失败 → unreachable trap）。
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

/// 线路 tab 名与下方各组 play-list 一一对应。
function parsePlayLines(html: string): PlayLinesResult {
  const names: string[] = [];
  let i = 0;
  while (true) {
    const at = html.indexOf('data-dropdown-value="', i);
    if (at < 0) break;
    names.push(attrValueFrom(html, at, "data-dropdown-value"));
    i = at + 20;
  }

  let out = "[";
  let firstLine = true;
  let count = 0;
  let firstEpisodes = "[]";
  let g = 0;
  while (true) {
    const at = html.indexOf("module-play-list-content", g);
    if (at < 0) break;
    const closeRaw = html.indexOf("</div>", at);
    const end = closeRaw < 0
      ? (at + 5000 > html.length ? html.length : at + 5000)
      : closeRaw;
    g = at + 20;

    const epParts: string[] = [];
    let epCount = 0;
    let k = at;
    while (k < end) {
      const pAt = html.indexOf("/play/", k);
      if (pAt < 0 || pAt >= end) break;
      let e = pAt;
      while (e < end) {
        const c = html.charCodeAt(e);
        if (c == 34 || c == 39 || c == 32 || c == 60 || c == 62) break;
        e++;
      }
      const url = html.substring(pAt, e);
      let title = "";
      const spanAt = html.indexOf("<span>", e);
      if (spanAt >= 0 && spanAt < end) {
        const spanEnd = html.indexOf("</span>", spanAt);
        if (spanEnd > spanAt && spanEnd <= end) {
          title = cleanText(html.substring(spanAt + 6, spanEnd));
        }
      }
      if (title.length == 0) title = "第" + (epCount + 1).toString() + "集";
      epParts.push('{"title":' + jsonQuote(title) + ',"url":' + jsonQuote(absolutize(url)) + "}");
      epCount++;
      k = e > pAt ? e : pAt + 6;
    }
    const eps = "[" + epParts.join(",") + "]";

    let name = count < names.length ? names[count] : "";
    if (name.length == 0) name = "线路" + (count + 1).toString();
    if (!firstLine) out += ",";
    firstLine = false;
    out += '{"name":' + jsonQuote(name) + ',"episodes":' + eps + "}";
    if (count == 0) firstEpisodes = eps;
    count++;
  }
  out += "]";
  return new PlayLinesResult(out, firstEpisodes, count);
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

function normalizeDetailUrl(u0: string): string {
  const u = trimWs(u0);
  if (u.length == 0) return "";
  if (u.startsWith("http://") || u.startsWith("https://")) return u;
  if (u.startsWith("//")) return "https:" + u;
  if (u.startsWith("/")) return BASE + u;
  if (u.indexOf("/detail/") >= 0) return BASE + "/" + u;
  return BASE + "/detail/" + u + ".html";
}

function isMediaUrl(u: string): bool {
  const s = u.toLowerCase();
  return s.indexOf(".m3u8") >= 0 || s.indexOf(".mp4") >= 0 ||
    s.indexOf(".flv") >= 0 || s.indexOf("/hls/") >= 0;
}

/// 轻量宿主信封解析：只取 status / body / code / message，不为 HTML body
/// 建 JsonValue 对象树与 i32 缓冲（后者在大详情/播放页上单次 parseJson
/// 就会多吃 4–5 MiB 线性内存，16 MiB 上限下触发分配 trap）。
class HostEnvelope {
  hasStatus: bool = false;
  status: i32 = 0;
  body: string = "";
  code: string = "";
  message: string = "";
  valid: bool = false;
}

function hexVal(c: i32): i32 {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 97 && c <= 102) return c - 87;
  if (c >= 65 && c <= 70) return c - 55;
  return -1;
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
      const h0 = hexVal(s.charCodeAt(i));
      const h1 = hexVal(s.charCodeAt(i + 1));
      const h2 = hexVal(s.charCodeAt(i + 2));
      const h3 = hexVal(s.charCodeAt(i + 3));
      if ((h0 | h1 | h2 | h3) >= 0) {
        parts.push(String.fromCharCode((h0 << 12) | (h1 << 8) | (h2 << 4) | h3));
        i += 4;
      }
    }
    runStart = i;
  }
  return parts.join("");
}

/// 跳过任意 JSON 值（从非空白起始位置），返回下一个字段分隔符位置。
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
// 请求基类：GET 页面，遇到验证页自动解一次并重试。
// step 的状态：0=发原请求；1=等原请求；2=发验证 POST；3=等验证响应
// ---------------------------------------------------------------------------

abstract class PageTask extends Task {
  url: string;
  headersJson: string;
  call: HostCall | null = null;
  state: i32 = 0;
  retried: bool = false;

  constructor(url: string, headersJson: string) {
    super();
    this.url = url;
    this.headersJson = headersJson;
  }

  step(): string | null {
    if (this.state == 0) {
      this.call = httpGet(this.url, this.headersJson);
      this.state = 1;
      return null;
    }
    if (this.state == 1) {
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
      const status = env.status;
      const body = env.body;

      if (isChallenge(body)) {
        if (this.retried) return this.fail("plugin", "challenge persists", this.url);
        const token = extractToken(body);
        if (token.length == 0) return this.fail("plugin", "challenge token missing", this.url);
        const form =
          "value=" + urlencode(siteEncrypt(this.url)) +
          "&token=" + urlencode(siteEncrypt(token));
        this.call = httpRequest("POST", BASE + "/robot.php",
          '{"Content-Type":"application/x-www-form-urlencoded","User-Agent":"' + UA + '","Referer":"' + this.url + '"}',
          form);
        this.state = 2;
        return null;
      }
      if (status < 200 || status >= 400) return this.fail("http", "HTTP " + status.toString(), this.url);
      return this.onBody(body);
    }
    if (this.state == 2) {
      const resp = this.call!.poll();
      if (resp == null) return null;
      this.call = null;
      this.retried = true;
      // 同一步内立即重发原请求，避免"pending 但无宿主任务"。
      this.call = httpGet(this.url, this.headersJson);
      this.state = 1;
      return null;
    }
    return this.fail("plugin", "unexpected page state", this.url);
  }

  abstract onBody(body: string): string | null;

  failHost(v: JsonValue): string | null {
    const codeV = v.get("code");
    const msgV = v.get("message");
    const code = codeV != null && codeV.isString() ? codeV.asString() : "http";
    const msg = msgV != null && msgV.isString() ? msgV.asString() : "request failed";
    return this.fail(code, msg, this.url);
  }
}

// ---------------------------------------------------------------------------
// 入口任务
// ---------------------------------------------------------------------------

function listUrl(page: i32): string {
  const p = page < 1 ? 1 : page;
  if (p == 1) return BASE + "/show/-----------.html";
  return BASE + "/show/--------" + p.toString() + "---.html";
}

class LatestTask extends PageTask {
  constructor(page: i32) {
    super(listUrl(page), REQ_HEADERS);
  }
  onBody(body: string): string | null {
    return parseItems(body);
  }
}

/// 分类入口：/type/dianying.html、/type/zongyi.html；
/// 第 2 页起为 /type/<slug>_<page>.html（含人机验证解锁）。
class CategoryTask extends PageTask {
  cat: string;
  constructor(cat0: string, page: i32) {
    const cat = cat0.trim();
    const p = page < 1 ? 1 : page;
    let slug = "";
    if (cat == "电影") slug = "dianying";
    else if (cat == "综艺") slug = "zongyi";
    const url = slug.length == 0
      ? ""
      : p == 1
        ? BASE + "/type/" + slug + ".html"
        : BASE + "/type/" + slug + "_" + p.toString() + ".html";
    super(url, REQ_HEADERS);
    this.cat = cat;
  }
  step(): string | null {
    if (this.url.length == 0) return this.fail("plugin", "unknown category: " + this.cat);
    return super.step();
  }
  onBody(body: string): string | null {
    return parseItems(body);
  }
}

class SearchTask extends PageTask {
  constructor(kw0: string) {
    const kw = trimWs(kw0);
    const enc = urlencode(kw);
    super(BASE + "/search/" + enc + "-------------.html", REQ_HEADERS);
  }
  onBody(body: string): string | null {
    return parseItems(body);
  }
}

class DetailTask extends PageTask {
  constructor(url: string) {
    super(normalizeDetailUrl(url), REQ_HEADERS);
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

/// 播放状态机：
///  0/1 抓 /play 页（含验证解锁）  2 发 api.php   3 等 api 响应  4 解出直链
class WatchTask extends Task {
  url: string;
  call: HostCall | null = null;
  state: i32 = 0;
  playerRetried: bool = false;
  vidRetried: bool = false;
  decodeRetries: i32 = 0;
  vid: string = "";
  enc: string = "";
  type: string = "";

  constructor(url: string) {
    super();
    this.url = absolutize(url);
  }

  step(): string | null {
    if (this.url.length == 0) return this.fail("plugin", "watch url required");
    if (isMediaUrl(this.url)) {
      return '{"url":' + jsonQuote(this.url) + ',"headers":' + REQ_HEADERS + "}";
    }

    if (this.state == 0) {
      this.call = httpGet(this.url, REQ_HEADERS);
      this.state = 1;
      return null;
    }

    if (this.state == 1) {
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
      const status = env.status;
      const body = env.body;

      if (isChallenge(body)) {
        if (this.playerRetried) return this.fail("plugin", "challenge persists", this.url);
        const token = extractToken(body);
        if (token.length == 0) return this.fail("plugin", "challenge token missing", this.url);
        const form =
          "value=" + urlencode(siteEncrypt(this.url)) +
          "&token=" + urlencode(siteEncrypt(token));
        this.call = httpRequest("POST", BASE + "/robot.php",
          '{"Content-Type":"application/x-www-form-urlencoded","User-Agent":"' + UA + '","Referer":"' + this.url + '"}',
          form);
        this.playerRetried = true;
        this.state = 6;
        return null;
      }
      if (status < 200 || status >= 400) return this.fail("http", "HTTP " + status.toString(), this.url);

      const pj = extractPlayerJson(body);
      if (pj.length == 0) return this.fail("plugin", "player_aaaa not found", this.url);
      const pv = parseJson(pj);
      if (pv == null) return this.fail("plugin", "player_aaaa invalid", this.url);
      const urlV = pv.get("url");
      if (urlV == null || !urlV.isString() || urlV.asString().length == 0) {
        return this.fail("plugin", "player url missing", this.url);
      }
      this.vid = urlV.asString();
      this.call = httpRequest("POST", BASE + "/kkyplayer/api.php",
        '{"Content-Type":"application/x-www-form-urlencoded; charset=UTF-8","X-Requested-With":"XMLHttpRequest","User-Agent":"' + UA + '","Referer":"' + this.url + '"}',
        "vid=" + urlencode(this.vid));
      this.state = 2;
      return null;
    }

    if (this.state == 6) {
      // 等验证 POST 响应；不关心内容，随后立即重抓播放页
      const resp = this.call!.poll();
      if (resp == null) return null;
      this.call = null;
      this.call = httpGet(this.url, REQ_HEADERS);
      this.state = 1;
      return null;
    }

    if (this.state == 2) {
      const resp = this.call!.poll();
      if (resp == null) return null;
      this.call = null;
      const env = parseHostEnvelope(resp);
      if (!env.valid) return this.fail("http", "invalid api response", this.url);
      if (!env.hasStatus) {
        return this.fail(
          env.code.length > 0 ? env.code : "http",
          env.message.length > 0 ? env.message : "request failed",
          this.url,
        );
      }
      const apiBody = env.body;
      const v = parseJson(apiBody);
      if (v == null) return this.fail("plugin", "api body not json", this.url);
      const codeV = v.get("code");
      const apiCode = codeV != null && codeV.isNumber() ? <i32>codeV.asNumber() : -1;
      if (apiCode == 403) {
        // vid 过期：重抓播放页（只允许一次，避免死循环）
        if (this.vidRetried) return this.fail("plugin", "vid expired repeatedly", this.url);
        this.vidRetried = true;
        this.call = httpGet(this.url, REQ_HEADERS);
        this.state = 1;
        return null;
      }
      if (apiCode != 200) {
        const msgV = v.get("message");
        const msg = msgV != null && msgV.isString() ? msgV.asString() : "api failed";
        return this.fail("plugin", "api error: " + msg, this.url);
      }
      const dataV = v.get("data");
      if (dataV == null || !dataV.isObject()) return this.fail("plugin", "api data missing", this.url);
      const encV = dataV.get("url");
      const typeV = dataV.get("type");
      this.enc = encV != null && encV.isString() ? encV.asString() : "";
      this.type = typeV != null && typeV.isString() ? typeV.asString() : "";
      if (this.enc.length == 0) return this.fail("plugin", "api data.url empty", this.url);
      const real = decodeUrl(this.enc, TEST_MD5);
      if (real.length == 0) {
        // 站点同一线路偶发返回坏密文；重取一次（重抓播放页拿新 vid）。
        // 站点同一线路偶发返回坏密文（页面自身也解不出），重取几次。
        if (this.decodeRetries < 5) {
          this.decodeRetries++;
          this.call = httpGet(this.url, REQ_HEADERS);
          this.state = 1;
          return null;
        }
        log(2, "[kankanya] decode failed type=" + this.type + " url=" + this.url);
        return this.fail("plugin", "decode failed", this.url);
      }
      return '{"url":' + jsonQuote(real) + ',"headers":' + REQ_HEADERS + "}";
    }

    return this.fail("plugin", "unexpected watch state", this.url);
  }

  failHost(v: JsonValue): string | null {
    const codeV = v.get("code");
    const msgV = v.get("message");
    const code = codeV != null && codeV.isString() ? codeV.asString() : "http";
    const msg = msgV != null && msgV.isString() ? msgV.asString() : "request failed";
    return this.fail(code, msg, this.url);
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
