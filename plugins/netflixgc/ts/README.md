# 奈飞工厂（netflixgc.com）

maccms 自研 `dsn2` 主题的接口 + HTML 混合实现，ABI v1，纯 http/log/crypto 能力。

- package：`netflixgc.com`
- 类型：`bangumi`，author `grain-engine`，version `v0.1.0`

## 构建

在 `grain_plugins` 仓库根目录：

```bash
bash pdk-as/build.sh plugins/netflixgc/ts/index.ts plugins/netflixgc/ts/build/plugin_netflixgc_ts.wasm
```

产物：`plugins/netflixgc/ts/build/plugin_netflixgc_ts.wasm`（约 69 KB）。

## 站点链路

- `/api.php/provide/vod` → `closed`；无 JSON 详情/播放接口（`ds_api/*` 其余
  端点 404）。
- 列表 JSON：`POST /index.php/ds_api/vod`（表单
  `page=<n>&by=time[&type=<tid>]`，带 `X-Requested-With: XMLHttpRequest`），
  返回 `{code:1,page,pagecount,limit:40,total,list:[{url:"/voddetail/<id>.html",
  vod_id,vod_name,vod_pic,vod_remarks,...}]}`；`type` 实测生效：1=电影、
  2=连续剧、3=动漫、23=综艺、24=纪录片。`ds_api/vod` 不认 `wd`/`keyword`，
  不能用于搜索。
- 搜索页 HTML `/vodsearch/<urlencode(kw)>-------------.html`，结果块
  `vod-detail style-detail cor4 search-list`，块内 `h3.slide-info-title`
  标题、`data-src` 封面、`span.slide-info-remarks cor5` 更新状态、
  `/voddetail/<id>.html` 链接。`ajax/suggest.html` 只有 id/name/pic，无
  更新状态，未采用。
- 详情页 `/voddetail/<id>.html`：标题 `h3.slide-info-title`（fallback
  `<title>`）、封面 `.detail-pic img[data-src]`（`src` 是占位 gif）、简介
  `#height_limit`、线路 tab 在 `.anthology-tab` 内 `a.swiper-slide`（文字
  去掉 `span.badge` 集数徽标）、剧集在 `.anthology-list-box` 内
  `a[href="/vodplay/<id>-<sid>-<nid>.html"]`，tab 与 box 按出现顺序配对
  （站点自身脚本也是 `.eq(i)` 配对）。
- 播放页 `/vodplay/<id>-<sid>-<nid>.html`：`player_aaaa`，
  `encrypt:2` = base64 解码 → `%XX` urldecode。播放页偶发整页被 JSON 字符串
  包裹（`Content-Type: application/json`，正文是 `"<!DOCTYPE html>..."`），
  插件先解包再解析。

## 行为

- **latest(page)**：`POST ds_api/vod` form `page=<n>&by=time`（无 type =
  全站最新，每页 40 条），返回 `[{"title","url","cover","update"}]`，`url`
  为详情页绝对地址。
- **category(cat, page)**：电影 → `type=1`，综艺 → `type=23`；其它分类
  `fail("plugin","unknown category: <cat>")`。
- **search(kw)**：搜索页 HTML（固定第 1 页）；关键词空白时等价
  `latest(1)`（走 ds_api JSON）。无结果返回 `[]`。
- **detail(url)**：接受绝对地址或 `/voddetail/<id>.html`；返回
  `title/cover/description/episodes/playlines`，`episodes` 为第一条线路，
  `playlines` 顺序即 tab 顺序。标题/封面/线路全空时报
  `detail page parse failed`。
- **watch(url)**：入参若已是媒体直链直接透传；否则抓播放页解
  `player_aaaa`，解出的 URL 须为媒体直链才返回 `{"url","headers"}`
  （headers 带桌面 UA 与 `Referer: https://www.netflixgc.com/`）。解出
  非媒体地址（如 NBY 线路的 `NBY-XMYAES...` 串、外站播放页）时记 log 并沿
  同集 `nid` 依次尝试 sid 1..8，全部失败报 `no playable source found`。
  每次 `step()` 最多发起一个 HTTP 请求。

## 实测记录（2026-12-31）

- latest(1)：40 条，封面/更新状态齐全。
- category 电影（`type=1`）/综艺（`type=23`）：正常；`动漫` → 未知分类错误
  （动漫实际 `type=3`，未纳入分类映射）。
- search 斗破：命中 斗破苍穹年番/斗破阴阳宅/斗破苍穹·觉醒 等，带封面与
  更新状态；空关键词 → latest 列表。
- detail `37926`：《斗破苍穹年番》，2 条线路（蓝光-1 218 集、蓝光-8 144 集），
  首集标题 `1`；`80498`：《弗兰肯斯坦》，5 条线路各 1 集。
- watch `155579-1-1` → `https://v16.wsyzym3u8.com/202612/30/.../index.m3u8`
  （HTTP 200 `#EXTM3U`）；`80498-1-1` 与 `80498-4-1` 均解出
  `https://setup.ffzy-ting.com/.../index.m3u8`（HTTP 200 `#EXTM3U`，4-1 为
  NBY 线路，自动回退到 sid 1）。
- `80498-1-1` 播放页是 JSON 字符串包裹的 HTML，解包后正常解析。

## 已知限制

- `ds_api/vod` 的 `type` 只映射了电影=1、综艺=23；未在插件中暴露连续剧/动漫/纪录片。
- 播放页 NBY 线路（`NBY-XMYAES...`）不是明文直链，插件无法解出；靠同集
  sid 回退到其它线路（如 `37926-2-1` 全线路无直链时报错）。
- 详情页线路与剧集列表由站点脚本 `.eq(i)` 配对，若将来站点把 tab 与 box
  改成不同顺序，解析会错位。
- 搜索结果页固定第 1 页，不支持分页（ABI 的 search 无 page 参数）。
