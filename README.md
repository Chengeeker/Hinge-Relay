# Hinge Relay 3.0

Hinge Relay 是 Hinge 的**统一自托管中转服务**（单服务合并原 Cloud Relay 与公网桌面远控 Relay）。

一次部署，同时提供：

- **实时在线状态（Presence）**：设备主动向外维持加密 `WSS /v1/presence` 长连接，实时同步开机在线/局域网可达状态与能力，避免“双方都开机但未直连时误判离线”。
- **轻量点对点信令（Signal）**：实时推送 `inbox_hint`（有新文件立刻收件，无需等 5 分钟轮询）和唤醒提示。
- **公网桌面远控隧道**：`/v1/desktop/host` + `/v1/desktop/phone`（复用设备令牌），并向后兼容旧版 `/v1/host` + `/v1/phone`。
- **异步加密文件中转（API v1）**：8 MiB 分块 AES-256-GCM 加密上传、断点续传、SHA-256 校验、ACK 与回执、TTL 自动清理。

服务端**零知识**：不保存 Hinge 原始设备 ID、文件名、文件内容或明文在线状态；只保存不透明的 `relayDeviceId`、设备令牌哈希与密文。

## 选择最简单的部署方式

| 方式 | 推荐度 | 适用场景 |
| --- | --- | --- |
| **Windows 一键部署到 Cloudflare** | ⭐⭐⭐⭐⭐ **推荐** | 在 Hinge Windows 设置里填入账户 ID + 临时 API 令牌，自动建私有 R2、生成管理员令牌、上传统一 Worker（含 Durable Object + Cron）并自动注册。无需 Fork、无需改代码、无需命令行。 |
| **独立 Docker Compose / Node.js 24** | ⭐⭐⭐⭐ | 已有常开主机/NAS/VPS，完全脱离 Cloudflare；单进程提供文件 + 实时状态 + 桌面远控，数据存本地 SQLite。 |
| **手动 Worker / Pages Functions** | 兼容选项 | 保留已有 GitHub Fork 或 Pages 流程，详见 [HOSTING.md](docs/HOSTING.md) 与 [DEPLOY.md](docs/DEPLOY.md)。 |

## 协议与安全

- [docs/API.md](docs/API.md)：文件 API v1 + 实时 Presence/Signal + 统一桌面隧道协议。
- [docs/HOSTING.md](docs/HOSTING.md)：独立服务、Pages 与迁移说明。
- [docs/DEPLOY.md](docs/DEPLOY.md)：手动 Workers 部署指南（备用）。
- [SECURITY.md](SECURITY.md)：安全边界、密钥与隐私说明。
- [Hinge 主项目](https://github.com/Chengeeker/Hinge)
