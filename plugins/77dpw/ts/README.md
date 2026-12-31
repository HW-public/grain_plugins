# 66大片网（www.77dpw.vip）—— AssemblyScript 版

面向 `https://www.77dpw.vip` 的 ABI v1 插件。站点是 maccms10 + `mxpro` 模板：
列表/分类走 maccms 的 `ajax/data` JSON，搜索/详情/播放是 HTML + `player_aaaa`。

- package：`77dpw.vip`
- 类型：`bangumi`，author `grain-engine`，version `v0.0.1`

## 构建

在 `grain_plugins` 仓库根目录：

```bash
bash pdk-as/build.sh plugins/77dpw/ts/index.ts plugins/77dpw/ts/build/plugin_77dpw_ts.wasm
```

产物：`plugins/77dpw/ts/build/plugin_77dpw_ts.wasm`（约 65 KB）。

## 权限

```json
"permissions":{"net":["https://www.77dpw.vip:443"],"log":true,"crypto":["md5","base64"]}
```

封面图床（ykimg.com / jisuimage.com / iqiyipic.com / hdslb.com 等）由宿主 UI
拉取，不经插件 HTTP，无需列入 `net`。播放直链同理。

## 行为（2026-12-31 实测）

### latest(page)

`GET https://www.77dpw.vip/index.php/ajax/data?mid=1&page=<p>&limit=20`

返回 `{code:1, list:[…]}`，`list[]` 字段很全（`vod_id`/`vod_name`/`vod_pic`/
`vod_remarks`/`detail_link`/`vod_time` …），无 `vod_play_url`（播放直链仍在播放页）。
`limit` 只认 10/20/30；`wd` 等搜索参数被忽略。

返回 `[{"title","url","cover","update"}]`，其中 `url` 是详情页绝对地址
（`detail_link`，缺省 `/voddetail/<vod_id>.html`），`cover=vod_pic`，
`update=vod_remarks`。

### category(cat, page)

同一接口带 `tid`：`…/index.php/ajax/data?mid=1&tid=<tid>&page=<p>&limit=20`

- `电影` → `tid=1`
- `综艺` → `tid=5`（站内导航 `/vodtype/5.html` 即综艺；`tid=2` 动漫、`tid=3` 剧集、`tid=4` 短剧）
- 其它分类 → `plugin` 错误 `unknown category: <cat>`

返回形状与 latest 一致。

### search(kw)

`GET /vodsearch/<urlencode(kw)>-------------.html`（旧式 `?wd=` 路由 404）。

结果卡片是 `module-card-item`（与首页 `module-poster-item` 不同）：
标题 `module-card-item-title strong`、封面 `module-item-pic img[data-original]`、
更新 `module-item-note`、链接 `/voddetail/<id>.html`。
空关键词返回 `plugin` 错误 `search keyword required`。

### detail(url)

`GET /voddetail/<id>.html`（入参可为绝对 URL、`/voddetail/<id>.html` 或裸数字 id）。

- `title`：`<h1>` 文本
- `cover`：`module-info-poster` 块内 `data-original`
- `description`：`module-info-introduction-content` 文本
- 线路：`module-tab-item tab-item` 的 `data-dropdown-value`（如 极速/优酷）与
  下方 `module-play-list-content` 块按出现顺序一一对应；每块里
  `a.module-play-list-link` → `/vodplay/<id>-<sid>-<nid>.html`（`<span>` 是集名）
- `episodes` = 第一条线路的剧集；`playlines` = 全部线路

### watch(url)

`GET /vodplay/<id>-<sid>-<nid>.html` → 页面内 `player_aaaa`（`encrypt:2`）：

1. 取 `player_aaaa` 的 `url`
2. base64 解码 → URL percent decode（`%XX`）得到明文地址
3. 判断是否媒体直链（含 `.m3u8` / `.mp4`）

**线路差异**：多数线路（如 `极速`/`jsm3u8`）解出 `https://vv.jisuzyv.com/play/<id>/index.m3u8`；
`优酷` 线路解出的是 `https://v.youku.com/v_show/id_….html` 网页地址而不是流。
遇到非媒体地址时，按同一 `id`/`nid` 换 `sid=1..8` 的 `/vodplay/<id>-<sid>-<nid>.html`
依次重试（同一个 step 里同步发起下一个候选，与 360zy 的 `VodFetchTask` 同型），
取第一个媒体直链；全部失败报 `plugin` 错误（message 为最后一次原因，detail 为原 URL）。

成功返回：

```json
{"url":"https://vv.jisuzyv.com/play/0dNXpxpa/index.m3u8","headers":{"User-Agent":"…","Referer":"https://www.77dpw.vip/"}}
```

## 实测样例

`latest(1)`（节选）：

```json
[{"title":"紫色大丽花","url":"https://www.77dpw.vip/voddetail/194625.html","cover":"https://m.ykimg.com/050E00006B2887E31FD8411410C22B13","update":"第09集"},
 {"title":"隐瞒之事","url":"https://www.77dpw.vip/voddetail/194086.html","cover":"…","update":"第19集"}]
```

`category("电影", 1)` → `…/ajax/data?mid=1&tid=1&page=1&limit=20`，首条
`{"title":"粽邪4：坤蒂拉娜","url":"…/voddetail/195328.html","update":"正片"}`；
`category("综艺", 1)` → `tid=5`，首条 `{"title":"钱塘老娘舅",…,"update":"第20261229期"}`。

`search("斗破")` → 16 条，首条 `斗破苍穹年番 / voddetail/184959.html / 第219集`。

`detail("https://www.77dpw.vip/voddetail/194625.html")`：

```json
{"title":"紫色大丽花",
 "cover":"https://m.ykimg.com/…",
 "description":"女总裁辛丽花在人生低谷邂逅年下男邱越……",
 "episodes":[{"title":"第01集","url":"https://www.77dpw.vip/vodplay/194625-2-1.html"}, …],
 "playlines":[{"name":"极速","episodes":[9 集 → /vodplay/194625-2-*]},
              {"name":"优酷","episodes":[12 集 → /vodplay/194625-1-*]}]}
```

`watch("https://www.77dpw.vip/vodplay/184959-1-1.html")`：

```json
{"url":"https://vv.jisuzyv.com/play/0dNXpxpa/index.m3u8","headers":{…}}
```

`watch("https://www.77dpw.vip/vodplay/194625-1-1.html")`（优酷线路）→ 首选页解出
`https://v.youku.com/v_show/id_XNjYwMDc2OTU5Ng==.html`（非媒体）→ 自动重试
`194625-2-1.html` → `https://vv.jisuzyv.com/play/eZ6mgmge/index.m3u8`。

## 备注

- 页面 ~100–400 KB；插件用轻量宿主信封解析 + 直接拼字符串，不为整页建
  JsonValue 树（1 MiB ABI 堆限制）。
- 站点模板 `mxpro` 的 `module-item-note`、`data-original` 等 class 在首页与
  搜索页不同（`module-poster-item` vs `module-card-item`），两套已分别解析。
