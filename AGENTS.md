# Repository Guidelines

> 本文档面向 AI Coding Agent：定位正确修改范围、遵循既有模式、避免破坏架构边界。以源码为准，本文是导航缓存。

> **开始设计、计划或实现前，先读 [`.specify/memory/constitution.md`](.specify/memory/constitution.md)（项目章程）并遵守其原则。** 变更与章程冲突时，修改方案或先提请维护者修订章程，不得自行豁免。

## Project Overview

DataForge Studio V2 —— 微调数据集工作台。纯浏览器端静态 SPA，**无服务器、无账号、无上传**，数据永不离开用户机器。

核心能力：导入（JSONL/JSON/CSV/Parquet/Excel/PDF/DOCX/Markdown/文本/ZIP、Hugging Face 数据集、剪贴板）→ 网格编辑 → 质检（17 项检查）→ 去重（MinHash/基准污染筛查）→ 合成数据生成 → 导出（JSONL / Axolotl / TRL / LLaMA-Factory / MS-SWIFT / Unsloth / OpenAI FT）。另可将单个项目保存为 `.dfproject` 文件，并从主页重新打开。

技术栈：Vite 8 + React 19 + TypeScript(strict) + Tailwind v4 + Dexie(IndexedDB) + Web Workers(comlink) + zustand + TanStack Query/Table/Virtual。

## Architecture & Data Flow

严格分层，依赖方向自上而下，**engine 层不允许反向依赖 UI/DOM**：

```
main.tsx (Provider + HashRouter 装配)
  └─ App.tsx (路由表 + 全局外壳)
       └─ pages/ (每路由一文件)
            └─ components/ (按业务域分包 + components/ui 设计系统)
                 └─ lib/ (存储/网络/AI/Worker 桥/状态/工具)
                      └─ engine/ (纯逻辑：数据模型、检测、转换、质检、去重、导出)
```

数据流（导入 → 存储 → 编辑 → 质检 → 导出）：

1. `ImportPage` 拿 `File` → `lib/workerClient.importFileToProject` 读 `arrayBuffer()` 后 comlink transfer 给 worker
2. worker 内 `engine/importers.parseFile` 解析 → `engine/detection.detectFormat` → `engine/convert.rowsToExamples` 转规范 `Example`
3. 主线程 `lib/db.bulkAddExamples` 写 IndexedDB（并 touchProject）
4. 读经 `lib/hooks.useFilteredDataset`（useLiveQuery）；用户编辑经 `lib/mutations.*` 写入；AI 生成/增强/判分经 `lib/ai/runBatch` 后台批作业
5. 质检/去重走 `lib/workerClient.analyzeExamples/cleanExamples/findDuplicates`（worker 内跑 engine 纯函数）；扫描、清洗和 token 计数的结果由 `lib/projectMaintenance` 写回
6. 导出 `engine/exporters.buildExportBundle` + `bundleToZip`（fflate）
7. 项目文件（`.dfproject`）：`lib/projectFiles.downloadProjectFile` 保存快照；主页打开时先由 `readProjectFile` 解码校验，再由 `importProjectFile` 在单个事务内写入。编解码在 `engine/projectFile`，由独立的项目文件 worker 执行

**Worker 边界（关键不变量）**：`src/engine/` 全部模块必须「无 DOM、无 React、无运行时副作用」，可同时跑在 Web Worker 和 Node(vitest)。`src/workers/engine.worker.ts` 用 comlink `expose`，主线程 `src/lib/workerClient.ts` 用 `wrap` 得到 `Remote<EngineWorkerApi>`；重活（解析/检测/转换/质检/清洗/去重/计数）一律在 worker 跑，`ArrayBuffer` 零拷贝传入。**修改 engine 时不得引入 `document`/`window`/React。**

项目文件另用 `src/workers/projectFile.worker.ts`，由 `src/lib/projectFileClient.ts` 管理。它以 `?worker&inline` 内联打包，保存或打开项目时无需再下载脚本；**不要并入引擎 worker，也不要在其中引入动态加载的模块**。

**三套状态各司其职，勿混用**：

| 状态 | 工具 | 管什么 |
|---|---|---|
| 持久数据 | Dexie + `useLiveQuery`（`lib/hooks.ts`） | projects/examples/jobs/providers/settings/cache 全部数据 |
| 纯 UI 状态 | zustand（`lib/store.ts`、`lib/undo.ts`、`lib/projectFiles.ts`） | theme/selection/inspectorId/inspectorDirty/inspectorDockWidth/navRailCollapsed/命令面板/undo 栈/正在保存的项目文件 |
| 网络读 | TanStack Query（仅 `HfImport`、`ProviderModelPicker`） | HF 数据集搜索、信息与行预览；provider 模型列表 |

## Key Directories

```
src/
├─ engine/       纯逻辑层：types 数据模型、registry 模型注册表、detection 格式检测、
│                convert 转换、quality 质检、dedup 去重、templates chat 模板、
│                tokens 计数、projectFile* 项目文件编解码、importers/ 解析器、
│                exporters/ 导出器
├─ lib/          存储(db)、数据 hooks、写操作(mutations)、AI 操作(ai/)、provider 适配器
│                (providers/)、HF 客户端(hf)、worker 客户端、undo、hotkeys、utils
├─ workers/      引擎 worker 与项目文件 worker（comlink expose engine 纯函数）
├─ components/   UI：ui/ 设计系统、layout/、dataset/、import/、export/ 等业务域分包
├─ pages/        每路由一个文件
├─ main.tsx      SPA 入口（HashRouter + QueryClientProvider）
├─ App.tsx       路由表 + 全局外壳
└─ landing.ts    着陆页入口（仅自托管字体，无 React 逻辑）
scripts/         check-registry.mjs（模型注册表 freshness 检查）
docs/            guides/ 开发者指南（见「Developer Docs」节）；
                 superpowers/ 历史设计与计划（只读存档）；截图
specs/           Spec Kit 功能文档，每个功能一个目录；001 的 contracts/examples/ 由
                 projectFileV1 / projectPackageInterop 测试读取，勿删
.specify/        Spec Kit 模板、脚本、配置与项目章程；命令见 .claude/skills/speckit-*
.github/         workflows/quality.yml（唯一的 CI：lint / format:check / typecheck / test / build）
```

## Developer Docs（docs/guides/）

按需读取：仅在修改代码触及下列覆盖范围时读对应文档，并**必须同步更新该文档**（代码提交含文档变更）；`docs/*.png` 截图仅展示用，无同步关系。

| 文档 | 覆盖范围 |
|---|---|
| `guides/data-model.md` | 数据模型与角色规范：`Example`/`Message`、五角色语义、合法性规则、模板/导出/UI 的角色处理（真相源 `src/engine/types.ts`） |
| `guides/page-layout.md` | 页面/区域/组件术语与路由归属（UI 命名与需求沟通用） |
| `guides/quality-workbench.md` | Quality 页 scan/clean/dedup/decontaminate：规则清单、调用链、持久化边界、算法（自带维护清单 §8） |

## Development Commands

需 Node 22+ 与 pnpm。

```bash
pnpm install          # 首次
pnpm dev              # 启动 Vite 开发服务器（http://localhost:5173）
pnpm build            # tsc --noEmit && vite build → dist/
pnpm typecheck        # 严格 TS 检查（tsc --noEmit）
pnpm lint             # ESLint（自动修复用 pnpm lint:fix）
pnpm format:check     # Prettier 检查（写入用 pnpm format；不检查 *.md）
pnpm test             # vitest run 单次
pnpm test:watch       # vitest 监听模式
pnpm preview          # 预览构建产物
node scripts/check-registry.mjs   # 模型注册表 freshness 报告（无需 API key）
```

## Code Conventions & Common Patterns

**命名**：函数/变量 camelCase；组件/接口/类型 PascalCase（接口不加 `I` 前缀）；常量 SCREAMING_SNAKE_CASE；布尔 `is`/`has` 前缀。文件：`.ts` 逻辑 camelCase，`.tsx` 组件 PascalCase。

**类型**（真相源 `src/engine/types.ts`，见下节）
- 子域类型就近声明并导出（`DuplicateGroup`→dedup.ts、`EngineWorkerApi`→workerClient.ts）
- 跨模块复用但不想暴露来源时用 `export type { ... } from './x'` 重导出

**路径别名**：`@/` → `src/`；改别名须同步 tsconfig `paths` 与 vite `alias` 双处（`vite.config.ts`）。

## Important Files

| 文件 | 职责 |
|---|---|
| `src/engine/types.ts` | 规范数据模型唯一真相源（零依赖、零 DOM） |
| `src/engine/registry.ts` | 模型注册表（`MODEL_REGISTRY` + `DEFAULT_MODEL_ID` + 查询助手） |
| `src/engine/importers/index.ts` | 文件导入公开入口（`parseFile`） |
| `src/engine/exporters/index.ts` | 导出打包公开入口（`buildExportBundle`） |
| `src/workers/engine.worker.ts` | comlink `expose(engineWorkerApi)` |
| `src/lib/workerClient.ts` | Worker 契约 `EngineWorkerApi` + lazy 单例 `getEngineWorker()` |
| `src/workers/projectFile.worker.ts` | 项目文件 worker（`.dfproject` 编解码） |
| `src/lib/projectFileClient.ts` | 项目文件 worker 的主线程客户端（经 `workerClient.ts` 重导出） |
| `src/lib/db.ts` | Dexie 库（6 表）+ 便捷查询/批量写/级联删除 |
| `src/lib/mutations.ts` | 用户编辑类写操作，并重导出 `importProjectFile`；增删改样本内容和切分时刷新项目 `updatedAt`，标记/审阅/加标签只刷新样本 |
| `src/lib/projectMaintenance.ts` | 清洗、质量扫描、token 计数的分批写回 |
| `src/lib/projectWrites.ts` | `beginProjectWrites`：防止异步操作把旧结果写入已被替换的项目 |
| `src/lib/projectFileRestore.ts` | 打开项目文件时的冲突判断、保留两份与替换 |
| `src/lib/hooks.ts` | `useLiveQuery` 数据 hooks |
| `src/lib/ai/runner.ts` | 批作业运行器 + 响应缓存 + `ChatFn`/`MinimalDb` seam |
| `src/components/layout/NavRail.tsx` | 工作台可折叠导航轨；展开时显示标题与页面标签，折叠时保留图标与提示 |
| `src/lib/store.ts` | zustand UI 状态；持久化主题、检查器宽度和导航轨展开状态 |
| `src/App.tsx` | 路由表（见下） |
| `vite.config.ts` | 构建 + 测试配置 + `@` alias + 双入口 |
| `scripts/check-registry.mjs` | 注册表 freshness 检查（`SHIPPED` 映射须与 `exporters/readme.ts` 同步） |

**路由清单**（HashRouter）：`/`(HomePage)、`/settings`(SettingsPage)；`/p/:projectId`（原有书签）与 `/pf/:encodedProjectId`（编码 ID）共用 WorkbenchLayout 和 `data`/`import`/`generate`/`quality`/`analytics`/`export` 子页。项目链接由 `src/lib/projectRoute.ts` 构造。

## Runtime/Tooling Preferences

- **运行时**：Node ≥ 22；`engines.node >=22.0.0`
- **包管理器**：pnpm（`packageManager: pnpm@9.15.1`），lockfile 为 `pnpm-lock.yaml`；CI 用 `--frozen-lockfile`
- **模块**：`type: module`（ESM）
- **TypeScript**：`strict` + `noUnusedLocals` + `noUnusedParameters` + `verbatimModuleSyntax`（import type 强制）+ `moduleResolution: bundler`
- **构建**：Vite 8；生产 `base = /dataforge/`（可用 `DATAFORGE_BASE` 覆盖）；`build.target: es2022`
- **双入口**：`index.html`（营销着陆页，挂 `/src/landing.ts`）+ `app.html`（SPA，挂 `/src/main.tsx`）——改路由/脚本挂载点注意区分二者
- **部署**：无自动部署；`dist/` 为静态产物，已适配 GitHub Pages（Hash 路由 + `public/.nojekyll`）
- **UI**：Tailwind v4（`@tailwindcss/vite`）；Radix UI 原语 + `components/ui` 自建设计系统（`cn = clsx + twMerge` 在 `lib/utils.ts`）

## Testing & QA

- **框架**：Vitest 4；配置在 `vite.config.ts` 的 `test` 块（无独立配置文件）：`environment: 'node'`、`include: ['src/**/*.test.ts']`、`globals: false`
- **位置**：测试与源码同目录共存（`src/engine/tokens.ts` ↔ `src/engine/tokens.test.ts`）；无 `__tests__/`、无 `.spec.ts`、无 `.test.tsx`
- **写法约定**：每个测试文件显式 `import { describe, expect, it } from 'vitest'`（globals 关闭，勿用全局 describe/it/expect）
- **mock 约定**：需要真实 Dexie 行为时在文件首行 `import 'fake-indexeddb/auto'`；网络用 `vi.stubGlobal('fetch', ...)` + `beforeEach/afterEach` 清理；模块 mock 用 `vi.hoisted` + `vi.mock`；AI 层走注入 seam（`dbOverride`/`chatFn`）而非真实网络
- **测试数据**：默认在测试文件顶部内联工厂函数/常量；唯一的外部样例是 `specs/001-package-project-snapshots/contracts/examples/`，供项目文件兼容性测试读取
- **覆盖边界**：只测 engine/lib 的 TS 模块，其中包括项目文件 worker 的接口和撤销逻辑；**无 UI/组件测试，也不启动真实的浏览器 Worker**——改纯逻辑加测试，改 UI 用浏览器驱动验证
- 聚合测试模式：`providers/`、`importers/`、`exporters/`、`ai/` 各一个测试文件覆盖整个子目录

## 关键注意项

- 修改触及 `docs/guides/` 覆盖范围的代码时，**必须同步更新对应指南**（范围见「Developer Docs」节）
- engine 模块不依赖 DOM 和 React，可在 Web Worker 与 Node 中运行，多数模块的头部注释有相应声明（措辞不一）——**保持此不变量**
- 用户编辑写经 `mutations.ts`、读经 `hooks.ts`，勿在 UI 中绕过它们直接读写项目和样本（除已存在的 db 便捷函数）
- 先读取项目数据、经异步计算再写回的操作，必须在读取前调用 `beginProjectWrites(projectId)`，并通过它返回的 `commit` 写入；否则用户中途替换项目时，旧结果会写进新数据。`runBatch` 已内置此保护，worker 回调须使用传入的 `database` 参数
- API key 存 IndexedDB（`settings` 表），**绝不存 localStorage**
- `scripts/check-registry.mjs` 的 `SHIPPED` 映射与 `src/engine/exporters/readme.ts` 的框架版本号必须**同步更新**（脚本内注释「Update together」）
- 模型注册表检查不在 CI 中；修改导出器/注册表前手动运行 `node scripts/check-registry.mjs`
- 自定义错误类继承 `Error` 并设 `name`（`HfHubError`、`UnsupportedExportError`、`ProviderHttpError`、`ProjectReplacedError`）；UI 层统一 `toast.error(err instanceof Error ? err.message : '...')`
- 批作业单条失败重试一次，二次失败计入 `failed` 但不中断整个 job
- 新 AI 操作必须保留注入 seam：接受 `ChatFn`/`MinimalDb` 参数替代真实网络/IndexedDB（供单测用）
