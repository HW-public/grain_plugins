# 极速追剧（jisuzhuiju.com）—— AssemblyScript 版

面向 `https://jisuzhuiju.com` 的 ABI v1 插件。站点是自研 Thymeleaf 服务端渲染站：
列表/搜索/详情是 HTML（详情页带 JSON-LD），**播放直链走 JSON 接口** `/api/play-url`。

- package：`jisuzhuiju.com`
- 类型：`bangumi`，author `grain-engine`，version `v0.0.1`

## 构建

在 `grain_plugins` 仓库根目录：

```bash
bash pdk-as/build.sh plugins/jisuzhuiju/ts/index.ts plugins/jisuzhuiju/ts/build/plugin_jisuzhuiju_ts.wasm
```

产物：`plugins/jisuzhuiju/ts/build/plugin_jisuzhuiju_ts.wasm`（约 56 KB）。

## 权限

```json
"permissions":{"net":["https://jisuzhuiju.com:443"],"log":true,"crypto":["md5","base64"]}
```

封面图床（qpic / ykimg / jisuimage / hitv 等）由宿主 UI 拉取；播放 m3u8 由
宿主播放器拉取，均不经插件 HTTP，无需列入 `net`。

## 行为（2026-12-31 实测）

### latest(page)

`GET https://jisuzhuiju.com/`（首页固定 60 条，**无分页**：`/?page=2` 等 404；
page 参数被忽略，始终返回第 1 页）。

卡片：`a[href="/detail/<id>.html"] .vod-card`
（`.vod-title` 标题、`img[src]` 封面、`.vod-subtitle` 副标题）。
首页没有更新状态角标，`update` 为空串。

返回 `[{"title","url","cover","update"}]`，`url` 是 `/detail/<id>.html` 绝对地址。

### category(cat, page)

`GET /filter?channel=<channel>&page=<p>`（`/type/<slug>.html` 不支持分页，
且没有页码参数；`/filter` 每页 12 条，`page` 从 1 起）：

- `电影` → `channel=2`
- `综艺` → `channel=4`
- `电视剧` → `channel=1`（`/type/dianshiju.html` 页内导航的 channel=1）
- `动漫` → `channel=3`
- 其它分类 → `plugin` 错误 `unknown category: <cat>`

卡片与首页同构，filter 页带 `.vod-badge-episodes`（“全1集” 等）→ `update`。
备注：`/filter?channel=2&page=1` 标题带 `page`；`channel` 缺省回全部频道。

### search(kw)

`GET /search?keyword=<urlencode(kw)>`（返回 HTML，非 JSON）。

结果卡片 `<div class="search-item">`：`a.search-item-poster img[src]` 封面、
`.search-item-title` 标题、`.search-item-type` 类型（填入 `update`）。
空关键词返回 `plugin` 错误 `search keyword required`。

### detail(url)

`GET /detail/<id>.html`（入参可为绝对 URL、`/detail/<id>.html` 或裸数字 id）。

- `title` / `cover` / `description`：优先取页内 **JSON-LD**
  （`<script type="application/ld+json">` 的 `@graph` 里 `@type` 为
  `TVSeries`/`Movie` 的节点：`name` / `image` / `description`）
- 兜底：`h1.detail-title` 与 `.detail-poster-wrapper img[src]`
- **线路**：`button.source-tab`（中文线路名，`data-target="source-N"`）与
  `<div class="source-panel" id="source-N">` 的 `a.episode-btn`
  （`href="/vodplay/<id>-<from>-<n>.html"`）按 id 配对
  - 中文名（页面上）与英文 key（`from`，在 href 里）**不同**：
    `腾讯官方线路`→`qq`、`自建线路`→`covip`、`普通线路二`→`bfzym3u8`、
    `普通线路一`→`jsm3u8`；电影类另有 `哔哩哔哩线路`→`bilibili`、
    `爱奇艺线路`→`qiyi`、`优酷官方线路`→`youku`
- `episodes` = 第一条线路的剧集；`playlines` = 全部线路
- 剧集 `url` = `/vodplay/<id>-<from>-<n>.html` 绝对地址（watch 从 URL 解析参数）

示例（`/detail/702.html`）：4 条线路
`腾讯官方线路(18集)` / `自建线路(19集)` / `普通线路二(18集)` / `普通线路一(18集)`。

### watch(url)

解析 `/vodplay/<id>-<from>-<n>.html` 的三段 → 调用：

`GET https://jisuzhuiju.com/api/play-url?vodId=<id>&playFrom=<from>&index=<n>`

（`index` 从 1 起，与 URL 末段一致；`playFrom` 必须是英文 key，传中文返回 500 或
解析失败。）响应形如：

```json
{"mode":"native","code":200,"url":"https://vv.jisuzyv.com/play/en5OpXDd/index.m3u8"}
```

失败：`{"msg":"未找到该集播放地址","code":500}` → 插件报 `plugin` 错误
`api error: 未找到该集播放地址`。

**频控**：部分线路（`bfzym3u8`/`covip` 等）会偶发 HTTP 429（nginx 限流）→ 插件
重试一次同一请求；仍 429 报 `http` 错误 `HTTP 429 rate limited`。

成功返回：

```json
{"url":"https://vv.jisuzyv.com/play/en5OpXDd/index.m3u8","headers":{"User-Agent":"…","Referer":"https://jisuzhuiju.com/"}}
```

说明：`qq`/`covip`/`bilibili` 线路返回的 m3u8 带 `auth_key`（有时效）；实测
不带 Referer 拉取同样 200，但按约定仍带 `Referer: https://jisuzhuiju.com/`。
`jsm3u8` 线路的 `vv.jisuzyv.com` 直链稳定 200。

## 实测样例

`latest(1)`（节选）：

```json
[{"title":"灵境行者","url":"https://jisuzhuiju.com/detail/702.html","cover":"https://vcover-vt-pic.puui.qpic.cn/vcover_vt_pic/0/…/0","update":""},
 {"title":"诛仙最终季","url":"https://jisuzhuiju.com/detail/565.html","cover":"…","update":""}]
```

`category("电影", 1)` → `GET /filter?channel=2&page=1`，首条
`{"title":"功夫女足","url":"https://jisuzhuiju.com/detail/2810.html","update":"全1集"}`；
`category("综艺", 1)` → `channel=4`，首条 `{"title":"现在就出发第四季",…}`。

`search("斗破")` → `GET /search?keyword=%E6%96%97%E7%A0%B4`，首条
`{"title":"斗破苍穹年番","url":"…/detail/1159.html","cover":"…","update":"动漫"}`。

`detail("https://jisuzhuiju.com/detail/702.html")`：

```json
{"title":"灵境行者",
 "cover":"https://vcover-vt-pic.puui.qpic.cn/…/0",
 "description":"《灵境行者》是2023年起点头部同名小说改编动画……",
 "episodes":[{"title":"第1集","url":"https://jisuzhuiju.com/vodplay/702-qq-1.html"}, …],
 "playlines":[{"name":"腾讯官方线路","episodes":[18 集 → /vodplay/702-qq-*]},
              {"name":"自建线路","episodes":[19 集 → /vodplay/702-covip-*]},
              {"name":"普通线路二","episodes":[18 集 → /vodplay/702-bfzym3u8-*]},
              {"name":"普通线路一","episodes":[18 集 → /vodplay/702-jsm3u8-*]}]}
```

`watch("https://jisuzhuiju.com/vodplay/702-jsm3u8-1.html")`：

```json
{"url":"https://vv.jisuzyv.com/play/en5OpXDd/index.m3u8","headers":{…}}
```

## 备注

- `/detail/<id>.html` 的 JSON-LD 只有 `episode[]` 的总集数（`numberOfEpisodes`）
  且 `episode` 数组里往往只列第 1 集；完整剧集取自 `source-panel` 里的
  `a.episode-btn`。
- 站点没有其它 JSON API（`/api/list|search|vod|detail|…` 全 404，
  `/api/play-seo` 只有单集 SEO，无用）。
- 页面 ~50–130 KB；轻量宿主信封解析 + 直接拼字符串，避免 1 MiB ABI 堆压力。
