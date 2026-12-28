# 千千影视（qqys01.com）—— AssemblyScript 版

面向 `https://www.qqys01.com` 的 ABI v1 插件。站点是 **FeiFeiCMS（飞飞CMS）**
定制主题（v0.2.0 起为 `AiVideo` 模板，旧版为 `mxtheme`），没有公开 JSON API
（`/api.php/provide/vod` 返回 `closed`），四个调用全部从 HTML 抓取。

- package：`qqys01.com`
- 类型：`bangumi`，author `grain-engine`，version `v0.2.0`
- 编码：UTF-8（HTTP 头与 `<meta charset>` 均为 UTF-8）
- 请求需桌面 UA + `Referer: https://www.qqys01.com/`

## 构建

在 `grain_plugins` 仓库根目录：

```bash
bash pdk-as/build.sh plugins/qqys/ts/index.ts plugins/qqys/ts/build/plugin_qqys_ts.wasm
```

产物：`plugins/qqys/ts/build/plugin_qqys_ts.wasm`（约 64 KB）。

## 站点结构

### 列表（最新）

`/vodshow/1--------<page>---.html`（第 1 页为 `/vodshow/1-----------.html`）。
每部作品是一个 `<a href="/voddetail/<id>.html">` 卡片（内含 `.content-card`）：

```html
<a href="/voddetail/54151.html">
  <div class="content-card">
    <div class="card-img"><img src="封面" /></div>
    ...
    <div class="tag text-overflow">已完结</div>
    <div class="title">标题</div>
  </div>
</a>
```

插件以 `/voddetail/` 锚点为块边界、按 URL 去重解析，封面取 `<img src>`，
状态取 `.tag.text-overflow`。

### 搜索

`/vodsearch/{urlencode(keyword)}-------------.html`（v0.2.0 起；旧
`/vodsearch.html?wd=` 已 404）。结果卡片与列表页相同，复用同一卡片解析。

### 详情

`/voddetail/<id>.html`：

- 标题：`<h1>`；封面：`og:image` 或页面第一个 `<img src>`（兼容 `data-original`）；
- 简介：`<meta name="description">`（回退 `module-info-introduction-content`）；
- 播放源：tab 为 `<a href="#playlistN" data-toggle="tab">线路名</a>`，面板为
  `<div id="playlistN" class="tab-pane ...">`。tab 顺序与面板 DOM 顺序可能不同
  （实测 1、3、4、2），插件按 `playlistN` 编号精确配对；
- 每个面板内的剧集是 `href="/vodplay/<id>-<sid>-<nid>.html"` 锚点。

### 播放

`/vodplay/<id>-<sid>-<nid>.html` 内联 `player_aaaa={...}`（旧模板为 `player_data=`）：

```json
{"flag":"play","encrypt":0,"url":"https:\/\/...\/index.m3u8","from":"xg",...}
```

`encrypt=2` 时 `url` 的编码链是 **base64 → %XX URL 解码**；`encrypt=0` 时 `url`
本身即 m3u8/mp4 直链。PDK 只提供 base64 编码，解码在插件内自实现。

## 多线路（playlines）——重要

详情页的线路分两类：

| 线路名示例 | from | 是否可播 |
| --- | --- | --- |
| LZ线路 / FF线路 / BF线路 / JS线路 / MY线路 | `lzm3u8`/`ffm3u8`/`bfzym3u8`/`jsm3u8`/`mym3u8` | ✅ 离线 m3u8 直链 |
| 腾讯 / 优酷 / 爱奇艺 / 哔哩哔哩 / 芒果TV / 搜狐 / 乐视… | `qq`/`youku`/`qiyi`/`bilibili`/`mgtv` | ❌ 官方外链（需会员，无法内置播放） |

`detail` 返回的 `playlines` **只保留离线直链线路**，平台外链线路在解析阶段
直接过滤（按线路名白/黑名单：含「腾讯/优酷/爱奇艺/哔哩哔哩/芒果/搜狐/乐视/
土豆/PPTV/AcFun」者视为外链）。实测 5 部片、每部多线路，该规律零例外。

`episodes` 字段（向后兼容）取第一条直链线路的剧集。

## 调用契约

| 调用 | 行为 |
| --- | --- |
| `latest(page)` | `/vodshow/1--------<page>---.html`（page<1 归一 1），返回 `[{"title","url","cover","update"}]` |
| `search(kw)` | 空白关键词退化为 `latest(1)`；否则 `/vodsearch/<kw>-------------.html`，返回同形状数组 |
| `detail(url)` | 入参绝对 URL 或 `/voddetail/<id>.html` 或裸数字 id；返回 `{"title","cover","description","episodes","playlines"}`，`playlines=[{"name","episodes":[{"title","url"}]}]`，已剔除外链线路 |
| `watch(url)` | 入参为 `/vodplay/...` 播放页；抓页面解 `player_aaaa.url`（兼容 `player_data`），返回 `{"url":<直链>,"headers":{...}}`；解码结果非 m3u8/mp4（外链线路）时报 `plugin` 错误 |

## 错误与容错

- 宿主返回非 2xx/3xx 时进入 `http` 错误态；错误信封 `code`/`message` 原样透传。
- 列表/搜索条目缺链接或标题时跳过该块；缺封面/状态留空串。
- 标题、封面、直链线路全为空才报 `plugin: detail page parse failed`。
- `player_data` 的 base64 解码对非法字符容错跳过；解出的地址非媒体直链
  （外链线路）时 `watch` 报 `plugin: no playable source (external line?)`。
- 所有解析均为下标扫描，不抛异常、不 panic（唯一例外是宿主内存/句柄错误，
  由 PDK 统一返回 `abi` 错误信封）。

## 已知限制

- 站点源数据的集名偶有重复标注（如「第1集…第11集」后又「第06集…第18集」），
  集名按站点原样返回；URL 的 nid 序号连续，播放不受影响。
- 部分离线 CDN 域名（如 `vip.ffzy-play10.com`）在个别网络/地域拒绝握手，
  属网络侧问题；插件返回全部直链线路，播放器可自行切换。
- 无重试与主动缓存；`detail`/`watch` 各一次 HTTP。
- 无域名故障转移，`BASE` 固定 `https://www.qqys01.com`。
