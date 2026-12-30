# 猴影工坊（monkey-flix.com）—— AssemblyScript 版

面向 `https://monkey-flix.com` 的 ABI v1 插件。站点是 **Astro 服务端渲染**
（列表/搜索页是 SSR 卡片，详情数据内联在 `<astro-island props="{...}">`）。
`vod_play_url` 是标准 maccms 播放串，值即 ffzy CDN 的 m3u8 直链——无外链、
无二次解析，是本仓库里接入最干净的综合影视站。

- package：`monkey-flix.com`
- 类型：`bangumi`，author `grain-engine`，version `v0.1.3`

## 构建

在 `grain_plugins` 仓库根目录：

```bash
bash pdk-as/build.sh plugins/monkey/ts/index.ts plugins/monkey/ts/build/plugin_monkey_ts.wasm
```

产物：`plugins/monkey/ts/build/plugin_monkey_ts.wasm`（约 60 KB）。

## 站点结构

### 列表（最新）

`/browse?page=<N>`（N 从 1 起），每页 20 条，服务端渲染。每部是一个
`<a href="/watch/<id>">` 卡片：

```html
<a href="/watch/297355" aria-label="...">
  <div class="aspect-2/3 ..."><img src="https://.../cover.jpg" alt="标题 海报"></div>
  <h4 class="...">标题</h4>
  <div>...类型 / 年份...</div>
</a>
```

标题取 `<h4>` 文本；封面取第一个 `<img src>`；`alt` 末尾带「海报」后缀仅作兜底。

封面图床说明：站点把封面分在 `fffgood.com`、`pic.feifeixiang.com`、
`web.feifeiacc.vip` 三个镜像域名上（同一套 maccms 后台，`/upload/vod/`
路径通用）。前两个国内不可达（连接超时 / TLS 被重置），插件统一把
`cover` 改写到可达域名 `web.feifeiacc.vip`（列表/搜索卡片与详情
`vod_pic` 两处），路径与查询参数原样保留。

### 搜索

`/search?q={urlencode(keyword)}`，服务端渲染，卡片结构与列表页相同。
空关键词退化为 `/browse?page=1`。

### 详情 / 播放

`/watch/<id>` 页面，服务端把整部片的 maccms 数据内联到
`<astro-island props="{...}">` 的 `props` 属性里（HTML 转义的 JSON，
Astro devalue 序列化：每个字段是 `[0, value]`）：

```json
{"movie":[0,{
  "vod_name":[0,"片名"],
  "vod_pic":[0,"https://.../cover.jpg"],
  "vod_content":[0,"简介..."],
  "vod_play_url":[0,"第01集$https://.../index.m3u8#第02集$https://.../index.m3u8"]
}]}
```

`vod_play_url` 格式：`集名$m3u8` 以 `#` 分隔多集，`$$$` 分隔多线路
（本站通常单线路）。**每个值就是可直接播放的 m3u8 直链**（`super.ffzy-*`
等 CDN）。

解析流程：取 `props` 原始属性 → HTML 实体解码 → `parseJson` 得
`{movie:[0,{...}]}` → `movie[1]` 即对象 → 各字段取 `[0]` 后的值。

## 调用契约

| 调用 | 行为 |
| --- | --- |
| `latest(page)` | `/browse?page=<N>`（page<1 归一 1），返回 `[{"title","url","cover","update":""}]` |
| `category(cat, page)` | 电影 `/browse?type=1&page=<N>`、综艺 `/browse?type=3&page=<N>`，同形状数组；未知分类返回 `plugin` 错误 |
| `search(kw)` | 空白退化为 `latest(1)`；否则 `/search?q=`，同形状数组 |
| `detail(url)` | 入参绝对 URL、`/watch/<id>` 或裸数字 id；返回 `{"title","cover","description","episodes","playlines"}`，`episodes[].url` **就是 m3u8 直链** |
| `watch(url)` | episodes 的 url 已是直链，原样返回 `{"url":<直链>,"headers":{...}}`；若误传 `/watch` 页则在插件内抓页取首集直链 |

## 错误与容错

- 宿主非 2xx/3xx 进入 `http` 错误态；错误信封 `code`/`message` 透传。
- 列表/搜索卡片缺 id 或标题时跳过；缺封面留空串。
- 详情缺 `props` 或 JSON 非法时报 `plugin` 错误；`vod_play_url` 为空则
  `playlines` 为空数组。
- `vod_content`/`vod_name` 会再做一次实体解码与去标签（数据源自带二级
  `&nbsp;`）。
- 全部为下标扫描，不抛异常、不 panic。

## 已知限制

- `/browse` 分页按站点排序返回，page 之间的 watch id 不连续（站点侧 id 非
  单调），但每页 20 条稳定、不重复，按 page 翻页即可。
- 无重试与缓存；`detail` 一次 HTTP（详情与播放数据同页，`watch` 直链透传
  零请求）。
- `BASE` 固定 `https://monkey-flix.com`，无域名故障转移。
