\# 功能全景清单（一次性交付，不分阶段）



\## 一、Desktop（Tauri）



| 功能 | 说明 | 优先级 |

|---|---|---|

| 仓库管理 | 扫描/添加本地 Git 仓库，展示 remote、分支、未提交改动、最近 commit | ★★★ |

| 推送向导 | 选仓库 → commit（可选）→ push 到远端 | ★★★ |

| 机器管理 | 机器 CRUD、地址、Token、标签、在线状态、健康检查 | ★★★ |

| 触发部署 | 选机器 → 选 App → 触发 → 实时日志流 | ★★★ |

| 多机批量部署 | 多选机器并行调 Daemon，各自 WS 展示进度，汇总结果 | ★★ |

| 机器分组操作 | 按标签/环境批量操作 | ★★ |

| 凭据管理 | Token 用 `keyring` 存，Git 凭据/SSH key 管理 | ★★★ |

| 构建并推镜像（可选） | Desktop 侧 build 后 push 到 registry，服务器只 pull | ★★ |

| 设置 | Daemon 地址、默认目标、日志级别 | ★★ |



\---



\## 二、Daemon 后端（Hono + Node）



\### 2.1 基础设施

| 功能 | 说明 | 优先级 |

|---|---|---|

| Hono + `@hono/node-server` + `@hono/node-ws` | HTTP + WS 同端口 | ★★★ |

| 静态托管 Web 产物 | `serve-static` + SPA fallback，不加 Nginx | ★★★ |

| Zod 校验 | `@hono/zod-validator`，input 类型推导 | ★★★ |

| SQLite（better-sqlite3） | 配置、部署记录、指标、日志索引、审计 | ★★★ |

| pino + pino-roll | 按天切分，保留 7 天，单文件 10MB，生产 warn 级 | ★★★ |

| 统一错误处理 | `HTTPException` + `onError` | ★★★ |

| 优雅重启 | SIGTERM 处理，systemd 托管 | ★★ |



\### 2.2 鉴权与用户

| 功能 | 说明 | 优先级 |

|---|---|---|

| Bearer Token | Desktop 用，每机独立 | ★★★ |

| Session 登录 | Web 用，登录换 token | ★★★ |

| 多用户 + 角色 | admin / operator / viewer | ★★ |

| WS 鉴权 | query 传 token，onOpen 校验 | ★★★ |

| 审计日志 | 所有变更操作留痕，Web 可查 | ★★ |



\### 2.3 容器与镜像

| 功能 | 说明 | 优先级 |

|---|---|---|

| 容器列表/详情 | dockerode 查询 | ★★★ |

| 启停/重启/删除 | dockerode | ★★★ |

| 日志 tail | dockerode 流 | ★★★ |

| 实时 stats | dockerode，10s 频率 | ★★★ |

| exec 终端 | WS + xterm.js | ★★ |

| 镜像列表/拉取/删除 | dockerode / CLI | ★★★ |

| 容器日志限额（强制） | 创建时注入 `max-size=10m` × `max-file=3` 或 `local` 驱动 | ★★★ |

| 容器自愈 | restart policy + Daemon 兜底巡检 | ★★ |



\### 2.4 应用与部署

| 功能 | 说明 | 优先级 |

|---|---|---|

| App 配置模型 | repo、branch、build、port、env、卷、健康检查、触发器 | ★★★ |

| 手动部署 | `POST /apps/:id/deploy` | ★★★ |

| 部署状态机 | `pending → pull → build → start → healthcheck → success/failed → rollback` | ★★★ |

| 状态机幂等可恢复 | Daemon 重启识别中断部署，可续跑/回滚 | ★★★ |

| 健康检查门禁 | 临时端口探活通过才切流量 | ★★★ |

| 版本与 digest 记录 | 每次部署记 image digest + commit | ★★★ |

| 回滚 | 切回某 digest，保留 N 版 | ★★★ |

| 自动拉取：轮询 | `git ls-remote` 比对 SHA，默认 120s | ★★ |

| 自动拉取：Webhook | GitHub HMAC 验签 | ★★ |

| 多环境配置 | dev/staging/prod，同 App 不同配置 | ★★ |

| 密钥加密存储 | 加密落库，API 返回脱敏 | ★★★ |

| 部署审批（可选） | 生产环境人工确认 | ★ |

| 部署进度 WS | `/ws/deploy/:id` 推状态与日志 | ★★★ |



\### 2.5 入口（反代 + 证书）

| 功能 | 说明 | 优先级 |

|---|---|---|

| Caddy 集成 | 单二进制，内存 \~15MB，Admin API 配置 | ★★★ |

| 域名绑定 | App 配域名，自动注册路由 | ★★★ |

| 自动 HTTPS | Let's Encrypt 自动申请/续期 | ★★★ |

| 端口自动分配 | 应用不写死宿主端口，Daemon 分配内网端口 + 反代暴露 | ★★★ |

| 端口冲突检测 | 部署前检测 | ★★ |

| 零停机切换 | 健康检查通过后原子切路由 | ★★ |



\### 2.6 监控与告警

| 功能 | 说明 | 优先级 |

|---|---|---|

| 主机指标 | CPU/内存/磁盘/网络，systeminformation，5s | ★★★ |

| 容器指标 | 每容器 stats，10s | ★★★ |

| 指标降采样 | 24h 原始 / 7d 5min / 30d 1h，行数上限 | ★★ |

| 告警规则引擎 | CPU/内存/磁盘/容器宕机/健康检查失败 → 阈值 | ★★★ |

| 通知通道 | Webhook 抽象 + 飞书/钉钉/企业微信/邮件 | ★★★ |

| 告警去重/静默 | 基础去重，避免刷屏 | ★★ |

| 事件时间线 | 审计 + 部署事件 + 告警统一视图 | ★★ |

| 指标 WS 推送 | `/ws/metrics` | ★★★ |



\### 2.7 磁盘治理

| 功能 | 说明 | 优先级 |

|---|---|---|

| 镜像按版本清理 | 每 App 保留 N=3 版，按 digest 去重 | ★★★ |

| 悬空镜像清理 | 部署后 `docker image prune --filter dangling=true` | ★★★ |

| 构建缓存上限 | `builder prune --keep-storage=2GB` | ★★★ |

| 集中清理调度器 | 5min/1h/每天/部署后 四档任务 | ★★★ |

| 日志历史落盘 + FTS | 按天切分，保留 7 天，SQLite FTS 搜索 | ★★ |

| SQLite 维护 | `auto\_vacuum` + 定期 VACUUM + WAL 控制 | ★★ |

| 磁盘预算与告警 | 80% warning / 90% critical | ★★★ |

| 紧急降级链 | >90% 自动删最老备份→清缓存→缩日志保留 | ★★ |

| 构建策略：Desktop/CI build + Daemon pull | 服务器不 build，零构建缓存 | ★★ |

| Daemon 保留 build 能力作兜底 | 无 registry 场景用 | ★★ |



\### 2.8 备份与定时任务

| 功能 | 说明 | 优先级 |

|---|---|---|

| 卷备份 | 保留 3 份，本地 1 份 + 可选远端 | ★★ |

| 备份滚动 | 超出删最老，硬链接增量 | ★★ |

| 定时任务抽象 | cron：定时部署/备份/清理 | ★★ |



\### 2.9 自运维

| 功能 | 说明 | 优先级 |

|---|---|---|

| 自更新 | 拉新版本重启 | ★★ |

| 配置热加载 | 部分配置不重启生效 | ★★ |

| 崩溃自动拉起 | systemd Restart=always | ★★★ |

# 补充：Daemon 功能清单新增一节



\### 2.10 配置与密钥中心

> 不托管数据库，但连接信息、密钥、公共配置统一由 Daemon 存储与分发，项目只引用不复制。

| 功能 | 说明 | 优先级 |
|---|---|---|
| 三类对象模型 | Variable（明文）/ Secret（加密）/ Group（变量组，打包引用） | ★★★ |
| 作用域层级 | `global → environment → app`，同名后者覆盖前者 | ★★★ |
| 引用语法 | App env 里写 `${var:KEY}` / `${secret:KEY}` / `${group:NAME}`，部署时解析注入 | ★★★ |
| 变量组（Group） | 连接信息打包成组（host/port/user/password/db 或整串 URL），配一次多处引用 | ★★★ |
| 部署时注入（主路径） | `docker run` 时解析引用 → 解密 Secret → 注入 env；改 Secret 需重新部署生效 | ★★★ |
| 运行时拉取（可选） | App 用专属 token 调 `POST /config/resolve`，只返回自身作用域解析结果，支持热更新 | ★★ |
| Secret 加密 | AES-256-GCM，密文 + nonce 落 SQLite；主密钥存文件（600）或环境变量，不落库 | ★★★ |
| 脱敏返回 | API 读取 Secret 返回 `****` 或前缀/长度，不返回明文 | ★★★ |
| 引用校验 | 部署前校验引用的 var/secret/group 是否存在，缺失则阻止或告警 | ★★★ |
| 变更影响面 | `GET /config/references?key=xxx` 查某 key/group 被哪些 App、哪些环境引用 | ★★ |
| Secret 版本与回滚 | `secret_versions` 表记录 key/version/ciphertext/updated_by/ts，可回滚旧版本 | ★★ |
| 变更传播提示 | Secret/Group 修改后提示"以下 App 需重新部署生效" | ★★ |
| 部署记录绑定配置版本 | 部署记录里记本次使用的配置版本，回滚部署时可一并回滚配置 | ★ |
| 审计 | 谁改了哪个 Secret/Group、谁读取了解密值（部署注入算系统读取）均留痕 | ★★ |
| App token | 运行时拉取用，只读自身作用域，可吊销 | ★★ |
| 配置自身备份 | 随 Daemon SQLite 一起备份；master key 单独存，二者分开 | ★★★ |
| 无 Resource 容器 | 不托管 PG/MySQL 等数据库容器，不建 `resources` 表，连接信息就是 Group | ★★★ |




\---



\## 三、Web 管理面板（Vue 3 + Element Plus + Lucide）



| 页面 | 功能 | 优先级 |

|---|---|---|

| 登录 | Session 登录 | ★★★ |

| 概览 Dashboard | 主机资源、容器数、运行中/异常、最近部署、告警摘要 | ★★★ |

| 容器 | 列表/详情/启停/日志实时/exec 终端/stats 图表 | ★★★ |

| 镜像 | 列表/拉取/删除/占用 | ★★★ |

| 应用 | CRUD、部署、回滚、环境变量（密钥脱敏）、域名配置 | ★★★ |

| 部署记录 | 时间线、状态、日志、回滚入口 | ★★★ |

| 监控 | CPU/内存/磁盘/网络曲线（ECharts）、告警配置 | ★★★ |

| 告警 | 规则列表、通知渠道配置、告警历史 | ★★ |

| 日志搜索 | 按容器/时间/关键词查历史日志 | ★★ |

| 域名/路由 | 反代路由列表、证书状态 | ★★ |

| 备份 | 卷备份列表、手动备份/恢复 | ★★ |

| 定时任务 | 任务列表、cron 配置、执行记录 | ★★ |

| 审计日志 | 操作记录查询 | ★★ |

| 用户与权限 | 用户 CRUD、角色分配 | ★★ |

| 系统设置 | 鉴权、webhook、轮询间隔、磁盘阈值、清理策略、自更新 | ★★★ |

| 机器分组 | 标签管理（供 Desktop 用） | ★★ |



\---



\## 四、通信与数据契约



| 项 | 说明 | 优先级 |

|---|---|---|

| `shared` 包 | TS 类型 + API 契约 + zod schema，三端共用 | ★★★ |

| REST 约定 | `/api/v1/\*`，查询/命令 | ★★★ |

| WS 约定 | `/ws/logs`、`/ws/metrics`、`/ws/deploy/:id`、`/ws/exec` | ★★★ |

| WS 消息格式 | 统一 `{ type, data }` JSON | ★★★ |

| 错误格式 | 统一 `{ error, code }` | ★★★ |



\---



\## 五、明确不做（边界，防蔓延）



\- Kubernetes / 集群调度器

\- Prometheus / Grafana / ELK / Loki

\- 灰度按比例、金丝雀自动分析

\- 审批流、复杂 RBAC 矩阵

\- 多租户、计费

\- 存储分层、冷热归档、压缩归档

\- 真正的 CI/CD 流水线编排

\- 整机镜像备份



\---



\## 六、技术栈与约束回顾



| 项 | 选型 |

|---|---|

| Desktop | Tauri 2 + Vue 3 + Element Plus + Lucide + keyring |

| Daemon | Node 20 + Hono + `@hono/node-server` + `@hono/node-ws` + `@hono/zod-validator` + zod |

| Docker | dockerode（查询）+ docker CLI 子进程（build/run/pull） |

| Git | simple-git |

| DB | better-sqlite3 |

| 日志 | pino + pino-roll |

| 指标 | systeminformation |

| 反代 | Caddy |

| Web | Vue 3 + Vite + Element Plus + Lucide + ECharts |

| 通信 | REST + WebSocket |

| Monorepo | pnpm workspace，`shared` 包共用类型 |



\*\*低配约束\*\*：Daemon 稳态 50–70MB 内存；40G 盘跑 3 个月使用率 ≤60%；服务器不 build（Desktop/CI build + Daemon pull）；容器日志强制限额；镜像按 N=3 版清理；全量清理调度器兜底。



\---



\## 七、一句话总览



> \*\*一张清单覆盖全部功能域\*\*：Desktop 管推与多机，Web 管看与操作，Daemon 管执行、入口、观测、治理、磁盘与自运维。所有功能点一次列全，按 ★ 级取舍，不设批次。





