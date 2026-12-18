# 选择 Hinge Relay 部署方式

三种部署使用相同的文件 API v1。两台设备使用同一个服务根地址和同一把文件加密密钥，各自注册领取设备令牌。Hinge 不提供公共中转服务器。

| 使用场景 | 选择 | 加密文件放在哪里 | 过期清理 |
| --- | --- | --- | --- |
| 已有 Worker，希望沿用域名和注册 | [Worker 部署指南](DEPLOY.md) | 自己的私有 R2 桶 | 内置 Cron Trigger |
| 希望使用 Pages 域名和部署流程 | [Pages Functions](#pages-functions) | 自己的私有 R2 桶 | 独立定时任务 |
| 希望中转完全独立于 Cloudflare | [独立服务](#独立服务) | 自己的 SQLite 数据目录 | 进程启动时及之后每小时执行 |

服务端版本 2.0.0。打开自己仓库的 Actions，选择 `relay-ci` 成功的主线运行，在 Artifacts 中下载对应压缩包。若尚未构建，可在该工作流选择 Run workflow。两个包都能直接使用，无需在电脑上编译。仅使用可信来源的构建。

## Pages Functions

1. 准备一个私有 R2 桶和两个独立的高强度随机令牌。注册令牌使用 `RELAY_ADMIN_TOKEN`，维护令牌使用 `RELAY_CLEANUP_TOKEN`。建议分别生成 32 字节的随机数并编码为十六进制。
2. 下载 `hinge-relay-pages`。在 Cloudflare 的 Workers & Pages 创建 Pages 项目，选择 Direct Upload。上传压缩包或解压后的目录，根部应直接看到 `_worker.js` 和 `_routes.json`。如果使用 Wrangler，在独立目录解压，运行 `npx wrangler pages deploy ./解压目录 --project-name 你的项目名`。避开包含 Worker 配置的源码根目录。
3. 在 Pages 项目的生产环境绑定 R2，变量名为 `BUCKET`。在生产环境的 Variables and Secrets 添加上述两个 **Secret**。可选普通变量 `DEFAULT_TTL_HOURS` 默认 168，建议第一次保留默认值。改动绑定或变量后重新部署同一版本使其生效。不要把生产桶或密钥放在不可信的预览分支中。
4. 打开 `https://你的项目.pages.dev/v1/health`。期望 JSON 中 `service` 为 `hinge-relay`、`apiVersion` 为 1、`relayVersion` 为 `2.0.0`。这一步只核对接口，随后还需要注册和试传。
5. 安排每小时清理。把 [定时任务示例](pages-cleanup.yml.example) 复制到自己可信的 GitHub 仓库，保存为 `.github/workflows/pages-cleanup.yml`。在 Actions Secrets 中保存 `RELAY_PAGES_ORIGIN` 和 `RELAY_CLEANUP_TOKEN`。前者为 HTTPS 根地址，不带尾部斜杠，后者与 Pages 的维护令牌相同。手动运行一次，确认成功，再查看定时运行记录。也可用自己的定时器调用下面的接口。只启用一个清理来源。

```http
POST /v1/maintenance/cleanup
Authorization: Bearer <专用维护令牌>
```

该接口每次处理一批到期对象，积压较多时下一轮从保存的位置继续。维护令牌至少 32 个字符，与注册令牌相同或长度不足时接口返回 404。令牌错误返回 401，同一分钟重复调用返回 429。未设置清理任务时，过期任务不能正常取件，但底层存储可能继续占用空间。

Pages 使用[高级模式](https://developers.cloudflare.com/pages/functions/advanced-mode/)，必须部署函数并绑定 R2。Pages Functions 和 Workers [共享动态请求额度](https://developers.cloudflare.com/pages/functions/pricing/)。仅部署静态资源无法处理文件中转。参考 [直接上传](https://developers.cloudflare.com/pages/get-started/direct-upload/) 与 [R2 绑定](https://developers.cloudflare.com/pages/functions/bindings/)。

## 独立服务

准备一台接收端能访问的常开主机，下载并解压 `hinge-relay-node`。以下两种方式任选其一。独立服务使用一份 SQLite 数据库，单进程运行，不需要 Cloudflare 账户或 R2。文件分块分别保存，发布和读取都无需把完整文件装入内存。

### Docker Compose

在解压目录通过部署平台或不入库的私有环境文件设置 `RELAY_ADMIN_TOKEN`，使用至少 16 个字符的高强度随机值。可选配置 `DEFAULT_TTL_HOURS`。在该目录运行以下命令。

```sh
docker compose -p hinge-relay up -d --build
docker compose -p hinge-relay logs --tail 20
```

镜像只复制已构建的脚本。默认服务监听主机的 `127.0.0.1:8787`，数据卷挂载到容器内 `/data`。升级时保留项目名和数据卷，不要使用清除卷的选项。

### Node.js 24

使用包含 `node:sqlite` 的 Node.js 24。设置同一注册令牌，并将 `RELAY_DATA_DIR` 设为专用持久目录的绝对路径。运行 `node relay.mjs`。默认数据路径是启动目录下的 `relay-data`，默认 `HOST=127.0.0.1`、`PORT=8787`。建议用系统服务管理进程，固定运行账户和数据目录。

两种方式都需要为手机提供 HTTPS 根地址。可通过现有反向代理转发到本机端口，保留 Authorization 和 X-Hinge-Relay-Device 请求头，允许 GET、POST、PUT、DELETE 和至少 8 MiB + 16 字节的请求体，例如配置为 10 MiB。关闭 API 响应缓存，避免记录令牌、上传参数和文件内容。数据目录不要放在网站静态目录下。独立服务自行清理，不必公开维护接口。

备份或升级前先正常停服，保存整个数据目录，包括可能存在的 WAL 文件。恢复时同时恢复相匹配的数据库文件。确认收件会删除已存分块，释放的数据库页可以复用，数据库文件可能不会立刻缩小。请预留磁盘容量并监测剩余空间。

## 更换地址和回退

- 同一地址和同一 R2 桶原地升级，保留原来的绑定、Secret、设备令牌和文件密钥。2.0.0 能读取旧版正常发布的收件箱和仍有效的旧上传记录。旧客户端若固定请求七天有效期，请先保留默认值。
- 切换地址前，尽量先在旧端完成等待收件和正在上传的任务，备份旧配置，暂停新发送。切换后在两台设备重新注册。即使共用 R2 桶，重新注册同一设备也会轮换设备令牌。回退旧地址时可能需要重新注册。保留同一把文件密钥。
- 更换到全新的桶或 SQLite 不会自动迁移旧数据。先完成旧任务，再切到新服务。避免两个服务同时改写同一批任务或执行清理。
- 升级后先试传一个小文件和一个大于 8 MiB 的文件，比较接收结果，确认发送端收到回执。再测试上传中断并重发相同文件。重发时若局域网可用，客户端仍优先使用局域网。
- 退回旧服务前先完成新版分块任务。旧版无法读取 2.0 新增的分块状态记录，未完成的上传可能需要从头发送。退回旧服务后，保留新版清理所需的数据，不要直接清空存储。
