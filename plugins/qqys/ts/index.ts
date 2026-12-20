// 千千影视（qqys01.com）插件 —— FeiFeiCMS（飞飞CMS）定制主题的 HTML 抓取实现。
//
// 站点没有公开的 JSON API（/api.php/provide 返回 "closed"），列表/搜索/详情
// 全部从 HTML 提取；播放页内联 player_data={...}，其中 url 字段按 encrypt=2
// 做 base64 -> %XX urldecode 的解码，得到真实 m3u8/mp4 直链。
//
// 多线路（playlines）：详情页按"播放源" tab 顺序给出若干线路，线路名以
// "线路" 结尾的（LZ/FF/BF/JS/MY…）都是离线资源站 m3u8 直链；平台名
// （腾讯/优酷/爱奇艺/哔哩哔哩/芒果TV/搜狐/乐视…）是官方外链，无法内置播放。
// 本插件只返回离线直链线路，外链线路在 detail 阶段直接过滤掉。
//
// wasm 内没有正则，所有解析都是 indexOf 线性扫描；坏块直接跳过，不 panic。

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

// 把 ABI 导出（alloc/dealloc/metadata_json/take_result/last_error/
// free_result）与自定义 abort 带进 wasm。
export * from "../../../pdk-as/src/index";

setMeta(
  '{"name":"千千影视","version":"v0.1.1","type":"bangumi","package":"qqys01.com","author":"grain-engine","lang":"zh-cn","webSite":"https://www.qqys01.com","icon":"https://s3.liumingye.cn/files/2026/10/3991998817.webp","nsfw":false,' +
    '"abiVersion":1,' +
    '"capabilities":["http","log","xpath","crypto"],' +
    '"permissions":{"net":["https://www.qqys01.com:443"],' +
    '"log":true,"crypto":["md5","base64"]}}',
);

const BASE: string = "https://www.qqys01.com";
const UA: string =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const REQ_HEADERS: string =
  '{"User-Agent":"' + UA + '","Referer":"' + BASE + '/"}';

// ---------------------------------------------------------------------------
// 通用字符串 / HTML 工具（与 vdm8 同源，避免跨插件耦合）
// ---------------------------------------------------------------------------

function hexDigit(c: i32): i32 {
  if (c >= 48 && c <= 57) return c - 48; // 0-9
  if (c >= 97 && c <= 102) return c - 87; // a-f
  if (c >= 65 && c <= 70) return c - 55; // A-F
  return -1;
}

function codePointToString(cp: i32): string {
  if (cp <= 0xffff) return String.fromCharCode(cp);
  const v = cp - 0x10000;
  const hi = 0xd800 + (v >> 10);
  const lo = 0xdc00 + (v & 0x3ff);
  return String.fromCharCode(hi) + String.fromCharCode(lo);
}

/// HTML 实体解码：常见命名实体 + 十进制/十六进制数字实体。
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
    else if (ent.length > 1 && ent.charCodeAt(0) == 35) { // #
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

/// 显式修剪首尾空白（含 \t\r\n 与全角空格 U+3000、不换行空格 U+00A0）。
/// 不依赖 String.trim()（在部分字符集上行为不确定）。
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
  const u = u0.trim();
  if (u.length == 0) return "";
  if (u.startsWith("http://") || u.startsWith("https://")) return u;
  if (u.startsWith("//")) return "https:" + u;
  if (u.startsWith("/")) return BASE + u;
  return BASE + "/" + u;
}

// ---------------------------------------------------------------------------
// Base64 解码 + URL 解码（PDK 只提供编码，这里自实现）
// ---------------------------------------------------------------------------

function b64Value(c: i32): i32 {
  if (c >= 65 && c <= 90) return c - 65; // A-Z
  if (c >= 97 && c <= 122) return c - 97 + 26; // a-z
  if (c >= 48 && c <= 57) return c - 48 + 52; // 0-9
  if (c == 43) return 62; // +
  if (c == 47) return 63; // /
  return -1; // 含 '=' 与空白，均视为无效，解码时跳过
}

/// 标准 Base64 解码 -> UTF-8 字符串。非法字符跳过；末尾不足一并忽略。
function base64Decode(s: string): string {
  const bytes: u8[] = [];
  let acc: i32 = 0;
  let bits: i32 = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c == 61) continue; // '='
    const v = b64Value(c);
    if (v < 0) {
      // 跳过空白；其他非法字符也跳过（容错）
      continue;
    }
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push(<u8>((acc >> bits) & 0xff));
    }
  }
  if (bytes.length == 0) return "";
  const buf = new Uint8Array(bytes.length);
  for (let k = 0; k < bytes.length; k++) buf[k] = bytes[k];
  return String.UTF8.decodeUnsafe(changetype<usize>(buf.buffer), bytes.length, false);
}

/// %XX 解码（UTF-8 字节级）；'+' 视为空格（query 语义）。非 %xx 原样保留。
function urlDecode(s: string): string {
  if (s.indexOf("%") < 0 && s.indexOf("+") < 0) return s;
  const bytes: u8[] = [];
  let i = 0;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c == 37 && i + 2 < s.length) { // '%'
      const h = hexDigit(s.charCodeAt(i + 1));
      const l = hexDigit(s.charCodeAt(i + 2));
      if (h >= 0 && l >= 0) {
        bytes.push(<u8>((h << 4) | l));
        i += 3;
        continue;
      }
    } else if (c == 43) { // '+'
      bytes.push(32);
      i++;
      continue;
    } else if (c < 0x80) {
      bytes.push(<u8>c);
      i++;
      continue;
    }
    // 非 ASCII 或非法 %xx：按 UTF-8 重新编码该字符（保持健壮性）
    const enc = String.UTF8.encode(s.substring(i, i + 1), false);
    const arr = Uint8Array.wrap(enc);
    for (let k = 0; k < arr.length; k++) bytes.push(arr[k]);
    i++;
  }
  if (bytes.length == 0) return "";
  const buf = new Uint8Array(bytes.length);
  for (let k = 0; k < bytes.length; k++) buf[k] = bytes[k];
  return String.UTF8.decodeUnsafe(changetype<usize>(buf.buffer), bytes.length, false);
}

// ---------------------------------------------------------------------------
// player_data 解析
// ---------------------------------------------------------------------------

/// 截取 `player_data=` 之后的 JSON 对象（花括号配平，感知字符串/转义）。
function extractPlayerJson(html: string): string {
  const key = "player_data=";
  const i = html.indexOf(key);
  if (i < 0) return "";
  let p = i + key.length;
  while (p < html.length) {
    const c = html.charCodeAt(p);
    if (c == 32 || c == 9 || c == 10 || c == 13) p++;
    else break;
  }
  if (p >= html.length || html.charCodeAt(p) != 123) return ""; // {
  const start = p;
  let depth = 0;
  let inStr = false;
  let esc = false;
  while (p < html.length) {
    const c = html.charCodeAt(p);
    if (inStr) {
      if (esc) esc = false;
      else if (c == 92) esc = true;
      else if (c == 34) inStr = false;
    } else {
      if (c == 34) inStr = true;
      else if (c == 123) depth++;
      else if (c == 125) {
        depth--;
        if (depth == 0) return html.substring(start, p + 1);
      }
    }
    p++;
  }
  return "";
}

/// 从播放页 body 取真实直链：解析 player_data，按 encrypt=2 解码 url。
function extractDirectUrl(body: string): string {
  const raw = extractPlayerJson(body);
  if (raw.length == 0) return "";
  const v = parseJson(raw);
  if (v == null) return "";
  const urlV = v.get("url");
  if (urlV == null || !urlV.isString()) return "";
  const url = urlV.asString().trim();
  const encV = v.get("encrypt");
  const enc = encV != null && encV.isNumber() ? <i32>encV.asNumber() : 0;
  if (enc == 2) {
    // QQYS encrypt=2：base64 -> %XX urldecode
    const b64 = base64Decode(url);
    return urlDecode(b64);
  }
  return url;
}

function isMediaUrl(u: string): bool {
  const lower = u.toLowerCase();
  return lower.indexOf(".m3u8") >= 0 || lower.indexOf(".mp4") >= 0;
}

// ---------------------------------------------------------------------------
// 列表 / 搜索解析
// ---------------------------------------------------------------------------

/// 列表/首页「最近更新」区块：按块起点 `class="module-poster-item module-item"`
/// 分块（不能只匹配 module-poster-item：它是 -info/-title 的前缀，会把一条
/// 拆成三段）。每块：/voddetail<id>.html、data-original 封面、
/// module-item-note 状态、title 属性。
function parsePosterItems(html: string): string {
  const marker = 'class="module-poster-item module-item"';
  let out = "[";
  let first = true;
  let pos = html.indexOf(marker);
  while (pos >= 0) {
    // 块起点回退到所在 <a 起始，块终点是下一个 marker 或文档末。
    let aStart = html.lastIndexOf("<a", pos);
    if (aStart < 0) aStart = pos;
    let next = html.indexOf(marker, pos + marker.length);
    const blockEnd = next < 0 ? html.length : next;
    const block = html.substring(aStart, blockEnd);
    pos = next;

    const href = firstHrefContaining(block, "/voddetail");
    if (href.length == 0) continue;
    const url = absolutize(href);
    if (url.length == 0) continue;

    let title = decodeEntities(attrValueFrom(block, 0, "title")).trim();
    if (title.length == 0) title = titleFromClass(block, "module-poster-item-title");
    if (title.length == 0) continue;

    const cover = firstCover(block);
    let update = "";
    const noteIdx = block.indexOf('class="module-item-note"');
    if (noteIdx >= 0) {
      const gt = block.indexOf(">", noteIdx);
      const end = block.indexOf("</div>", gt);
      if (gt >= 0 && end >= 0) update = cleanText(block.substring(gt + 1, end));
    }
    if (!first) out += ",";
    first = false;
    out +=
      '{"title":' + jsonQuote(title) +
      ',"url":' + jsonQuote(url) +
      ',"cover":' + jsonQuote(cover) +
      ',"update":' + jsonQuote(update) + "}";
  }
  return out + "]";
}

/// 搜索页：按块起点 `class="module-card-item module-item"` 分块
/// （注意不能只匹配 module-card-item：它是 -class/-poster/-title/-info 的
/// 前缀）。标题在 module-card-item-title 的锚点里。
function parseSearchItems(html: string): string {
  const marker = 'class="module-card-item module-item"';
  let out = "[";
  let first = true;
  let pos = html.indexOf(marker);
  while (pos >= 0) {
    const divStart = html.lastIndexOf("<div", pos);
    const startPos = divStart >= 0 ? divStart : pos;
    let next = html.indexOf(marker, startPos + marker.length);
    const blockEnd = next < 0 ? html.length : next;
    const block = html.substring(startPos, blockEnd);
    pos = next;

    const href = firstHrefContaining(block, "/voddetail");
    if (href.length == 0) continue;
    const url = absolutize(href);
    if (url.length == 0) continue;

    let title = titleFromClass(block, "module-card-item-title");
    if (title.length == 0) title = firstHrefText(block, "/voddetail");
    if (title.length == 0) title = decodeEntities(attrValueFrom(block, 0, "alt")).trim();
    if (title.length == 0) continue;

    const cover = firstCover(block);
    let update = "";
    const noteIdx = block.indexOf('class="module-item-note"');
    if (noteIdx >= 0) {
      const gt = block.indexOf(">", noteIdx);
      const end = block.indexOf("</div>", gt);
      if (gt >= 0 && end >= 0) update = cleanText(block.substring(gt + 1, end));
    }
    if (!first) out += ",";
    first = false;
    out +=
      '{"title":' + jsonQuote(title) +
      ',"url":' + jsonQuote(url) +
      ',"cover":' + jsonQuote(cover) +
      ',"update":' + jsonQuote(update) + "}";
  }
  return out + "]";
}

/// 块内第一个 href 值中含 substr 的链接。
function firstHrefContaining(block: string, substr: string): string {
  let pos = 0;
  while (pos < block.length) {
    const h = block.indexOf('href="', pos);
    if (h < 0) return "";
    const start = h + 6;
    const end = block.indexOf('"', start);
    if (end < 0) return "";
    const v = block.substring(start, end);
    if (v.indexOf(substr) >= 0) return v;
    pos = end + 1;
  }
  return "";
}

/// 块内 class="<cls>" 元素内的纯文本。<cls> 可能后跟其他 class。
function titleFromClass(block: string, cls: string): string {
  let i = block.indexOf('class="' + cls);
  if (i < 0) return "";
  // 定位该元素的结束标签文本（取到下一个 "</div>" 或 "</a>"）
  const open = block.indexOf(">", i);
  if (open < 0) return "";
  let end = block.indexOf("</div>", open);
  const aEnd = block.indexOf("</a>", open);
  if (end < 0 || (aEnd >= 0 && aEnd < end)) end = aEnd;
  if (end < 0) end = block.length;
  return cleanText(block.substring(open + 1, end));
}

/// 块内首个指向 substr 的锚点文本。
function firstHrefText(block: string, substr: string): string {
  let pos = 0;
  while (pos < block.length) {
    const h = block.indexOf('href="', pos);
    if (h < 0) return "";
    const start = h + 6;
    const end = block.indexOf('"', start);
    if (end < 0) return "";
    const v = block.substring(start, end);
    const gt = block.indexOf(">", end);
    if (v.indexOf(substr) >= 0 && gt >= 0) {
      const close = block.indexOf("</a>", gt + 1);
      if (close >= 0) {
        const t = cleanText(block.substring(gt + 1, close));
        if (t.length > 0) return t;
      }
    }
    pos = end + 1;
  }
  return "";
}

/// 块内第一个封面：data-original="..."。
function firstCover(block: string): string {
  const key = 'data-original="';
  const i = block.indexOf(key);
  if (i < 0) return "";
  const start = i + key.length;
  const end = block.indexOf('"', start);
  if (end < 0) return "";
  const raw = block.substring(start, end);
  if (raw.startsWith("//")) return "https:" + raw;
  if (raw.startsWith("/")) return BASE + raw;
  return raw;
}

// ---------------------------------------------------------------------------
// 详情解析
// ---------------------------------------------------------------------------

function parseDetailTitle(html: string): string {
  const h = html.indexOf("<h1");
  if (h < 0) return "";
  const open = html.indexOf(">", h);
  const close = html.indexOf("</h1>", open);
  if (open < 0 || close < 0) return "";
  let t = cleanText(html.substring(open + 1, close));
  if (t.length == 0) {
    const seg = html.substring(h, open);
    t = decodeEntities(attrValueFrom(seg, 0, "title")).trim();
  }
  return t;
}

function parseDescription(html: string): string {
  // 优先 meta name="description"
  const n = html.indexOf('name="description"');
  if (n >= 0) {
    let tagStart = html.lastIndexOf("<meta", n);
    if (tagStart < 0) tagStart = n;
    const tagEnd = html.indexOf(">", n);
    if (tagEnd >= 0) {
      const tag = html.substring(tagStart, tagEnd);
      const c = tag.indexOf('content="');
      if (c >= 0) {
        const start = c + 9;
        const end = tag.indexOf('"', start);
        if (end >= 0) {
          const v = decodeEntities(tag.substring(start, end)).trim();
          if (v.length > 0) return v;
        }
      }
    }
  }
  // 回退：module-info-introduction-content
  const intro = html.indexOf("module-info-introduction-content");
  if (intro >= 0) {
    const open = html.indexOf(">", intro);
    const end = html.indexOf("</div>", open);
    if (open >= 0 && end >= 0) return cleanText(html.substring(open + 1, end));
  }
  return "";
}

/// 外链平台名（这些线路指向官方站点，无法内置播放，detail 阶段过滤）。
/// 判据：线路名去掉空白后若包含下列任一子串，则视为外链。实测 5/5 稳定。
const EXTERNAL_LINE_KEYS: string[] = [
  "腾讯", "优酷", "爱奇艺", "哔哩哔哩", "芒果", "搜狐", "乐视", "pptv",
  "PPTV", "土豆", "AcFun", "acfun",
];

function isExternalLineName(name: string): bool {
  for (let i = 0; i < EXTERNAL_LINE_KEYS.length; i++) {
    if (name.indexOf(EXTERNAL_LINE_KEYS[i]) >= 0) return true;
  }
  return false;
}

/// 解析详情页的播放源 tab 名（按出现顺序）与各面板的剧集。
/// 飞飞CMS 主题里 tab 顺序 == panel 顺序 == 线路顺序（实测）。
/// 返回 `[{"name":<线路名>,"episodes":[{"title","url"}]}]`，已剔除外链线路。
function parsePlayLines(html: string): JsonValue[] {
  // 1) 线路名（按顺序）
  const names: string[] = [];
  const tabMarker = '<div class="module-tab-item tab-item"';
  let tpos = html.indexOf(tabMarker);
  while (tpos >= 0) {
    const segEnd = html.indexOf("</div>", tpos);
    const seg = html.substring(tpos, segEnd < 0 ? html.length : segEnd);
    // 线路名在 <span>...</span>
    let nm = "";
    const sp = seg.indexOf("<span>");
    if (sp >= 0) {
      const spEnd = seg.indexOf("</span>", sp);
      if (spEnd >= 0) nm = cleanText(seg.substring(sp + 6, spEnd)); // "<span>" 6 chars
    }
    names.push(nm);
    tpos = html.indexOf(tabMarker, segEnd < 0 ? html.length : segEnd);
  }

  // 2) 面板（按顺序），每面板的剧集
  const panelMarker = '<div class="module-list sort-list tab-list his-tab-list"';
  const panels: string[] = [];
  let ppos = html.indexOf(panelMarker);
  while (ppos >= 0) {
    const next = html.indexOf(panelMarker, ppos + panelMarker.length);
    panels.push(html.substring(ppos, next < 0 ? html.length : next));
    ppos = next;
  }

  const out: JsonValue[] = [];
  for (let i = 0; i < panels.length; i++) {
    const name = i < names.length ? names[i] : "线路" + (i + 1).toString();
    if (isExternalLineName(name)) continue; // 外链线路跳过
    const eps = parsePanelEpisodes(panels[i]);
    if (eps.length == 0) continue;
    out.push(
      JsonValue.ofObject(["name", "episodes"], [
        JsonValue.ofString(name.length > 0 ? name : "线路" + (i + 1).toString()),
        JsonValue.ofArray(eps),
      ]),
    );
  }
  return out;
}

/// 单个面板内的剧集锚点：href="/vodplay/<id>-<sid>-<nid>.html"，
/// 集名在 <span> 内；缺失时回退锚点 title 属性或"第N集"。
function parsePanelEpisodes(panel: string): JsonValue[] {
  const out: JsonValue[] = [];
  const seen: string[] = [];
  let pos = 0;
  while (pos < panel.length) {
    const h = panel.indexOf('href="', pos);
    if (h < 0) break;
    const vStart = h + 6;
    const vEnd = panel.indexOf('"', vStart);
    if (vEnd < 0) break;
    pos = vEnd + 1;
    const href = panel.substring(vStart, vEnd);
    if (href.indexOf("/vodplay/") < 0) continue;

    const abs = absolutize(href);
    if (abs.length == 0) continue;
    let dup = false;
    for (let k = 0; k < seen.length; k++) if (seen[k] == abs) { dup = true; break; }
    if (dup) continue;

    // 锚点文本
    const gt = panel.indexOf(">", vEnd);
    let title = "";
    if (gt >= 0) {
      const close = panel.indexOf("</a>", gt + 1);
      if (close >= 0) {
        const inner = panel.substring(gt + 1, close);
        // 集名优先取 <span>，否则整段文本
        const sp = inner.indexOf("<span");
        if (sp >= 0) {
          const sg = inner.indexOf(">", sp);
          const se = inner.indexOf("</span>", sg);
          if (sg >= 0 && se >= 0) title = cleanText(inner.substring(sg + 1, se));
        }
        if (title.length == 0) title = cleanText(inner);
      }
      if (title.length == 0) {
        const tagStart = panel.lastIndexOf("<a", vEnd);
        if (tagStart >= 0 && gt > tagStart) {
          title = decodeEntities(attrValueFrom(panel.substring(tagStart, gt), 0, "title")).trim();
        }
      }
    }
    if (title.length == 0) title = "第" + (out.length + 1).toString() + "集";

    seen.push(abs);
    out.push(
      JsonValue.ofObject(["title", "url"], [
        JsonValue.ofString(title),
        JsonValue.ofString(abs),
      ]),
    );
  }
  return out;
}

// ---------------------------------------------------------------------------
// 任务：每次 step 最多推进一个宿主调用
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
    if (body.length == 0) log(2, "[qqys] empty response body: " + this.url);
    return this.parse(body);
  }
}

function latestUrl(page: i32): string {
  const p = page < 1 ? 1 : page;
  // 第 1 页用全空过滤段；第 N 页在排序位填 N。
  if (p == 1) return BASE + "/vodshow/1-----------.html";
  return BASE + "/vodshow/1--------" + p.toString() + "---.html";
}

class LatestTask extends PageTask {
  constructor(page: i32) {
    super(latestUrl(page));
  }
  parse(body: string): string | null {
    return parsePosterItems(body);
  }
}

class SearchTask extends PageTask {
  kw: string;
  constructor(kw0: string) {
    const kw = kw0.trim();
    super(kw.length == 0 ? latestUrl(1) : BASE + "/vodsearch.html?wd=" + urlencode(kw));
    this.kw = kw;
  }
  parse(body: string): string | null {
    return this.kw.length == 0 ? parsePosterItems(body) : parseSearchItems(body);
  }
}

class DetailTask extends PageTask {
  constructor(url: string) {
    super(normalizeDetailUrl(url));
  }
  parse(body: string): string | null {
    const title = parseDetailTitle(body);
    const cover = firstCover(body);
    const description = parseDescription(body);
    const playlines = parsePlayLines(body);

    // 首条线路的剧集作为 `episodes`（向后兼容）；无任何直链线路则报错。
    let episodes: JsonValue[] = [];
    if (playlines.length > 0) {
      const firstLine = playlines[0];
      const epsV = firstLine.get("episodes");
      if (epsV != null && epsV.isArray()) {
        episodes = epsV.items;
      }
    }
    if (title.length == 0 && cover.length == 0 && playlines.length == 0) {
      log(2, "[qqys] detail parse failed: " + this.url);
      return this.fail("plugin", "detail page parse failed", this.url);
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

/// 详情入参：绝对 URL 或 /voddetail<id>.html；裸数字 id 容错。
function normalizeDetailUrl(u0: string): string {
  const u = u0.trim();
  if (u.length == 0) return "";
  if (u.startsWith("http://") || u.startsWith("https://")) return u;
  if (u.startsWith("//")) return "https:" + u;
  if (u.startsWith("/")) return BASE + u;
  if (u.indexOf(".") >= 0) return BASE + "/" + u;
  // 纯数字视为 vod id
  let allDigits = true;
  for (let i = 0; i < u.length; i++) {
    const c = u.charCodeAt(i);
    if (c < 48 || c > 57) { allDigits = false; break; }
  }
  if (allDigits) return BASE + "/voddetail" + u + ".html";
  return BASE + "/" + u;
}

/// 播放：抓 /vodplay 页，解 player_data.url；非媒体直链则报错。
class WatchTask extends Task {
  url: string;
  call: HostCall | null = null;

  constructor(url: string) {
    super();
    this.url = absolutize(url);
  }

  step(): string | null {
    if (this.url.length == 0) return this.fail("plugin", "watch url required");
    if (this.call == null) {
      // 入参应已是 /vodplay 播放页地址；若直接给了 m3u8/mp4 也原样透传。
      if (isMediaUrl(this.url)) {
        return '{"url":' + jsonQuote(this.url) + ',"headers":' + REQ_HEADERS + "}";
      }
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

    const direct = extractDirectUrl(body);
    if (direct.length == 0 || !isMediaUrl(direct)) {
      log(2, "[qqys] no direct media url for " + this.url + " -> " + direct);
      return this.fail("plugin", "no playable source (external line?)", this.url);
    }
    return '{"url":' + jsonQuote(direct) + ',"headers":' + REQ_HEADERS + "}";
  }
}

// ---------------------------------------------------------------------------
// ABI 导出
// ---------------------------------------------------------------------------

export function latest(page: i32): i32 {
  return spawn(new LatestTask(page));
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
