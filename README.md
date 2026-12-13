# grain_plugins

grain 引擎插件分发仓库：集中托管插件源码，CI 编译为 WebAssembly、用 Ed25519 签名，
并以 GitHub Release 发布 wasm 产物与 `manifest.json` 清单。

宿主侧按以下固定地址拉取清单，校验 sha256 与签名后再安装：

```
https://github.com/HW-public/grain_plugins/releases/download/plugins-latest/manifest.json
```

推送 `plugins/`、`pdk-as/` 或 `scripts/` 下的源码到 `main` 后，
`update-plugins.yml` 会自动构建、签名并覆盖发布到 `plugins-latest` Release；
`release.yml` 仍保留，用于打 `v*` tag 时生成不可变的历史版本。

## 目录结构

```
grain_plugins/
├── Cargo.toml                 # Rust workspace（members 指向 plugins/*/rust）
├── .cargo/config.toml         # crates.io 镜像 + Windows 下 rust-lld 链接器
├── keys/public.hex            # 签名公钥（32 字节 hex，单行）
├── plugins/                   # 插件目录：一个插件一个目录，语言是实现子目录
│   ├── 360zy/ts/              # 360资源（TS），入口 index.ts
│   ├── dushe3/rust/           # 毒蛇电影（Rust），Cargo.toml + src/lib.rs
│   ├── kankanya/ts/           # 看看鸭（TS），入口 index.ts
│   ├── monkey/ts/             # 猴影工坊（TS），入口 index.ts
│   ├── qqys/ts/               # 千千影视（TS），入口 index.ts
│   └── vdm8/ts/               # V动漫（TS），入口 index.ts
├── pdk-as/                    # AssemblyScript PDK（build.sh + src/ + probe/ + selftest/）
├── scripts/build_dist.sh      # 构建 → 签名 → 生成 manifest.json
├── .github/workflows/update-plugins.yml # main 源码推送 → plugins-latest Release
├── .github/workflows/release.yml        # v* tag → 历史版本 Release
├── target/                    # cargo 产物（不入库）
└── dist/                      # 构建产物（不入库）
```

Rust 插件通过相对路径引用 PDK：`../../../../grain_engine/pdk/rust/crates/pdk`。
因此本地构建时，仓库必须与 `grain_engine` 位于同一父目录下（CI 中由 workflow 克隆到兄弟位置）。
TS 插件不依赖 `grain_engine` 仓库，PDK 就在本仓库的 `pdk-as/`。

清单条目带 `site` 与 `impl` 字段：宿主按 `site` 分组展示、按 `package` 安装或更新。

## TypeScript / AssemblyScript 插件

仓库内置一套面向 ABI v0.2 的 AssemblyScript PDK 与五个 TS 插件：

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
    ├── kankanya/ts/           # 看看鸭（TS），入口 index.ts
    ├── monkey/ts/             # 猴影工坊（TS），入口 index.ts
    ├── qqys/ts/               # 千千影视（TS），入口 index.ts
    └── vdm8/ts/               # V动漫（TS），入口 index.ts
```

构建前置：Node.js 20+（`npx` 随 npm 提供）。首次构建先安装 PDK 依赖：

```bash
cd pdk-as && npm ci
```

`scripts/build_dist.sh` 调用 `bash pdk-as/build.sh` 构建全部 TS 插件，
各插件产物统一走 sha256 + Ed25519 签名并写入同一份 `manifest.json`。

| 实现 | package | name | version | wasm 文件 |
| --- | --- | --- | --- | --- |
| Rust | `dushe3.app` | 毒蛇电影 | v0.4.0 | `plugin_dushe3_rust.wasm` |
| TS | `360zy.com.ts` | 360资源 (TS) | v0.0.4 | `plugin_360zy_ts.wasm` |
| TS | `kankanya.me` | 看看鸭 | v0.1.0 | `plugin_kankanya_ts.wasm` |
| TS | `monkey-flix.com` | 猴影工坊 | v0.1.0 | `plugin_monkey_ts.wasm` |
| TS | `qqys01.com` | 千千影视 | v0.1.0 | `plugin_qqys_ts.wasm` |
| TS | `vdm8.com` | V动漫 | v1.1.0 | `plugin_vdm8_ts.wasm` |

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
  ]
}
```

| 字段 | 含义 |
| --- | --- |
| `schema` | 清单格式版本，当前恒为 `1` |
| `distVersion` | 本次 dist 的版本标识，等于构建时的 `TAG`（版本发布为 `v*`，滚动发布为 `plugins-latest`） |
| `versioned` | `true` 表示这是一次不可变版本发布；滚动发布为 `false` |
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

`distVersion`/`versioned`/`commit` 等新增字段只供展示与排障；宿主只用
`plugins[]` 里的字段判更新和验签，旧宿主读到多余字段会自动忽略。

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
5. 推送 `main` 即滚动更新 `plugins-latest`；需要留不可变历史快照时，在 `main` 上打 `v*` tag（见「版本发布」）。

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

产物写入 `dist/`：Rust 1 + TS 5（dushe3 / 360zy / kankanya / monkey / qqys / vdm8）共六个 wasm、
`manifest.json`、`public.hex`。`dist/` 每次构建前清空。
打包前会运行两个探针，失败即阻断发布：

- `scripts/probe_vdm8_watch.mjs`：V 动漫多线路 `watch`，每次 `step()` 最多一个 HTTP；
- `scripts/probe_dushe3.mjs`：毒蛇电影每步最多一个 HTTP、1 MiB 以上页面走窗口解析、
  850 挑战页给出明确错误。

`scripts/build_dist.sh` 会自动探测 `python3` / `python` / `py`
（Windows Git Bash 下 `python3` 可能是应用商店占位符，脚本会实际执行一次确认）。
脚本同时检查 `node` / `npx` 与 `pdk-as/node_modules/.bin/asc`，任一缺失都会明确报错并提示
`cd pdk-as && npm ci`。

## 发布流程

### 日常更新（推荐）

新增或修改插件源码后直接推送 `main`：

```bash
git push origin main
```

`.github/workflows/update-plugins.yml` 在 `plugins/`、`pdk-as/`、`scripts/`
或该工作流自身变化时执行：

1. 检出本仓库；
2. 安装 Node.js 20 并执行 `cd pdk-as && npm ci`；
3. 从 secret 写出签名私钥到 runner 临时文件；
4. 执行 `scripts/build_dist.sh`，自动发现并构建全部插件（当前 Rust 1 + TS 5）；
5. 将 `dist/*.wasm`、`manifest.json`、`public.hex` 覆盖发布到固定 tag
   `plugins-latest` 的 Release。

App 始终从这个固定 Release 拉取最新清单和插件；无需维护 `raw/` 目录，
也无需手工计算 sha256、签名或编辑清单。改插件版本号时修改源码元数据即可，
App 据此提示更新。

### 版本发布（需历史追溯时）

日常推送只滚动覆盖 `plugins-latest`，不留历史。需要**版本快照 / 发布说明 / 可回溯**时，
在 `main` 上人工打 `v*` tag：

```bash
git tag v0.1.0
git push origin v0.1.0
```

`.github/workflows/release.yml` 用相同构建链路创建**不可变**的版本 Release：

1. 若同名 Release 已存在直接失败（版本不可变，修正必须打新 tag）；
2. 构建签名，并校验 `manifest.versioned == true`、`distVersion == tag`；
3. 自动生成发布说明：与上一个 `v*` tag 之间的提交列表 + 本版插件版本/哈希表；
4. 发布到该 tag 的 Release，附件为 `dist/*`。

版本 Release 里 `manifest.json` 的插件 `url` 指向该 tag，因此清单与产物永久对应、
可随时回溯。`plugins-latest` 与版本 Release 相互独立：前者始终指向最新，后者冻结不变。

### 版本追溯

- 每个版本的提交范围：Releases 页该版本的说明（`## Changes since <上一版本>`）。
- 每个版本的插件快照：该 Release 的 `manifest.json`（`distVersion`/`commit`/各插件 sha256）。
- 滚动发布的最新快照：`plugins-latest` 的 `manifest.json`（`versioned: false`，含当前
  `commit`，可对应到具体提交）。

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
same pipeline. All three current artifacts (one Rust, two TS) are compiled to wasm,
hashed with SHA-256, signed with Ed25519 over the UTF-8 message
`{package}|{version}|{sha256}`, and published as GitHub Release assets alongside a
`manifest.json` (schema 1). Hosts fetch
`https://github.com/HW-public/grain_plugins/releases/download/plugins-latest/manifest.json`,
verify the hash and signature against the bundled public key (`keys/public.hex`), and install
only after verification passes. Pushing plugin source changes to `main` triggers
`update-plugins.yml`, which rebuilds, signs and overwrites the `plugins-latest` release;
pushing a `v*` tag additionally creates an immutable historical release. The signing key is
provided via the `PLUGIN_SIGNING_KEY` Actions secret. Signatures establish provenance and
integrity only; plugin capabilities remain constrained by the host sandbox.
