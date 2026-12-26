# DoD（Docker-outside-of-Docker）部署指南

PullDeck 自身以容器运行，挂载宿主机的 `/var/run/docker.sock`，直接管理同一台机器上的兄弟容器。
**不是 Docker-in-Docker**：容器里没有第二个 dockerd，不额外吃内存，构建/运行都由宿主机引擎完成。

## 组成

| 文件 | 作用 |
|---|---|
| `Dockerfile` | 两阶段构建：build 阶段构建 shared/daemon/web 并裁剪 prod 依赖；runtime 阶段只拷贝产物 + docker CLI |
| `docker-compose.dod.yml` | 生产编排：`pulldeck` 服务 + 可选 `caddy` profile（自动 HTTPS） |
| `.env.dod.example` | 环境变量模板 |
| `scripts/deploy-dod.sh` | **服务器端**部署脚本：校验环境 → 拉镜像 → 生成 `.env` → `up -d` → 等待健康检查 |
| `scripts/deploy-remote.sh` | **本地工作站**一键远程部署：rsync DoD 文件到服务器并执行 `deploy-dod.sh` |
| `docker/entrypoint.sh` | 入口：准备数据目录，检查 docker.sock 是否挂载 |

## 一、服务器上直接部署

```bash
# 1. 服务器需要 docker 20.10+ 与 compose v2
curl -fsSL https://get.docker.com | sh          # 如未安装

# 2. 获取部署文件
git clone https://github.com/DogerMMC/pulldeck.git && cd pulldeck

# 3. 首次运行：自动生成 .env（含随机 PULLDECK_TOKEN_SECRET 与管理员密码）
./scripts/deploy-dod.sh
# 输出里会打印生成的 admin 密码；随后按需编辑 .env 里的 PULLDECK_PUBLIC_URL

# 4. 打开控制台
http://<服务器IP>:8787
```

## 二、本地工作站一键远程部署

```bash
./scripts/deploy-remote.sh user@your-server
# 指定镜像版本
./scripts/deploy-remote.sh user@your-server --image ghcr.io/dogermmc/pulldeck:sha-abc1234
# 同时启用 Caddy 自动 HTTPS
./scripts/deploy-remote.sh user@your-server --with-caddy
# 远端本地构建（不拉 GHCR）
./scripts/deploy-remote.sh user@your-server --build
```

脚本会 rsync 最小文件集（compose、Dockerfile、docker/、scripts/deploy-dod.sh、fixtures/、workspace 清单）到 `/opt/pulldeck`，然后在远端执行 `deploy-dod.sh`。服务器需具备 `rsync`、`docker compose v2`、`curl`、`openssl`。

## 三、镜像从哪来

- **CI 构建**：`.github/workflows/ci.yml` 在 `main` push / `v*` tag 时构建并推送 `ghcr.io/dogermmc/pulldeck`：
  - `latest`（默认分支）
  - `sha-<short>`（每次提交）
  - 版本 tag（打 `v1.2.3` 时生成 `1.2.3` / `1.2`）
- **GHCR 可见性**：GitHub 的容器包默认是 private。要么在 GitHub → Packages → pulldeck → Settings 改成 public，要么在服务器上 `echo <PAT> | docker login ghcr.io -u <user> --password-stdin`。
- **本地构建**：`./scripts/deploy-dod.sh --build` 或 `docker compose -f docker-compose.dod.yml build`。

## 四、关键环境变量（`.env`）

| 变量 | 说明 |
|---|---|
| `PULLDECK_IMAGE` | 镜像地址，默认 `ghcr.io/dogermmc/pulldeck:latest` |
| `PULLDECK_BIND` / `PULLDECK_PORT` | 宿主机监听地址/端口，默认 `0.0.0.0:8787`（有反向代理时改为 `127.0.0.1` 仅本机可达） |
| `PULLDECK_PUBLIC_URL` | 对外访问地址，用于生成应用 URL 与文档 |
| `PULLDECK_TOKEN_SECRET` | Desktop/机器 Bearer Token 签名密钥，**必填**，`openssl rand -hex 32` |
| `PULLDECK_MASTER_KEY` | 可选 AES-256-GCM 主密钥；留空则在数据卷生成 `/data/master.key`（与 DB 分开备份） |
| `PULLDECK_ADMIN_USERNAME/PASSWORD` | 首次启动创建的管理员（用户表非空后不再使用） |
| `PULLDECK_PROBE_HOST` | **DoD 关键**：`host.docker.internal`。健康检查探测兄弟容器发布在宿主机的端口，Caddy 上游也指向宿主机网关 |
| `PULLDECK_CONSOLE_DOMAIN` | 可选：控制台自身绑定的域名（配合 `--with-caddy` 自动 HTTPS） |
| `CADDY_ADMIN_URL` | 启用 caddy profile 时默认 `http://caddy:2019` |

## 五、为什么 DoD 要设置 `PULLDECK_PROBE_HOST`

PullDeck 创建的每个应用容器会把容器端口发布到宿主机（`20000–29999` 自动分配，或固定端口）。

- 容器内 daemon 的 `127.0.0.1` 是 **PullDeck 容器自己的 loopback**，不是宿主机，探测不到发布端口。
- 所以健康检查与 Caddy 上游统一使用 `PULLDECK_PROBE_HOST`：DoD 下为 `host.docker.internal`（compose 里已通过 `extra_hosts: host.docker.internal:host-gateway` 映射到宿主机网关）。
- 非容器（systemd）部署保持默认 `127.0.0.1`。

对应代码：`apps/daemon/src/config/env.ts`（`PULLDECK_PROBE_HOST`）、`services/healthcheck.ts`（`probeHost`）、`services/proxy.ts`（`upstreamHost`）。

## 六、Caddy 自动 HTTPS（可选）

```bash
# .env
PULLDECK_CONSOLE_DOMAIN=pulldeck.example.com
CADDY_ADMIN_URL=http://caddy:2019

./scripts/deploy-dod.sh --with-caddy
```

Caddy 以 `--profile caddy` 启动，暴露 80/443，Admin API 在容器网络的 `caddy:2019`。
daemon 启动时通过 Admin API 的 `POST /load` 原子加载完整配置：控制台域名 + 所有绑定了域名的应用。
应用在 Web 面板里配置域名后，部署成功即自动注册路由并签发证书（`apps/daemon/src/services/proxy.ts`）。

Caddy 不可达时自动降级为 **dry-run**：路由仍记录在 SQLite，并在 `dataDir/caddy/` 生成 `Caddyfile` 与 `caddy.json` 供手动 apply。

## 七、运维命令

```bash
docker compose -f docker-compose.dod.yml --env-file .env logs -f pulldeck
docker compose -f docker-compose.dod.yml --env-file .env restart pulldeck
docker compose -f docker-compose.dod.yml --env-file .env pull && \
docker compose -f docker-compose.dod.yml --env-file .env up -d      # 升级
docker compose -f docker-compose.dod.yml --env-file .env down        # 停止（数据卷保留）
docker volume ls | grep pulldeck                                     # 数据卷
```

数据都在 `pulldeck-data` 卷里：`pulldeck.db`（SQLite，WAL）、`master.key`、`logs/`、`backups/`、`repos/`、`caddy/`。
备份时把 **SQLite 与 master.key 分开存放**（见 ROADMAP 2.10「配置自身备份」）。

## 八、验证清单

```bash
curl -s http://127.0.0.1:8787/api/v1/health | jq
# { "status":"ok", "version":"0.1.0", "docker":{"mode":"docker","available":true}, ... }

docker ps --filter label=pulldeck.managed=true        # 部署一个应用后应出现带该标签的容器
docker inspect pulldeck-demo --format '{{json .HostConfig.LogConfig}}'   # local + max-size=10m + max-file=3
```

## 九、故障排查

| 现象 | 原因 / 处理 |
|---|---|
| 容器启动即退出，日志 `Docker engine is not reachable` | 没挂载 `/var/run/docker.sock`，或宿主机 docker 未运行 |
| 部署一直卡在 `healthchecking` 失败 | `PULLDECK_PROBE_HOST` 仍是默认 `127.0.0.1`；DoD 下必须设 `host.docker.internal` |
| 部署健康检查通过但面板访问不到应用域名 | 未启用 caddy profile，或域名未解析到本机 / 80、443 未放行 |
| `docker pull` 镜像失败 | GHCR 包是 private：在服务器上 `docker login ghcr.io` 或用 public 包 |
| 磁盘清理没释放 | 清理任务需等下一个 cron 周期；或在「磁盘治理」页点「立即清理」 |
