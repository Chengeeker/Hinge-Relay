# Hinge Relay 3.0

Hinge Relay 是 Hinge 的**统一自托管中转服务**（单个服务合并原 Cloud Relay 文件中转与公网桌面远控 Relay）。

一次部署，同时提供：

- **实时在线状态（Presence）**：设备主动向外维持加密 `WSS /v1/presence` 长连接，实时同步开机在线 / 未连局域网 / 离线三态，避免“电脑明明开着但没连上局域网，手机却误判离线”。
- **轻量点对点信令（Signal）**：新文件上传完成后立即推送 `inbox_hint`，让对端马上拉取，不必苦等 5 分钟轮询。
- **公网桌面远控隧道**：`/v1/desktop/host` + `/v1/desktop/phone?target=...`（直接复用设备令牌），并向后兼容旧版 `/v1/host` + `/v1/phone`。
- **异步加密文件中转（API v1）**：8 MiB 分块 AES-256-GCM 端到端加密上传、断点续传、SHA-256 校验、ACK 与回执、TTL 自动清理。

服务端**零知识**：不知道 Hinge 原始设备 ID、文件名、文件内容或明文在线状态；只保存不透明的 `relayDeviceId`、设备令牌哈希和密文。

> 说明：Cloud Relay 不替代 Hinge 的首次配对。两台设备必须先在 Hinge 局域网内互相发现并设为信任设备。

---

## 目录

- [选择部署方式](#选择部署方式)
- [方式一：Windows 一键部署到 Cloudflare（推荐）](#方式一windows-一键部署到-cloudflare推荐)
- [方式二：Cloudflare 网页手动部署（GitHub Fork）](#方式二cloudflare-网页手动部署github-fork)
- [方式三：独立自托管（Docker Compose / Node.js 24，免 Cloudflare）](#方式三独立自托管docker-compose--nodejs-24免-cloudflare)
- [配置两端 Hinge 设备（字段区分）](#配置两端-hinge-设备字段区分)
- [验证是否部署成功](#验证是否部署成功)
- [常见问题与报错排查](#常见问题与报错排查)
- [安全与升级说明](#安全与升级说明)

---

## 选择部署方式

| 方式 | 推荐度 | 是否需要 Cloudflare | 实时状态与公网远控 | 适合谁 |
| --- | --- | --- | --- | --- |
| **Windows 一键部署** | ⭐⭐⭐⭐⭐ **首选** | 需要 | ✅ 支持（Durable Object） | 大多数用户：不用 Fork、不用改文件、不用命令行，约 2 分钟完成 |
| **Cloudflare 网页手动部署** | ⭐⭐⭐ | 需要 | ✅ 支持 | 想自己 Fork 仓库管理源码、或暂时没用 Windows 客户端部署 |
| **Docker Compose / Node.js 24** | ⭐⭐⭐⭐ | 不需要 | ✅ 支持（内置 WS Hub） | 已有常开电脑、NAS 或 VPS，想完全脱离 Cloudflare |
| **Pages Functions** | 兼容选项 | 需要 | ❌ 仅 HTTP 文件 | 仅用于兼容已有 Pages 部署，见 [docs/HOSTING.md](docs/HOSTING.md#pages-functions) |

---

## 方式一：Windows 一键部署到 Cloudflare（推荐）

全程不需要 Fork GitHub 仓库、不需要编辑 `wrangler.jsonc`、不需要手动创建 R2 存储桶或 Secret，也不需要安装 Node.js / Wrangler。

### 准备工作

1. 一个 [Cloudflare 账号](https://dash.cloudflare.com/)。
2. 确认账号里已经启用以下两项（免费计划可用，实际额度与开通条件以 Cloudflare 控制台显示为准）：
   - **Workers `workers.dev` 子域名**：打开 [Workers & Pages 控制台](https://dash.cloudflare.com/?to=/:account/workers-and-pages)，若提示尚未设置 `workers.dev` 子域名，按提示创建一个子域名。
   - **R2 Object Storage**：在控制台左侧打开 **R2 Object Storage**，按提示开通（如果尚未开通，一键部署创建存储桶时会失败）。
3. 安装包含统一 Relay 3.0 的 Hinge Windows 客户端。

### 第 1 步：获取 Cloudflare 账户 ID

登录 [Workers & Pages 控制台](https://dash.cloudflare.com/?to=/:account/workers-and-pages) 后，任选一种方式：

- **最简单**：直接复制浏览器地址栏的**完整网址**（形如 `https://dash.cloudflare.com/<32位账户ID>/workers-and-pages`），Hinge 会自动提取账户 ID。
- 或者复制页面右侧的 **Account ID（32 位十六进制字符串）**。

### 第 2 步：创建一个临时 API 令牌

1. 打开 [Cloudflare API Tokens 页面](https://dash.cloudflare.com/profile/api-tokens)。
2. 点击 **Create Token** → 拉到最下面点击 **Create Custom Token → Get started**。
3. **Token name** 随便填（例如 `hinge-relay-setup`）。
4. **Permissions** 添加以下**两项**权限：

   | 类型 | 资源 | 权限 |
   | --- | --- | --- |
   | `Account` | `Workers Scripts` | `Edit` |
   | `Account` | `Workers R2 Storage` | `Edit` |

5. **Account Resources**：选择 `Include` → 选择你自己的 Cloudflare 账户。
6. **TTL**（可选）：建议设为今天过期（部署完成后即可在列表里直接撤销/删除此令牌，日常运行不再需要它）。
7. 点击 **Continue to summary** → **Create Token**，复制生成的令牌（**只显示一次**）。

> [!NOTE]
> 这个 Cloudflare API 令牌只用于本次部署，**不会**被 Hinge 写入磁盘或提交到任何地方。不要把它和 `RELAY_ADMIN_TOKEN`（设备注册密码）混为一谈。

### 第 3 步：在 Hinge Windows 一键部署

1. 打开 Hinge Windows → **设置 → Cloud Relay**。
2. 点击 **「一键部署到 Cloudflare」**。
3. 在弹窗中粘贴：
   - 第 1 步获取的 **Cloudflare 控制台地址或 32 位账户 ID**；
   - 第 2 步创建的 **Cloudflare API 令牌**。
4. 点击 **「部署并注册本机」**，等待约 10–30 秒。

Hinge 会自动完成全部操作：

1. 检查账户和 `workers.dev` 子域名；
2. 创建一个**私有** R2 存储桶（`hinge-relay-<随机后缀>`，不开启公开访问）；
3. 上传内置的统一 Worker（`hinge-relay-worker.mjs`），自动绑定 `BUCKET`（R2）与 `HUB`（SQLite Durable Object `HingeRelayHub`）；
4. 自动生成高强度随机 `RELAY_ADMIN_TOKEN` 并写入 Worker Secret；
5. 添加每小时执行一次的过期清理 Cron（`17 * * * *`）；
6. 启用 `workers.dev` 根地址并关闭预览链接（`previews_enabled: false`）；
7. 自动生成 32 字节加密密钥，并完成**当前 Windows 电脑的设备注册**。

### 第 4 步：把配置导入手机端（两步完成）

部署成功后，Windows 会弹出 **「统一 Hinge Relay 部署成功」** 窗口：

1. 在电脑弹窗中点击 **「复制手机导入包」**（`hinge-relay-setup://v1/...`，仅在内存中生成，不会写入硬盘）。
   - 如果手机和电脑不在手边，也可以分别点击「复制地址」「复制密钥」「复制部署 Token」自行安全传递。
2. 在手机打开 Hinge → **设置 → Cloud Relay**：
   - 点击 **「粘贴导入包」**（会自动填好地址、密钥和临时部署 Token）；
   - 点击 **「注册此设备」**。
3. 注册成功后，**清空剪贴板**；也可以回到 Cloudflare 的 [API Tokens 页面](https://dash.cloudflare.com/profile/api-tokens) **撤销/删除第 2 步创建的临时令牌**，不影响 Relay 正常运行。

> [!TIP]
> 在手机或电脑的 **设置 → Cloud Relay** 里看到「实时状态通道：已连接」即可确认全链路已通。之后在「电脑详情」页，如果电脑开着机但没连上局域网，手机会明确显示青蓝色的 **「公网在线」** 而不是「离线」。

---

## 方式二：Cloudflare 网页手动部署（GitHub Fork）

如果你不想使用 Windows 一键部署，或者想自己维护源码，可以全程在浏览器中完成（同样无需本机安装 Node.js 或 Wrangler）。

### 1. Fork 仓库到自己的 GitHub

1. 打开 [Chengeeker/Hinge-Relay](https://github.com/Chengeeker/Hinge-Relay)，点击右上角 **Fork** → **Create fork**。
2. 确认地址栏已变成 `https://github.com/你的用户名/Hinge-Relay`。后续所有修改只提交到你自己的 Fork。

### 2. 修改 `wrangler.jsonc` 中的资源名称

打开你自己 Fork 中的 `wrangler.jsonc`，点击铅笔图标编辑，**只修改** `name` 和 `bucket_name`，其余绑定和 Durable Object 配置保持原样：

```jsonc
{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "hinge-relay-alice",          // 改成你自己的 Worker 名称
  "main": "src/worker.ts",
  "compatibility_date": "2026-09-22",
  "compatibility_flags": ["nodejs_compat"],
  "r2_buckets": [
    {
      "binding": "BUCKET",                // 必须保持大写 BUCKET
      "bucket_name": "hinge-relay-alice"  // 改成你要创建的 R2 bucket 名称
    }
  ],
  "durable_objects": {
    "bindings": [
      {
        "name": "HUB",                    // 实时状态 / 信令 / 远控，必须保留
        "class_name": "HingeRelayHub"
      }
    ]
  },
  "migrations": [
    {
      "tag": "v1",
      "new_sqlite_classes": ["HingeRelayHub"]
    }
  ],
  "triggers": {
    "crons": ["17 * * * *"]
  },
  "vars": {
    "DEFAULT_TTL_HOURS": "168"
  }
}
```

> 名称规则：bucket 名称只能使用小写字母、数字和短横线（3–63 字符），且不能以短横线开头或结尾。**不要**把任何密钥或 Token 写进 `wrangler.jsonc` 或 GitHub。

点击 **Commit changes** 直接提交到 `main`。

### 3. 在 Cloudflare 创建私有 R2 存储桶

1. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com/) → **R2 Object Storage** → **Create bucket**。
2. **Bucket name** 必须与 `wrangler.jsonc` 中的 `bucket_name` **逐字一致**。
3. 位置和存储类别保持默认，点击创建。
4. 创建后**保持私有**，不要开启公开访问，也不要启用公开 `r2.dev` 文件地址。

### 4. 在 Cloudflare 导入 GitHub 仓库创建 Worker

1. 打开 **Workers & Pages** → **Create application** → 在 **Import a repository** 点击 **Get started**（不要选 Pages 静态上传）。
2. 授权 GitHub，选择**你自己 Fork 的** `Hinge-Relay` 仓库（不要选上游 `Chengeeker/Hinge-Relay`）。
3. 确认构建设置：

   | 设置 | 值 |
   | --- | --- |
   | Worker name | 与 `wrangler.jsonc` 的 `name` 完全一致 |
   | Root directory | 留空或 `/` |
   | Production branch | `main` |
   | Build command | `npm run check`（可留空） |
   | Deploy command | `npm run deploy` |

4. 点击 **Save and Deploy**，等待构建完成。
5. 成功后记下 Worker 概览页的根地址，例如：

   ```text
   https://hinge-relay-alice.你的子域.workers.dev
   ```

### 5. 添加管理员 Secret：`RELAY_ADMIN_TOKEN`

1. 用密码管理器生成一个随机字符串（**至少 16 个随机字符**；服务硬性下限为 8 个字符，不建议手编短密码）。
2. 进入刚创建的 Worker → **Settings** → **Variables and Secrets** → **Add**。
3. 填写：
   - **Type**：选择 **`Secret`**（不要选普通变量）
   - **Variable name**：`RELAY_ADMIN_TOKEN`（大小写与下划线完全一致）
   - **Value**：粘贴生成的随机 Token
4. 保存后点击 **Deploy** 使 Secret 生效，等待 **Deployments** 显示成功。

### 6. 验证并在两端注册设备

先按[验证是否部署成功](#验证是否部署成功)访问 `/v1/health`，再按[配置两端 Hinge 设备](#配置两端-hinge-设备字段区分)分别注册 Windows 和 Android。

> 命令行备用方案（`npm ci && npx wrangler deploy`）见 [docs/DEPLOY.md](docs/DEPLOY.md)。

---

## 方式三：独立自托管（Docker Compose / Node.js 24，免 Cloudflare）

如果你有常开电脑、NAS 或 VPS，不需要注册 Cloudflare 账号，单进程即可同时提供文件中转、实时在线状态、信令与公网桌面远控。

1. 打开仓库 Actions → 选中成功的 `relay-ci` 运行 → 下载 **`hinge-relay-node`** 压缩包并解压。
2. 准备一个至少 16 字符的随机 `RELAY_ADMIN_TOKEN`（不要提交到公开仓库）：
   - **Docker Compose**：在解压目录设置环境变量 `RELAY_ADMIN_TOKEN`（例如放入私有 `.env`），运行：
     ```sh
     docker compose -p hinge-relay up -d --build
     docker compose -p hinge-relay logs --tail 20
     ```
   - **直接运行 Node.js 24**：
     ```sh
     RELAY_ADMIN_TOKEN="你的随机令牌" RELAY_DATA_DIR="/你的绝对数据目录" node relay.mjs
     ```
3. 默认监听 `127.0.0.1:8787`。通过反向代理（如 Caddy / Nginx）提供 **HTTPS 根地址**，注意：
   - 启用 **WebSocket 升级透传**（用于 `/v1/presence` 和 `/v1/desktop/*`）；
   - 保留 `Authorization` 和 `X-Hinge-Relay-Device` 请求头；
   - 允许 `GET`、`POST`、`PUT`、`DELETE` 及至少 **10 MiB** 的请求体（单分块为 8 MiB + 16 字节）；
   - 关闭 API 响应缓存，不要记录请求体和令牌。

完整备份、升级和 Pages 兼容方案见 [docs/HOSTING.md](docs/HOSTING.md)。

---

## 配置两端 Hinge 设备（字段区分）

如果使用**方式二（手动部署）**或**方式三（独立服务）**，请在两台设备上手动填写（使用**方式一**一键部署可跳过这一步，直接用「粘贴导入包」）：

| 字段 | 含义 | 两台设备是否相同 |
| --- | --- | --- |
| **Relay 地址** | 服务根地址，如 `https://hinge-relay-alice.xxx.workers.dev`（**不要**加 `/v1` 或 `/v1/health`） | 相同 |
| **Relay 加密密钥** | 32 字节 Base64URL 密钥；在 Windows 点一次「生成密钥」再复制到手机 | 必须逐字符相同 |
| **部署 Token** | 部署时设置的 `RELAY_ADMIN_TOKEN`，仅首次注册/重置设备令牌时使用，不会长期保存 | 注册时相同 |
| **Device Token** | 注册后由 Relay 签发的日常凭据，由 Hinge 自动保存 | 不同（自动生成） |

操作顺序：Windows 填写并点 **「注册此设备」** → Android 填写相同的地址、加密密钥和部署 Token 后点 **「注册此设备」** → 两端开启「启用 Cloud Relay」。

---

## 验证是否部署成功

1. 在电脑和手机浏览器都打开：

   ```text
   https://你的-relay根地址/v1/health
   ```

   正常应返回类似 JSON（Worker 和独立 Node.js 版应包含全部 4 项 `capabilities`）：

   ```json
   {
     "service": "hinge-relay",
     "relayVersion": "3.0.0",
     "apiVersion": 1,
     "configSchemaVersion": 1,
     "serverTime": 1735290000,
     "maxTtlHours": 168,
     "capabilities": ["files-v1", "presence-v1", "signal-v1", "desktop-v1"]
   }
   ```

   > `/v1/health` 仅验证服务可达与版本，不会验证 `RELAY_ADMIN_TOKEN` 或 R2 权限；实际注册设备时才会验证。

2. 两端都完成注册后，在 **设置 → Cloud Relay** 应看到：
   - `实时状态通道：已连接 · 1 台受信任设备公网在线`
3. 断开手机与电脑的局域网连接后（例如手机切到流量），在手机首页 / 电脑详情页应看到青蓝色的 **「公网在线」**，发一个小文件应能直接通过中转送达并触发即时拉取。

---

## 常见问题与报错排查

| 现象 / 报错 | 原因与解决方法 |
| --- | --- |
| 一键部署提示「请先启用 workers.dev 子域名」 | 到 Cloudflare **Workers & Pages** 控制台先创建一个 `workers.dev` 子域名，再重新点击一键部署 |
| 一键部署返回 HTTP 401 / 403 | 检查账户 ID 是否正确、临时 API 令牌是否包含 **Workers Scripts: Edit** 和 **Workers R2 Storage: Edit** 两项权限，以及是否勾选了正确的 Account |
| 一键部署在创建 R2 步骤失败 | 检查该 Cloudflare 账号是否已开通 **R2 Object Storage**（首次使用需在控制台点进 R2 页面激活） |
| 浏览器或测试提示 `/v1/health` 返回 404 | 确认填入的是 **Worker 根地址**（不带 `/v1` 或 `/v1/health`）；若重复填写 `/v1/health` 会变成 `/v1/health/v1/health` |
| 注册返回 `503` / `admin_token_not_configured` | 手动部署未配置 `RELAY_ADMIN_TOKEN` 或长度不足 8 位；在 Worker **Settings → Variables and Secrets** 添加 `Secret` 后点击 **Deploy** |
| 注册返回 `401` / `admin_auth_failed` | 部署 Token 与当前 Worker Secret 不一致，或地址填成了另一份部署。可在 Cloudflare 直接重设 Secret 并重新部署 |
| 实时状态通道提示「当前服务端版本不支持」 | 部署的仍是旧版 1.x/2.x Relay（缺少 `presence-v1`）。重新部署 3.0 并确认 `wrangler.jsonc` 包含 `HUB` Durable Object 绑定 |
| 手机能连电脑但状态没走公网 | 这是正常设计：局域网可用时 Hinge 始终优先走局域网 TCP；仅局域网不可用时展示「公网在线」并走 Relay |
| 文件上传成功但手机无法解密 | 两端 `Relay 加密密钥` 不一致（常见于两边各点了一次「生成密钥」）。重新统一密钥并在两端重新注册 |
| 手机测试超时但电脑正常 | 手机与电脑公网出口不同（例如电脑开了 VPN/TUN）。直接用手机浏览器打开 `/v1/health` 排查网络/DNS/VPN |
| 一键部署中途失败留下残留资源 | 报错信息会列出已创建的 `Worker` / `R2` 名称；到 Cloudflare 控制台手动删除未使用的资源后重试 |

---

## 安全与升级说明

- **R2 存储桶必须保持私有**，不要开启公开访问或 `r2.dev`。
- **临时 API 令牌用完即删**；`RELAY_ADMIN_TOKEN`、设备令牌与加密密钥切勿提交到 GitHub 或发到公开 Issue。
- **从旧版 1.x / 2.x 升级到 3.0**：
  - 保留原有 `name`、`bucket_name`、`RELAY_ADMIN_TOKEN` Secret 和两端的加密密钥；
  - 同步 `wrangler.jsonc` 中的 `"main": "src/worker.ts"`、`durable_objects`（`HUB` → `HingeRelayHub`）和 `migrations`（`new_sqlite_classes: ["HingeRelayHub"]`），移除旧的 `"RELAY_VERSION": "1.0.1"`；
  - 文件 API v1 保持兼容，已有的设备令牌和未过期文件任务可继续读取。
- 免费版 Cloudflare Workers / R2 / Durable Objects 有每日请求与时长限制（与同账户其他应用共享），使用付费计划可能产生费用，请以 Cloudflare 官方控制台显示为准。

更多技术细节：

- [docs/API.md](docs/API.md)：文件 API v1、实时 Presence/Signal 与统一桌面隧道协议。
- [docs/HOSTING.md](docs/HOSTING.md)：独立服务、Pages Functions 与迁移/回退。
- [docs/DEPLOY.md](docs/DEPLOY.md)：手动 Workers / 命令行备用指南。
- [SECURITY.md](SECURITY.md)：安全边界与加密说明。
- [Hinge 主项目](https://github.com/Chengeeker/Hinge)
