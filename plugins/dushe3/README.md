# 毒蛇电影（dushe3.app）—— Rust 版

面向 `https://www.dushe3.app` 的 ABI v0 插件。站点是自定义前端（非 maccms 模板），
播放器为 xgplayer + HLS。

- package：`dushe3.app`
- 类型：`movie`，author `grain-engine`，version `v0.4.5`

## 选 Rust 的原因

站点页面体积超出 TS PDK 能力：

| 页面 | 实测大小 |
| --- | --- |
| 首页 / 列表 | 80–250 KB |
| 详情（常规） | 110–130 KB |
| 详情（大剧集，3680 个播放链接） | 1.05 MB |
| 播放 | 150 KB – **1.55 MB** |

TS PDK 的接收缓冲上限是 1 MiB（`pdk-as/src/host.ts`），装不下大页面。
Rust PDK 堆 2 MiB、缓冲自动翻倍，且本插件额外做了窗口解析（见下）。

## 反爬（cdndefend）

站点对除 `/search`、`/rss/*`、`/robots.txt` 外的所有路径返回
**HTTP 850 + 一段 JS 挑战页**。挑战规则（从挑战页 JS 逆出）：

- 取 40 位 hex 挑战串 `c`，`n = int(c[0], 16)`；
- 找最小 `i` 使 `SHA1(c + i)` 的第 `n`、`n+1` 字节为 `0xB0, 0x0B`；
- 解出后写 cookie `cdndefend_js_cookie=<c><i>`，对全站有效；
- 站点轮换部署时 `c` 变化，旧 cookie 立刻失效。

**v0.2.0 起插件自动求解**：请求收到 850 时，插件从挑战页提取 `c`，
在 wasm 内跑 SHA-1 工作量证明（`src/pow.rs`），解出后写入线程内 cookie
并重试一次。实测 5 个真实挑战串命中在 6.2 万~16 万次迭代，
耗时 **52~136 ms**（wasm 实测，宿主时间预算 30 s）；迭代上限
`POW_MAX_ITERS = 2_000_000`，跑满约 1.8 s，余量 12 倍。

自动求解依赖两个宿主条件（grain_engine 已具备）：

- 宿主 HTTP 对任意状态码都回传完整正文（850 的挑战页插件才拿得到）；
- 超时按**时间**判定（epoch interruption）。旧的 fuel 计量（1e8/次）
  会在求解中途 trap，宿主若仍按 fuel 限制需改用时间预算。

## 手动注入 cookie（兜底）

自动求解失效（站点换算法）时仍可手动注入：

1. 浏览器打开 `https://www.dushe3.app`，等它自动跳转进入正文页；
2. 开发者工具 → Application → Cookies → 复制 `cdndefend_js_cookie` 的值；
3. 调用私有导出 `set_cookie(ptr)`，入参是 NUL 结尾字符串，
   传 `cdndefend_js_cookie=<值>` 或整段 Cookie 头均可（插件会自动抽取该键）；
   传空串清除。

注入的 cookie 优先于自动求解结果；两者都没有或都失效时，各调用返回
`plugin` 错误并说明挑战求解失败。

## 实现要点

- **窗口解析**：整页 JSON 反转义 1.4 MB 要 116M fuel（宿主单次预算 1e8）。
  站点数据位置固定——详情页标题/简介/剧集在页面 **前 5%**，播放页直链在
  **99%** 处。插件先按 256 KB 窗口在**未反转义**的原始正文里找关键字
  （`episode-list` / `const playSource`），命中后只反转义该窗口。
- **自建 HTTP 通道**：绕过 `grain_pdk::http()`（它用 serde 把整个信封建成
  Value 树，1.5 MB 页面光解包就 70M fuel）。`src/rawhttp.rs` 直接调
  `grain_http_request`/`grain_event_wait`，从信封尾部倒查 `","headers":` 定位
  body 结束位置（宿主键序固定为 status → body → headers），只做线性定位。
- **每步最多一个 HTTP**：所有多请求路径（搜索取 t → 搜索、watch 换线路）
  都按 `step()` 推进，便于宿主 fuel 计量与超时控制。
- **列表分块**：`div.module-item` 是兄弟节点，按起始位置切片，不用
  「同串作起止」的 `blocks()`（会丢掉最后一截）。

## 调用契约

| 调用 | 行为 |
| --- | --- |
| `latest(page)` | `page<=1` → `/label/new.html`；否则 `/show/1-----<page>.html`。返回 `[{"title","url","cover","update"}]` |
| `category(cat, page)` | 「电影」→ `/channel/1.html`；「综艺纪录」（兼容别名「综艺」）→ `/channel/4.html`（综艺+纪录聚合）；`page>1` → `/show/<频道>-----<page>.html`。同形状数组；未知分类返回 `plugin` 错误 |
| `search(kw)` | 先 GET `/search?k=...` 取隐藏域 `t`，再带 `t` 正式搜索（2 次 HTTP） |
| `detail(url)` | 入参为 `/detail/<id>.html` 或裸 id。返回 `{"title","cover","description","episodes":[{"title","url"}],"playlines":[{"name","episodes":[{"title","url"}]}]}`。`episodes` 仍是第一条线路（向后兼容老宿主）；`playlines` 是**全部线路**（名称取自线路切换区，与剧集列表按顺序对应） |
| `watch(url)` | 入参 `/play/<id>-<sid>-<nid>.html`。取 `playSource.src`；为空或非 `.m3u8`/`.mp4` 时，从播放页/详情页的 `episode-list` 里按 `data-index` 取同集其它线路（按页面线路顺序，最多 12 条）逐个尝试 |

## 多镜像

站点有一批互为镜像的域名（2026-12 实测可用：`www.dushe1`…`www.dushe6.app`、
`www.dushe8.app`、`www.dushe9.app`、`www.dushe3.com`）。镜像之间
**页面字节完全一致**（同 MD5）、**挑战串一致**、**cookie 跨域通用**，
所以任一可用都等价。

- `MIRRORS` 按优先级列出全部镜像，`permissions.net` 必须同步覆盖；
- 请求失败（传输层错误 / 5xx）时按顺序**自动换下一个镜像**重试，
  成功后记住该镜像，后续调用直接命中；
- `detail`/`watch` 的入参无论是完整 URL（可能来自旧域名或别的镜像）还是裸 id，
  都归一成 path 在**当前镜像**上重建，不会把失效域名带进结果。

## 封面地址

页面里的封面是 `/vod1/...` 相对路径，**不能直接拼站点域名**（openresty 403）——
站点前端 `resourceDomainChecker` 在浏览器里拉取候选资源域并对 `/vod1/heartbeat.check`
做 HEAD 心跳测速，再把相对路径拼到可用节点上。插件 `v0.4.3` 起按同一思路选域：

- **候选域来源**：不内置任何封面域名。从当前可用镜像首页的 `LazyImageLoader.min.js`
  script 标签推导同目录的 `resourceDomainChecker.js`（站点换静态 CDN/前缀时自动跟上），
  解析其中的 `domains` 与 `heartbeatPath`。脚本/首页都拿不到时保留上次成功选出的域名，
  从未成功过则先返回相对路径、不猜域名。
- **选优**：依次对各候选发 `HEAD {候选}{heartbeatPath}`，取首个 2xx~3xx 响应的候选；
  全部失败时沿用上次选中的候选（首次默认第一个候选）。
- **缓存与复检**：结果保存在插件实例内；wasm 内无时钟，按调用次数每 24 次封面类
  调用（`latest`/`search`/`detail`）复检一次，`watch` 不触发封面测速。
- 每次 `step()` 最多发起一个 HTTP（测速与探测均串行 `await`），不破坏宿主的逐次轮询预算。
- 输出规则：相对路径 → 当前选中资源域 + 相对路径；绝对地址（vf CDN）→ 原样保留。
- `permissions.net` 仍列出当前已知的资源域名与静态 CDN `vf.crw279.com`（沙箱白名单
  必须显式声明）；若源站后续启用全新候选域名，需要同步追加白名单后再发版。

旧主域 `vres.jzxjlj.com` 已停止 DNS 解析，插件不再输出旧域。

## 多线路（重要）

站点同一部剧常提供 **20+ 条线路**，每条落在不同 CDN。**第一条线路经常在
`142.248.x.x:21xxx` 这类高位端口主机上，很多网络（含部分大陆家宽/移动网络）
对该端口不可达**，表现为「详情正常、一点播放就转圈或失败」。

浏览器播放器会自动切线路所以能播；插件早期只返回第一条，于是出现「浏览器能播、
插件不能播」。自 `v0.4.0` 起 `detail` 额外返回 `playlines`（全部线路，含线路名），
宿主可列出线路让用户手动切换，或在首条不可达时按顺序回退。

实测（2026-12，《魔兽》共 43 条线路）：首条 `142.248.99.183:21301` 超时不可达；
而 `svip.xgplay3.com`、`vip.ffzy-play7.com`、`c1.rrcdnbf2.com`、`hn.bfvvs.com`
等标准域名线路均 `200 application/vnd.apple.mpegurl`，TS 分片可正常下载。

## 已知限制
- `episodes` 只给第一条线路（历史兼容）；要全部线路请读 `playlines`。
- 部分线路（实测 4K 线，sid=35）播放页的 `playSource.src` 为空；`watch` 会从
  `episode-list` 里按 `data-index` 取同集其它线路（站点各线路 nid 按线路绑定，
  不能靠「同 nid 换 sid」猜）逐个尝试，全部失败时报
  `no playable m3u8/mp4 source`。
- 搜索的 `t` 参数与挑战 cookie 无关，但同样会随部署变化；取不到时返回
  `plugin: search page missing t token`。
- 站点广告/水印文字（`𝕜𝕜𝕪𝕤`、`可可影视`）在标题与封面解析里已过滤，
  新增变体需同步加过滤词。
- 无缓存；每次调用至少一次 HTTP（搜索两次），遇到 850 挑战会多一次重试。
