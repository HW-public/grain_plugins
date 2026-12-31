# 蘑菇影视（moguvodw.com）

maccms 海螺主题（`hl-*` class）的 HTML 抓取实现，ABI v1，纯 http/log/crypto 能力。

- package：`moguvodw.com`
- 类型：`bangumi`，author `grain-engine`，version `v0.1.0`

## 构建

在 `grain_plugins` 仓库根目录：

```bash
bash pdk-as/build.sh plugins/moguvodw/ts/index.ts plugins/moguvodw/ts/build/plugin_moguvodw_ts.wasm
```

产物：`plugins/moguvodw/ts/build/plugin_moguvodw_ts.wasm`（约 68 KB）。

## 站点链路

- 数据接口 `/api.php/provide/vod` 返回「域名未授权」；无详情/播放 JSON 接口。
- 列表 `ajax/data` 可用：`GET /index.php/ajax/data?mid=1&page=<n>&limit=20`
  返回 JSON 数组（`vod_id/vod_name/vod_pic/vod_remarks`），`limit` 只认
  10/20/30，`tid`/`wd` 参数被忽略（因此只用于 latest，不用于分类/搜索）。
- 分类页 `/vodtype/<tid>-<p>.html`（电影 tid=1，综艺 tid=3），海螺模板
  卡片 `hl-list-item` + `data-original` 封面 + `remarks` 更新状态 +
  `/voddetail/<id>.html` 链接。
- 搜索页 `/vodsearch/<urlencode(kw)>-------------.html`（旧 `/vodsearch.html?wd=`
  404），卡片结构与分类页同构，带更新状态与封面。`ajax/suggest.html` 只有
  id/name/pic 无更新状态，未采用。
- 详情页 `/voddetail/<id>.html`：标题 `hl-dc-title`、封面为 `<body>` 后
  第一个 `data-original="`、简介 `hl-content-text` 内 `span`、线路名来自
  `hl-plays-from` 内各 `hl-tabs-btn` 的 `alt` 属性、剧集在各自
  `class="hl-tabs-box "` 内（`a[href="/vodplay/<id>-<sid>-<nid>.html"]`）。
  注意 detail 页面有两个 `hl-play-source hl-hidden` 块（第二个是下载列表），
  以 `hl-row-box hl-rb-content` 或下一个 `hl-play-source` 为界切开。
- 播放页 `/vodplay/<id>-<sid>-<nid>.html`：`player_aaaa`。
  `encrypt:2` = base64 解码 → `%XX` urldecode；`encrypt:0` 明文。

## 行为

- **latest(page)**：`/index.php/ajax/data?mid=1&page=<n>&limit=20`，返回
  `[{"title","url","cover","update"}]`，`url` 为详情页绝对地址。
- **category(cat, page)**：电影 → `/vodtype/1-<n>.html`，综艺 →
  `/vodtype/3-<n>.html`；其它分类 `fail("plugin","unknown category: <cat>")`。
- **search(kw)**：关键词空白时等价 `latest(1)`（走 ajax/data JSON）；否则
  搜索页 HTML。响应体若以 `{` 开头（个别情况下站点返回 JSON）按 ajax/data
  列表处理。无结果返回 `[]`。
- **detail(url)**：抓取详情页（响应若被 JSON 字符串包裹会先解包），返回
  `title/cover/description/episodes/playlines`；`playlines` 按 tab 顺序
  `[{"name","episodes":[{"title","url"}]}]`，`episodes` 为第一条线路。
  解析不出任何信息时报 `detail page parse failed`。
- **watch(url)**：入参若已是媒体直链（m3u8/mp4/flv）直接透传；否则抓播放页
  解 `player_aaaa`，解出的 URL 须为媒体直链才返回 `{"url","headers"}`
  （headers 带桌面 UA 与 `Referer: https://moguvodw.com/`）。解出非媒体地址
  （如第 1 线路「腾讯视频-vip解析」解出的是 `v.qq.com` 页）时记 log 并沿
  同集 `nid` 依次尝试 sid 1..8，全部失败报 `no playable source found`。
  每次 `step()` 最多发起一个 HTTP 请求。

## 实测记录（2026-12-31）

- latest(1)：20 条，封面/更新状态齐全。
- category 电影/综艺：`/vodtype/1-1.html`、`/vodtype/3-1.html` 正常；
  `动漫` → 未知分类错误。
- search 斗破：12 条带封面/更新状态；不存在的关键词 → `[]`；空关键词 →
  latest 列表。
- detail `857774`：《危险关系2026》，22 集，2 条线路（字节云 / 腾讯云）；
  `588863`：《三生三世花之殇》，5 条线路
  （腾讯视频-vip解析 / 字节云 / 腾讯云 / 阿里云 / 虎牙（有广告））。
- watch `857774-1-1` → `https://svip.dyttplay1.com/.../index.m3u8`（实测
  HTTP 200 `#EXTM3U`）；`588863-1-1` 第 1 线路非媒体，自动回退到 sid 2 →
  `https://vip.dytt-film.com/.../index.m3u8`。

## 已知限制

- 海螺模板线路顺序与 `hl-tabs-btn` 顺序一致，但若站点改版可能出现 tab 与
  box 数量不一致，此时按序配对、缺名用「线路N」。切到别的模板后解析会
  失效需重新适配。
- 第 1 线路常见为外站解析页（非直链），插件会自动尝试同集其它 sid；
  没有可播线路时返回 `no playable source found`。
- ajax/data 为全站最新，不区分分类；分类走 HTML 页。
