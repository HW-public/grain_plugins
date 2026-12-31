//! 毒蛇电影（dushe 系列；9 个互为镜像的域名，见 [MIRRORS]）插件 —— 网页抓取实现。
//!
//! ## 站点特征（2026-12 实测）
//!
//! - 自定义前端（不是 maccms 模板），播放器 xgplayer + HLS。
//! - **全站有 cdndefend 反爬**：除 `/search`、`/rss/*`、`/robots.txt` 外，
//!   首页 / 详情 / 播放一律返回 HTTP 850 + 一段 JS 挑战页。
//! - 挑战是 SHA-1 工作量证明：找最小 `i` 使
//!   `SHA1(c + i)` 的第 `n`、`n+1` 字节为 `0xB0, 0x0B`，
//!   其中 `n` = 挑战串 `c` 首字符的十六进制值（`c` 为 40 位 hex）。
//!   解出后写 cookie `cdndefend_js_cookie=<c><i>`，该 cookie 对全站有效，
//!   但会随站点部署轮换（`c` 变化即失效）。
//! - 页面体积：首页 250 KB，列表 80~140 KB，详情 110 KB~1.05 MB，
//!   播放页 150 KB~1.5 MB。Rust PDK 的 ABI 堆 2 MiB、接收缓冲自动翻倍，
//!   因此大页面能装下（TS PDK 的 1 MiB 上限装不下，这是本插件用 Rust 的
//!   直接原因）。
//!
//! ## 反爬应对
//!
//! 挑战由插件**自己解**：宿主对任何状态码都回传响应正文（`validateStatus`
//! 恒真），850 的挑战页能拿到；插件提取挑战串 `c`、跑 SHA-1 工作量证明、
//! 写入 cookie 后重试原请求。单次求解实测 52~136 ms（wasm，5 个真实挑战串），
//! 最坏 2M 次迭代约 1.8 s——宿主用**时间**预算（epoch）限制单次调用，30 s
//! 默认预算绰绰有余。
//!
//! `set_cookie` 私有导出保留为**手动兜底**：自动求解失败（挑战算法变更、
//! 迭代上限内无解）时，宿主仍可注入浏览器里拿到的 cookie。

mod pow;
mod rawhttp;

use grain_pdk::{plugin_fn, plugin_meta, Error, HttpResponse, Result};
use serde_json::{json, Value};

plugin_meta! {
    abiVersion: 1,
    "name": "毒蛇电影",
    "version": "v0.4.5",
    "type": "movie",
    "package": "dushe3.app",
    "author": "grain-engine",
    "lang": "zh-cn",
    "webSite": "https://www.dushe3.app",
    "icon": "https://vf.jzxjlj.com/vod_pc_static_dsdy/images/p/logo.png",
    "nsfw": false,
    // 实际 import：grain_http_request（含 rawhttp 自建通道）、grain_log；
    // grain_event_wait 是异步桥本体，不属于任何能力。
    capabilities: ["http", "log"],
    permissions: {
        // 站点有 dushe1..5.app 五个镜像（内容与挑战串完全一致，cookie 跨域
        // 通用，2026-12 实测）。所有页面请求都拼在镜像域上；封面候选脚本与
        // 心跳探测由插件发起，对应主机也需列入白名单。
        net: [
            "https://www.dushe1.app:443",
            "https://www.dushe2.app:443",
            "https://www.dushe3.app:443",
            "https://www.dushe4.app:443",
            "https://www.dushe5.app:443",
            "https://www.dushe6.app:443",
            "https://www.dushe8.app:443",
            "https://www.dushe9.app:443",
            "https://www.dushe3.com:443",
            // 封面/头像所在资源主机（页面相对路径要拼到这里）与心跳探测。
            "https://vres.crw279.com:443",
            "https://vres.jzxjlj.com:443",
            "https://103.39.111.180:51050",
            // 站点前端 `resourceDomainChecker.js` 所在的静态资源 CDN（下发候选资源域）。
            "https://vf.crw279.com:443",
        ],
        log: true,
    },
}

/// 站点镜像列表，按优先级排列。五个域名是同一套站点（页面字节一致、
/// 挑战串一致、cookie 跨域通用），任一可用即可；站点换域名时加到末尾
/// 或调整顺序即可，两侧 `permissions.net` 要同步。
const MIRRORS: [&str; 9] = [
    "https://www.dushe3.app",
    "https://www.dushe2.app",
    "https://www.dushe5.app",
    "https://www.dushe6.app",
    "https://www.dushe8.app",
    "https://www.dushe9.app",
    "https://www.dushe1.app",
    "https://www.dushe4.app",
    "https://www.dushe3.com",
];

/// 从一个已知镜像地址里取出 path 部分；不是本站域名时返回 None。
fn mirror_prefix(url: &str) -> Option<&str> {
    MIRRORS.iter().find_map(|m| url.strip_prefix(*m))
}

/// 源站 `resourceDomainChecker.js` 未声明 heartbeatPath 时的回退路径（相对路径，
/// 不是站点地址）；候选域本身只从页面引用的脚本或上次成功结果取得，不再内置。
const RESOURCE_HEARTBEAT: &str = "/vod1/heartbeat.check";
/// wasm 内没有系统时钟：每 [RESOURCE_RECHECK_EVERY] 次封面类调用重新探测一次。
const RESOURCE_RECHECK_EVERY: u32 = 24;

struct ResourceState {
    domains: Vec<String>,
    heartbeat: String,
    fastest: String,
    checked: bool,
    calls: u32,
}

thread_local! {
    static RESOURCE: ::std::cell::RefCell<Option<ResourceState>> =
        const { ::std::cell::RefCell::new(None) };
}

fn with_resource<R>(f: impl FnOnce(&mut ResourceState) -> R) -> R {
    RESOURCE.with(|cell| {
        let mut slot = cell.borrow_mut();
        let st = slot.get_or_insert_with(|| ResourceState {
            domains: Vec::new(),
            heartbeat: RESOURCE_HEARTBEAT.to_string(),
            fastest: String::new(),
            checked: false,
            calls: 0,
        });
        f(st)
    })
}

fn current_resource_base() -> String {
    with_resource(|st| st.fastest.clone())
}

/// 从源站 `resourceDomainChecker.js` 解析候选域与心跳路径。
///
/// 形态：`new DomainChecker({ domains: ["https://a", "https://b"],
/// heartbeatPath: "/vod1/heartbeat.check" })`；非该形态返回 None。
fn parse_resource_script(src: &str) -> Option<(Vec<String>, Option<String>)> {
    let key = src.find("domains")?;
    let open = key + src[key..].find('[')?;
    let close = open + src[open..].find(']')?;
    let mut domains: Vec<String> = Vec::new();
    let bytes = src.as_bytes();
    let mut p = open + 1;
    while p < close {
        match bytes[p] {
            b'"' | b'\'' => {
                let quote = bytes[p];
                let start = p + 1;
                let mut end = start;
                while end < close && bytes[end] != quote {
                    end += 1;
                }
                if end >= close {
                    break;
                }
                let v = src[start..end].trim().trim_end_matches('/');
                if (v.starts_with("http://") || v.starts_with("https://"))
                    && !domains.iter().any(|d| d == v)
                {
                    domains.push(v.to_string());
                }
                p = end + 1;
            }
            _ => p += 1,
        }
    }
    if domains.is_empty() {
        return None;
    }
    let heartbeat = src
        .find("heartbeatPath")
        .and_then(|i| {
            let rest = &src[i + "heartbeatPath".len()..];
            let colon = rest.find(':')?;
            let after = rest[colon + 1..].trim_start();
            let quote = *after.as_bytes().first()?;
            if quote != b'"' && quote != b'\'' {
                return None;
            }
            let body = &after[1..];
            let end = body.find(quote as char)?;
            Some(body[..end].to_string())
        })
        .filter(|h| h.starts_with('/'));
    Some((domains, heartbeat))
}

/// 从首页 HTML 找 `LazyImageLoader.min.js` 的 script src，推导同目录的
/// `resourceDomainChecker.js` 地址（相对路径按首页 URL 解析）。
fn discover_resource_script_from_home(html: &str, page_url: &str) -> Option<String> {
    let marker = "LazyImageLoader.min.js";
    let pos = html.find(marker)?;
    let src_pos = html[..pos].rfind("src=")?;
    let bytes = html.as_bytes();
    let mut p = src_pos + 4;
    while p < bytes.len() && (bytes[p] as char).is_ascii_whitespace() {
        p += 1;
    }
    let quote = *bytes.get(p)?;
    if quote != b'"' && quote != b'\'' {
        return None;
    }
    let start = p + 1;
    let end = start + html[start..].find(quote as char)?;
    let src = &html[start..end];
    if !src.contains(marker) {
        return None;
    }
    // 原样保留 query（缓存版本参数），只把文件名换成同目录的候选脚本。
    let script = src.replace(marker, "resourceDomainChecker.js");
    if script.starts_with("http://") || script.starts_with("https://") {
        Some(script)
    } else if let Some(rest) = script.strip_prefix("//") {
        Some(format!("https://{}", rest))
    } else if script.starts_with('/') {
        Some(format!("{}{}", page_url.trim_end_matches('/'), script))
    } else {
        Some(format!("{}/{}", page_url.trim_end_matches('/'), script))
    }
}

async fn fetch_resource_script() -> Option<String> {
    let ua = format!("{{\"User-Agent\":{}}}", serde_json::to_string(UA).unwrap());
    // 不内置脚本地址：从当前可用镜像首页里 LazyImageLoader.min.js 的 script
    // 标签推导同目录 resourceDomainChecker.js；站点换静态 CDN/前缀时自动跟上。
    let home = format!("{}/", base());
    let html = fetch(&home, "resourceDomainChecker").await.ok()?;
    let url = discover_resource_script_from_home(&html, &home)?;
    let resp = grain_pdk::http("GET", &url, &ua, "").await.ok()?;
    if (200..400).contains(&resp.status) && parse_resource_script(&resp.body).is_some() {
        Some(resp.body)
    } else {
        None
    }
}

async fn resource_heartbeat_ok(url: &str) -> bool {
    let headers = format!(
        "{{\"User-Agent\":{},\"Cache-Control\":\"no-cache\",\"Pragma\":\"no-cache\"}}",
        serde_json::to_string(UA).unwrap()
    );
    match grain_pdk::http("HEAD", url, &headers, "").await {
        Ok(resp) => (200..400).contains(&resp.status),
        Err(_) => false,
    }
}

/// 选当前可用资源域作为封面基址（对应源站前端 `resourceDomainChecker`）：
/// 周期性从首页发现并重读源站候选脚本，再按候选顺序 HEAD 心跳探测，取第一个
/// 可用候选；全部不可用时沿用上次成功结果，从未成功过则返回空串（调用方输出
/// 相对路径，不猜域名）。
async fn ensure_resource_base() -> String {
    let should_check = with_resource(|st| {
        st.calls += 1;
        !st.checked || st.calls % RESOURCE_RECHECK_EVERY == 0
    });
    if !should_check {
        return current_resource_base();
    }
    if let Some(script) = fetch_resource_script().await {
        if let Some((domains, heartbeat)) = parse_resource_script(&script) {
            with_resource(|st| {
                st.domains = domains;
                if let Some(hb) = heartbeat {
                    st.heartbeat = hb;
                }
            });
        }
    }
    let (bases, heartbeat) = with_resource(|st| (st.domains.clone(), st.heartbeat.clone()));
    let mut chosen: Option<String> = None;
    for base in &bases {
        let probe = format!("{}{}", base, heartbeat);
        if resource_heartbeat_ok(&probe).await {
            chosen = Some(base.clone());
            break;
        }
    }
    with_resource(|st| {
        st.checked = true;
        if let Some(b) = chosen {
            if st.fastest != b {
                grain_pdk::log(
                    grain_pdk::LogLevel::Info,
                    &format!("[dushe3] resource host -> {}", b),
                );
            }
            st.fastest = b;
        } else if st.fastest.is_empty() {
            // 从未成功过：有候选就先用首个候选（与源站 DomainChecker 初始值一致）。
            if let Some(first) = st.domains.first() {
                st.fastest = first.clone();
            }
        } else if !st.domains.is_empty() && !st.domains.contains(&st.fastest) {
            // 源站换了一批全新候选且本次全部探测失败：保留上次成功域。
        }
    });
    let (fastest, cand_count) = with_resource(|st| (st.fastest.clone(), st.domains.len()));
    grain_pdk::log(
        grain_pdk::LogLevel::Info,
        &format!(
            "[dushe3] resource check: base={} ({} candidates)",
            if fastest.is_empty() {
                "<none>"
            } else {
                &fastest
            },
            cand_count
        ),
    );
    fastest
}

fn resource_url_with_base(u: &str, base: &str) -> String {
    let u = u.trim();
    if u.is_empty() {
        return String::new();
    }
    if u.starts_with("http://") || u.starts_with("https://") {
        return u.to_string();
    }
    if let Some(rest) = u.strip_prefix("//") {
        return format!("https://{}", rest);
    }
    if base.is_empty() {
        // 候选脚本与心跳都没拿到结果：宁可返回相对路径，也不猜一个域名。
        return u.to_string();
    }
    if u.starts_with('/') {
        return format!("{}{}", base, u);
    }
    format!("{}/{}", base, u)
}

/// 把站内相对路径补成资源主机上的绝对地址（供宿主预取图片）。
///
/// - 已是绝对 `http(s)://`：原样返回（站点偶尔直接给 CDN 的绝对地址）；
/// - 协议相对 `//host/...`：补 `https:`；
/// - 其余 `/vod1/...`：拼到当前选中的资源基址（由源站脚本 + 心跳动态选出）。
fn resource_url(u: &str) -> String {
    resource_url_with_base(u, &current_resource_base())
}

/// 把任意形态的站内地址归一成 path（用于换镜像重建 URL）。
fn path_of(url: &str) -> Option<String> {
    let u = url.trim();
    if let Some(rest) = mirror_prefix(u) {
        return Some(rest.to_string());
    }
    if u.starts_with('/') {
        return Some(u.to_string());
    }
    // 完整 URL：取 scheme://host 之后的部分。
    let after_scheme = u.split_once("://").map(|(_, r)| r).unwrap_or(u);
    let path = match after_scheme.find('/') {
        Some(i) => &after_scheme[i..],
        None => "/",
    };
    Some(path.to_string())
}

thread_local! {
    /// 最近一次成功的镜像下标。健康域优先，避免每次调用都撞已失效的域名。
    static MIRROR: ::std::cell::Cell<usize> = const { ::std::cell::Cell::new(0) };
}

/// 当前使用的镜像基址。
fn base() -> &'static str {
    MIRRORS[MIRROR.with(|m| m.get())]
}

/// 预热：无 cookie 时先解一次挑战，让首次业务请求不必额外多一轮。
///
/// **best-effort，不阻断**：它在 [with_mirror] 之外执行，此刻还不知道哪个
/// 镜像可用；传输失败就跳过——随后业务请求在 with_mirror 内遇到 850 时
/// 仍会自动求解（挑战串全站一致、cookie 跨域通用）。
async fn warm_cookie() {
    if !COOKIE.with(|c| c.borrow().is_empty()) {
        return;
    }
    let url = format!("{}/", base());
    if let Ok(resp) = grain_pdk::http("GET", &url, &cookie_header(), "").await {
        if resp.status == 850 {
            solve_challenge(&resp.body);
        }
    }
}

/// 依次尝试各镜像构建 URL 并执行 `op`；传输层失败或 HTTP 5xx 时换下一个。
///
/// 成功时记住该镜像下标，后续调用直接命中。
async fn with_mirror<T, F, Fut>(what: &str, op: F) -> Result<T>
where
    F: Fn(&'static str) -> Fut,
    Fut: std::future::Future<Output = Result<T>>,
{
    let start = MIRROR.with(|m| m.get());
    let mut last: Option<Error> = None;
    for k in 0..MIRRORS.len() {
        let idx = (start + k) % MIRRORS.len();
        let b = MIRRORS[idx];
        match op(b).await {
            Ok(v) => {
                MIRROR.with(|m| m.set(idx));
                return Ok(v);
            }
            Err(e) if is_mirror_failure(&e) => {
                grain_pdk::log(
                    grain_pdk::LogLevel::Info,
                    &format!(
                        "[dushe3] {} 在 {} 失败，尝试下一个镜像: {}",
                        what, b, e.message
                    ),
                );
                last = Some(e);
            }
            Err(e) => return Err(e),
        }
    }
    Err(last.unwrap_or_else(|| Error::with_code("http", format!("{}: 所有镜像均不可用", what))))
}

/// 只有传输失败（`http` 且无响应）与 5xx 视为镜像故障；4xx/业务错误不换域名。
fn is_mirror_failure(e: &Error) -> bool {
    if e.code != "http" {
        return false;
    }
    // translate_host_err 把传输失败压成 "xxx: <message>"，无状态码；
    // 带状态码的 4xx 是站点语义（如 404），不该换镜像。
    !e.message.contains("HTTP 4")
}

const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

// 注入的 cookie（`cdndefend_js_cookie=...`）。空串 = 未注入。
// 两条来源：① 850 时插件自动求解写入（见 [solve_challenge]）；
// ② 宿主通过 `set_cookie` 私有导入手动注入（自动求解失败时的兜底）。
thread_local! {
    static COOKIE: ::std::cell::RefCell<String> = const { ::std::cell::RefCell::new(String::new()) };
}

/// PoW 迭代上限。实测 5 个真实挑战串命中在 6.2 万~16 万次；2M 留 12 倍余量，
/// 跑满约 1.8 s（wasm 实测），仍在宿主 30 s 时间预算内。
const POW_MAX_ITERS: u32 = 2_000_000;

/// 用挑战页正文解出 cookie 并写入 [COOKIE]；成功返回 true。
///
/// 挑战页形态：`const a0_0x..=['<40 hex>','cdndefend_js_cookie=',...]`。
/// 解出后 `cdndefend_js_cookie=<c><i>` 对全站有效（无状态、不绑 UA/会话，
/// 2026-12-08 实测），站点重新部署换 `c` 时才需重解。
fn solve_challenge(page: &str) -> bool {
    let c = pow::extract_challenge(page);
    if c.len() != 40 {
        return false;
    }
    match pow::solve(&c, POW_MAX_ITERS) {
        Some(i) => {
            COOKIE.with(|slot| {
                *slot.borrow_mut() = format!("cdndefend_js_cookie={}{}", c, i);
            });
            true
        }
        None => false,
    }
}

fn cookie_header() -> String {
    COOKIE.with(|c| {
        let v = c.borrow();
        if v.is_empty() {
            "{}".to_string()
        } else {
            format!(
                "{{\"User-Agent\":{},\"Referer\":{},\"Cookie\":{}}}",
                serde_json::to_string(UA).unwrap(),
                serde_json::to_string(&format!("{}/", base())).unwrap(),
                serde_json::to_string(v.as_str()).unwrap()
            )
        }
    })
}

fn plain_headers() -> String {
    format!(
        "{{\"User-Agent\":{},\"Referer\":{}}}",
        serde_json::to_string(UA).unwrap(),
        serde_json::to_string(&format!("{}/", base())).unwrap()
    )
}

/// 以指定镜像为基准拼接站内相对地址。
fn absolute_in(u: &str, b: &str) -> String {
    let u = u.trim();
    if u.is_empty() {
        return String::new();
    }
    if u.starts_with("http://") || u.starts_with("https://") {
        return u.to_string();
    }
    if let Some(rest) = u.strip_prefix("//") {
        // 协议相对：`//cdn.x/a.jpg` → `https://cdn.x/a.jpg`（strip 已去掉两个斜杠）。
        return format!("https://{}", rest);
    }
    if u.starts_with('/') {
        return format!("{}{}", b, u);
    }
    format!("{}/{}", b, u)
}

fn ensure_http_ok(resp: &HttpResponse, what: &str) -> Result<()> {
    if resp.status == 850 {
        return Err(Error::with_code(
            "plugin",
            format!("{} 的 cdndefend 挑战自动求解失败，请重试", what),
        ));
    }
    if resp.status < 200 || resp.status >= 400 {
        return Err(Error::with_code(
            "http",
            format!("{} HTTP {}", what, resp.status),
        ));
    }
    Ok(())
}

/// 把宿主能力层错误翻译成对用户有意义的错误。
fn translate_host_err(e: Error, what: &str) -> Error {
    Error::with_code(e.code, format!("{}: {}", what, e.message))
}

/// GET 并保证拿到正文；遇 850 挑战页自动求解 cookie 后**重试一次**。
///
/// 850 的正文就是挑战页（宿主对任何状态码都回传 body），从中提取挑战串、
/// 跑 PoW、写 cookie，然后用新 cookie 重发同一请求。重试仍是 850 才报错
/// ——那说明挑战算法变了或迭代上限内无解，属于需要人工跟进的站点变更。
async fn fetch(url: &str, what: &str) -> Result<String> {
    let resp = grain_pdk::http("GET", url, &cookie_header(), "")
        .await
        .map_err(|e| translate_host_err(e, what))?;
    if resp.status != 850 {
        ensure_http_ok(&resp, what)?;
        return Ok(resp.body);
    }
    solve_or_else(&resp.body, what)?;
    let retry = grain_pdk::http("GET", url, &cookie_header(), "")
        .await
        .map_err(|e| translate_host_err(e, what))?;
    ensure_http_ok(&retry, what)?;
    Ok(retry.body)
}

fn solve_or_else(page: &str, what: &str) -> Result<()> {
    if solve_challenge(page) {
        Ok(())
    } else {
        Err(Error::with_code(
            "plugin",
            format!("{} 的 cdndefend 挑战无法自动求解（算法可能已变更）", what),
        ))
    }
}

/// 大页面专用：走原始 import，只反转义正文里含 `marker` 的窗口。
///
/// 数据位置：详情页所需内容在页面 5% 处（标题/简介/剧集），播放页直链在 99% 处。
/// 整页反转义 1.4 MB 要 116M fuel，窗口化后只反转义命中窗口。
///
/// 关键：同一 marker 可能头尾都出现（详情页末尾的「相关推荐」也含
/// `episode-list`）。因此两个方向都看，取**未命中区的长度更短**的那侧
/// —— 它更可能包住完整目标块，而不是被截断的边角。
///
/// 850 挑战与 [fetch] 同样自动求解后重试一次；挑战页只有 ~6.5 KB，
/// 不走窗口逻辑，直接整页提取挑战串。
async fn fetch_around(url: &str, what: &str, marker: &str) -> Result<String> {
    let raw = rawhttp::get_raw(url, &cookie_header()).await?;
    let (status, body_raw) = raw_body(&raw).map_err(|e| translate_host_err(e, what))?;

    if status == 850 {
        // 挑战页正文未经反转义也含明文 40-hex 挑战串（在 JS 数组字面量里），
        // 直接解；解出后带新 cookie 重试一次。
        solve_or_else(body_raw, what)?;
        let retry_raw = rawhttp::get_raw(url, &cookie_header()).await?;
        let (status, body_raw) = raw_body(&retry_raw).map_err(|e| translate_host_err(e, what))?;
        if !(200..400).contains(&status) {
            return Err(Error::with_code(
                "http",
                format!("{} HTTP {}", what, status),
            ));
        }
        return windowed_unescape(body_raw, marker);
    }
    if !(200..400).contains(&status) {
        return Err(Error::with_code(
            "http",
            format!("{} HTTP {}", what, status),
        ));
    }
    windowed_unescape(body_raw, marker)
}

/// 在原始（未反转义）正文里按 marker 定位并只反转义命中窗口。
fn windowed_unescape(body_raw: &str, marker: &str) -> Result<String> {
    // 先在未反转义的原始窗口里找 marker（命中才反转义，省掉重复开销）。
    let mut size = 256 * 1024;
    loop {
        let head_raw = head(body_raw, size);
        let tail_raw = tail(body_raw, size);
        let head_hit = head_raw.contains(marker);
        let tail_hit = tail_raw.contains(marker);

        let picked = match (head_hit, tail_hit) {
            (false, false) => None,
            (true, false) => Some(head_raw),
            (false, true) => Some(tail_raw),
            (true, true) => {
                // 两侧都命中：未覆盖区域的长度越小，目标块越可能完整。
                let head_missing = body_raw.len() - head_raw.len();
                let tail_missing = body_raw.len() - tail_raw.len();
                Some(if head_missing <= tail_missing {
                    head_raw
                } else {
                    tail_raw
                })
            }
        };

        if let Some(win) = picked {
            return Ok(unescape_json(win));
        }
        if size >= body_raw.len() {
            return Ok(unescape_json(body_raw));
        }
        size = (size * 2).min(body_raw.len());
    }
}

// ---------------------------------------------------------------------------
// 极简 HTML 扫描工具（wasm 内无正则，全部线性 indexOf）
// ---------------------------------------------------------------------------

/// 取 `key="value"` 的属性值。
fn attr(block: &str, key: &str) -> String {
    let needle = format!("{}=\"", key);
    let hay = block.as_bytes();
    let Some(i) = find_bytes(hay, needle.as_bytes(), 0) else {
        return String::new();
    };
    let start = i + needle.len();
    match find_bytes(hay, b"\"", start) {
        Some(j) => block[start..j].to_string(),
        None => String::new(),
    }
}

/// 取 JSON 对象里 `"key":"value"` 的字符串值（含基本转义还原）。
///
/// 注意不能用 `attr()`：那是 HTML 的 `key="value"` 形态，对 JSON 的
/// `"key":"value"` 会错位（键名自带引号 + 冒号分隔）。
fn json_str(envelope: &str, key: &str) -> String {
    let needle = format!("\"{}\":", key);
    let hay = envelope.as_bytes();
    let Some(i) = find_bytes(hay, needle.as_bytes(), 0) else {
        return String::new();
    };
    let mut p = i + needle.len();
    while p < hay.len() && (hay[p] as char).is_ascii_whitespace() {
        p += 1;
    }
    if p >= hay.len() || hay[p] != b'"' {
        return String::new();
    }
    p += 1;
    let start = p;
    while p < hay.len() {
        match hay[p] {
            0x5C => p += 2,
            b'"' => return unescape_json(&envelope[start..p]),
            _ => p += 1,
        }
    }
    String::new()
}
/// 按**字节**扫描并批量拷贝非标签段：页面 1 MB、中文占比高，逐 `char`
/// 迭代会让 fuel 翻倍（实测 1 MB 详情页从 99M 降到 ~40M）。
fn strip_tags(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'<' {
            match find_byte(b, i + 1, b'>') {
                Some(j) => i = j + 1,
                None => break,
            }
        } else {
            let start = i;
            while i < b.len() && b[i] != b'<' {
                i += 1;
            }
            out.extend_from_slice(&b[start..i]);
        }
    }
    // 输入是同源 UTF-8 的子串，裁掉完整标签后仍是合法 UTF-8。
    String::from_utf8(out).unwrap_or_default()
}

#[inline]
fn find_byte(b: &[u8], from: usize, target: u8) -> Option<usize> {
    b[from..]
        .iter()
        .position(|&c| c == target)
        .map(|p| p + from)
}

/// 常见 HTML 实体解码（够用即可；站点正文只有 &amp; &quot; &#39; &nbsp;）。
fn decode_entities(s: &str) -> String {
    if !s.contains('&') {
        return s.to_string();
    }
    s.replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&nbsp;", " ")
}

fn clean_text(s: &str) -> String {
    decode_entities(&strip_tags(s)).trim().to_string()
}

/// 从尾部倒查 `needle`（`needle` 通常只有十几字节，逆向扫描代价恒定）。
fn rfind_bytes(hay: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || hay.len() < needle.len() {
        return None;
    }
    let last = needle[needle.len() - 1];
    let mut end = hay.len(); // 作为 [0, end) 的搜索终点
    loop {
        if end < needle.len() {
            return None;
        }
        let i = end - needle.len();
        if hay[i + needle.len() - 1] == last && &hay[i..i + needle.len()] == needle {
            return Some(i);
        }
        end = i + needle.len() - 1;
    }
}

/// 在 `hay` 中从 `from` 起找 `needle`（字节级）。
///
/// Rust 的 `str::find(&str)` 在 wasm 下约 73 fuel/字节——1 MB 页面单次定位
/// 就要 70M，直接吃光宿主 1e8 预算。`&[u8]::position` 对首字节走 memchr
/// 特化，快一个数量级；命中后再逐字节比对。
fn find_bytes(hay: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if needle.is_empty() || from >= hay.len() {
        return None;
    }
    let first = needle[0];
    let last_start = hay.len().saturating_sub(needle.len());
    let mut i = from;
    while i <= last_start {
        // 首字节用 memchr（position 对 u8 有特化）。
        let off = hay[i..=last_start].iter().position(|&b| b == first)?;
        let at = i + off;
        if &hay[at..at + needle.len()] == needle {
            return Some(at);
        }
        i = at + 1;
    }
    None
}

/// 在 `s` 中找出所有 `start_pat` 到 `end_pat` 之间的块（不含两端）。
fn blocks<'a>(s: &'a str, start_pat: &str, end_pat: &str) -> Vec<&'a str> {
    let hay = s.as_bytes();
    let (sp, ep) = (start_pat.as_bytes(), end_pat.as_bytes());
    let mut out = Vec::new();
    let mut pos = 0;
    while let Some(i) = find_bytes(hay, sp, pos) {
        let begin = i + sp.len();
        let Some(j) = find_bytes(hay, ep, begin) else {
            break;
        };
        out.push(&s[begin..j]);
        pos = j + ep.len();
    }
    out
}

/// 只取第一个块（大页面里避免扫完全文）。
fn first_block<'a>(s: &'a str, start_pat: &str, end_pat: &str) -> Option<&'a str> {
    let hay = s.as_bytes();
    let sp = start_pat.as_bytes();
    let i = find_bytes(hay, sp, 0)?;
    let begin = i + sp.len();
    let j = find_bytes(hay, end_pat.as_bytes(), begin)?;
    Some(&s[begin..j])
}

/// 在块内找全部匹配，但最多取 `limit` 个。
fn blocks_limited<'a>(s: &'a str, start_pat: &str, end_pat: &str, limit: usize) -> Vec<&'a str> {
    let hay = s.as_bytes();
    let (sp, ep) = (start_pat.as_bytes(), end_pat.as_bytes());
    let mut out = Vec::new();
    let mut pos = 0;
    while out.len() < limit {
        let Some(i) = find_bytes(hay, sp, pos) else {
            break;
        };
        let begin = i + sp.len();
        let Some(j) = find_bytes(hay, ep, begin) else {
            break;
        };
        out.push(&s[begin..j]);
        pos = j + ep.len();
    }
    out
}

/// 封面：在块内找第一张 `data-original`，但跳过占位图。
///
/// 站点列表/详情页的封面结构有两种：
/// - 正常：`<img data-original="/vod1/vod/cover/...jpg">`
/// - 占位 + 真图：第一张是 `logo_placeholder_*` 或带 `id="noneCoverImg"`，
///   第二张才是真封面。
fn cover_of(block: &str) -> String {
    let hay = block.as_bytes();
    let pat = b"data-original=\"";
    let mut pos = 0;
    while let Some(i) = find_bytes(hay, pat, pos) {
        let start = i + pat.len();
        let Some(j) = find_bytes(hay, b"\"", start) else {
            break;
        };
        let v = &block[start..j];
        pos = j + 1;
        if v.contains("logo_placeholder") {
            continue;
        }
        return v.to_string();
    }
    String::new()
}

/// 详情 id：`/detail/<id>.html`；入参也可以是裸 id。
fn detail_id(u: &str) -> String {
    let u = u.trim();
    if let Some(i) = u.find("/detail/") {
        let rest = &u[i + "/detail/".len()..];
        let id: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        if !id.is_empty() {
            return id;
        }
    }
    let bare: String = u.chars().take_while(|c| c.is_ascii_digit()).collect();
    bare
}

// ---------------------------------------------------------------------------
// 列表解析：首页 / 列表页的 `div.module-item` 块
// ---------------------------------------------------------------------------

/// 块内去掉起始标签的属性部分：返回第一个 `>` 之后的文本。
fn text_after_tag(seg: &str) -> &str {
    match seg.find('>') {
        Some(i) => &seg[i + 1..],
        None => seg,
    }
}

fn parse_items(html: &str, b: &str) -> Vec<Value> {
    let mut out = Vec::new();
    // module-item 是兄弟节点，按起始位置切成 [start, next_start) 的块；
    // 用「起止同一个串」的 blocks() 会丢掉最后一截（没有后继起始标记）。
    let start_pat = "<div class=\"module-item\">";
    let hay = html.as_bytes();
    let sp = start_pat.as_bytes();
    let mut starts = Vec::new();
    let mut pos = 0;
    while let Some(i) = find_bytes(hay, sp, pos) {
        starts.push(i);
        pos = i + sp.len();
    }
    let mut blocks_vec: Vec<&str> = Vec::with_capacity(starts.len());
    for (k, &begin) in starts.iter().enumerate() {
        let end = starts.get(k + 1).copied().unwrap_or(html.len());
        blocks_vec.push(&html[begin + sp.len()..end]);
    }
    for block in blocks_vec {
        let href = attr(block, "href");
        if !href.contains("/detail/") {
            continue;
        }
        // v-item-title 是「广告 / 真标题 / 广告」三连，取第一个不含广告词的。
        let title = blocks_limited(block, "<div class=\"v-item-title\"", "</div>", 3)
            .into_iter()
            .map(|b| clean_text(text_after_tag(b)))
            .find(|t| {
                !t.is_empty() && !t.contains("可可影视") && !t.contains("kekys") && t != "广告"
            })
            .unwrap_or_default();
        if title.is_empty() {
            continue;
        }
        let update = first_block(block, "<div class=\"v-item-bottom\">", "</div>")
            .map(|b| clean_text(text_after_tag(b)))
            .unwrap_or_default();
        // 封面：站点在活动封面前放一张固定占位图（v-item-cover 里的
        // id="noneCoverImg" 或 logo_placeholder_*），跳过它取下一张。
        let cover = first_block(block, "<div class=\"v-item-cover\"", "</div>")
            .map(cover_of)
            .unwrap_or_default();
        out.push(json!({
            "title": title,
            "url": absolute_in(&href, b),
            "cover": resource_url(&cover),
            "update": update,
        }));
    }
    out
}

// ---------------------------------------------------------------------------
// 搜索解析：`a.search-result-item` 块
// ---------------------------------------------------------------------------

fn parse_search(html: &str, b: &str) -> Vec<Value> {
    let mut out = Vec::new();
    let hay = html.as_bytes();
    let mut pos = 0;
    let start_pat = "<a href=\"/detail/";
    let start_b = start_pat.as_bytes();
    while let Some(i) = find_bytes(hay, start_b, pos) {
        let begin = i;
        let Some(j) = find_bytes(hay, b"</a>", begin) else {
            break;
        };
        let block = &html[begin..j];
        pos = j + 4;
        if !block.contains("search-result-item") {
            continue;
        }
        let href = attr(block, "href");
        let title = first_block(block, "<div class=\"title\">", "</div>")
            .map(clean_text)
            .unwrap_or_default();
        if title.is_empty() {
            continue;
        }
        out.push(json!({
            "title": title,
            "url": absolute_in(&href, b),
            "cover": resource_url(&cover_of(block)),
            "update": "",
        }));
    }
    out
}

// ---------------------------------------------------------------------------
// 详情解析
// ---------------------------------------------------------------------------

fn detail_title(html: &str) -> String {
    // 结构：<div class="detail-title"> <strong>广告</strong> <strong>真标题</strong>
    //       <strong>广告</strong> </div>；取第二个 strong，找不到则取第一个非广告项。
    let Some(seg) = first_block(html, "<div class=\"detail-title", "</div>") else {
        return String::new();
    };
    let strongs: Vec<String> = blocks_limited(seg, "<strong>", "</strong>", 3)
        .into_iter()
        .map(clean_text)
        .collect();
    if strongs.len() >= 2 {
        return strongs[1].clone();
    }
    strongs
        .into_iter()
        .find(|t| !t.is_empty() && !t.contains("𝕜") && !t.contains("kekys"))
        .unwrap_or_default()
}

fn detail_desc(html: &str) -> String {
    first_block(html, "<div class=\"detail-desc\">", "</div>")
        .map(clean_text)
        .unwrap_or_default()
}

/// 剧集：按 `div.episode-list` 分线，取第一个（默认展示线）的全部
/// `a.episode-item`，避免多线路重复。多线路通过 `playlines` 单独返回。
fn detail_episodes(html: &str, b: &str) -> Vec<Value> {
    let Some(lists) = first_block(html, "<div class=\"episode-list\"", "</div>") else {
        return Vec::new();
    };
    let mut out: Vec<Value> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for item in blocks(lists, "<a href=\"", "</a>") {
        let Some(q) = item.find('"') else { continue };
        let href = &item[..q];
        if !href.contains("/play/") {
            continue;
        }
        let url = absolute_in(href, b);
        if seen.contains(&url) {
            continue;
        }
        let span = first_block(item, "<span>", "</span>")
            .map(clean_text)
            .unwrap_or_default();
        let title = if span.is_empty() {
            format!("第{}集", out.len() + 1)
        } else {
            span
        };
        seen.push(url.clone());
        out.push(json!({ "title": title, "url": url }));
    }
    out
}

/// 全部线路（播放源）。站点详情页把每条线路放在一个
/// `<div class="episode-list">` 里（第一条可见、其余 `display:none`），
/// 顺序与线路切换区 `span.source-item-label` 一一对应。
/// 返回 `[{"name","episodes":[{"title","url"}]}]`。
///
/// 动机：不同线路落在不同 CDN，某些线路的主机在部分网络下端口不可达
/// （实测首条常在 `142.248.x.x:21xxx` 高位端口）。浏览器会自动切线路，
/// 插件也应把全部线路交给宿主选择，而不是只给第一条。
fn detail_playlines(html: &str, b: &str) -> Vec<Value> {
    let names: Vec<String> = blocks(html, "<span class=\"source-item-label\">", "</span>")
        .into_iter()
        .map(clean_text)
        .collect();
    let lists: Vec<&str> = blocks(html, "<div class=\"episode-list\"", "</div>");
    let mut out: Vec<Value> = Vec::new();
    for (i, list) in lists.iter().enumerate() {
        let mut eps: Vec<Value> = Vec::new();
        let mut seen: Vec<String> = Vec::new();
        for item in blocks(list, "<a href=\"", "</a>") {
            let Some(q) = item.find('"') else { continue };
            let href = &item[..q];
            if !href.contains("/play/") {
                continue;
            }
            let url = absolute_in(href, b);
            if seen.contains(&url) {
                continue;
            }
            let span = first_block(item, "<span>", "</span>")
                .map(clean_text)
                .unwrap_or_default();
            let title = if span.is_empty() {
                format!("第{}集", eps.len() + 1)
            } else {
                span
            };
            seen.push(url.clone());
            eps.push(json!({ "title": title, "url": url }));
        }
        if eps.is_empty() {
            continue;
        }
        let name = names
            .get(i)
            .filter(|n| !n.is_empty())
            .cloned()
            .unwrap_or_else(|| format!("线路{}", i + 1));
        out.push(json!({ "name": name, "episodes": eps }));
    }
    out
}

fn map_detail(html: &str, id: &str, b: &str) -> Value {
    let title = detail_title(html);
    json!({
        "title": if title.is_empty() { format!("dushe {}", id) } else { title },
        "cover": resource_url(&cover_of(html)),
        "description": detail_desc(html),
        // episodes 保留第一个线路（向后兼容：老宿主只认这个字段）。
        "episodes": detail_episodes(html, b),
        // playlines 是全部线路，新宿主可据此让用户切换、或在首条不可达时回退。
        "playlines": detail_playlines(html, b),
    })
}

// ---------------------------------------------------------------------------
// 播放页解析
// ---------------------------------------------------------------------------

/// `gogogo()` 里的 `playSource = { src: "...", type: "..." }`。
fn play_source(html: &str) -> String {
    let Some(seg) = first_block(html, "const playSource = {", "};") else {
        return String::new();
    };
    // JS 对象字面量用 `src:`，这里就地取引号内的值。
    let Some(i) = seg.find("src:") else {
        return String::new();
    };
    let start = match seg[i + 4..].find('"') {
        Some(q) => i + 4 + q + 1,
        None => return String::new(),
    };
    match seg[start..].find('"') {
        Some(end) => seg[start..start + end].to_string(),
        None => String::new(),
    }
}

fn is_media_url(u: &str) -> bool {
    let lower = u.to_lowercase();
    lower.contains(".m3u8") || lower.contains(".mp4")
}

/// 同集其它线路的播放页 path（按页面线路顺序），不含当前线路。
///
/// 站点各线路的 `nid` 按「线路 + 剧集」绑定，不存在「同 nid 换 sid」的
/// 规则；真实线路清单只在播放页/详情页的 `div.episode-list` 里：一个列表
/// 对应一条线路，列表内 `a.episode-item` 的 `data-index` 标识同一集
/// （站点自己的切线路脚本也按 `episode-item-active` 的 data-index 匹配）。
fn alt_line_paths(html: &str, cur_path: &str) -> Vec<String> {
    let cur = path_of(cur_path).unwrap_or_else(|| cur_path.to_string());
    struct Item {
        href: String,
        idx: String,
        active: bool,
    }
    let mut lines: Vec<Vec<Item>> = Vec::new();
    for list in blocks(html, "<div class=\"episode-list\"", "</div>") {
        let mut items: Vec<Item> = Vec::new();
        let bytes = list.as_bytes();
        let mut pos = 0;
        while let Some(i) = find_bytes(bytes, b"<a ", pos) {
            let rest = &list[i..];
            let Some(gt) = rest.find('>') else { break };
            let tag = &rest[..gt];
            pos = i + gt + 1;
            let href = path_of(&attr(tag, "href")).unwrap_or_default();
            if !href.starts_with("/play/") {
                continue;
            }
            let di = attr(tag, "data-index");
            let idx = if di.is_empty() {
                (items.len() + 1).to_string()
            } else {
                di
            };
            let active = tag.contains("episode-item-active");
            items.push(Item { href, idx, active });
        }
        if !items.is_empty() {
            lines.push(items);
        }
    }
    let target = lines
        .iter()
        .flat_map(|items| items.iter())
        .find(|it| it.href == cur)
        .map(|it| it.idx.clone())
        .or_else(|| {
            lines
                .iter()
                .flat_map(|items| items.iter())
                .find(|it| it.active)
                .map(|it| it.idx.clone())
        });
    let Some(target) = target else {
        return Vec::new();
    };
    let mut out: Vec<String> = Vec::new();
    for items in &lines {
        for it in items {
            if it.idx == target && it.href != cur && !out.contains(&it.href) {
                out.push(it.href.clone());
            }
        }
    }
    out
}

/// 从播放页 path 取所属条目 id：`/play/<id>-<sid>-<nid>.html` → id。
fn play_detail_id(path: &str) -> Option<String> {
    let rest = path.strip_prefix("/play/")?;
    let id = rest.split('-').next().unwrap_or("");
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    Some(id.to_string())
}

// ---------------------------------------------------------------------------
// 业务入口
// ---------------------------------------------------------------------------

async fn do_latest(page: u32) -> Result<Value> {
    warm_cookie().await;
    with_mirror("latest", |b| async move {
        let path = if page <= 1 {
            "/label/new.html".to_string()
        } else {
            // 列表页分页用 maccms 风格的 /show/1-----<page>.html
            format!("/show/1-----{}.html", page)
        };
        let html = fetch(&format!("{}{}", b, path), "latest").await?;
        ensure_resource_base().await;
        Ok(Value::Array(parse_items(&html, b)))
    })
    .await
}

/// 分类入口：「电影」→ 频道 1（电影频道），「综艺纪录」（兼容别名「综艺」）
/// → 频道 4（综艺+纪录聚合，约 60 条）。第 1 页取 `/channel/<频道>.html`；
/// 第 2 页起沿用 `/show/<频道>-----<page>.html`。
async fn do_category(cat: &str, page: u32) -> Result<Value> {
    let cat = cat.trim();
    let tid: u32 = match cat {
        "电影" => 1,
        "综艺纪录" | "综艺" => 4,
        _ => {
            return Ok(json!({
                "code": "plugin",
                "message": format!("unknown category: {}", cat),
            }));
        }
    };
    let p = if page < 1 { 1 } else { page };
    warm_cookie().await;
    with_mirror("category", |b| async move {
        let path = if p <= 1 {
            format!("/channel/{}.html", tid)
        } else {
            format!("/show/{}-----{}.html", tid, p)
        };
        let html = fetch(&format!("{}{}", b, path), "category").await?;
        ensure_resource_base().await;
        Ok(Value::Array(parse_items(&html, b)))
    })
    .await
}

async fn do_search(kw: &str) -> Result<Value> {
    let kw = kw.trim();
    if kw.is_empty() {
        return do_latest(1).await;
    }
    // 搜索页不校验挑战 cookie，但必须带页面签发的 t 参数：先取一次搜索页
    // 读隐藏域 t，再带 t 正式搜索（两次 HTTP）。两次必须落在同一镜像，
    // 因此整体放进一个 with_mirror 闭包里。
    with_mirror("search", |b| async move {
        let probe = format!("{}/search?k={}", b, grain_pdk::urlencode(kw));
        let resp = grain_pdk::http("GET", &probe, &plain_headers(), "")
            .await
            .map_err(|e| translate_host_err(e, "search"))?;
        ensure_http_ok(&resp, "search")?;
        let token = "name=\"t\" value=\"";
        let Some(i) = resp.body.find(token) else {
            return Err(Error::msg("search page missing t token"));
        };
        let start = i + token.len();
        let Some(end) = resp.body[start..].find('"') else {
            return Err(Error::msg("search page t token malformed"));
        };
        let t = resp.body[start..start + end].to_string();
        let url = format!(
            "{}/search?t={}&k={}",
            b,
            grain_pdk::urlencode(&t),
            grain_pdk::urlencode(kw)
        );
        let html = fetch(&url, "search").await?;
        ensure_resource_base().await;
        Ok(Value::Array(parse_search(&html, b)))
    })
    .await
}

async fn do_detail(url: &str) -> Result<Value> {
    let id = detail_id(url);
    if id.is_empty() {
        return Err(Error::msg("detail url must contain /detail/<id>.html"));
    }
    warm_cookie().await;
    // 详情所需数据（标题/简介/剧集）在页面前段；窗口查找关键字 `episode-list`。
    with_mirror("detail", |b| {
        let id = id.clone();
        async move {
            let target = format!("{}/detail/{}.html", b, id);
            let html = fetch_around(&target, "detail", "episode-list").await?;
            ensure_resource_base().await;
            Ok(map_detail(&html, &id, b))
        }
    })
    .await
}

async fn do_watch(url: &str) -> Result<Value> {
    let path = path_of(url)
        .ok_or_else(|| Error::msg("watch url must be a /play/<id>-<sid>-<nid>.html page"))?;
    if !path.contains("/play/") {
        return Err(Error::msg(
            "watch url must be a /play/<id>-<sid>-<nid>.html page",
        ));
    }
    // 入参可能来自旧镜像或旧域名，统一按 path 重建在当前镜像上。
    with_mirror("watch", |b| {
        let path = path.clone();
        async move {
            let target = format!("{}{}", b, path);
            // 当前页优先。每次 step 只发一个 HTTP，避免烧穿 fuel。
            // 直链在页面尾部 99% 处，窗口关键字用 `playSource`。
            let html = fetch_around(&target, "watch", "const playSource").await?;
            let direct = play_source(&html);
            if is_media_url(&direct) {
                return Ok(result(&direct));
            }

            // 当前线路的 playSource 为空（如 4K 线）。线路列表在页首，
            // 而上面只反转义了尾部 playSource 窗口，需按 episode-list
            // 关键字再取一次页首窗口。
            let full = match fetch_around(&target, "watch", "episode-list").await {
                Ok(page) => page,
                Err(_) => html.clone(),
            };
            let mut cands = alt_line_paths(&full, &path);
            if cands.is_empty() {
                if let Some(id) = play_detail_id(&path) {
                    let detail_url = format!("{}/detail/{}.html", b, id);
                    if let Ok(page) = fetch_around(&detail_url, "watch", "episode-list").await {
                        cands = alt_line_paths(&page, &path);
                    }
                }
            }
            cands.truncate(12);
            for cand in cands {
                let src = match fetch(&format!("{}{}", b, cand), "watch").await {
                    Ok(page) => play_source(&page),
                    Err(_) => continue,
                };
                if is_media_url(&src) {
                    grain_pdk::log(
                        grain_pdk::LogLevel::Info,
                        &format!("[dushe3] fallback line ok: {}", cand),
                    );
                    return Ok(result(&src));
                }
            }

            Err(Error::msg(format!(
                "no playable m3u8/mp4 source for {}",
                target
            )))
        }
    })
    .await
}

fn result(src: &str) -> Value {
    json!({
        "url": src,
        "headers": {
            "Referer": format!("{}/", base()),
            "User-Agent": UA,
        },
    })
}

// ---------------------------------------------------------------------------
// ABI 导出
// ---------------------------------------------------------------------------

#[plugin_fn]
pub async fn latest(page: u32) -> Result<Value> {
    do_latest(page).await
}

#[plugin_fn]
pub async fn category(cat: String, page: u32) -> Result<Value> {
    do_category(&cat, page).await
}

#[plugin_fn]
pub async fn search(keyword: String) -> Result<Value> {
    do_search(&keyword).await
}

#[plugin_fn]
pub async fn detail(url: String) -> Result<Value> {
    do_detail(&url).await
}

#[plugin_fn]
pub async fn watch(url: String) -> Result<Value> {
    do_watch(&url).await
}

/// 私有导出：注入 cdndefend cookie（宿主在插件设置里保存后调用）。
/// 入参为空串表示清除。返回 `{"ok":true}`。
#[no_mangle]
pub extern "C" fn set_cookie(ptr: i32) -> i32 {
    let raw = unsafe { grain_pdk::take_abi_string(ptr) };
    let v = raw.trim();
    // 允许直接粘贴整段 Cookie 头，统一抽出 cdndefend_js_cookie=...
    let cookie = v
        .split(';')
        .map(str::trim)
        .find(|p| p.starts_with("cdndefend_js_cookie="))
        .map(|p| p.to_string())
        .unwrap_or_else(|| {
            if v.starts_with("cdndefend_js_cookie=") {
                v.to_string()
            } else {
                String::new()
            }
        });
    COOKIE.with(|c| *c.borrow_mut() = cookie);
    grain_pdk::alloc_abi_bytes(b"{\"ok\":true}")
}

// ---------------------------------------------------------------------------
// 基准导出（仅 --features bench；用于测量解析大页面消耗的 fuel，不进发布产物）
// ---------------------------------------------------------------------------

#[cfg(feature = "bench")]
#[no_mangle]
pub extern "C" fn __bench_items(html_ptr: i32) -> i32 {
    let html = unsafe { grain_pdk::take_abi_string(html_ptr) };
    parse_items(&html, base()).len() as i32
}

#[cfg(feature = "bench")]
#[no_mangle]
pub extern "C" fn __bench_detail(html_ptr: i32) -> i32 {
    let html = unsafe { grain_pdk::take_abi_string(html_ptr) };
    map_detail(&html, "0", base()).to_string().len() as i32
}

#[cfg(feature = "bench")]
#[no_mangle]
pub extern "C" fn __bench_watch(html_ptr: i32) -> i32 {
    let html = unsafe { grain_pdk::take_abi_string(html_ptr) };
    play_source(&html).len() as i32
}

#[cfg(feature = "bench")]
#[no_mangle]
pub extern "C" fn __bench_search(html_ptr: i32) -> i32 {
    let html = unsafe { grain_pdk::take_abi_string(html_ptr) };
    parse_search(&html, base()).len() as i32
}

/// 从宿主信封 `{"status":200,"headers":{...},"body":"..."}` 里取出 body
/// **原始转义文本**（不建 serde 树、不反转义）。
///
/// 1.4 MB 的播放页用 serde 建树要 70M fuel，逐字节反转义要 120M，都吃光
/// 宿主 1e8 的预算。这里只做一次线性定位，后续按需反转义窗口。
fn raw_body(envelope: &str) -> Result<(i64, &str)> {
    // 全部走字节级定位：str::find 在 wasm 下约 73 fuel/字节，
    // 1.4 MB 信封扫一次就 70M，远超宿主单次 1e8 预算的合理占比。
    let hay = envelope.as_bytes();

    // status / code 都在信封头部，限定前缀查找（大页面里避免全信封扫描）。
    let prefix = &envelope[..head(envelope, 4096).len()];
    let phay = prefix.as_bytes();
    let status = find_bytes(phay, b"\"status\":", 0).and_then(|i| {
        let r = &envelope[i + 9..];
        let r = r.trim_start();
        let end = r
            .as_bytes()
            .iter()
            .position(|b| !b.is_ascii_digit())
            .unwrap_or(r.len());
        r[..end].parse::<i64>().ok()
    });

    // 错误信封：{"code":...,"message":...}（无 status）。
    if status.is_none() {
        if let Some(ci) = find_bytes(phay, b"\"code\":", 0) {
            if find_bytes(phay, b"\"message\":", 0).is_some() {
                let code = json_str(envelope, "code");
                let msg = json_str(envelope, "message");
                let _ = ci;
                return Err(Error::with_code(
                    match code.as_str() {
                        "http" => "http",
                        "abi" => "abi",
                        "fuel" => "fuel",
                        "timeout" => "timeout",
                        _ => "plugin",
                    },
                    msg,
                ));
            }
        }
    }

    let key = b"\"body\":";
    let Some(i) = find_bytes(hay, key, 0) else {
        return Err(Error::with_code("abi", "host envelope missing body"));
    };
    let mut start = i + key.len();
    while start < hay.len() && (hay[start] as char).is_ascii_whitespace() {
        start += 1;
    }
    if start >= hay.len() || hay[start] != b'"' {
        return Err(Error::with_code(
            "abi",
            "host envelope body is not a string",
        ));
    }
    start += 1;

    // 宿主信封的键序固定为 status → body → headers（Dart jsonEncode 保序），
    // 所以 body 的结束引号紧邻末尾的 `","headers":`。从尾部倒查几千字节即可，
    // 不必扫完整 1.4 MB（正查要 80M fuel）。
    const SUFFIX: &[u8] = b"\",\"headers\":";
    let end = rfind_bytes(hay, SUFFIX)
        .ok_or_else(|| Error::with_code("abi", "host envelope missing headers suffix"))?;
    if end < start {
        return Err(Error::with_code("abi", "host envelope body inverted"));
    }
    Ok((status.unwrap_or(0), &envelope[start..end]))
}

/// 反转义 JSON 字符串内容（批量拷贝非转义段）。
fn unescape_json(raw: &str) -> String {
    // 绝大多数 HTML 段没有转义：一次 memchr 扫描即可判定，未命中直接借用。
    let b = raw.as_bytes();
    const BACKSLASH: u8 = 0x5C;
    let Some(mut i) = find_byte(b, 0, BACKSLASH) else {
        return raw.to_string();
    };
    let mut out = Vec::with_capacity(b.len());
    let mut run = 0;
    loop {
        out.extend_from_slice(&b[run..i]);
        i += 1;
        if i >= b.len() {
            break;
        }
        match b[i] {
            b'n' => out.push(b'\n'),
            b'r' => out.push(b'\r'),
            b't' => out.push(b'\t'),
            b'b' => out.push(0x08),
            b'f' => out.push(0x0C),
            b'"' => out.push(b'"'),
            b'\\' => out.push(b'\\'),
            b'/' => out.push(b'/'),
            b'u' => {
                let cp = hex4(&b[i + 1..]);
                i += 4;
                if (0xD800..0xDC00).contains(&cp)
                    && i + 6 < b.len()
                    && b[i + 1] == b'\\'
                    && b[i + 2] == b'u'
                {
                    let lo = hex4(&b[i + 3..]);
                    i += 6;
                    let c = 0x10000
                        + (((cp - 0xD800) as u32) << 10)
                        + (lo as u32).saturating_sub(0xDC00);
                    push_char(&mut out, char::from_u32(c).unwrap_or('\u{FFFD}'));
                } else {
                    push_char(&mut out, char::from_u32(cp as u32).unwrap_or('\u{FFFD}'));
                }
            }
            other => out.push(other),
        }
        i += 1;
        run = i;
        match find_byte(b, i, BACKSLASH) {
            Some(next) => i = next,
            None => break,
        }
    }
    if run < b.len() {
        out.extend_from_slice(&b[run..]);
    }
    String::from_utf8(out).unwrap_or_default()
}

fn hex4(b: &[u8]) -> u16 {
    let mut v: u16 = 0;
    for &byte in b.iter().take(4) {
        let d = match byte {
            c @ b'0'..=b'9' => c - b'0',
            c @ b'a'..=b'f' => c - b'a' + 10,
            c @ b'A'..=b'F' => c - b'A' + 10,
            _ => return v,
        };
        v = (v << 4) | d as u16;
    }
    v
}

fn push_char(out: &mut Vec<u8>, c: char) {
    let mut buf = [0u8; 4];
    out.extend_from_slice(c.encode_utf8(&mut buf).as_bytes());
}

/// 取 `s` 的前 `n` 字节（对齐到字符边界）。
fn head(s: &str, n: usize) -> &str {
    if s.len() <= n {
        return s;
    }
    let mut cut = n;
    while cut > 0 && !s.is_char_boundary(cut) {
        cut -= 1;
    }
    &s[..cut]
}

/// 取 `s` 的最后 `n` 字节（对齐到字符边界）。
fn tail(s: &str, n: usize) -> &str {
    if s.len() <= n {
        return s;
    }
    let mut cut = s.len() - n;
    while cut < s.len() && !s.is_char_boundary(cut) {
        cut += 1;
    }
    &s[cut..]
}

/// bench：模拟 fetch_around 的窗口策略，返回实际反转义的字节数。
#[cfg(feature = "bench")]
#[no_mangle]
pub extern "C" fn __bench_window(ptr: i32) -> i32 {
    let raw = unsafe { grain_pdk::take_abi_string(ptr) };
    let Ok((_, body_raw)) = raw_body(&raw) else {
        return -1;
    };
    let marker = if body_raw.contains("const playSource") {
        "const playSource"
    } else {
        "episode-list"
    };
    let mut size = 256 * 1024;
    loop {
        let t = tail(body_raw, size);
        if t.contains(marker) {
            return unescape_json(t).len() as i32;
        }
        let h = head(body_raw, size);
        if h.contains(marker) {
            return unescape_json(h).len() as i32;
        }
        if size >= body_raw.len() {
            return unescape_json(body_raw).len() as i32;
        }
        size = (size * 2).min(body_raw.len());
    }
}

#[cfg(feature = "bench")]
#[no_mangle]
pub extern "C" fn __bench_locate(ptr: i32) -> i32 {
    let raw = unsafe { grain_pdk::take_abi_string(ptr) };
    match raw_body(&raw) {
        Ok((_, b)) => b.len() as i32,
        Err(_) => -1,
    }
}

#[cfg(feature = "bench")]
#[no_mangle]
pub extern "C" fn __bench_envelope(ptr: i32) -> i32 {
    let raw = unsafe { grain_pdk::take_abi_string(ptr) };
    match raw_body(&raw) {
        Ok((_, b)) => unescape_json(b).len() as i32,
        Err(_) => -1,
    }
}

#[cfg(feature = "bench")]
#[no_mangle]
pub extern "C" fn __bench_pow(ptr: i32) -> i32 {
    let challenge = unsafe { grain_pdk::take_abi_string(ptr) };
    match pow::solve(&challenge, 2_000_000) {
        Some(i) => i as i32,
        None => -1,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detail_id_forms() {
        assert_eq!(
            detail_id("https://www.dushe3.app/detail/23545.html"),
            "23545"
        );
        assert_eq!(detail_id("/detail/172932.html"), "172932");
        assert_eq!(detail_id("172932"), "172932");
        assert_eq!(detail_id(""), "");
    }

    #[test]
    fn absolute_joins() {
        assert_eq!(
            absolute_in("/detail/1.html", "https://www.dushe3.app"),
            format!("{}/detail/1.html", base())
        );
        assert_eq!(
            absolute_in("//cdn.x/a.jpg", "https://www.dushe3.app"),
            "https://cdn.x/a.jpg"
        );
        assert_eq!(
            absolute_in("https://a/b", "https://www.dushe3.app"),
            "https://a/b"
        );
    }

    #[test]
    fn items_parse() {
        let html = r#"<div class="module-item">
            <a href="/detail/23545.html" class="v-item">
              <div class="v-item-main"><div class="v-item-cover" id="itemCoverImg">
                <img class="lazy" data-original="https://vf.example/vod_pc_static_dsdy/images/p/logo_placeholder_vertical.png" title="可可影视 kekys.com" id="noneCoverImg">
                <img class="lazy" data-original="/vod1/cover/a.jpg">
              </div>
              <div class="v-item-bottom"><span>更新HD</span></div></div>
              <div class="v-item-footer"><div class="v-item-title" style="display: none">广告</div>
                <div class="v-item-title">魔兽</div></div>
            </a></div><div class="module-item">"#;
        let items = parse_items(html, "https://www.dushe3.app");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["title"], "魔兽");
        assert_eq!(items[0]["update"], "更新HD");
        assert!(items[0]["cover"]
            .as_str()
            .unwrap()
            .ends_with("/vod1/cover/a.jpg"));
    }

    #[test]
    fn detail_parses_title_desc_episodes() {
        let html = r##"
        <img data-original="/vod1/cover/m.webp">
        <div class="detail-title"><strong>𝕜𝕜𝕪𝕤</strong><strong>泥面人</strong><strong>𝕜𝕜𝕪𝕤</strong></div>
        <div class="detail-desc"><p>简介正文</p></div>
        <a href="#" class="source-item source-item-active"><span class="source-item-label">超清2</span></a>
        <a href="#" class="source-item"><span class="source-item-label">FF线路</span></a>
        <div class="episode-list" style="">
          <a href="/play/337538-35-3699991.html" class="episode-item"><span>TC</span></a>
        </div>
        <div class="episode-list" style="display: none;">
          <a href="/play/337538-43-2591986.html" class="episode-item"><span>HD</span></a>
        </div>"##;
        let d = map_detail(html, "337538", "https://www.dushe3.app");
        assert_eq!(d["title"], "泥面人");
        assert_eq!(d["description"], "简介正文");
        let eps = d["episodes"].as_array().unwrap();
        assert_eq!(eps.len(), 1);
        assert_eq!(eps[0]["title"], "TC");
        assert!(eps[0]["url"]
            .as_str()
            .unwrap()
            .contains("/play/337538-35-3699991.html"));
        // playlines 返回全部线路，名称与 episode-list 按顺序对应。
        let lines = d["playlines"].as_array().unwrap();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0]["name"], "超清2");
        assert_eq!(lines[1]["name"], "FF线路");
        assert_eq!(lines[1]["episodes"].as_array().unwrap().len(), 1);
        assert!(lines[1]["episodes"][0]["url"]
            .as_str()
            .unwrap()
            .contains("/play/337538-43-2591986.html"));
    }

    #[test]
    fn play_source_extracts_m3u8() {
        let html = r#"function gogogo() {
            const playSource = {
                src: "https://cdn.example.com/a/index.m3u8",
                type: "application/x-mpegURL",
            };"#;
        assert_eq!(play_source(html), "https://cdn.example.com/a/index.m3u8");
        assert!(is_media_url(&play_source(html)));
    }

    #[test]
    fn resource_script_parses_candidates_and_heartbeat() {
        let src = r#"import { DomainChecker } from "./DomainChecker.min.js";
export const resourceDomainChecker = new DomainChecker({
  domains: [
    "https://vres.crw279.com/",
    "https://cdn-next.example:8443",
    "https://vres.crw279.com",
  ],
  heartbeatPath: "/vod1/heartbeat.check",
}).start();"#;
        let (domains, hb) = parse_resource_script(src).unwrap();
        assert_eq!(
            domains,
            vec![
                "https://vres.crw279.com".to_string(),
                "https://cdn-next.example:8443".to_string()
            ]
        );
        assert_eq!(hb.as_deref(), Some("/vod1/heartbeat.check"));
        assert!(parse_resource_script("var x = 1;").is_none());
        assert!(parse_resource_script("domains: []").is_none());
    }

    #[test]
    fn resource_script_discovered_from_homepage_script_tag() {
        let html = r#"<script src="https://vf.crw279.com/vod_pc_static_dsdy/js/LazyImageLoader.min.js?ver=2342423"></script>"#;
        assert_eq!(
            discover_resource_script_from_home(html, "https://www.dushe3.app/").as_deref(),
            Some(
                "https://vf.crw279.com/vod_pc_static_dsdy/js/resourceDomainChecker.js?ver=2342423"
            )
        );
        let rel = r#"<script src="/static/js/LazyImageLoader.min.js"></script>"#;
        assert_eq!(
            discover_resource_script_from_home(rel, "https://www.dushe3.app/").as_deref(),
            Some("https://www.dushe3.app/static/js/resourceDomainChecker.js")
        );
        assert!(
            discover_resource_script_from_home("<html></html>", "https://www.dushe3.app/")
                .is_none()
        );
    }

    #[test]
    fn resource_url_uses_selected_base() {
        assert_eq!(
            resource_url_with_base("/vod1/a.jpg", "https://cdn-next.example"),
            "https://cdn-next.example/vod1/a.jpg"
        );
        assert_eq!(
            resource_url_with_base("https://vf.example/x.png", "https://cdn-next.example"),
            "https://vf.example/x.png"
        );
    }

    #[test]
    fn covers_use_resource_host() {
        // 页面里的封面是 /vod1/... 相对路径；直接拼站点域名会 403，
        // 必须走选出的资源主机。绝对地址（vf CDN）原样保留。
        assert_eq!(
            resource_url_with_base("/vod1/vod/cover/a.jpg", "https://vres.crw279.com"),
            "https://vres.crw279.com/vod1/vod/cover/a.jpg"
        );
        assert_eq!(
            resource_url_with_base("/vod1/vod/cover/a.jpg", ""),
            "/vod1/vod/cover/a.jpg"
        );
        assert_eq!(resource_url("//cdn.x/a.jpg"), "https://cdn.x/a.jpg");
        assert_eq!(
            resource_url("https://vf.jzxjlj.com/x/a.png"),
            "https://vf.jzxjlj.com/x/a.png"
        );
        assert_eq!(resource_url(""), "");
    }

    #[test]
    fn alt_line_paths_pick_same_episode_by_data_index() {
        let html = r#"
        <div class="episode-list" style="">
          <a href="/play/122745-41-8197811.html" class="episode-item" data-index="1"><span>1</span></a>
          <a href="/play/122745-41-8197812.html" class="episode-item episode-item-active" data-index="2"><span>2</span></a>
        </div>
        <div class="episode-list" style="display:none">
          <a href="/play/122745-35-8203853.html" class="episode-item" data-index="1"><span>1</span></a>
          <a href="/play/122745-35-8203854.html" class="episode-item" data-index="2"><span>2</span></a>
        </div>
        <div class="episode-list" style="display:none">
          <a href="/play/122745-27-750385.html" class="episode-item" data-index="1"><span>1</span></a>
        </div>"#;
        let v = alt_line_paths(html, "/play/122745-41-8197812.html");
        assert_eq!(v, vec!["/play/122745-35-8203854.html"]);
        // 入参是完整 URL 或旧镜像域名也能匹配。
        let v = alt_line_paths(html, "https://www.dushe1.app/play/122745-41-8197812.html");
        assert_eq!(v, vec!["/play/122745-35-8203854.html"]);
    }

    #[test]
    fn alt_line_paths_single_episode_lists() {
        // 单集剧：每条线路的列表只有 1 项，data-index 都是 1。
        let html = r#"
        <div class="episode-list" style="">
          <a href="/play/337521-35-3699976.html" class="episode-item episode-item-active" data-index="1"><span>TC</span></a>
        </div>
        <div class="episode-list" style="display:none">
          <a href="/play/337521-4-2131948.html" class="episode-item" data-index="1"><span>TC中</span></a>
        </div>"#;
        let v = alt_line_paths(html, "/play/337521-35-3699976.html");
        assert_eq!(v, vec!["/play/337521-4-2131948.html"]);
        // 当前页不在列表里时按激活项兜底。
        let v = alt_line_paths(html, "/play/999-1-1.html");
        assert_eq!(v.len(), 2);
        assert!(v.contains(&"/play/337521-4-2131948.html".to_string()));
    }

    #[test]
    fn play_detail_id_extracts() {
        assert_eq!(
            play_detail_id("/play/337521-35-3699976.html").as_deref(),
            Some("337521")
        );
        assert_eq!(play_detail_id("/detail/1.html"), None);
    }

    #[test]
    fn path_of_normalizes() {
        assert_eq!(
            path_of("https://www.dushe4.app/detail/1.html").unwrap(),
            "/detail/1.html"
        );
        assert_eq!(path_of("/play/1-2-3.html").unwrap(), "/play/1-2-3.html");
        // 未知域名：仍按 scheme 之后的部分取 path。
        assert_eq!(
            path_of("https://old.example/play/1-2-3.html").unwrap(),
            "/play/1-2-3.html"
        );
    }

    #[test]
    fn search_items_parse() {
        let html = r#"<a href="/detail/172932.html" class="search-result-item">
            <div class="search-result-item-ctn"><div class="search-result-item-pic">
              <img data-original="/vod1/cover/s.jpg"></div>
              <div class="search-result-item-main" id="vodInfo">
                <div class="title">斗罗大陆2绝世唐门</div>
              </div></div></a>"#;
        let items = parse_search(html, "https://www.dushe3.app");
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["title"], "斗罗大陆2绝世唐门");
    }
}
