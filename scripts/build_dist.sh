#!/usr/bin/env bash
# 构建 grain 插件 wasm 产物、签名并生成 dist/manifest.json。
#
# 用法：
#   TAG=v0.1.0 PLUGIN_SIGNING_KEY=/path/to/plugin-signing.pem bash scripts/build_dist.sh
#
# 环境变量：
#   TAG                 必填，发布 tag（如 v0.1.0），用于拼接 release 下载 URL
#   PLUGIN_SIGNING_KEY  必填，Ed25519 私钥 PKCS#8 PEM 文件路径（绝不入库）
#   CARGO_TARGET_DIR    可选，cargo 目标目录（默认 target）
set -euo pipefail

: "${TAG:?TAG is required (e.g. v0.1.0)}"
: "${PLUGIN_SIGNING_KEY:?PLUGIN_SIGNING_KEY is required (path to Ed25519 PKCS#8 PEM)}"

for bin in openssl sha256sum xxd node npx; do
    command -v "$bin" >/dev/null 2>&1 || {
        echo "error: required command not found: $bin" >&2
        if [ "$bin" = node ] || [ "$bin" = npx ]; then
            echo "hint: TS plugins need Node.js 20+ (npx comes with npm)" >&2
        fi
        exit 1
    }
done

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

DIST="$ROOT/dist"
TARGET_DIR="${CARGO_TARGET_DIR:-$ROOT/target}/wasm32-unknown-unknown/release"

# Rust 插件存在时才要求 cargo（纯 TS 场景可省略工具链）。
HAS_RUST=0
for d in "$ROOT"/plugins/*/rust; do
    [ -d "$d" ] && HAS_RUST=1 && break
done
if [ "$HAS_RUST" -eq 1 ]; then
    command -v cargo >/dev/null 2>&1 || {
        echo "error: rust plugins found but cargo is not installed (rustup + wasm32-unknown-unknown)" >&2
        exit 1
    }
fi

# TS 插件构建依赖 pdk-as 的本地依赖（asc 0.28.20）。
if [ ! -x "$ROOT/pdk-as/node_modules/.bin/asc" ]; then
    echo "error: pdk-as dependencies missing; run: cd pdk-as && npm ci" >&2
    exit 1
fi

# python3 在 Windows Git Bash 下可能是应用商店占位符，必须实际执行一次再判定。
PYTHON=""
for cand in python3 python py; do
    if command -v "$cand" >/dev/null 2>&1 && "$cand" -c 'import sys' >/dev/null 2>&1; then
        PYTHON="$cand"
        break
    fi
done
if [ -z "$PYTHON" ]; then
    echo "error: python (3.x) not found" >&2
    exit 1
fi

# 清单含中文名：强制 Python 以 UTF-8 读写，避免 Windows 控制台代码页污染 TSV。
export PYTHONUTF8=1
export PYTHONIOENCODING=utf-8

if [ "$HAS_RUST" -eq 1 ]; then
    echo "==> cargo build --release --target wasm32-unknown-unknown"
    cargo build --release --target wasm32-unknown-unknown
fi

echo "==> AssemblyScript plugins (pdk-as)"
for dir in "$ROOT"/plugins/*/ts; do
    [ -d "$dir" ] || continue
    plugin="$(basename "$(dirname "$dir")")"
    out="$dir/build/plugin_${plugin//-/_}_ts.wasm"
    mkdir -p "$dir/build"
    bash "$ROOT/pdk-as/build.sh" "$dir/index.ts" "$out"
done

# V动漫多线路回归探针：真实 wasm + 假宿主响应，锁定「每次 step 最多
# 发起一个 HTTP」。失败即中断发布，避免 fuel 回归再次进入 Release。
echo "==> vdm8 watch state-machine probe"
node "$ROOT/scripts/probe_vdm8_watch.mjs" \
    "$ROOT/plugins/vdm8/ts/build/plugin_vdm8_ts.wasm"

# 360资源分类探针：category 走 ajax/data JSON 接口，校验单次请求、
# 多域名故障转移与未知分类错误。
echo "==> 360zy category state-machine probe"
node "$ROOT/scripts/probe_360zy_category.mjs" \
    "$ROOT/plugins/360zy/ts/build/plugin_360zy_ts.wasm"

# dushe3 探针：每步最多一个 HTTP + 1 MiB 以上页面走窗口解析 + 850 挑战页
# 给出明确错误。这三条任一回归都会让插件在真机上直接失败。
echo "==> dushe3 state-machine probe"
node "$ROOT/scripts/probe_dushe3.mjs" \
    "$TARGET_DIR/plugin_dushe3.wasm"

rm -rf "$DIST"
mkdir -p "$DIST"

PUBKEY_HEX="$(tr -d '[:space:]' < "$ROOT/keys/public.hex")"
if [ "${#PUBKEY_HEX}" -ne 64 ]; then
    echo "error: keys/public.hex must contain 32-byte hex (64 chars), got ${#PUBKEY_HEX}" >&2
    exit 1
fi

TMPDIR_BUILD="$(mktemp -d)"
trap 'rm -rf "$TMPDIR_BUILD"' EXIT

# ---- 插件自动发现：不需要在此维护插件清单 ----
# 目录约定 plugins/<插件名>/<语言>/；元数据以插件源码为唯一事实来源：
#   rust/  -> 编译产物 grain.metadata custom section（scripts/meta_row.py）
#   ts/    -> 实例化后读 metadata_json 导出（scripts/meta_ts.mjs）
# 新增插件只需建目录与源码，本脚本零修改。清单行字段：
#   源 wasm | 产物文件名 | package | name | version | site | impl
ROWS="$TMPDIR_BUILD/rows.tsv"
: > "$ROWS"

echo "==> collect plugin metadata (auto-discovery)"
for dir in "$ROOT"/plugins/*/rust; do
    [ -d "$dir" ] || continue
    plugin="$(basename "$(dirname "$dir")")"
    crate="$(sed -n 's/^name = "\(.*\)"/\1/p' "$dir/Cargo.toml" | head -n1)"
    if [ -z "$crate" ]; then
        echo "error: cannot read [package] name from $dir/Cargo.toml" >&2
        exit 1
    fi
    wasm="$TARGET_DIR/${crate//-/_}.wasm"
    "$PYTHON" "$ROOT/scripts/meta_row.py" \
        --wasm "$wasm" --plugin "$plugin" --impl rust >> "$ROWS"
done

for dir in "$ROOT"/plugins/*/ts; do
    [ -d "$dir" ] || continue
    plugin="$(basename "$(dirname "$dir")")"
    wasm="$dir/build/plugin_${plugin//-/_}_ts.wasm"
    meta="$(node "$ROOT/scripts/meta_ts.mjs" "$wasm")" || exit 1
    "$PYTHON" "$ROOT/scripts/meta_row.py" \
        --wasm "$wasm" --plugin "$plugin" --impl ts --json "$meta" >> "$ROWS"
done

if [ ! -s "$ROWS" ]; then
    echo "error: no plugins discovered under $ROOT/plugins" >&2
    exit 1
fi

ENTRIES="$TMPDIR_BUILD/entries.tsv"
: > "$ENTRIES"

while IFS=$'\t' read -r src_wasm file_name package name version site impl icon; do
    if [ ! -f "$src_wasm" ]; then
        echo "error: missing build artifact: $src_wasm" >&2
        exit 1
    fi
    cp "$src_wasm" "$DIST/$file_name"

    sha256="$(sha256sum "$DIST/$file_name" | awk '{print $1}')"

    # 签名消息（UTF-8，无分隔空白、无结尾换行）：{package}|{version}|{sha256}
    msg="$package|$version|$sha256"
    printf '%s' "$msg" > "$TMPDIR_BUILD/message.bin"

    openssl pkeyutl -sign -rawin \
        -inkey "$PLUGIN_SIGNING_KEY" \
        -in "$TMPDIR_BUILD/message.bin" \
        -out "$TMPDIR_BUILD/signature.bin"
    signature="$(xxd -p "$TMPDIR_BUILD/signature.bin" | tr -d '\n')"

    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
        "$package" "$name" "$version" "$file_name" "$sha256" "$signature" "$site" "$impl" "$icon" >> "$ENTRIES"

    echo "    $file_name  sha256=$sha256"
done < "$ROWS"

"$PYTHON" - "$ENTRIES" "$TAG" "$DIST/manifest.json" "$ROOT" <<'PY'
import datetime
import json
import os
import subprocess
import sys

entries_path, tag, out_path, repo = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]


def git(*args):
    # 强制 git 以 UTF-8 输出（Windows 默认按控制台代码页，提交信息会乱码）。
    env = dict(os.environ, LC_ALL="C.UTF-8", LANG="C.UTF-8")
    try:
        out = subprocess.run(
            ["git", "-C", repo, "-c", "i18n.logOutputEncoding=UTF-8", *args],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            check=True, env=env,
        )
        return out.stdout.strip()
    except Exception:
        return ""


# 版本元数据：tag 决定 distVersion；commit/branch 供历史追溯。
# 只有 v* 是正式版本发布，其他 TAG（本地试构建）不构成可追溯版本。
commit = git("rev-parse", "HEAD")
commit_short = commit[:7] if commit else ""
branch = git("rev-parse", "--abbrev-ref", "HEAD")
subject = git("log", "-1", "--pretty=%s")
is_versioned = tag.startswith("v")

plugins = []
seen_packages = set()
with open(entries_path, encoding="utf-8") as fh:
    for line in fh:
        line = line.rstrip("\n")
        if not line:
            continue
        package, name, version, file_name, sha256, signature, site, impl, icon = line.split("\t")
        if package in seen_packages:
            sys.exit(f"error: duplicate package id in manifest: {package}")
        seen_packages.add(package)
        plugins.append({
            "package": package,
            "name": name,
            "version": version,
            "site": site,
            "impl": impl,
            "icon": icon,
            "file": file_name,
            "url": (
                "https://github.com/HW-public/grain_plugins/releases/download/"
                f"{tag}/{file_name}"
            ),
            "sha256": sha256,
            "signature": signature,
        })

# 已下架清单（仓库根 delisted.json）：不再参与构建/分发，但清单里保留记录，
# 供已安装旧版本的用户在扩展管理里看到「已下架」并卸载。
delisted = []
delisted_path = os.path.join(repo, "delisted.json")
if os.path.exists(delisted_path):
    try:
        with open(delisted_path, encoding="utf-8") as fh:
            raw_delisted = json.load(fh)
    except json.JSONDecodeError as e:
        sys.exit(f"error: invalid delisted.json: {e}")
    if not isinstance(raw_delisted, list):
        sys.exit("error: delisted.json must be a JSON array")
    seen_delisted = set()
    for entry in raw_delisted:
        if not isinstance(entry, dict):
            sys.exit("error: delisted.json entries must be objects")
        d_package = str(entry.get("package", "")).strip()
        if not d_package:
            sys.exit("error: delisted.json entry missing package")
        if d_package in seen_delisted:
            sys.exit(f"error: duplicate package in delisted.json: {d_package}")
        if d_package in seen_packages:
            sys.exit(f"error: package both built and delisted: {d_package}")
        seen_delisted.add(d_package)
        delisted.append({
            "package": d_package,
            "name": str(entry.get("name", "")),
            "reason": str(entry.get("reason", "")),
        })

manifest = {
    "schema": 1,
    "distVersion": tag,
    "versioned": is_versioned,
    "commit": commit,
    "commitShort": commit_short,
    "branch": branch,
    "subject": subject,
    "generatedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "plugins": plugins,
    "delisted": delisted,
}

with open(out_path, "w", encoding="utf-8", newline="\n") as fh:
    json.dump(manifest, fh, ensure_ascii=False, indent=2)
    fh.write("\n")
PY

printf '%s\n' "$PUBKEY_HEX" > "$DIST/public.hex"

# raw/ 镜像已废弃：插件改从 GitHub Release 附件分发，不再维护 raw/ 目录。
# dist/manifest.json 中的 url 字段保持 Release 地址（build_dist.sh 生成时
# 已按 TAG 拼接 releases/download/...，无需再改写）。

rm -f "$TMPDIR_BUILD/message.bin" "$TMPDIR_BUILD/signature.bin"

echo "==> dist ready:"
ls -l "$DIST"
echo "==> manifest: $DIST/manifest.json"
