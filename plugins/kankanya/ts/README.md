# 看看鸭（kankanya.me）

maccms 模板站点 + 定制播放器的 HTML 抓取实现，ABI v1，纯 http/log/crypto 能力。

- package：`kankanya.me`
- 类型：`bangumi`，author `grain-engine`，version `v0.1.3`

## 构建

在 `grain_plugins` 仓库根目录：

```bash
bash pdk-as/build.sh plugins/kankanya/ts/index.ts plugins/kankanya/ts/build/plugin_kankanya_ts.wasm
```

产物：`plugins/kankanya/ts/build/plugin_kankanya_ts.wasm`（约 72 KB）。

## 站点链路

1. **人机验证（全站，除 `/kkyplayer/api.php`）**：首次请求任何页面会返回
   `人机验证` 页，页内脚本调用 `encrypt("<token>")`。把
   `value=<encrypt(当前URL)>&token=<encrypt(token)>` 以
   `application/x-www-form-urlencoded` POST 到 `/robot.php`，服务端把
   PHPSESSID 标记为已通过，之后同一会话的页面请求正常返回。
   `encrypt`：逐字符查 62 字符表 `SC`，命中则取 `SC[(i+3)%62]`，两侧各插一个
   `SC[0]` 噪声字符，最后整体 base64。
2. **页面**：标准 maccms 模板。列表 `/show/-----------.html`（分页
   `/show/--------{N}---.html`），分类 `/type/<name>-{N}.html`，搜索
   `/search/<urlencoded kw>-------------.html`（分页
   `/search/<kw>----------{N}---.html`），详情 `/detail/<id>.html`，播放
   `/play/<id>-<sid>-<nid>.html`。播放页内联 `var player_aaaa={...}`，其
   `url` 是加密的 vid；详情页每个线路 tab（`data-dropdown-value`）对应下方
   一组 `module-play-list-content`。
3. **播放接口**：`POST /kkyplayer/api.php`（表单 `vid=<player_aaaa.url>`，
   带 `X-Requested-With: XMLHttpRequest`）返回
   `{"code":200,"data":{"url":"<密文>","type":"mp4|customHls"}}`。

## 解码算法（站点播放器 `Decode1.get`）

1. **customStrDecode**：站点 base64 解码 → 与 `md5("test")` 的十六进制串
   逐字节 XOR → 再做一次 base64 解码。
   - 站点 base64 解码器是 webtoolkit 版：先过滤非法字符，再按标准表解码，
     最后用**非标准 UTF-8 解码**（`\x80-\xBF` 起按 2 字节、其余按 3 字节合成）。
2. 解码结果按 `/` 切成 3 段：
   - 段[0]、段[1] 各自 base64 解码后是 JSON 字符串数组（字母表 A、B）；
   - 段[2..] 重新用 `/` 拼回后 base64 解码得到 payload。
3. **deString**：遍历 payload 每个字符，若它是英文字母且在 B 中出现，则替换为
   `B[A.indexOf(ch)]`，否则保留。得到真实直链（signed mp4 或 m3u8）。

## 行为

- **latest(page)**：`/show/-----------.html`（第 1 页）或
  `/show/--------{N}---.html`。返回 `[{"title","url","cover","update"}]`，
  `url` 为详情页绝对地址。
- **category(cat, page)**：电影 `/type/dianying.html`、综艺 `/type/zongyi.html`，
  第 2 页起 `/type/<slug>_<page>.html`；含人机验证解锁，返回与 `latest` 同形状数组。
- **search(kw)**：关键词空白时等价 `latest(1)`；否则
  `/search/<urlencoded kw>-------------.html`（固定第 1 页）。
- **detail(url)**：接受详情页绝对地址、`/detail/<id>.html` 或裸 `<id>`。
  返回 `title/cover/description/episodes/playlines`；`playlines` 按线路 tab
  顺序给出 `[{"name","episodes":[{"title","url"}]}]`。
- **watch(url)**：抓播放页取 `player_aaaa.url` → 调 `api.php` 取密文 →
  `Decode1` 解码 → 返回 `{"url","headers"}`。入参若已是媒体直链则原样透传。

## 已知限制

- 站点部分线路（尤其 `rf` 线）的后端本身不稳定：`api.php` 偶发返回
  **坏密文**，站点自己的播放器也解不出。插件对解码失败会重取 vid 最多 3 次，
  仍失败才报 `decode failed`。
- 线路可用性差异大（实测 sid1/2/3/5/6/7/8/9 可解出直链，sid4 常返回
  `baidu.com/404.mp4` 占位）。`mp4` 线路为带 `X-Amz-Signature` 的云存储
  签名直链（约 15 分钟有效），`customHls` 线路为带 auth query 的 m3u8。
- 同一集每次请求 `vid` 与密文都会变化，但解出的直链指向同一资源；`vid` 有
  时效，过期（`{"code":403,"message":"vid expire"}`）时重抓播放页即可。
