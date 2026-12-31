# grain_plugins

grain 引擎插件分发仓库：集中托管插件源码，CI 编译为 WebAssembly、用 Ed25519 签名，
并以 GitHub Release 发布 wasm 产物与 `manifest.json` 清单。

宿主侧按以下固定地址拉取清单，校验 sha256 与签名后再安装：

```
https://github.com/HW-public/grain_plugins/releases/latest/download/manifest.json
```

发布只有一个入口：在 `main` 上人工打 `v*` tag，`release.yml` 构建、签名并生成**不可变**的
版本 Release。`releases/latest` 由 GitHub 自动解析到最新的正式版本，宿主无需知道具体版本号。

## 目录结构

```
grain_plugins/
├── Cargo.toml                 # Rust workspace（members 指向 plugins/*/rust）
├── .cargo/config.toml         # crates.io 镜像 + Windows 下 rust-lld 链接器
├── keys/public.hex            # 签名公钥（32 字节 hex，单行）
├── delisted.json              # 已下架插件记录（package/name/reason），写进清单 delisted[]
├── plugins/                   # 插件目录：一个插件一个目录，语言是实现子目录
│   ├── 360zy/ts/              # 360资源（TS），入口 index.ts
│   ├── 77dpw/ts/              # 66大片网（TS），入口 index.ts
│   ├── dushe3/rust/           # 毒蛇电影（Rust），Cargo.toml + src/lib.rs
│   ├── jisuzhuiju/ts/         # 极速追剧（TS），入口 index.ts
│   ├── kankanya/ts/           # 看看鸭（TS），入口 index.ts
│   ├── moguvodw/ts/           # 蘑菇影视（TS），入口 index.ts
│   ├── monkey/ts/             # 猴影工坊（TS），入口 index.ts
│   ├── netflixgc/ts/          # 奈飞工厂（TS），入口 index.ts
│   ├── vdm8/ts/               # V动漫（TS），入口 index.ts
│   └── yingjietv/ts/          # 映界（TS），入口 index.ts
├── pdk-as/                    # AssemblyScript PDK（build.sh + src/ + probe/ + selftest/）
├── scripts/build_dist.sh      # 构建 → 签名 → 生成 manifest.json
├── .github/workflows/release.yml        # v* tag → 版本 Release（唯一发布入口）
├── target/                    # cargo 产物（不入库）
└── dist/                      # 构建产物（不入库）
```

Rust 插件通过相对路径引用 PDK：`../../../../grain_engine/pdk/rust/crates/pdk`。
因此本地构建时，仓库必须与 `grain_engine` 位于同一父目录下（CI 中由 workflow 克隆到兄弟位置）。
TS 插件不依赖 `grain_engine` 仓库，PDK 就在本仓库的 `pdk-as/`。

清单条目带 `site` 与 `impl` 字段：宿主按 `site` 分组展示、按 `package` 安装或更新。

## TypeScript / AssemblyScript 插件

仓库内置一套面向 ABI v0.2 的 AssemblyScript PDK 与九个 TS 插件：

```
grain_plugins/
├── pdk-as/                    # @grain/pdk-as
│   ├── build.sh               # 封装 asc：固定 --baseDir 并注入自定义 abort
│   ├── package.json           # assemblyscript 0.28.20
│   ├── package-lock.json      # 必须入库，CI 用 npm ci 安装
│   ├── src/                   # heap/strings/host/task/meta/index/abort
│   ├── probe/ selftest/       # 端到端探针与自检（wasm 入库作为回归证据）
│   └── README.md              # PDK 用法、模块表、ABI 约定
└── plugins/
    ├── 360zy/ts/              # 360资源（TS），入口 index.ts
    ├── 77dpw/ts/              # 66大片网（TS），入口 index.ts
    ├── jisuzhuiju/ts/         # 极速追剧（TS），入口 index.ts
    ├── kankanya/ts/           # 看看鸭（TS），入口 index.ts
    ├── moguvodw/ts/           # 蘑菇影视（TS），入口 index.ts
    ├── monkey/ts/             # 猴影工坊（TS），入口 index.ts
    ├── netflixgc/ts/          # 奈飞工厂（TS），入口 index.ts
    ├── vdm8/ts/               # V动漫（TS），入口 index.ts
    └── yingjietv/ts/          # 映界（TS），入口 index.ts
```

构建前置：Node.js 20+（`npx` 随 npm 提供）。首次构建先安装 PDK 依赖：

```bash
cd pdk-as && npm ci
```

`scripts/build_dist.sh` 调用 `bash pdk-as/build.sh` 构建全部 TS 插件，
各插件产物统一走 sha256 + Ed25519 签名并写入同一份 `manifest.json`。

| 实现 | package | name | version | wasm 文件 |
| --- | --- | --- | --- | --- |
| Rust | `dushe3.app` | 毒蛇电影 | v0.4.5 | `plugin_dushe3_rust.wasm` |
| TS | `360zy.com.ts` | 360资源 (TS) | v0.0.8 | `plugin_360zy_ts.wasm` |
| TS | `77dpw.vip` | 66大片网 | v0.0.1 | `plugin_77dpw_ts.wasm` |
| TS | `jisuzhuiju.com` | 极速追剧 | v0.0.1 | `plugin_jisuzhuiju_ts.wasm` |
| TS | `kankanya.me` | 看看鸭 | v0.1.3 | `plugin_kankanya_ts.wasm` |
| TS | `moguvodw.com` | 蘑菇影视 | v0.1.0 | `plugin_moguvodw_ts.wasm` |
| TS | `monkey-flix.com` | 猴影工坊 | v0.1.3 | `plugin_monkey_ts.wasm` |
| TS | `netflixgc.com` | 奈飞工厂 | v0.1.0 | `plugin_netflixgc_ts.wasm` |
| TS | `vdm8.com` | V动漫 | v1.1.1 | `plugin_vdm8_ts.wasm` |
| TS | `yingjietv.com` | 映界 | v0.0.1 | `plugin_yingjietv_ts.wasm` |

`360zy.com.ts` 保留 `.ts` 后缀作为 package id，避免已安装该包的用户失去更新关系。

TS 插件采用同步状态机模型：**没有 `async/await`**。宿主同步调用入口拿到 handle 后反复
调用 `take_result`，插件 `Task.step()` 每次返回 `null`（宿主能力未完成）或结果字符串。
完整用法、模块表与 ABI 约定见 [pdk-as/README.md](pdk-as/README.md)。

## Rust 插件

目前只有 `dushe3`（毒蛇电影）：站点页面最大 1.55 MB，超出 TS PDK 的 1 MiB
接收缓冲，且带 cdndefend 工作量证明反爬。实现细节与 cookie 注入方式见
[plugins/dushe3/README.md](plugins/dushe3/README.md)。

Rust 插件按目录自动发现：元数据来自 `plugin_meta!` 写入的 wasm custom section
`grain.metadata`（`scripts/meta_row.py` 直接解析，无需实例化）。

## manifest schema

`dist/manifest.json`（UTF-8，缩进 2 空格）：

```json
{
  "schema": 1,
  "distVersion": "v0.1.0",
  "versioned": true,
  "commit": "<40 位 commit sha>",
  "commitShort": "<7 位短 sha>",
  "branch": "main",
  "subject": "<生成时的 HEAD 提交标题>",
  "generatedAt": "2026-11-19T08:30:00Z",
  "plugins": [
    {
      "package": "360zy.com.ts",
      "name": "360资源 (TS)",
      "version": "v0.0.4",
      "site": "360zy.com",
      "impl": "ts",
      "file": "plugin_360zy_ts.wasm",
      "url": "https://github.com/HW-public/grain_plugins/releases/download/v0.1.0/plugin_360zy_ts.wasm",
      "sha256": "<64 位小写 hex>",
      "signature": "<128 位小写 hex>"
    }
  ],
  "delisted": [
    {"package": "qqys01.com", "name": "千千影视", "reason": "站点域名失效"}
  ]
}
```

| 字段 | 含义 |
| --- | --- |
| `schema` | 清单格式版本，当前恒为 `1` |
| `distVersion` | 本次 dist 的版本标识，等于构建时的 `TAG`（正式发布为 `v*`） |
| `versioned` | `true` 表示版本发布（`TAG` 以 `v` 开头）；本地试构建为 `false` |
| `commit` / `commitShort` | 构建时的 git 提交（历史追溯用） |
| `branch` / `subject` | 构建时的分支名与 HEAD 提交标题 |
| `generatedAt` | 生成时间，UTC，`YYYY-MM-DDTHH:MM:SSZ` |
| `package` | 插件包名，与源码 `setMeta` 的 `package` 一致 |
| `name` | 展示名 |
| `version` | 插件版本，与 `setMeta` 的 `version` 一致 |
| `file` | wasm 文件名 |
| `url` | Release 下载地址（`.../releases/download/<TAG>/<file>`） |
| `sha256` | wasm 文件的 SHA-256，小写 hex |
| `signature` | 对签名消息的 Ed25519 签名，小写 hex（64 字节） |
| `delisted[]` | 已下架插件记录（来自仓库根 `delisted.json`：`package` / `name` / `reason`）；不再构建/分发，仅供已装旧版的宿主显示「已下架」并引导卸载 |

`distVersion`/`versioned`/`commit` 等新增字段只供展示与排障；宿主只用
`plugins[]` 里的字段判更新和验签，`delisted[]` 为可选字段（旧宿主读到会忽略）。
已下架插件的源码已删除，只需把记录保留在 `delisted.json` 里；同一 package
同时出现在 `plugins[]` 与 `delisted[]` 会被构建脚本拒绝。

## 签名规则

- 算法：Ed25519（OpenSSL `pkeyutl -sign -rawin`，无额外摘要包装）。
- 私钥：PKCS#8 PEM，仅保存在本地与 CI secret 中，绝不入库。
- 公钥：32 字节裸公钥，hex 见 `keys/public.hex`，运行时随 `dist/public.hex` 一起发布。
- 签名消息为 UTF-8 字符串，无结尾换行，字段顺序与分隔符严格如下：

```
{package}|{version}|{sha256}
```

例如：

```
360zy.com.ts|v0.0.4|4f2c...（wasm 的 sha256 小写 hex）
```

宿主校验步骤：下载 wasm → 计算 sha256 → 比对清单 → 用公钥验证
`package|version|sha256` 的签名 → 通过后安装。

## 公钥

```
0280177a17a8e5bab6b77f36108f21054e9b5be46c064da961ccdd0eb636d867
```

SHA-256 指纹（对 32 字节裸公钥）：

```
afc918b1 eb5175ae 59ab3ae7 783e843a c7404316 b84dfad0 ad5c0b76 b95c26cb
```

## 新增插件

构建脚本按目录自动发现插件，**不需要修改任何脚本**：

1. 新建 `plugins/<slug>/ts/`（复制现有插件结构，入口 `index.ts`）；
   元数据以 `setMeta` 的 JSON 串为唯一事实来源
   （`package` / `name` / `version` / `webSite`）。
   `site` 默认取 `webSite` 主机名（去掉 `www.`），也可在元数据里加
   `"site": "example.com"` 显式指定。
2. Rust 插件另建 `plugins/<slug>/rust/`（`Cargo.toml` + `src/lib.rs`），
   并把 `"plugins/<slug>/rust"` 加入根 `Cargo.toml` 的 `members`；
   元数据来自 `plugin_meta!`。Rust 只在页面超过 1 MiB 或需要自建 HTTP
   通道时才用（见 `plugins/dushe3`）。
3. `package` 必须全局唯一（构建会拒绝重复）。
4. 本地跑一次 `scripts/build_dist.sh` 确认产物与签名正常；
   产物文件名自动为 `plugin_<slug>_<impl>.wasm`。
5. 在 `main` 上打 `v*` tag 触发发布（见「发布流程」）。

## 本地构建

前置：OpenSSL 3.x（带 Ed25519）、`sha256sum`、`xxd`、Python 3、Node.js 20+；
有 Rust 插件时另需 Rust stable + `wasm32-unknown-unknown`。

```bash
rustup target add wasm32-unknown-unknown   # 仅 Rust 插件需要
cd pdk-as && npm ci && cd ..

PLUGIN_SIGNING_KEY=C:/Users/WH/.grain/plugin-signing.pem \
TAG=v0.1.0-local \
bash scripts/build_dist.sh
```

产物写入 `dist/`：Rust 1 + TS 9（dushe3 / 360zy / 77dpw / jisuzhuiju / kankanya / moguvodw / monkey / netflixgc / vdm8 / yingjietv）共十个 wasm、
`manifest.json`、`public.hex`。`dist/` 每次构建前清空。
打包前会运行三个探针，失败即阻断发布：

- `scripts/probe_vdm8_watch.mjs`：V 动漫多线路 `watch`，每次 `step()` 最多一个 HTTP；
- `scripts/probe_360zy_category.mjs`：360 资源分类 `category` 走 `ajax/data` JSON 接口，
  单次请求、多域名故障转移、未知分类返回 `plugin` 错误；
- `scripts/probe_dushe3.mjs`：毒蛇电影每步最多一个 HTTP、1 MiB 以上页面走窗口解析、
  850 挑战页给出明确错误。

另有 `scripts/probe_live.mjs`：线上调试工具，不参与打包门禁。它让插件直接请求
真实网站，打印每次请求与插件结果，用于新插件开发或站点改版后排查：

```bash
node scripts/probe_live.mjs <插件.wasm> <latest|category|search|detail|watch> [参数...]
# 例：node scripts/probe_live.mjs plugins/moguvodw/ts/build/plugin_moguvodw_ts.wasm search 斗破
```

`scripts/build_dist.sh` 会自动探测 `python3` / `python` / `py`
（Windows Git Bash 下 `python3` 可能是应用商店占位符，脚本会实际执行一次确认）。
脚本同时检查 `node` / `npx` 与 `pdk-as/node_modules/.bin/asc`，任一缺失都会明确报错并提示
`cd pdk-as && npm ci`。

## 发布流程

发布只有一个入口：在 `main` 上人工打语义化 `v*` tag。

```bash
git tag v0.1.0
git push origin v0.1.0
```

`.github/workflows/release.yml` 构建、签名并创建**不可变**版本 Release：

1. 若同名 Release 已存在直接失败（版本不可变，修正必须打新 tag）；
2. 检出源码、安装依赖、从 secret 写出签名私钥；
3. 执行 `scripts/build_dist.sh`，构建全部插件（当前 Rust 1 + TS 9）；
4. 校验 `manifest.versioned == true`、`distVersion == tag`；
5. 自动生成发布说明：与上一个 `v*` tag 之间的提交列表 + 本版插件版本/哈希表；
6. 发布到该 tag 的 Release，附件为 `dist/*`。

App 从 `releases/latest/download/manifest.json` 拉取最新版本清单，清单里每个插件的
`url` 指向其所属 tag，因此清单与产物永久对应、可随时回溯。改插件版本号只需修改源码
元数据再打新 tag，App 据此提示更新。

### 版本追溯

- 每个版本的提交范围：Releases 页该版本的说明（`## Changes since <上一版本>`）。
- 每个版本的插件快照：该 Release 的 `manifest.json`（`distVersion`/`commit`/各插件 sha256）。
- 每个 Release 冻结不变，`releases/latest` 始终指向最新的 `v*` 版本。

## 配置签名 secret

仓库 Settings → Secrets and variables → Actions → New repository secret：

- 名称：`PLUGIN_SIGNING_KEY`
- 值：私钥 PEM 全文（含 `-----BEGIN PRIVATE KEY-----` 与
  `-----END PRIVATE KEY-----` 两行）

私钥只存在于该 secret 与本地 `C:/Users/WH/.grain/plugin-signing.pem`。
轮换密钥时需同时更新 `keys/public.hex` 与宿主内置公钥，否则旧宿主会拒绝新签名。

## 安全边界

- 签名只证明「产物来自持有私钥的发布者，且内容未被篡改」，不赋予插件任何额外权限。
- 插件的运行时能力仍由宿主沙箱限制：无文件系统访问，网络只能经宿主提供的 HTTP 接口，
  资源配额由宿主约束。
- 防重放与降级由宿主侧的版本比较和清单校验负责；本仓库只保证清单与产物一致。
- 私钥泄露等同于发布权泄露，应立即轮换并在宿主侧替换公钥。

## English summary

`grain_plugins` is the plugin distribution repository for the grain engine. Plugin sources
live under `plugins/`, with Rust and TypeScript/AssemblyScript implementations built by the
same pipeline. All ten current artifacts (one Rust, nine TS) are compiled to wasm,
hashed with SHA-256, signed with Ed25519 over the UTF-8 message
`{package}|{version}|{sha256}`, and published as GitHub Release assets alongside a
`manifest.json` (schema 1). Hosts fetch
`https://github.com/HW-public/grain_plugins/releases/latest/download/manifest.json`,
verify the hash and signature against the bundled public key (`keys/public.hex`), and install
only after verification passes. Every plugin version is an immutable release created by
pushing a `v*` tag: `release.yml` rebuilds, signs and publishes it, and release notes list
the commits since the previous `v*` tag. The signing key is
provided via the `PLUGIN_SIGNING_KEY` Actions secret. Signatures establish provenance and
integrity only; plugin capabilities remain constrained by the host sandbox.
