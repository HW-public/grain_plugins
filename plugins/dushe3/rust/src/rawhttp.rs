//! 绕过 PDK `http()` 的信封解包：PDK 用 serde 把整个响应建成 Value 树，
//! 1.5 MB 播放页光这一步就烧掉 70M fuel（宿主单次调用预算 1e8）。
//!
//! 这里自己调 `grain_http_request` / `grain_event_wait`，拿到原始 JSON 后
//! 只定位 `"body":"` 并返回**未反转义**的正文片段，交给调用方按窗口反转义。

use std::future::Future;
use std::pin::Pin;
use std::task::{Context, Poll};

use grain_pdk::{Error, Result};

#[cfg(target_arch = "wasm32")]
#[link(wasm_import_module = "grain")]
extern "C" {
    fn grain_http_request(req_ptr: i32, req_len: i32) -> i32;
    fn grain_event_wait(handle: i32, buf_ptr: i32, buf_cap: i32) -> i32;
}

/// 非 wasm 目标（cargo test）走不到这些函数；提供桩避免链接失败。
#[cfg(not(target_arch = "wasm32"))]
unsafe fn grain_http_request(_: i32, _: i32) -> i32 {
    panic!("wasm-only host import")
}
#[cfg(not(target_arch = "wasm32"))]
unsafe fn grain_event_wait(_: i32, _: i32, _: i32) -> i32 {
    panic!("wasm-only host import")
}

const INITIAL_CAP: usize = 64 * 1024;
const MAX_CAP: usize = 4 * 1024 * 1024;

/// 最小 JSON 字符串转义（URL 里只有 ASCII 与少量特殊字符）。
fn json_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// 一次宿主 HTTP 调用的 future。
struct RawCall {
    handle: i32,
    buf: Vec<u8>,
}

impl Future for RawCall {
    type Output = Result<String>;

    fn poll(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<Self::Output> {
        let this = self.get_mut();
        loop {
            let cap = this.buf.capacity();
            let n =
                unsafe { grain_event_wait(this.handle, this.buf.as_mut_ptr() as i32, cap as i32) };
            match n {
                n if n > 0 => {
                    let bytes = &this.buf[..n as usize];
                    return Poll::Ready(
                        std::str::from_utf8(bytes)
                            .map(|s| s.to_string())
                            .map_err(|e| Error::with_code("abi", format!("response utf8: {}", e))),
                    );
                }
                0 => return Poll::Pending,
                -1 => {
                    let next = (cap * 2).min(MAX_CAP);
                    if next == cap {
                        return Poll::Ready(Err(Error::with_code(
                            "abi",
                            "host response exceeds 4 MiB",
                        )));
                    }
                    this.buf = vec![0u8; next];
                    // 宿主已完成，换大缓冲后立即重试。
                }
                -2 => {
                    return Poll::Ready(Err(Error::with_code(
                        "abi",
                        "unknown or expired host handle",
                    )))
                }
                other => {
                    return Poll::Ready(Err(Error::with_code(
                        "abi",
                        format!("grain_event_wait returned {}", other),
                    )))
                }
            }
        }
    }
}

/// 发起 GET，返回宿主原始响应 JSON（`{"status":..,"body":".."}` 或错误信封）。
pub async fn get_raw(url: &str, headers_json: &str) -> Result<String> {
    let req = format!(
        "{{\"url\":{},\"method\":\"GET\",\"headers\":{},\"body\":\"\"}}",
        json_escape(url),
        headers_json
    );
    let ptr = grain_pdk::alloc_abi_bytes(req.as_bytes());
    if ptr <= 0 {
        return Err(Error::with_code("abi", "ABI heap exhausted for request"));
    }
    let handle = unsafe { grain_http_request(ptr, req.len() as i32) };
    // 宿主同步读取参数，立即释放。
    unsafe { grain_pdk::take_abi_string(ptr) };
    if handle < 0 {
        return Err(Error::with_code("abi", "http request rejected"));
    }
    RawCall {
        handle,
        buf: vec![0u8; INITIAL_CAP],
    }
    .await
}
