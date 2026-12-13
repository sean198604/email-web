# email-web 部署到 PocketBay 说明（托管 PostgreSQL 版）

> ⚠️ **已废弃（2026-12-13）**：已彻底放弃 PocketBay 托管部署，线上统一改为阿里云服务器自建（https://mail.seans.cc.cd ，47.79.93.141:5051，SQLite 命名卷）。本文档仅作历史留档，不再适用；请勿按此操作。

> 产物：`D:\EMAIL\email-web-pocketbay.zip`（已排除 node_modules/.next/.git/.env/本地数据库/生成的 prisma 客户端，约 0.42 MB）
> 平台：https://pocketbay.com —— 面向 AI 应用的一键部署平台，自动构建 + 自动 HTTPS + `*.pocketbay.app` 子域。
> 数据库：平台**每项目独立托管 PostgreSQL**，部署成功时注入 `DATABASE_URL`（经平台数据库代理）。
> 接入手册：https://pocketbay.com/api/database/instructions ｜ 部署手册：https://pocketbay.com/api/deploy/instructions

---

## 一、为什么改用托管 PostgreSQL（而不是之前的 SQLite 持久卷）

控制台「接入平台数据库」按钮只展示一句话口令，**不会在点击时开通数据库**；真正的托管库在**部署会话里声明、部署成功时开通并注入 `DATABASE_URL`**。

| 方案 | 结论 |
|---|---|
| 之前考虑的 SQLite + `/data` 持久卷 | 平台支持，但平台**更推荐**托管 PostgreSQL（beta），且免去自己管文件落盘 |
| **本次采用：托管 PostgreSQL** | ✅ 平台原生托管、自动备份/高可用，无需关心文件卷；接入手册明确要求读 `DATABASE_URL` |

---

## 二、本次为接入 PostgreSQL 改的源码（关键！）

> ⚠️ 平台给的 `/database` 接入手册对"通用项目"够用，但对**本项目有 4 个会踩的坑**，已逐一处理：

| # | 手册原本的坑（对照本项目） | 处理方式 |
|---|---|---|
| 1 | **Prisma `provider` 是写死的**，手册只让改 `provider="postgresql"`，但本地 Docker 跑的是 SQLite，直接改会让本地整套崩 | 双 schema：`schema.prisma`(provider=postgresql，平台目标) + `schema.sqlite.prisma`(provider=sqlite，本地)。`prisma.config.ts` 用 `PRISMA_SCHEMA_FILE` 选择，**本地 SQLite 环境原样保留** |
| 0 | **⚠️ Prisma 7 的 schema 文件不再支持 `datasource.url` 属性**（构建报 `P1012`）。平台数据库 runbook 的 Prisma 示例写了 `url = env("DATABASE_URL")`，那是给旧版 Prisma 的——本项目用 Prisma 7.8.0，加这行会直接让 `prisma generate` 在构建第 1 步挂掉，`next build` 根本跑不到 | **`url` 只能放 `prisma.config.ts` 的 `datasource.url`**（本项目已就位，读 `process.env.DATABASE_URL` 带占位串兜底）；`schema.prisma` 只留 `provider = "postgresql"`，绝不可有 `url` 行。`db.ts` 的 `new PrismaClient({ adapter })` 适配器写法已是 Prisma 7 正确写法，不用改 |
| 2 | **没提 adapter 要换**——`src/lib/db.ts` 写死了 `PrismaBetterSqlite3`，只改 schema 不改 adapter，连 postgres 会运行时崩溃 | `db.ts` 按 `DATABASE_URL` 前缀自动分支：`postgresql://`→`PrismaPg`(max:5)，其余→`PrismaBetterSqlite3`；并新增依赖 `@prisma/adapter-pg` + `pg` |
| 3 | **现有 migration 是 SQLite 方言**，`prisma migrate deploy` 在 postgres 上直接失败 | 新增 `scripts/start.mjs` 智能启动：postgres 走 `prisma db push`（空托管库最稳、幂等），sqlite 走 `prisma migrate deploy` |
| 4 | **默认 `migrate:none` = 空库**，本地 SQLite 里的数据不会带过去 | 已在下方「数据迁移」说明，由你决定要不要把本地数据导上去 |

### 改动文件清单

1. **`prisma/schema.prisma`** — `provider` 由 `sqlite` → `postgresql`（平台目标；模型字段全部 SQLite/Postgres 通用，无需改类型）。
2. **`prisma/schema.sqlite.prisma`**（新增）— 原 schema 的 SQLite 副本，供本地使用。
3. **`prisma.config.ts`** — `schema: process.env["PRISMA_SCHEMA_FILE"] ?? "prisma/schema.prisma"`（未设则用 postgres 版）。
4. **`src/lib/db.ts`** — 按 `DATABASE_URL` 前缀选择 `PrismaPg` / `PrismaBetterSqlite3` 适配器。
5. **`package.json`** —
   - 依赖新增 `@prisma/adapter-pg`、`pg`
   - `build` 改为 `prisma generate && next build`（**关键**：保证平台构建时按 postgres 重新生成 Prisma 客户端，不会误用本地 SQLite 版）
   - `start` 改为 `node scripts/start.mjs`
6. **`scripts/start.mjs`**（新增）— 按数据库类型选 `db push` / `migrate deploy` 再 `next start`。
7. **`Dockerfile`** — 新增 build arg `PRISMA_SCHEMA_FILE`（本地传 sqlite；平台不传则用默认 postgres）；`CMD` 改为 `npm run start`。
8. **`docker-compose.yml`** — 本地构建/runtime 均传 `PRISMA_SCHEMA_FILE=prisma/schema.sqlite.prisma`，**本地 SQLite 工作流完全不变**。

---

## 三、上传 / 部署类型与配对页配置

### 部署类型：选「nextjs」（强烈建议）
- 项目根既有 `next` 依赖又有 `Dockerfile`，平台可能识别为 dockerfile 或 nextjs。**请上传后在配对页确认部署类型为 `nextjs`**。
- 选 nextjs 时平台用自己的流水线：`npm ci` → `prisma generate`（按 `schema.prisma`=postgresql 生成客户端）→ `next build`，最稳。
- 若选了 dockerfile，平台会继承 Dockerfile 的 `PRISMA_SCHEMA_FILE` 默认（空→postgres），也能用，但 nextjs 更简单可控。

### 控制台 / 配对页环境变量

| 变量 | 值 | 说明 |
|---|---|---|
| `JWT_SECRET` | **必填**，强随机串 | ⚠️ `src/middleware.ts` 缺失此值会直接 throw 崩溃。生成：`openssl rand -base64 48` |
| `COOKIE_SECURE` | `true` | HTTPS 场景必须开（production 下默认 true，显式设更稳） |
| `ADMIN_EMAIL` | 管理员引导邮箱，如 `admin@example.com` | ⚠️ 本地 Docker 由 `.env` 注入；**部署包不含 `.env`，平台必须在此显式设置**，否则注册只会得到普通 user，无管理员、进不了 `/admin` |
| `ADMIN_PASSWORD` | 管理员引导密码（自定强密码） | 与 `ADMIN_EMAIL` 配套；**用该邮箱+密码去「注册」才会自动成为 `admin`**（引导仅注册时触发，已注册的普通账号不会自动升级） |
| `DATABASE_URL` | 平台注入 **或** 手动兜底 | 正常情况下平台部署成功时自动注入托管 PostgreSQL 连接串；**若多次部署仍为「数据库模式 none」/「未检测到 DATABASE_URL」，说明托管库未真正绑定，可在控制台手动设为本项目外部 PostgreSQL 连接串（Neon/Supabase 等，带 `?sslmode=require`）作为兜底**，应用启动会自动 `prisma db push` 建表 |
| `NODE_ENV` | `production` | 镜像/Dockerfile 已设 |
| `PORT` | 不填 | 平台自动注入 |
| `PRISMA_SCHEMA_FILE` | **不要设**（留空） | 留空 → 平台用默认 `schema.prisma`(postgresql)。本地/外部 PostgreSQL 都走 postgres 版，仅本地 compose 才设 sqlite |

> 切勿把本地 `.env` 打进包或明文发给平台。`JWT_SECRET` 请在 PocketBay 控制台/配对页单独设置。

---

## 四、数据库开通（接入平台托管 PostgreSQL）

1. 控制台「接入平台数据库」按钮只是展示口令；**真正开通发生在部署会话声明之后、部署成功时注入 `DATABASE_URL`**。
2. 默认 `migrate=none` = 开通**空库**。本项目的 `scripts/start.mjs` 在启动时自动 `prisma db push` 把表结构推到空库，无需手动导入结构。
3. 数据库代理有**连接数上限**，应用侧已用驱动连接池（`PrismaPg` max:5），不要每个请求新建连接。
4. 明文密码不会长期展示在控制台；应用只从 `DATABASE_URL` 读取，**禁止**把主机/密码写进源码或前端。

---

## 五、数据迁移（重要决策点）

> 平台默认开的是**空库**。你本地 SQLite 里的**用户 / 联系人 / 绑定邮箱 / 模板 / 任务 / 发送记录全部不会自动带过去**。

- **全新上线（推荐用于首次上生产）**：直接用空库，注册管理员账号即可，干净无包袱。
- **要带本地数据上去**：需要在部署会话里声明 `migrate=schema_and_data` 并上传 dump（SQLite → PostgreSQL 的转储）。这一步较繁琐且需手工处理方言差异，**需要我帮你做请单独说**。

---

## 六、上线后必做验证

1. 打开 `https://<slug>.pocketbay.app`，用管理员账号登录。
2. **发一封测试邮件**，确认 SMTP 出网（465/587）放行——这是唯一上线前未 100% 确认的风险点。若平台封锁出网，发信功能不可用，需联系平台或换 SMTP 服务。
3. 检查「系统管理」能看到用户 / 联系人 / 绑定邮箱（管理功能正常）。
4. 控制台「状态 / 开发者高级设置 → 数据库」可查看脱敏的连接信息。

---

## 七、回滚与本地运行

- 本地 `docker compose build && docker compose up -d` 行为**完全不变**（compose 传 `PRISMA_SCHEMA_FILE=sqlite`，仍用本地 SQLite）。
- 若将来要本地也用 PostgreSQL：在 `docker-compose.yml` 加一个 `postgres` 服务并把 `DATABASE_URL` 指向它、`PRISMA_SCHEMA_FILE` 留空即可。
- 部署前已备份生产库：`D:\EMAIL\db_backups\dev_backup_20260921_132305.db`。

---

## 八、我无法替你做的事（需你手动）

- **实际"重新部署到项目 #2312"**：需要 PocketBay 的 device_secret（走 API 部署）或你在网页手动重传本 zip。我已把代码改好并打好包。
- **开通托管库 + 注入 `DATABASE_URL`**：在平台部署会话里声明数据库意向后，部署成功时自动完成（按钮本身不开库）。
- **重置 `JWT_SECRET` 后必须重新部署**，容器才会拿到新连接串。

---

## 九、部署可靠性加固（已做，确保"上传 zip 即跑"）

为避免上传后构建/启动阶段崩在隐蔽点，已加两道保险：

1. **`postinstall: prisma generate || true`**（package.json）
   - 即便平台部署类型**不执行你 `build` 脚本、直接跑 `next build`**，安装阶段也会先生成 Prisma 客户端；`|| true` 保证本地 Docker 在 schema 尚未就位时不阻断 `npm ci`。
   - zip 内已**刻意剔除** `src/generated/prisma`，强制平台按 `schema.prisma`（postgresql）重新生成，避免 SQLite 版客户端误连 PostgreSQL 崩溃。
2. **移除 `next/font/google`（Geist）依赖**
   - 改为 CSS 系统字体栈（`globals.css` 的 `--font-sans` / `--font-geist-*`），`next build` **不再访问 Google Fonts**，构建期无外网依赖，离线可过。

> 唯一上线前无法 100% 确认的环境风险仍是 **SMTP 出网（465/587）**：平台文档未禁止出网，但没明确保证放行。上线后务必先发一封测试邮件验证——发不出去才是真问题。

---

## 十、首次部署失败的根因与修复（2026-09-21）

首次上传 zip 部署失败。根因是 **`better-sqlite3`（原生模块）被放在常规 `dependencies`**，而 PocketBay「nextjs」部署类型在构建期执行 `npm install`——平台 build 镜像通常**没有 C/C++ 编译工具链**（无 `python3/make/g++`），`better-sqlite3` 编译失败 → `npm install` 直接挂 → 部署失败。本地 Docker 能跑是因为 builder 阶段显式装了编译工具，平台没有这步。

### 修复（已重新打包进 zip）
1. **`better-sqlite3` 与 `@prisma/adapter-better-sqlite3` 移入 `optionalDependencies`**：平台装不上就跳过，且平台运行时走 PostgreSQL（纯 JS 适配器，无需编译），根本不会用到 SQLite 包。
2. **`src/lib/db.ts` 默认 `DATABASE_URL` 改为 postgres 占位串**（`postgresql://localhost:5432/build_placeholder`）：构建期（平台未注入 DATABASE_URL）走纯 JS 的 `PrismaPg` 适配器，不触碰任何原生模块；运行时平台注入真实 `postgresql://` 串、本地 Docker 注入 `file:` 串，各自走对应分支。
3. **SQLite 适配器改为函数内「变量式 `require`」按需加载**（包名存入变量，防止打包器在构建期静态解析该可选依赖）——平台构建不会因包缺失而报 "Module not found"，本地 Docker 运行时仍能正常解析。
4. **`dotenv` 显式加入 `dependencies`**：`prisma.config.ts` 首行 `import "dotenv/config"` 依赖它，`postinstall`/`db push` 加载配置时才不会 `Cannot find module 'dotenv'`。

### 重新上传前请确认
- 部署类型仍选 **「nextjs」**。
- 环境变量：`JWT_SECRET`（必填强随机串）+ `COOKIE_SECURE=true`；`DATABASE_URL` / `PRISMA_SCHEMA_FILE` 平台自动注入（**PRISMA_SCHEMA_FILE 留空**）。
- **zip 必须剔除 `.env`**（打包脚本已做）：否则平台 `next build` 会自动加载 `.env` 里的 `DATABASE_URL="file:./dev.db"`，让构建期 `db.ts` 走 SQLite 适配器分支，与 postgres 版生成的 client 冲突报 `PrismaClientInitializationError`，构建失败。
- 本地验证「平台构建」是否过关的正确姿势：把 `.env` 临时移开（`Move-Item .env .env.bak`）再 `next build`，模拟平台无 `.env`、构建期 `DATABASE_URL` 为空→走 postgres 占位串→`PrismaPg`（与 postgres provider 兼容）。验证完 `Move-Item .env.bak .env` 还原。
- 若**仍**部署失败，请把 PocketBay 给出的报错（`error_category` / `repair_hint` / 构建日志末尾）贴回来，便于精准定位（首因已排除，但无法 100% 排除平台其它限制，如 Node 版本 / SMTP 出网）。

---

## 十一、外部 PostgreSQL 兜底（平台托管库多次注入失败时用）

现象：`[start] 未检测到 DATABASE_URL` + 部署日志 `数据库模式 none` 反复出现，说明平台的托管 PostgreSQL 始终没绑定/注入到本服务。此时**不要再等平台托管库**，改用外部 PostgreSQL 最可靠：

1. 注册 **Neon**（https://neon.tech，免卡）或 Supabase，新建项目 → 复制连接串（形如 `postgresql://user:pass@ep-xxx.neon.tech/neondb?sslmode=require`）。
2. PocketBay 控制台给 email-web 加环境变量 `DATABASE_URL` = 上面的连接串（务必带 `?sslmode=require`）。
3. 重新部署（redeploy）。启动日志应出现 `npx prisma db push` → 自动建表 → Ready。
4. 注册管理员（控制台已设的 `ADMIN_EMAIL`/`ADMIN_PASSWORD`）→ 登录即用。

> 该路径完全绕开平台托管库：应用只读 `process.env.DATABASE_URL`，外部串与托管串对代码无差别。`PRISMA_SCHEMA_FILE` 仍留空（走 postgres 版）。
> 唯一前提：平台容器能出网到外部 5432（与 SMTP 出网同性质风险）；Neon/Supabase 均为公网端点，通常可达。

