# Atoms Demo

一个 AI 驱动的交互式 React 应用生成器与可视化局部编辑工作台：用中文描述需求即可生成可运行的单文件多视图 React 应用，在受限沙箱中实时预览和交互，并支持在预览中点选元素或按组件进行精准局部修改、查看历史版本与一键恢复。

> **在线体验**
>
> - 访问地址：https://atoms-demo-ecru.vercel.app
> - 测试账号（无需自行注册）：邮箱 `demo@demo.com` / 密码 `demodemo`

## 核心能力

- **自然语言生成与对话迭代**：输入中文需求（支持最多 4,000 字及首页快捷示例），服务端单 Agent 通过工具调用生成包含 `App.jsx` 与 `styles.css` 的可交互 React 应用；支持「仅咨询」只读问答（不写入新版本），咨询时自动附带相对父版本的组件与 CSS 差异摘要。
- **浏览器端沙箱编译与安全预览**：在 Web Worker 中使用 Oxc WASM 编译 JSX，于启用严格 CSP（`connect-src 'none'`、`form-action 'none'`）的沙箱 `iframe` 中运行。采用双帧候选试运行机制——仅当新版本编译、首次挂载渲染和服务端确认全部成功后才切换活动预览，失败时完整保留上一个可用版本。
- **精准局部编辑（元素级 & 组件级）**：
  - **Select 模式**：在预览中直接点选原生元素，修改背景色、文字颜色、字号、圆角、静态文案或前置图标；修改循环/复用模板前需用户确认影响范围。
  - **Code 组件目录**：在源码视图定位顶层组件并引用单一非根组件进行局部重写（可通过 `ATOMS_ENABLE_COMPONENTS=false` 关闭）。
  - **服务端 AST 校验**：对局部修改强制校验选区偏移、禁止修改受保护事件/表单属性与 Host 契约，并核对选区外源码与 CSS 零改动。
- **受控自动修复**：首次候选若遇到 JSX 解析、转换或首次挂载渲染错误，服务端在确认错误归属本次改动且预算允许后，自动触发最多 1 次同范围修复；基础设施/运行时交互错误不触发模型重试。
- **双层数据持久化与版本管理**：
  - **平台数据（PostgreSQL）**：项目、不可变源码版本快照、完整对话与工具轨迹持久化存储在 PostgreSQL，支持历史版本一键恢复（生成新的子版本，不覆盖历史）与软删除。
  - **应用业务数据（`localStorage`）**：生成应用通过注入的 `useAppState` Hook 将业务数据按 `app-state:<projectId>:<key>` 存入宿主浏览器，刷新页面、重开浏览器或切换源码版本后数据保留。
- **独立预览与账号隔离**：支持在 `/preview/$id`（可选 `?versionId=<uuid>`）新标签页全屏运行已保存应用；使用 Better Auth 提供邮箱密码注册登录，所有项目与预览按账号严格隔离。

## 技术栈

| 层级 | 技术选型 |
| --- | --- |
| 全栈框架 | TanStack Start、TanStack Router、React 19、TypeScript、Vite 8、Nitro 3 |
| UI 与样式 | Tailwind CSS v4、shadcn/ui（`@base-ui/react`）、Lucide Icons、Shiki |
| 数据库与认证 | PostgreSQL（Neon 兼容）、Drizzle ORM、`pg`、Better Auth |
| AI Agent | Vercel AI SDK（OpenAI 兼容接口）、Zod 结构化决策与工具校验 |
| 沙箱编译 | Oxc Parser / Transformer（WASM Web Worker + Node 服务端校验） |
| 工程规范与测试 | Bun、Biome、Node.js 原生测试框架（`node --test`） |

## 项目结构

```text
src/
├── agent/          # 服务端单 Agent、上下文构建、意图决策、工具白名单与诊断
├── components/
│   ├── auth/       # 账户菜单与会话交互
│   ├── chat/       # 对话面板、流式事件处理、选区标签与版本结果卡片
│   ├── ui/         # shadcn/ui (Base UI) 与 AI 对话基础组件
│   └── workspace/  # 工作台状态机、工具栏、双帧预览舞台、只读代码与组件目录
├── db/             # Drizzle Schema、PostgreSQL 连接池、Better Auth 与事务/并发控制
├── editor/         # 元素/组件选区绑定、确定性补丁、候选物化与服务端 AST 校验
├── preview/        # Oxc WASM 编译 Worker、AST 插桩、沙箱桥接、DOM 审查器与独立预览
├── routes/         # 页面路由（/、/login、/project/$id、/preview/$id）与 API 端点
└── types/          # 前后端共享的协议、预览与项目类型定义
drizzle/            # PostgreSQL 数据库迁移文件
docs/               # 子系统技术设计文档（预览运行时、局部补丁、数据与 API、路由与 UI）
tests/              # Agent、AST 补丁、预览运行时、并发事务等自动化测试套件
```

## 架构要点与边界

- **单文件多视图模型**：每个版本由 `App.jsx` 与 `styles.css` 构成，多视图切换通过顶层 `App` 状态路由管理（不依赖外部包安装或完整打包链路），兼顾生成稳定性、秒级编译与可校验性。
- **工具白名单与权限收口**：Agent 仅可按当前意图和选区调用受控工具（`readApp`、`writeApp`、`editElement`、`getDiagnostics`、`listComponents`、`readComponent`、`editComponent`），由服务端统一审计工具批次与执行预算。
- **存储边界**：项目源码与对话存于 PostgreSQL，可跨设备访问；生成应用内部业务数据存于当前浏览器的 `localStorage`，不上传至平台数据库，也不做跨设备同步。
- **降级行为**：缺少模型环境变量时自动关闭实时生成，已登录用户仍可浏览、预览和管理已保存项目。

更多子系统实现细节见 [`docs/`](docs/)：
- [`docs/preview-runtime.md`](docs/preview-runtime.md)：沙箱编译、CSP 隔离、双帧生命周期与独立预览
- [`docs/editor-patching.md`](docs/editor-patching.md)：选区绑定、补丁算法与服务端 AST 校验
- [`docs/data-and-api.md`](docs/data-and-api.md)：数据库 Schema、认证隔离、并发锁与 API 列表
- [`docs/ui-and-routing.md`](docs/ui-and-routing.md)：路由结构、页面职责与 UI 组件规范

## 本地运行

### 1. 环境准备

- **Node.js 24+**（用于运行测试与部分工具链）
- **Bun 1.5+**（包管理与脚本执行，版本锁定在 [`bun.lock`](bun.lock) 与 [`mise.toml`](mise.toml)）
- **PostgreSQL 实例**（推荐使用 Neon PostgreSQL 或本地 Postgres）

安装依赖：

```bash
bun install --frozen-lockfile
```

若使用 [`mise`](https://mise.jdx.dev/)，也可直接执行：

```bash
mise install
mise run install
```

### 2. 配置环境变量

复制 [`.env.example`](.env.example) 为 `.env.local` 并填入真实配置（切勿提交 `.env.local`，也不要添加 `VITE_` 前缀）：

| 环境变量 | 必填 | 说明 |
| --- | --- | --- |
| `DATABASE_URL` | 是 | 运行时使用的 PostgreSQL 池化连接串 |
| `DATABASE_URL_UNPOOLED` | 是 | Drizzle Kit 生成与执行迁移使用的直连地址 |
| `BETTER_AUTH_SECRET` | 是 | Better Auth 会话密钥，可用 `openssl rand -base64 32` 生成 |
| `BETTER_AUTH_URL` | 是 | 应用对外访问地址，本地默认 `http://localhost:3000` |
| `MODEL_BASE_URL` | 实时生成必填 | OpenAI 兼容模型接口基础地址 |
| `MODEL_API_KEY` | 实时生成必填 | 服务端模型 API 凭据 |
| `MODEL_ID` | 实时生成必填 | 支持结构化输出、流式响应和工具调用的模型标识 |
| `ATOMS_ENABLE_COMPONENTS` | 否 | 设为 `false` 可关闭组件级局部编辑，默认开启 |

### 3. 执行数据库迁移并启动

> 注意：迁移 `0003` 包含旧表数据清理语句，在已有数据的环境执行前请先核对并备份。

```bash
bun run db:migrate
bun run dev
```

启动后访问：
- 应用首页：`http://localhost:3000/`
- 健康检查：`http://localhost:3000/api/health`（数据库连通时返回 `{"ok":true,"db":"connected"}`）

## 常用命令

所有脚本均可通过 `bun run <script>` 或等价的 `mise run <task>` 执行：

| 命令 | 说明 |
| --- | --- |
| `bun run dev` | 构建沙箱预览运行时并启动 Vite 开发服务器（端口 3000） |
| `bun run build` | 构建沙箱运行时、前端资源与 Nitro 服务端产物 |
| `bun run build:preview` | 单独构建 `src/preview/generated/preview-runtime.iife.js` |
| `bun run preview` | 本地预览生产构建 |
| `bun run db:generate` | 根据 `src/db/schema.ts` 生成 Drizzle 迁移文件 |
| `bun run db:migrate` | 将 `drizzle/` 下的迁移应用到目标数据库 |
| `bun run check:write` | 使用 Biome 格式化代码并应用安全修复 |
| `bun run typecheck` | 运行 TypeScript 类型检查（`tsc --noEmit`） |
| `bun run check` | 运行 Biome 格式、导入排序与静态规则检查 |
| `bun run test` | 使用 Node.js（`node --test`）运行全部自动化测试 |
