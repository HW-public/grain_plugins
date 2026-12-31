# 映界（yingjietv.com）—— AssemblyScript 版

面向 `https://yingjietv.com` 的 ABI v1 插件。站点是 maccms10 + 自研 `yingjie`
主题：列表/分类/搜索/详情是 HTML，播放页 `player_aaaa` 是 **encrypt:0（明文 url）**。
Cloudflare 前置但实测无挑战。

- package：`yingjietv.com`
- 类型：`bangumi`，author `grain-engine`，version `v0.0.1`

## 构建

在 `grain_plugins` 仓库根目录：

```bash
bash pdk-as/build.sh plugins/yingjietv/ts/index.ts plugins/yingjietv/ts/build/plugin_yingjietv_ts.wasm
```

产物：`plugins/yingjietv/ts/build/plugin_yingjietv_ts.wasm`（约 63 KB）。

## 权限

```json
"permissions":{"net":["https://yingjietv.com:443"],"log":true,"crypto":["md5","base64"]}
```

封面图床（zuidapic / jijizyimg / czzyplay / bfp261211 等）由宿主 UI 拉取；
播放 m3u8 由宿主播放器拉取，均不经插件 HTTP，无需列入 `net`。

## 行为（2026-12-31 实测）

### latest(page)

`GET https://yingjietv.com/map.html`（第 2 页起 `/map-<page>.html`）。

“最近更新” HTML 列表，每页 24 条。卡片
`a.poster-card[href="/voddetail/<id>.html"]`：

- `data-original` 封面（`src` 是 loading.gif 占位）
- `span.badge` 更新状态（“更新至第03集” / “已完结”）
- `div.poster-title` 片名

返回 `[{"title","url","cover","update"}]`。

> **与探查报告的差异**：报告建议 latest 用 `/rss.xml`（RSS2，30 条）。实测
> `/rss.xml`（含 `?page=N` 翻页，每页 30 条）的 `<item>` 只有
> title/link/author/pubDate/description，**没有封面**（无 enclosure / image），
> 而列表 UI 需要封面——故改用同样“最新更新”语义、带封面的 `/map.html`。
> `/map-1.html` 与 `/map.html` 同内容；`/map-2.html` 起翻页。

### category(cat, page)

`GET /vodtype/<tid>.html`（第 2 页起 `/vodtype/<tid>-<page>.html`，每页 24 条）。

- `电影` → `tid=1`
- `综艺` → `tid=3`
- `连续剧` / `剧集` / `电视剧` → `tid=2`
- `动漫` → `tid=4`
- 其它分类 → `plugin` 错误 `unknown category: <cat>`

（导航里还有 短剧=20、纪录片=21、体育=22、其他=23、动画片=24、伦理片=25、
电影解说=26、预告片=27，未映射。）

卡片结构与 latest 相同。

### search(kw)

`GET /vodsearch/<urlencode(kw)>-------------.html`（`?wd=` 形式 404）。

结果卡片 `<a class="search-item" href="/voddetail/<id>.html">`：`img[src]` 封面、
`<h3>` 标题、第一段 `<p>` 是“分类·年份·地区”，第二段 `<p>` 是“更新状态 · 简介”
—— 取 ` · ` 之前作为 `update`。

空关键词返回 `plugin` 错误 `search keyword required`。

### detail(url)

`GET /voddetail/<id>.html`（入参可为绝对 URL、`/voddetail/<id>.html` 或裸数字 id）。

- `title`：`<h1>` 片名
- `cover`：`<div class="cover"><img src="…">`（`og:image` 同值，作兜底）
- `description`：`<div class="desc">` 内、跳过 `<strong>简介</strong><br />` 后的文本
- **线路**：每个 `<section class="section">` 里
  `<div class="section-head"><h2>线路名</h2></div>` + `<div class="episode-grid">`
  的 `a[href="/vodplay/<id>-<sid>-<n>.html"]`；只收有剧集链接的 section
  （“相关推荐” 等无链接 section 跳过）
- `episodes` = 第一条线路；`playlines` = 全部线路（约 10 条/片）

实测线路名（`/voddetail/377620.html`）：
厂长高速M3U8、厂长网页、巨量播放器、巨量智能M3U8、U酷M3U8、暴风M3U8、U酷云播、
西瓜资源、西瓜M3U8、无声云M3U8。

### watch(url)

`GET /vodplay/<id>-<sid>-<n>.html` → 页面内 `player_aaaa`，`encrypt:0`，
`url` 即明文：

1. 取 `player_aaaa.url`
2. 只接受媒体直链（含 `.m3u8` / `.mp4`）

**线路差异**（实测 `/vodplay/377620-<sid>-1.html`）：

| sid | 线路名 | from | url |
|---|---|---|---|
| 2 | 厂长高速M3U8 | changzhangm3u8 | `https://svip11.czzyplay.com/play/151341/e1/index.m3u8` |
| 1 | 厂长网页 | changzhang | `https://svip11.czzyplay.com/share/151341/e1`（分享页，非流） |
| 4 | 巨量播放器 | jlplayer | `https://jimaoys95.com/s/c7bd…`（分享页） |
| 3 | 巨量智能M3U8 | jlm3u8 | `https://jimaoys94.com/…/smart.m3u8` |
| 6 | U酷M3U8 | ukm3u8 | `https://ukzy.ukubf3.com/…/index.m3u8` |
| 7 | 暴风M3U8 | bfzym3u8 | `https://v.fengbao15.com/video/…/index.m3u8` |
| 5 | U酷云播 | ukyun | `https://ukzy.ukubf3.com/share/…`（分享页） |
| 8 | 西瓜资源 | xigua | `https://svip.xgplay17.com/play/…`（分享页） |
| 9 | 西瓜M3U8 | xiguam3u8 | `https://svip.xgplay17.com/…/index.m3u8` |
| 10 | 无声云M3U8 | wsym3u8 | `https://v16.wsyzym3u8.com/…/video/index.m3u8` |

遇到分享页（非媒体直链）时：取本次播放页里同 `id`/同 `nid` 的其它线路链接，
**线路名含 `M3U8` 的优先**，再其次其它线路，按 sid 去重后依次重试；
每换一个候选都在同一个 step 里同步发起（与 360zy 的 `VodFetchTask` 同型）。
全部失败报 `plugin` 错误（message 为最后一次原因，detail 为原 URL）。

成功返回：

```json
{"url":"https://svip11.czzyplay.com/play/151341/e1/index.m3u8","headers":{"User-Agent":"…","Referer":"https://yingjietv.com/"}}
```

（`svip11.czzyplay.com/…/index.m3u8` 实测 302 → 200，跟随重定向后返回真实 m3u8；
不跟随重定向只拿到 302，播放器通常自行跟随。）

## 实测样例

`latest(1)`（节选）：

```json
[{"title":"我们生活在南京","url":"https://yingjietv.com/voddetail/377620.html","cover":"https://p1.czzyplay.com/images/151341/poster","update":"更新至第03集"},
 {"title":"美人攻心计","url":"https://yingjietv.com/voddetail/377605.html","cover":"…","update":"已完结"}]
```

`category("电影", 1)` → `/vodtype/1.html`，首条
`{"title":"三国第一部：争洛阳","url":"…/voddetail/2791.html","update":"更新TC"}`；
`category("综艺", 1)` → `/vodtype/3.html`，首条
`{"title":"请原地结婚","url":"…/voddetail/358287.html","update":"更新至20261227先导片"}`。

`search("斗破")` → `/vodsearch/%E6%96%97%E7%A0%B4-------------.html`，20 条，
首条 `{"title":"不存在的斗破苍穹","url":"…/voddetail/325444.html","update":"全11集"}`。

`detail("https://yingjietv.com/voddetail/377620.html")`：

```json
{"title":"我们生活在南京",
 "cover":"https://p1.czzyplay.com/images/151341/poster",
 "description":"改编自天瑞说符同名小说。…",
 "episodes":[{"title":"第01集","url":"https://yingjietv.com/vodplay/377620-2-1.html"}, …],
 "playlines":[{"name":"厂长高速M3U8","episodes":[3 集]},
              {"name":"厂长网页","episodes":[3 集]}, …共 10 条]}
```

`watch("https://yingjietv.com/vodplay/377620-2-1.html")` →
`{"url":"https://svip11.czzyplay.com/play/151341/e1/index.m3u8",…}`；
`watch("https://yingjietv.com/vodplay/377620-5-1.html")`（U酷云播分享页）→ 自动重试
`/vodplay/377620-2-1.html` → 同上 m3u8。

## 备注

- `/index.php/ajax/data` 在映界是坏的（500，PHP `date()` 类型错误）→ 列表用 HTML。
- `/index.php/ajax/suggest` 可用（只有 id/name/pic），未用。
- 页面 ~30 KB，轻量宿主信封解析 + 直接拼字符串。
