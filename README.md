# MISAKA.LOG

基于 Cloudflare Workers、React Router、D1 和 Milkdown 的个人博客。

## 功能

- 响应式公开博客、文章分页、标签、归档和全文搜索。
- 浅色/深色主题：站主设置默认主题，读者可在页脚覆盖（localStorage 记忆，跟随系统/浅色/深色）。
- RSS 订阅（`/feed.xml`）与站点地图（`/sitemap.xml`）。
- 文章页标题锚点、代码块复制按钮、外链新标签标记、上下篇导航和阅读进度。
- Milkdown 富文本编辑器，Markdown 作为文章源数据。
- misaka-sso（OpenID Connect 授权码 + PKCE）与 GitHub OAuth 双提供方单管理员登录，可分别启用。
- 后台管理文章、标签、友情链接和站点设置。
- 背景、头像和正文图片使用外部 HTTPS 图床链接；背景支持主色占位与淡入。
- 友情链接默认读取目标站点的 `/favicon.ico`。

## 从 Sonic 迁移

推荐直接使用 Sonic 的 SQLite 数据库，这样可以完整保留文章、标签及其关联。先停止 Sonic 或复制一份数据库快照，再把副本放到项目根目录运行：

```bash
node scripts/migrate-sonic.mjs --input ./sonic.db
```

支持 `.db`、`.sqlite` 和 `.sqlite3`。迁移器以只读模式打开源数据库，不会修改 Sonic 数据。Sonic 的 JSON 完整数据导出仍可作为备用输入，但部分版本可能漏掉 `tag` 表，无法恢复标签名称。

命令只生成 `sonic-import.sql` 和 `sonic-import-report.json`，不会直接修改数据库。请先阅读报告，尤其检查富文本草稿、重复 Slug、失效标签关系和正文图片地址。

初始化并导入本地 D1：

```bash
npm run db:migrate:local
npx wrangler d1 execute DB --local --file ./sonic-import.sql
```

确认本地文章、日期、标签、图片和友链均正确后，再备份并导入远程 D1。重复生成文件时需显式添加 `--force`，避免误覆盖已经审阅过的迁移结果：

```bash
node scripts/migrate-sonic.mjs --input ./sonic.db --force
```

转换规则：

- Sonic 已发布文章保持发布状态；草稿和私密文章转为草稿；回收站文章跳过并写入报告。
- 只迁移 Sonic `type=POST` 的文章；`type=SHEET` 的“关于我”等独立页面跳过并写入报告。
- 只导入 Sonic 原有标签及文章标签关系，分类及文章分类关系直接丢弃。
- Markdown 文章重新生成安全 HTML 与阅读时间；富文本文章默认转为草稿并等待人工检查。
- 不导入友情链接和基础站点信息。
- 评论、附件记录、日志、相册、独立页面等其他整站数据不会导入，数量会明确写入报告。

## 环境要求

- Node.js 24 或更高版本。
- npm 11 或更高版本。
- Cloudflare 账户。

## 本地开发

安装依赖：

```bash
npm install
```

首次开发时复制 Wrangler 配置模板：

```bash
cp wrangler.example.jsonc wrangler.jsonc
```

本地开发可以保留模板中的 D1 占位 ID，Wrangler 使用本地模拟数据库。`wrangler.jsonc` 不提交到 Git；已有本地配置时不要再次复制覆盖。部署自己的实例时，在本地配置中填写自己的 Worker 名称和 D1 信息，不要修改模板中的占位值。

复制本地环境变量模板：

```bash
cp .dev.vars.example .dev.vars
```

填写 `.dev.vars`：

```dotenv
SSO_CLIENT_ID="misaka-sso 应用的 Client ID"
SSO_ALLOWED_SUBJECT="允许登录账号的 OIDC sub"
GITHUB_OAUTH_CLIENT_ID="GitHub OAuth Client ID"
GITHUB_OAUTH_CLIENT_SECRET="GitHub OAuth Client Secret"
GITHUB_ALLOWED_LOGIN="允许登录的 GitHub 用户名"
GITHUB_ALLOWED_USER_ID="GitHub 数字用户 ID"
TIMEZONE="Asia/Shanghai"
SESSION_SECRET="至少 32 字节的随机值"
```

可以只配置一种登录方式，也可以同时配置两种。某个提供方未配置或配置不完整时，登录页不会显示其入口；至少完整配置一种才能登录。

初始化本地 D1 并启动开发服务器：

```bash
npm run db:migrate:local
npm run dev
```

本地登录回调地址：

```text
misaka-sso: http://localhost:5173/auth/sso/callback
GitHub:     http://localhost:5173/auth/github/callback
```

本项目使用两类本地环境文件：

| 文件 | 用途 | 是否提交 |
| --- | --- | --- |
| `.dev.vars` | 博客本地运行所需的 SSO、GitHub OAuth 与会话变量 | 否 |
| `.wrangler.env` | Wrangler 部署所需的 Cloudflare API Token 与 Account ID | 否 |
| `.dev.vars.example` / `.wrangler.env.example` | 配置模板 | 是 |

## 首次配置与本地应急部署

日常发布使用下文的 GitHub Actions。首次创建 D1、设置运行时密钥，或 Actions 不可用时，可以使用本地 Wrangler。

### 1. 检查 Wrangler 配置

`wrangler.jsonc` 已被 Git 忽略，只保存本地部署配置；仓库仅提供 `wrangler.example.jsonc` 占位模板，不公开个人 D1 Database ID。Actions 会根据模板和 GitHub Environment 配置生成自己的临时配置，不读取本机文件。

部署自己的实例时，参考 `wrangler.example.jsonc` 修改本地 Worker 名称和 D1 配置。不要将 API Token、OAuth Secret 或会话密钥写入 Wrangler 配置。

### 2. 配置 Cloudflare API Token

创建一个具备 Workers Scripts Edit、D1 Edit 和 Account Settings Read 权限的 Cloudflare API Token，然后复制部署认证模板：

```bash
cp .wrangler.env.example .wrangler.env
```

填写本地 `.wrangler.env`：

```dotenv
CLOUDFLARE_API_TOKEN="你的 Cloudflare API Token"
CLOUDFLARE_ACCOUNT_ID="你的 Cloudflare Account ID"
```

`.wrangler.env` 已被 `.gitignore` 忽略。它只用于 Wrangler CLI 调用 Cloudflare API，不会被 Vite 自动加载或注入博客运行时，也不要将其提交到 Git。

验证身份：

```bash
npm run cf:whoami
```

确认显示的 Cloudflare 账户正确后再继续。SSH 环境不需要执行 `wrangler login`。

### 3. 创建 D1 数据库

```bash
npx wrangler d1 create misaka-blog --env-file .wrangler.env
```

命令会返回数据库名称和 `database_id`。打开本地的 `wrangler.jsonc`，将占位值替换为真实 ID：

```jsonc
"d1_databases": [
  {
    "binding": "DB",
    "database_name": "misaka-blog",
    "database_id": "你的真实 D1 Database ID",
    "migrations_dir": "migrations"
  }
]
```

注意：

- `binding` 必须保持为 `DB`，应用通过 `env.DB` 访问数据库。
- `database_name` 应与创建的 D1 名称一致。
- `wrangler.jsonc` 不提交；Actions 使用 GitHub Environment 中配置的数据库信息。
- `keep_vars: true` 会保留在 Cloudflare 控制台配置的普通运行时变量。
- 不要把 OAuth Secret 或 `SESSION_SECRET` 写入 Wrangler 配置。

### 4. 初始化远程 D1

```bash
npm run db:migrate:remote
```

Wrangler 会按顺序应用 `migrations/` 中的 SQL。首次部署必须执行该步骤，否则 Worker 会因缺少数据表而无法读取内容。

查看远程迁移状态：

```bash
npx wrangler d1 migrations list DB --remote --env-file .wrangler.env
```

### 5. 验证并完成首次部署

```bash
npm run typecheck
npm test
npm run deploy
```

`npm run deploy` 会先执行 React Router 生产构建，再通过 Wrangler 上传 Worker 服务端代码和浏览器静态资源。

首次部署时尚未配置任何登录方式是正常的。部署成功后，终端会显示类似地址：

```text
https://misaka-blog.<你的-workers子域>.workers.dev
```

### 6. 配置生产登录方式

可以只启用 misaka-sso 或 GitHub，也可以同时保留两者作为互为备用的登录入口。

#### misaka-sso

在 misaka-sso 的[新增应用](https://sso.misaka.ren/admin/clients/new)页面设置唯一的 Client ID、应用名称和完整回调 URL。应用使用 public client，不需要 Client Secret。

使用首次部署得到的 Workers 域名登记回调：

```text
https://misaka-blog.<你的-workers子域>.workers.dev/auth/sso/callback
```

回调必须与登记值完全一致。如果部署后修改了域名，需要同步更新 misaka-sso 应用的回调地址。

将允许登录账号的 OIDC `sub` 填入 `SSO_ALLOWED_SUBJECT`。`sub` 是稳定用户标识，不是用户名或邮箱，可从该账号的 UserInfo 响应中读取；不要改用 `role` 或邮箱作为后台授权主键。

#### GitHub OAuth

在 GitHub 的 **Settings → Developer settings → OAuth Apps** 中创建应用，登记回调：

```text
https://misaka-blog.<你的-workers子域>.workers.dev/auth/github/callback
```

将 Client ID 填入 `GITHUB_OAUTH_CLIENT_ID`，Client Secret 存入同名 Cloudflare Secret。`GITHUB_ALLOWED_LOGIN` 设置允许登录的用户名；建议同时设置 `GITHUB_ALLOWED_USER_ID` 为对应数字用户 ID，避免用户名变更影响授权判断。

### 7. 配置 Worker 运行时变量

非敏感变量可以在 Cloudflare 控制台的 Worker Variables 中添加：

```text
SSO_CLIENT_ID
SSO_ALLOWED_SUBJECT
GITHUB_OAUTH_CLIENT_ID
GITHUB_ALLOWED_LOGIN
GITHUB_ALLOWED_USER_ID
PUBLIC_SITE_URL
TIMEZONE
```

不需要的登录提供方应整组留空。SSO 需要 `SSO_CLIENT_ID` 和 `SSO_ALLOWED_SUBJECT`；GitHub 入口需要 Client ID、Client Secret 和 `GITHUB_ALLOWED_LOGIN`，数字 ID 为可选的额外限制。

这些是博客运行时变量，与 `.wrangler.env` 中的 Wrangler 部署凭据不同。
使用反向代理或自定义域名时，将 `PUBLIC_SITE_URL` 设置为公开站点 Origin，例如
`https://blog.example.com`。留空时回退到 Worker 收到的请求地址，适用于本地开发和直接访问 Workers 域名。
`TIMEZONE` 使用 IANA 时区名称控制文章日期和页脚年份的展示，例如 `Asia/Shanghai`；未配置或值无效时默认使用 `Asia/Shanghai`。

敏感值使用 Wrangler Secret：

```bash
npx wrangler secret put SESSION_SECRET --env-file .wrangler.env
# 仅启用 GitHub 登录时需要：
npx wrangler secret put GITHUB_OAUTH_CLIENT_SECRET --env-file .wrangler.env
```

可以生成随机会话密钥：

```bash
openssl rand -base64 48
```

Secret 不会写入项目文件，也不要保存到 Git 仓库。

普通变量和 Secret 保存后会应用到 Worker。访问以下地址验证后台登录：

```text
https://misaka-blog.<你的-workers子域>.workers.dev/admin/login
```

### 8. 部署后检查

检查以下页面：

```text
/                 首页
/tags             标签
/archive          归档
/friends          友情链接
/search?q=test    搜索
/feed.xml         RSS 订阅
/sitemap.xml      站点地图
/admin/login      后台登录
```

## GitHub Actions 部署

### 首次上线：手动运行 Bootstrap（无需本地 Wrangler）

新实例可以用此流程代替上面的本地初始化；已有博客跳过 Bootstrap，继续使用 Deploy。博客后台支持 misaka-sso 与 GitHub OAuth，可配置任意一种或同时配置两种。

1. 在 GitHub 创建 `production` Environment，将部署分支限制为 `main`。先确定公开 HTTPS 源（首次推荐已启用的 `workers.dev` 子域），再按选用的登录方式创建应用：misaka-sso 回调填 `<PUBLIC_SITE_URL>/auth/sso/callback`，GitHub 回调填 `<PUBLIC_SITE_URL>/auth/github/callback`。
2. 在该 Environment 配置以下值。首次运行前**不要设置 `D1_DATABASE_ID`**。

   | 位置 | 名称 | 用途 |
   | --- | --- | --- |
   | Secrets | `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID` | 目标账户的部署凭据，权限见下表 |
   | Variables | `WORKER_NAME`、`D1_DATABASE_NAME`、`PUBLIC_SITE_URL` | 未使用的资源名和公开 HTTPS 源，无末尾斜杠 |
   | Variables | `BLOG_SSO_CLIENT_ID`、`BLOG_SSO_ALLOWED_SUBJECT` | 可选 SSO 组：Client ID 与允许登录的 OIDC `sub`，两者同时填写 |
   | Secrets | `BLOG_OAUTH_CLIENT_SECRET` | 可选 GitHub 组：OAuth App 的 Client Secret，仅首次交给 Worker |
   | Variables | `BLOG_OAUTH_CLIENT_ID` | 可选 GitHub 组：OAuth App 的 Client ID |
   | Variables | `BLOG_ADMIN_LOGIN`、`BLOG_ADMIN_ID` | 可选 GitHub 组：允许登录的用户名和数字 ID，整组填写 |

   至少填写一个完整登录组；任意一组只填写部分变量都会使 Bootstrap 停止。两组同时填写时会配置两个登录入口。

3. 工作流进入默认分支后，打开 **Actions → Bootstrap → Run workflow**，选择 `main` 并输入完整 Worker 名称确认。它会新建 D1、用返回的 ID 构建博客、执行迁移，再随 Worker 部署已配置的登录方式及随机生成的 `SESSION_SECRET`，检查 `/` 和 `/admin/login`。不导入文章，不改 DNS。使用自定义域名时须自行完成绑定，页面检查才会通过。
4. 从 Cloudflare 控制台复制新 D1 的 UUID，存入 `production` 的 `D1_DATABASE_ID` Secret，之后使用 Deploy。用已配置账号完成一次后台登录；misaka-sso 不需要 Client Secret，GitHub Secret 在部署后仍保留在 Cloudflare。

Bootstrap 与 Deploy 共用生产发布锁。发现同名 Worker、数据库或无法确认资源不存在时停止；不要在运行期间从控制台或其他仓库并行创建资源。首次无旧版本可回滚：若中途失败，已创建的资源会保留，请在 Cloudflare 核对后仅补全缺失步骤；不要删除数据库或重跑以覆盖现有实例。

### 日常 Deploy 的一次性设置

1. 在 GitHub 仓库的 Settings → Environments 中创建 `production`，将部署分支限制为 `main`。若希望合并后全自动部署，不要开启每次发布都需要人工批准的规则。
2. 在该 Environment 的 Secrets 中添加：

   | Secret | 内容 |
   | --- | --- |
   | `CLOUDFLARE_API_TOKEN` | 具备目标账户所需 Workers Scripts Edit、D1 Edit 和 Account Settings Read 权限的 API Token |
   | `CLOUDFLARE_ACCOUNT_ID` | Cloudflare Account ID |
   | `D1_DATABASE_ID` | 自己的 D1 Database ID，仅存 Secret，不提交到仓库 |

   CI 不读取本地 `.wrangler.env`，不要上传这个文件。`SESSION_SECRET` 和可选的 GitHub OAuth Secret 继续保存在 Cloudflare，不需要复制到 GitHub。
3. 在同一个 `production` Environment 的 Variables 中添加：

   | Variable | 内容 |
   | --- | --- |
   | `WORKER_NAME` | 自己的 Cloudflare Worker 名称 |
   | `D1_DATABASE_NAME` | 自己的 D1 数据库名称 |
   | `PUBLIC_SITE_URL` | 公开站点 HTTPS Origin，例如 `https://blog.example.com`，不含路径、查询参数或片段 |

   部署和迁移在 Runner 上从模板生成临时 `wrangler.jsonc`，不输出配置内容或上传构建产物。PR 只复制占位模板，不读取这些 Secrets/Variables。Fork 后填写自己的配置即可，无需改动工作流。此处 `PUBLIC_SITE_URL` 用于部署后检查；Cloudflare 中的同名运行时变量仍须单独配置，保持一致。
4. 首次 PR 检查运行后，在 `main` 的分支保护规则中要求通过 `CI` 工作流的 `Validate` 检查，并要求通过 PR 合并。

### 日常发布

| 工作流 | 触发方式 | 执行内容 |
| --- | --- | --- |
| `CI` | 向 `main` 提交 PR | 安装锁定依赖、类型检查、测试、生产构建，不访问生产凭据 |
| `Deploy` | 推送或合并到 `main` | 检查和构建、记录恢复点、自动迁移 D1、部署 Worker、检查页面；失败时自动恢复 |

工作流固定使用 Node.js 24，通过 `npm ci` 安装 lockfile 中的依赖；发布脚本直接使用项目已安装的 Wrangler，不另行升级。部署显式传入 `--keep-vars`，保留 Cloudflare 控制台配置的普通运行时变量。

普通更新流程为：提交 PR → 检查通过 → 合并 `main` → 查看 `Deploy` 结果。一个生产并发组覆盖迁移、部署和恢复，运行中的发布不会被新提交取消；默认仅保留一个排队任务，较新的提交可能替换尚未运行的发布。不要在 Actions 发布期间通过本地或控制台执行其他部署、迁移或修改 Secrets。

### 自动迁移与失败恢复

`scripts/release.mjs` 按顺序执行：

1. 读取当前 Worker 的单版本、100% 流量部署，并记录明确的版本 ID。
2. 获取 D1 Time Travel bookmark，将两个恢复点写入 Actions 日志和运行摘要。
3. 应用 `migrations/` 中尚未执行的迁移；没有新迁移时直接继续。
4. 部署 Worker，并检查公开首页与后台登录页的 HTTP 200。
5. 迁移、部署或页面检查失败时自动恢复：若尝试过部署，先回滚到记录的 Worker 版本并核验，再将 D1 恢复到 bookmark；迁移失败且尚未部署时仅恢复 D1。一个恢复操作失败不会阻止尝试另一个，恢复异常会明确报告为需要人工介入。

**自动回溯会撤销 bookmark 之后的所有数据库写入，包括发布期间新增的文章或设置，即使本次没有新 migration。** 发布期间建议暂停后台编辑。页面检查的网络故障也可能触发回溯。恢复后的 bookmark 和可撤销该次恢复的 `previous_bookmark` 会写入运行摘要；恢复成功仍将此次发布标记为失败，避免掩盖原始问题。恢复后检查数据库查询及公开页面，但 HTTP 检查不代替完整登录流程或数据完整性验证。

首次部署没有旧 Worker 版本可恢复，必须先按上文通过 Bootstrap 或本地 Wrangler 完成初始化部署；自动流程遇到无旧版本、多版本分流、无法读取恢复点等情况，会在迁移前停止。自动恢复不是事务：Worker 和 D1 之间存在短暂不一致窗口，Cloudflare API 不可用、Runner 丢失、人工取消或 job 总超时都可能阻止恢复完成，此时必须使用日志中的恢复点人工处理。

数据库迁移可以与应用代码一起合并，但仍应兼容发布期间运行的旧代码。删除字段等破坏性改动须分阶段发布，不能依靠 Time Travel 消除切换期间的不兼容。需要重新发布时只重跑当前 `main` 对应的 `Deploy`，避免旧代码重新上线。

本地应急发布仍可使用 `npm run typecheck && npm test && npm run deploy`，需要本地 `.wrangler.env`；应急发布也应使用已提交、已检查的代码，避免生产状态偏离 GitHub 发布记录。

## 常用命令

```bash
# 验证 Cloudflare API Token
npm run cf:whoami

# 初始化本地 D1
npm run db:migrate:local

# 迁移远程 D1（自动读取 .wrangler.env）
npm run db:migrate:remote

# 类型检查与测试
npm run typecheck
npm test

# 构建并部署（自动读取 .wrangler.env）
npm run deploy
```
