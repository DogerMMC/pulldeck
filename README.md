# PullDeck

> **Desktop 管推与多机，Web 管看与操作，Daemon 管执行、入口、观测、治理、磁盘与自运维。**

PullDeck 是面向小 VPS 机队的轻量部署与运维控制台：一条命令把代码推到多台机器、自动拉取镜像/构建、健康检查门禁、零停机切流量、回滚、监控告警、磁盘治理与密钥中心。

- **Daemon**（`apps/daemon`）：Node 20 + Hono + `@hono/node-server` + `@hono/node-ws` + better-sqlite3 + dockerode + simple-git + pino-roll + systeminformation + Caddy Admin API
- **Web 管理面板**（`apps/web`）：Vue 3 + Vite + Element Plus + ECharts + Lucide
- **Desktop**（`apps/desktop`）：Tauri 2 + Vue 3 + Element Plus + keyring
- **Shared 契约**（`packages/shared`）：TS 类型 + zod schema + WS 协议，三端共用

完整功能清单见 [ROADMAP.md](ROADMAP.md)。

---

## 快速开始（Docker on Docker，推荐）

DoD = **Docker-outside-of-Docker**：PullDeck 自身跑在容器里，挂载宿主机 `/var/run/docker.sock`，管理同一台机器上的兄弟容器（不跑 Docker-in-Docker，不占额外内存）。

```bash
git clone https://github.com/DogerMMC/pulldeck.git && cd pulldeck
cp .env.dod.example .env      # 填 PULLDECK_TOKEN_SECRET / PULLDECK_ADMIN_PASSWORD / PULLDECK_PUBLIC_URL
./scripts/deploy-dod.sh        # 首次会自动生成密钥并创建 .env
```

然后打开 `http://<服务器>:8787`，用 `.env` 里的管理员账号登录。

**从本地工作站一键远程部署**：

```bash
./scripts/deploy-remote.sh user@your-server            # rsync DoD 文件 → 远端 docker compose up -d
./scripts/deploy-remote.sh user@your-server --with-caddy
```

**启用 Caddy 自动 HTTPS**：在 `.env` 里设置 `PULLDECK_CONSOLE_DOMAIN=pulldeck.example.com`，然后 `./scripts/deploy-dod.sh --with-caddy`。Caddy 通过 Admin API 接管路由，应用绑定域名后自动签发证书、零停机切换。

> **DoD 关键配置**：`PULLDECK_PROBE_HOST=host.docker.internal`。健康检查探测的是兄弟容器发布在宿主机上的端口，Caddy 上游也指向宿主机网关；若保持默认 `127.0.0.1`，容器内的 loopback 找不到宿主机上的端口。

**镜像来源**：CI（`.github/workflows/ci.yml`）在 `main` 分支和 `v*` tag 上构建并推送到 `ghcr.io/dogermmc/pulldeck`（tag：`latest`、`sha-xxxx`、版本号）。首次拉取前确认 GHCR 包可见性（默认 private，需 `docker login ghcr.io`；或在 GitHub 包设置里改为 public）。

---

## 非容器部署（systemd + Node 20）

```bash
# 在服务器上
curl -fsSL https://raw.githubusercontent.com/DogerMMC/pulldeck/main/scripts/install-systemd.sh | sudo bash
```

脚本会安装到 `/opt/pulldeck`，配置写入 `/etc/pulldeck/pulldeck.env`（自动生成密钥与管理员密码），数据在 `/var/lib/pulldeck`，日志在 `/var/log/pulldeck`，并启用 `pulldeck.service`（`Restart=always`，`MemoryMax=384M`）。文件在 [`deploy/systemd/`](deploy/systemd)。

---

## 本地开发

```bash
pnpm install
pnpm --filter @pulldeck/shared build     # 其他包依赖其 dist
pnpm dev:daemon                           # http://127.0.0.1:8787
pnpm dev:web                              # http://127.0.0.1:5173（代理 /api、/ws 到 8787）
pnpm --filter @pulldeck/desktop tauri dev
```

环境变量见 [`.env.example`](.env.example)。

### 验证

```bash
pnpm --filter @pulldeck/shared test       # 契约单测
pnpm --filter @pulldeck/daemon test       # 58 项：鉴权/配置中心/部署引擎/告警/磁盘/备份/WS/HTTP API
pnpm --filter @pulldeck/daemon typecheck
pnpm --filter @pulldeck/web typecheck
pnpm --filter @pulldeck/web build
# 真实 Docker 引擎冒烟（需要可用的 docker socket；使用项目自带 fixtures/demo-app）
cd apps/daemon && npx tsx scripts/real-docker-check.ts
```

测试用内存 SQLite + 模拟运行时（`PULLDECK_DOCKER_MODE=simulated` 时）覆盖状态机；真实引擎验证用 `scripts/real-docker-check.ts`，走真实构建、健康检查、环境注入、日志配额、重启策略、重部署与回滚。

---

## 架构

```
apps/
  daemon/    Hono REST(/api/v1) + WS(/ws/logs|metrics|deploy/:id|exec|events) + 静态托管 Web
             deploy-engine 状态机  pending→pulling/building→starting→healthchecking→success|failed→rollback
             SQLite(WAL)：配置/部署/指标/告警/审计/日志索引(FTS5 trigram)
             metrics(5s/10s 采集 → 24h raw / 7d 5min / 30d 1h 降采样)
             disk-governance(镜像 N=3 版/悬空清理/构建缓存 2GB/4 档调度/80-90% 预算与紧急降级链)
             config-center(Variable/Secret AES-256-GCM/Group，global→environment→app，${var:}/${secret:}/${group:})
             Caddy Admin API 原子换路由、caddyfile dry-run、证书探测
  web/       Vue3 管理面板（16 页面，见 ROADMAP 三）
  desktop/   Tauri 2（推送向导、机器管理、批量部署、keyring）
packages/
  shared/    zod 契约 + WS 消息 + 错误格式 { error, code }
fixtures/
  demo-app/  项目自带测试应用（node:20-alpine，真实 Docker 验证用）
docker/      entrypoint
deploy/      systemd 单元与 env 模板
scripts/     deploy-dod.sh / deploy-remote.sh / install-systemd.sh
```

### 关键约定

- REST：`/api/v1/*`；错误统一 `{ error, code, details?, requestId }`；校验失败 422 `validation_failed`
- WS：`/ws/logs`、`/ws/metrics`、`/ws/deploy/:id`、`/ws/exec`、`/ws/events`，消息统一 `{ type, data, ts }`，`?token=` 鉴权
- 鉴权：Web 用 session token（`pds_`），Desktop/机器用 Bearer token（`pdk_`），App 运行时拉配置用 `pdc_`（只解析自身作用域）
- 审计：所有变更操作（含 secret 读取）落 `audit_logs`
- 容器日志强制配额：`local` 驱动 + `max-size=10m` × `max-file=3`

---

## 仓库

- GitHub: <https://github.com/DogerMMC/pulldeck>
- CI: GitHub Actions（typecheck + tests + web build + GHCR 镜像 + 真实 Docker 冒烟）
