# Atoms Demo

用中文描述需求，生成可以操作的 React 应用，再从预览中点选元素进行修改。平台只有首页 `/` 和工作台 `/project/$id` 两个页面。生成应用的看板、详情等视图在工作台内切换。

当前分支已完成 P0 主流程与 P1 组件编辑/历史恢复/父版本差异全部代码实现与自动化测试（含真实 PostgreSQL 并发测试与生产构建）。下文说明功能范围、验证步骤与线上发布清单。

## 本地运行

准备 **Node.js 24+** 和 **Bun 1.5.0**（仓库根目录的 [`mise.toml`](mise.toml) 已固定工具版本并托管常用 `bun` 命令）。使用 Bun 安装依赖和运行脚本，测试由 Node.js 执行。依赖版本以 `bun.lock` 为准。

```bash
mise install
mise run install
```

也可直接运行 `bun install --frozen-lockfile`。

### 连接 Neon PostgreSQL

1. 在 Vercel 项目中打开 [Marketplace](https://vercel.com/marketplace)，添加 Neon 托管的 Postgres，选择靠近 Node.js 函数的区域并连接目标项目。为 Development、Preview 和 Production 分配隔离的数据库或分支。
2. 检查各环境的变量映射。运行时使用池化连接，迁移使用同一数据库的直连地址。保留 Neon 提供的 TLS 参数。也可以使用兼容的 PostgreSQL 实例。
3. 本地按 [`.env.example`](.env.example) 创建 `.env.local`。若已配置 Vercel CLI，可运行 `bunx vercel link` 和 `bunx vercel env pull .env.local --environment=development` 拉取开发变量。已有本地配置时先备份，避免覆盖。

| 服务端变量 | 用途 |
| --- | --- |
| `DATABASE_URL` | 应用通过 `pg` 连接池读取和写入项目 |
| `DATABASE_URL_UNPOOLED` | Drizzle Kit 生成及执行迁移时使用的直连地址 |
| `VISITOR_COOKIE_SECRET` | 签名匿名访客 Cookie 的随机密钥，生产及 Vercel 环境必填，同一环境跨部署保持稳定 |
| `MODEL_BASE_URL` | OpenAI 兼容接口的基础地址 |
| `MODEL_API_KEY` | 服务端调用模型的凭据 |
| `MODEL_ID` | 支持结构化输出、流式响应和工具调用的模型标识 |

仅在本机未跟踪的 `.env.local` 或部署环境中设置真实值。不要使用 `VITE_` 前缀。更改变量后重启开发服务或重新部署。

### 迁移和启动

首次启动前将仓库内的 [迁移](drizzle/) 应用到开发库。已有迁移可直接执行。

```bash
mise run db:migrate
mise run dev
```

访问 [本地首页](http://localhost:3000/) 和 [健康检查](http://localhost:3000/api/health)。数据库连通时 `db` 为 `connected`。`unconfigured` 表示缺少运行时连接，`error` 表示连接检查失败。健康检查只验证连接，仍需确认迁移成功。

修改 `src/db/schema.ts` 后运行 `mise run db:generate`（或 `bun run db:generate`），审阅并提交 `drizzle/` 的变更。对每个目标环境单独运行 `mise run db:migrate`（或 `bun run db:migrate`），包括新建的预览分支。迁移独立于应用构建。

### 构建和检查

所有项目脚本已同步映射到 [`mise.toml`](mise.toml) 任务，可通过 `mise tasks` 查看，或等价使用 `bun run <script>`：

| Mise 命令 | Bun 命令 | 用途 |
| --- | --- | --- |
| `mise run install` | `bun install --frozen-lockfile` | 按锁文件安装依赖 |
| `mise run dev` | `bun run dev` | 先构建预览运行时，再启动 Vite 开发服务 |
| `mise run generate-routes` | `bun run generate-routes` | 重新生成 TanStack Router 路由树 |
| `mise run build:preview` | `bun run build:preview` | 单独打包沙箱引导脚本，修改运行时或点选逻辑后使用 |
| `mise run build` | `bun run build` | 先构建预览运行时，再构建客户端和 Nitro 服务端 |
| `mise run preview` | `bun run preview` | 本地预览生产构建，需提供生产模式所需的服务端变量 |
| `mise run db:generate` | `bun run db:generate` | 生成 Drizzle 迁移文件 |
| `mise run db:migrate` | `bun run db:migrate` | 执行 Drizzle 数据库迁移 |
| `mise run lint` | `bun run lint` | 运行 Biome 静态检查 |
| `mise run format` | `bun run format` | 使用 Biome 格式化代码 |
| `mise run check:write` | `bun run check:write` | 用 Biome 格式化并应用安全修复 |
| `mise run typecheck` | `bun run typecheck` | 运行 TypeScript 类型检查 |
| `mise run check` | `bun run check` | 检查格式、导入顺序和代码规则 |
| `mise run verify` | — | 依次执行 `check:write`、`typecheck` 与 `check` |
| `mise run test` | `bun run test` | 运行 Node.js 测试套件，使用 Node 的模块加载钩子 |

## 体验方式

- **实时生成**需要数据库和三项模型变量。输入最多 4,000 字，按 Enter 提交，Shift + Enter 换行。点击「项目看板」「摄影报价器」或「读书进度」只会填入可编辑的需求。提交后先创建空项目，再由工作台发起首轮生成。首页将首条需求和请求 ID 暂存到该项目的 `sessionStorage` 键。存储受限时改用路由状态传递，需求不会出现在网址中。
- **打开已生成示例**会复制仓库内的[项目看板快照](src/fixtures/board/)。`index.ts` 记录初始需求与摘要，`App.jsx` 和 `styles.css` 是固定源码。每次打开都创建独立项目、初始版本和示例消息，不调用模型，也不会改动共享快照。
- **降级模式**下，缺少任一模型变量会关闭实时生成。数据库可用时仍可复制看板，或从最近项目打开已保存的应用。示例免模型调用，仍需连接平台和数据库。数据库不可用时首页会提示，创建、复制和读取项目暂停。
- **最近项目**按更新时间倒序显示当前访客的最近 20 个项目。重新打开直接读取项目，不触发新一轮生成。签名的 `HttpOnly` Cookie 用于识别匿名访客。清除 Cookie、结束隐私会话或更换设备后，原身份可能无法恢复。

## 架构与数据边界

| 部分 | 实现 |
| --- | --- |
| 平台 | TanStack Start 1.170.3、TanStack Router、React 19、TypeScript、Vite 8、Tailwind CSS 4 与 shadcn/ui（Base UI）。Nitro 3 提供 Node.js 服务端 |
| 平台数据 | Drizzle ORM 0.45.4 与 `pg` 访问 PostgreSQL。`projects` 记录归属和当前版本，`versions` 保存完整源码快照，`messages` 保存对话和执行状态 |
| 编译与预览 | 浏览器 Web Worker 使用 Oxc Parser 和 Transformer 0.165.1 的 WASM 绑定。生成代码只在受限的沙箱 iframe 中运行。候选只读试运行，编译、首次挂载和数据库确认全部成功后才切换活动预览 |
| 模型 | 服务端单 Agent 使用 Vercel AI SDK 7、OpenAI 兼容接口和 Zod。服务端校验访客、基础版本、选区、工具参数和执行预算 |

### 单文件多视图

每个版本只包含 `App.jsx` 与 `styles.css`。看板示例用顶层 `App` 管理共享状态，`BoardPage` 和 `TaskDetailPage` 分别展示列表与详情，`TaskCard` 负责可复用的任务卡片。打开详情只记录页面名和稳定的任务 ID。刷新或修改源码后，`resolveRoute` 根据最新任务集合检查位置。任务已删除、ID 无效或页面不再支持时回到看板。视图切换不重新编译，也没有独立的详情 URL。

`useAppState` 把任务、备注和当前视图等 JSON 数据交给宿主，存入当前浏览器、当前站点的 `localStorage`，键为 `app-state:<visitorScope>:<projectId>:<key>`。只有活动预览可以写入。切换源码版本会保留这些记录。弹窗等临时状态用 `React.useState`，刷新后可以重置。

业务数据不上传到项目数据库，不跨设备同步，也不提供跨标签页事务或不兼容结构的自动迁移。浏览器禁用存储、空间不足或清除站点数据时，最近操作可能无法保留。多个标签页同时打开同一项目时，修改后请重新加载其他标签页。

### 编辑范围与 Agent 工具（P0 + P1）

工作台提供 Preview 交互预览、Select 点选原生元素、Code 只读源码与 `App.jsx` 组件目录，以及工具栏历史版本恢复。普通对话可创建或全局修改应用。「仅咨询」和澄清不写版本。点选后可调整背景色、文字颜色、字号、圆角、静态文本和预置加号；修改复用模板前需确认影响所有匹配实例。在 Code 组件目录中单击可定位声明，点击「引用组件」并确认后可按单个顶层页面/组件局部修改（`App` 根组件仅定位不可引用，可通过 `ATOMS_ENABLE_COMPONENTS=false` 关闭组件编辑）。跨元素或跨组件修改需先清除引用。

| 工具白名单 | 可用范围 |
| --- | --- |
| `readApp` | 无选区的咨询或全局修改，读取当前已确认的两个文件 |
| `writeApp` | 首次创建、全局修改及其同范围修复，提出完整双文件候选 |
| `editElement` | 仅对已绑定的元素提交结构化修改，宿主生成补丁并核对选区外源码与 CSS 未变 |
| `getDiagnostics` | 仅取得修复资格后，由运行时读取上一次失败候选的脱敏诊断 |
| `listComponents` (P1) | 无选区咨询或全局修改时按需查看顶层组件目录，不自动授予编辑目标权限 |
| `readComponent` (P1) | 仅引用组件时读取已绑定的完整函数声明、参数与直接依赖摘要 |
| `editComponent` (P1) | 仅对用户确认的单一非根组件及其修复提交同名同参数声明，服务端保留原声明头并校验安全与存储契约 |

历史版本恢复（`POST /api/projects/:id/restore`）将同项目历史快照暂存为 `origin: "restore"` 候选，经预览检查与版本确认接口保存为当前版本的子版本，不回滚应用内业务数据，且禁止自动触发模型修复。咨询最近变化时，服务端自动附带同项目父版本组件与 CSS 差异摘要。

每轮最多提交一个版本。首次候选遇到 JSX 解析错误（`JSX_PARSE`）、转换错误（`JSX_TRANSFORM`）或首次挂载渲染错误（`RENDER_ERROR`）时，服务端会核对候选是否仍有效、错误是否归属于本次修改、预算是否充足。只有全部满足才允许 **一次自动修复**。局部错误必须可靠定位到改动范围。修复沿用原请求、选区和写工具，新候选重新编译并试运行。

修复再次失败、无法定位、版本冲突、取消、超时、限流或预算耗尽时停止，保留最近确认的版本。Worker、WASM、CSP、握手故障和已保存应用的后续交互错误不触发模型修复。保存回执丢失时先按原请求 ID 查询状态，仅在仍待确认时重试同一保存，避免重复推理。

## 待完成与发布检查

剩余项为配置有效真实模型凭据后的端到端实测与 Vercel 线上部署验收（P0 回归矩阵 T01–T15、T17–T19、T23–T32 与 P1 回归矩阵 T16、T20–T22、T33–T34）：

- [ ] 在 Vercel 使用 Node.js 运行时部署。用无痕窗口和移动网络验证生产地址免登录、Worker 与 WASM 冷启动及 `.wasm` 的 `application/wasm` 响应类型。以独立访客完成两条不同需求的真实生成，检查剩余额度与限流。
- [ ] 记录咨询、全局修改、元素修改和修复的实际工具名、尝试次数、耗时及新增版本数。核对只读无写入、重复请求不重复推理、失败保留旧版。
- [ ] 在看板新增任务，进入详情，点选「添加备注」改样式，验证相邻按钮不变。保存备注后刷新并重开项目，核对位置和内容。检查失效路由回退。开放组件编辑后另验共享影响、局部范围和越权拒绝。
- [ ] 核对生产池化连接和直连迁移目标，验证三张表、唯一约束、访客隔离和并发提交事务。确认线上写入与开发、测试数据隔离。
- [ ] 核查 GitHub 仓库和历史记录，保留源码、锁文件、迁移、空变量模板、测试与公开文档。排查密钥、真实连接串、私有资料、截图和模型日志。
- [ ] 从干净目录按本文复跑安装、迁移、检查、测试和构建，核对示例与实时生成的使用说明。
- [ ] 另存交付文档，标题注明提交人，填写已验证范围、遗留项、线上 Demo、GitHub 链接、分支和提交号。确认指定评审可访问后交付副本链接，保留回执并跟进反馈。可选的费用记录需先脱敏。
