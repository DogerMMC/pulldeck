# 部署一个真实业务应用（数据库 + HTTPS 域名 + 服务器证书 + .env 密钥）

本文对应一种常见场景：

- 应用带一个数据库（容器或同机服务）
- 需要 HTTPS，域名已解析到目标服务器
- TLS 证书文件已经在目标服务器上
- 一些密钥放在服务器上的 `.env` 里
- 源码在 GitHub，CI 里 `pnpm build` 产出镜像，再在目标服务器上 `start`

**结论：能做到。** 下面是逐项对照与配置方法。

## 一、能力对照

| 需求 | PullDeck 现状 | 怎么用 |
|---|---|---|
| 源码在 GitHub | ✅ `repoUrl` + `branch` | 应用配置里填写 |
| GitHub 上 `pnpm build` | ✅ 推荐：GitHub Actions 构建并推镜像（本仓库的 `.github/workflows/ci.yml` 就是范例） | 产物推到 GHCR/私有 registry；PullDeck 用 `build.mode=pull` 拉取 |
| 目标服务器上 `start` | ✅ 拉取镜像 → 创建容器 → 启动 → 健康检查门禁 | 部署按钮 / `POST /apps/:id/deploy` / webhook / 轮询 / cron |
| 携带数据库 | ✅ 两种方式（见第二节） | 同机容器 + 共享 Docker 网络；或外部数据库 |
| HTTPS 域名（自动证书） | ✅ Caddy Admin API 原子换路由 + Let's Encrypt | `domains[].tls=true`，不填证书路径 |
| **证书在目标服务器上** | ✅ 新增：`domains[].certFile/keyFile` | Caddy `tls load_files`，该域名跳过 ACME |
| 密钥在服务器 `.env` | ✅ 新增：`envFile` | 注入为容器环境变量，应用 env / 配置中心同名项优先 |
| 私有镜像仓库 | ✅ 新增：`registry`（密码加密存储、只写） | 拉镜像时使用 `X-Registry-Auth` |
| 应用访问数据库容器 | ✅ 新增：`network`（+ 以 slug 为网络别名） | 同一用户定义网络内用 `http://<db-slug>:<port>` |

> 数据库本身不要求用 PullDeck 管：PullDeck 可以创建并管理数据库容器（把数据库也当成一个 `build.mode=pull` 的应用，镜像如 `postgres:16-alpine`，配好卷与端口即可），也可以只连外部数据库。

## 二、数据库怎么放

### 方式 A：数据库也是同机容器（推荐，用共享网络）

1. 先建一个用户定义网络（一次性）：

```bash
docker network create pulldeck-net
```

2. 在 PullDeck 里建一个「数据库」应用：
   - `imageRepo: postgres`，`imageTagTemplate: 16-alpine`
   - `containerPort: 5432`，`portMode: auto`（不必对外暴露）
   - `volumes: [{ source: app_db_data, target: /var/lib/postgresql/data }]`
   - `env: { POSTGRES_USER: "app", POSTGRES_PASSWORD: "${secret:DB_PASSWORD}", POSTGRES_DB: "app" }`
   - `network: pulldeck-net`
   - `healthCheck: { type: tcp, retries: 20 }`

3. 建业务应用：
   - `network: pulldeck-net`
   - `envFile: /srv/orders/.env`（或直接用配置中心）

4. 业务应用的 `.env` 里写：

```dotenv
DATABASE_URL=postgres://app:${secret:DB_PASSWORD}@db:5432/app
```

（`db` 是数据库应用的 `slug`；PullDeck 把它设为网络别名，同网络内可直接解析。）

> 若不想在 `.env` 里写引用，也可以把 `DATABASE_URL` 整串放进配置中心的 Secret，应用 env 写 `DATABASE_URL: "${secret:DATABASE_URL}"`。

### 方式 B：外部数据库

`.env` 或配置中心里直接写连接串即可，`network` 不需要。

## 三、密钥：`.env` 在服务器上

`apps/<id>` 的 `envFile` 指向服务器上的文件（绝对路径，或相对 daemon 数据目录）。部署时解析并注入容器环境变量：

- 支持 `KEY=VALUE`、`export KEY=VALUE`、单/双引号、`#` 注释、空行
- **优先级**：`envFile` < 配置中心（Variable/Secret/Group）< 应用 `env`
- `.env` 里的值也可以写 `${var:…}` / `${secret:…}` 引用（在 `env` 里写引用时生效）
- 建议 `chmod 600`，并确保 daemon 进程用户可读
- 注意：`.env` 的变量只进入容器环境，**不会**出现在 PullDeck 的 API 响应里

## 四、HTTPS：证书在服务器上

域名配置有两种模式：

```jsonc
// 模式 1：自动申请 Let's Encrypt（证书由 Caddy 管理）
{ "host": "app.example.com", "path": "/", "tls": true }

// 模式 2：使用服务器上已有证书（跳过 ACME）
{
  "host": "app.example.com",
  "path": "/",
  "tls": true,
  "certFile": "/etc/ssl/app.example.com.crt",
  "keyFile": "/etc/ssl/app.example.com.key"
}
```

要点：

- 两个路径必须是 **daemon 能读到的绝对路径**，且 `certFile`/`keyFile` 必须成对出现（创建/更新时会校验文件存在）
- Caddy 必须能读到这些文件：DoD 模式下把证书目录挂进 caddy 容器，例如 `-v /etc/ssl:/etc/ssl:ro`，或把证书放进 `pulldeck-data` 卷
- 证书域名要覆盖 `host`；配置会生成 `tls load_files`，该域名不再走 ACME
- 混合模式可以：有的域名自动证书，有的域名用已有证书
- 更新证书后执行一次 `POST /api/v1/caddy/sync`（或重新部署）让 Caddy 重新加载

## 五、GitHub 上 `pnpm build` → 服务器上 `start`

推荐流水线（`build.mode=pull`，服务器零构建）：

```yaml
# .github/workflows/build.yml（示例）
on: { push: { branches: [main] } }
jobs:
  image:
    runs-on: ubuntu-latest
    permissions: { contents: read, packages: write }
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22, cache: pnpm }
      - run: pnpm install --frozen-lockfile
      - run: pnpm build
      - uses: docker/login-action@v3
        with: { registry: ghcr.io, username: ${{ github.actor }}, password: ${{ secrets.GITHUB_TOKEN }} }
      - uses: docker/build-push-action@v6
        with:
          context: .
          push: true
          tags: ghcr.io/<owner>/<repo>:sha-${{ github.sha }}
```

在 PullDeck 里：

- `imageRepo: ghcr.io/<owner>/<repo>`
- `imageTagTemplate: sha-{sha8}`（与上面的 tag 规则对应）
- `registry: { server: "ghcr.io", username: "<owner>", password: "<PAT>" }`（密码只写、加密存储）
- 想自动部署：`autoPull.enabled=true`（轮询 `git ls-remote`）或配置 Webhook（HMAC 验签），或建一个 cron 定时任务

如果不想用 registry：把 `build.mode` 设为 `build`，由 daemon 拉代码、`docker build` 并直接启动（无需推送镜像；也可配 `pushTo` 推到 registry 给其他机器用）。

## 六、完整应用配置示例（API 请求体）

```jsonc
POST /api/v1/apps
{
  "name": "Orders API",
  "slug": "orders",
  "environment": "prod",
  "repoUrl": "https://github.com/DogerMMC/orders.git",
  "branch": "main",
  "imageRepo": "ghcr.io/dogermmc/orders",
  "imageTagTemplate": "sha-{sha8}",
  "containerPort": 3000,
  "portMode": "auto",
  "envFile": "/srv/orders/.env",
  "env": {
    "NODE_ENV": "production",
    "DATABASE_URL": "postgres://app:${secret:DB_PASSWORD}@db:5432/app"
  },
  "network": "pulldeck-net",
  "registry": { "server": "ghcr.io", "username": "DogerMMC", "password": "ghp_xxx" },
  "volumes": [{ "source": "orders_uploads", "target": "/app/uploads", "readOnly": false }],
  "domains": [{
    "host": "orders.example.com",
    "path": "/",
    "tls": true,
    "certFile": "/etc/ssl/orders.example.com.crt",
    "keyFile": "/etc/ssl/orders.example.com.key"
  }],
  "healthCheck": { "type": "http", "path": "/health", "retries": 20, "intervalMs": 1000, "timeoutMs": 3000 },
  "restartPolicy": "unless-stopped",
  "keepImageVersions": 3
}
```

部署后：`docker ps` 能看到带 `pulldeck.managed=true` 标签的容器；访问 `https://orders.example.com` 由 Caddy 终结 TLS 并转发到容器。

## 七、验证清单

```bash
# 1. 部署成功、健康检查通过
curl -s -H "authorization: Bearer $TOKEN" http://127.0.0.1:8787/api/v1/deployments/$DEP_ID | jq '.state'

# 2. 容器在共享网络里、环境变量注入
docker inspect <container> --format '{{json .NetworkSettings.Networks}}'
docker inspect <container> --format '{{range .Config.Env}}{{println .}}{{end}}' | grep DATABASE_URL

# 3. 应用容器能解析数据库容器（同网络）
docker exec <app-container> sh -c 'nc -zv db 5432'    # 或 node -e "fetch(...)"

# 4. HTTPS 与证书
curl -sI https://orders.example.com/health
echo | openssl s_client -connect orders.example.com:443 -servername orders.example.com 2>/dev/null | openssl x509 -noout -issuer -dates

# 5. 路由与证书状态
curl -s -H "authorization: Bearer $TOKEN" http://127.0.0.1:8787/api/v1/routes | jq
```

## 八、常见问题

| 现象 | 原因 / 处理 |
|---|---|
| 部署报 `certificate file not found` | 证书路径是 daemon 容器内看不到的宿主机路径：把证书目录挂进 caddy/daemon 容器，或改用卷内路径 |
| 访问域名证书仍是 Caddy 自动签发的 | 该域名没填 `certFile/keyFile`，或修改后未触发同步（`POST /caddy/sync`） |
| 应用连不上数据库容器 | 两边不在同一 `network`；或连接串用了 `localhost` 而不是数据库应用的 `slug` |
| `pull` 报 unauthorized | `registry` 凭据未填 / PAT 过期 / 包是 private 且 token 无 `read:packages` |
| `.env` 的变量没生效 | `envFile` 路径在 daemon 内不存在（创建时会校验）；或同名变量被应用 `env`/配置中心覆盖 |
| 更新了 `.env` 但容器没变化 | `.env` 在**部署时**读取；修改后重新部署一次 |
