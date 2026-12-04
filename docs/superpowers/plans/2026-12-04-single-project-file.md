# 单项目文件 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 用户能将主页创建的一个项目及其全部标注保存为本地文件，再打开时仅在项目 ID 冲突时选择覆盖或保留两份。

**Architecture:** 用独立的版本化项目文件协议保存规范 `Project` 和 `Example[]`，不经过训练格式转换。Worker 负责编解码；主线程用 Dexie 事务读取快照或执行一次导入决策。主页复用现有文件选择与拖放入口，训练导出和全量备份仍走原路径。

**Tech Stack:** TypeScript strict、React 19、Dexie 4 / IndexedDB、Comlink、Vitest 4；`fake-indexeddb` 仅作存储层测试替身。

**Spec:** [单项目文件：保存、分享与重新打开](../specs/2026-12-04-single-project-file-design.md)（范围、交互文案、文件示例及用户验收）。

**执行状态：** V1 已实现。下方保留原始任务清单；实际完成的验证见[交付记录](#交付记录)。

## Global Constraints

- 单项目、单文件：`.dfproject`；UTF-8 JSON；`format: "dataforge-project"`，`version: 1`。
- 仅在浏览器本地读写；不上传，不读取服务商配置、API Key 或访问令牌。
- Node `>=22.0.0`、`pnpm@9.15.1`；不增加生产依赖，不迁移现有数据库。
- 引擎无 DOM、无 React；文件编解码在 Worker，持久化用 Dexie；界面沿用英文。

## Review Focus

1. **文件中有待修数据，或文件本身已坏**：前者无损往返（包括 `false`、`0`、空文本、`null`）；后者整份拒绝，不跳行、不降级为训练导入。见 Task 1、4。
2. **空项目或混合类型项目旁还有其他项目**：能保存零条或全部样本，不用训练导出页的 250,000 行上限、类型或筛选结果，不夹带其他项目和全局设置。见 Task 2。
3. **覆盖已删去旧样本时写入失败**：包括全库样本主键冲突和空间不足，原项目与旁边的项目都应原样保留。见 Task 3。
4. **副本含来自其他样本的偏好对或重复样本**：复制后来源仍指向副本中的相应样本；修改副本不改原件，工具调用与结果仍配对。见 Task 3。
5. **只做过批量标记、项目改名，或两个标签页几乎同时打开**：时间反映样本修改，身份看 ID；首次打开不静默覆盖，过时的比较信息不能触发替换。见 Task 3、4。

---

## 文件分工与测试约定

| 文件 | 职责 |
|---|---|
| 新建 `src/engine/projectFile.ts`、`src/engine/projectFile.test.ts` | V1 类型、文件名后缀识别、字节编解码与运行时校验。 |
| 修改 `src/lib/workerClient.ts`、`src/workers/engine.worker.ts`、`src/lib/workerClient.test.ts` | 新的 Worker 契约、传输缓冲区、阻止项目文件误入追加样本流程。 |
| 修改 `src/lib/db.ts`；新建 `src/lib/projectFiles.ts` | 一致读取项目快照；生成保留中文的文件名并触发浏览器下载。 |
| 新建 `src/lib/projectFileRestore.ts`，经 `src/lib/mutations.ts` 重导出 | 首次打开、冲突摘要、原子替换和独立复制。 |
| 新建 `src/lib/projectFiles.test.ts`；修改 `package.json`、`pnpm-lock.yaml` | 在 Node 中测试实际 Dexie 读写和回滚，不用 mock 的数组来证明事务安全。 |
| 修改 `src/components/home/ProjectCard.tsx`、`src/pages/ExportPage.tsx`、`src/pages/HomePage.tsx`；新建 `src/components/home/ProjectFileConflictDialog.tsx` | 两个保存入口、主页分流、冲突选择框。普通数据继续使用现有 `OpenFileDialog`。 |
| 修改 `docs/guides/data-model.md`、`docs/guides/page-layout.md` | 随对应功能落地更新现状指南；本计划不提前改写指南。 |

测试工厂就近定义：`p(id)` 返回同名“客服对话”的 `Project`（`description: ''`、`datasetType: 'sft'`、`targetModelId: null`、两个时间均为 `10`）；`e(id, projectId, patch?)` 用 `createExample` 生成带一条 user 消息、时间为 `10` 的样本再应用指定字段；`f(project, examples)` 返回 spec 中 `exportedAt: 30` 的 V1 对象；`bytes(value)` 为 JSON 的 UTF-8 `ArrayBuffer`。存储测试的 `seed(project, examples)` 直接用测试库的 `add` / `bulkAdd` 布置原始状态，不调用待测导入函数。下列提交是建议边界，仅在获得提交授权时执行。

### Task 1: 项目文件无损往返与 Worker 契约

**Files:** Create `src/engine/projectFile.ts`, `src/engine/projectFile.test.ts`; modify `src/lib/workerClient.ts:75-116,152-209`, `src/workers/engine.worker.ts:91-102`, `docs/guides/data-model.md` §5。

**Interfaces:** 消费 `src/engine/types.ts` 的 `Project`、`Example`、`DATASET_TYPES`、`SPLITS`。产出 `ProjectSnapshot = { project: Project; examples: Example[] }`、`ProjectFileV1 = ProjectSnapshot & { format: 'dataforge-project'; version: 1; exportedAt: number }`、`PROJECT_FILE_EXTENSION = '.dfproject'`、`isProjectFileName(name: string): boolean`、`encodeProjectFile(snapshot: ProjectSnapshot, exportedAt: number): ArrayBuffer`、`decodeProjectFile(data: ArrayBuffer): ProjectFileV1`。主线程暴露 `readProjectFile(file: File): Promise<ProjectFileV1>` 和 `writeProjectFile(snapshot: ProjectSnapshot, exportedAt: number): Promise<ArrayBuffer>`。

- [ ] **1. 写协议测试。** `nativeRows` 包含五种类型：SFT 有 `developer`、含 `reasoning`/`weight: 0` 的 assistant、工具定义与配对的调用/结果；偏好对带 `chosen/rejected`；KTO 带 `completion`、`label: false`；RL 带 `answer`；预训练带原文。再放一条空正文草稿，设 `flagged: true`、`reviewed: true`、`tags: ['待复查']`、`split: 'validation'`、一项 `empty_field` 质检问题、`qualityScore: 0`、`tokenCount: null` 和嵌套 `meta`。使用以下关键断言：

  ```ts
  it('round-trips the saved state, including unfinished and empty projects', () => {
    for (const rows of [nativeRows, []]) {
      const expected = f(p('A'), rows);
      expect(decodeProjectFile(encodeProjectFile(expected, 30))).toEqual(expected);
    }
  });
  it('rejects invalid archives as a whole', () => {
    const ok = f(p('A'), [e('a', 'A')]);
    for (const bad of [
      { version: 2, projects: [], examples: [] }, { ...ok, version: 2 },
      { ...ok, examples: [e('b', 'B')] }, { ...ok, examples: [...ok.examples, ...ok.examples] },
      { ...ok, examples: [{ ...ok.examples[0], reviewed: 'yes' }] },
    ]) expect(() => decodeProjectFile(bytes(bad))).toThrow();
    expect(() => decodeProjectFile(new ArrayBuffer(0))).toThrow();
  });
  it('does not silently turn non-JSON metadata into null', () => {
    const row = e('a', 'A', { meta: { score: NaN } });
    expect(() => encodeProjectFile(f(p('A'), [row]), 30)).toThrow(/meta/);
  });
  ```

- [ ] **2. 跑红灯。** `pnpm test src/engine/projectFile.test.ts`；预期因原生文件模块尚不存在而失败。
- [ ] **3. 实现 `projectFile.ts`。** 后缀忽略大小写；编码只组装协议的五个顶层键。编解码共用结构校验：检查项目和样本的必需字段、枚举、有限数值、消息与可选分支、工具、质检项、元数据、ID 唯一性和归属。可选字段缺省合法，空内容和未修质检问题合法；不能无损表示的元数据报错而不默默丢弃。错误区分格式不符、版本不支持、字段位置；不调用 `rowsToExamples`、训练导出器或重打分。
- [ ] **4. 接通 Worker。** 在 `EngineWorkerApi` 加入两个同签名的编解码方法并在 `engineWorkerApi` 实现；读文件时 transfer `file.arrayBuffer()` 的结果，编码返回时由 worker transfer 输出缓冲区。`readProjectFile` / `writeProjectFile` 只负责调度，不在主线程重复解析。
- [ ] **5. 更新模型指南。** 在 §5 解释项目文件直接往返规范模型、与训练导出有损变换的区别，注明新增规范字段须检查 V1 编解码与测试。
- [ ] **6. 跑绿灯。** `pnpm test src/engine/projectFile.test.ts`、`pnpm typecheck` 均应成功。
- [ ] **7. 提交边界。** `git add src/engine/projectFile.ts src/engine/projectFile.test.ts src/lib/workerClient.ts src/workers/engine.worker.ts docs/guides/data-model.md`；`git commit -m "feat: add versioned single-project file codec"`。

### Task 2: 只下载选中的完整项目

**Files:** Create `src/lib/projectFiles.ts`, `src/lib/projectFiles.test.ts`; modify `src/lib/db.ts:82-111`, `src/components/home/ProjectCard.tsx:26-35,94-106`, `src/pages/ExportPage.tsx:255-295`, `package.json`, `pnpm-lock.yaml`, `docs/guides/page-layout.md` §2.1、§3.6。

**Interfaces:** 消费 Task 1 的 `ProjectSnapshot`、`PROJECT_FILE_EXTENSION` 和 `writeProjectFile`。产出 `getProjectSnapshot(projectId: string): Promise<ProjectSnapshot>`（`db.ts`）、`projectFileName(name: string): string`、`downloadProjectFile(projectId: string): Promise<void>`（`projectFiles.ts`）。

- [ ] **1. 准备存储测试。** `pnpm add -D fake-indexeddb@6`；仅新增开发依赖。测试文件在引入 `db` 前加载 `fake-indexeddb/auto`，各用例独立清库，不连接真实用户存储。
- [ ] **2. 写快照和命名测试。** `it('reads every type from A and nothing from B')`：种下 A 的 SFT 和 RL、B 的样本，以及一个含哨兵值的 setting；断言 `expect(await getProjectSnapshot('A')).toEqual({project: p('A'), examples: [a1, a2]})`（固定主键 `a1/a2`）。`it('saves empty projects but not missing projects')` 断言空项目返回 `examples: []`，缺失项目 `rejects.toThrow()`。`it('keeps readable filenames')` 断言 `projectFileName('客服/对话') === '客服-对话.dfproject'`、`projectFileName('') === 'project.dfproject'`。
- [ ] **3. 跑红灯。** `pnpm test src/lib/projectFiles.test.ts`；预期缺少快照/文件名 API。
- [ ] **4. 实现读取和下载。** `getProjectSnapshot` 在同一个只读事务按项目主键及 `examples.projectId` 取数，仅访问这两表。`downloadProjectFile` 调用它及 `writeProjectFile(snapshot, Date.now())`，用 `Blob`、下载链接和释放 object URL 完成下载。不用 `ExportPage` 的 `rows`、`exported` 或 `PAGE.limit`。文件名保留 Unicode，替换控制字符和文件系统禁用字符、去掉尾部点/空格，空名或系统保留名回退到 `project`。
- [ ] **5. 接入两个入口。** 卡片菜单在 Delete 前增加 **Save project file**；Export 页在框架选择上方单列同名操作，并在零样本空状态提供同一操作。两个入口都只传 `project.id`，显示生成中状态、拒绝重复点击、失败给出错误；训练包下载按钮不改。将这两个入口同步到布局指南相应小节。
- [ ] **6. 验收。** `pnpm test src/lib/projectFiles.test.ts` 应通过。运行 `pnpm dev`，在隔离浏览器打开 `http://localhost:5173/app.html#/`，创建混合类型 A 和带独有正文的 B，用假值 `QA-SETTING-ONLY` 作设置哨兵。在 A 的 Export 页只选一个训练类型并关闭 reasoning，然后下载项目文件：检查五个顶层键、A 的全部类型和推理内容仍在，搜索不到 B 的特有正文与哨兵值。为验证“超过页面上限”而不制造 25 万条数据，可在调试器临时将该页 `PAGE.limit` 设为 `1`，使训练预览只拿到一条，再保存并核对项目样本总数；刷新复原，不改源码。用卡片菜单保存空项目，确认 `examples: []`。
- [ ] **7. 提交边界。** `git add src/lib/db.ts src/lib/projectFiles.ts src/lib/projectFiles.test.ts src/components/home/ProjectCard.tsx src/pages/ExportPage.tsx package.json pnpm-lock.yaml docs/guides/page-layout.md`；`git commit -m "feat: download one complete project at a time"`。

### Task 3: 按项目身份原子导入、覆盖或复制

**Files:** Create `src/lib/projectFileRestore.ts`; modify `src/lib/mutations.ts`（公共写入口）、`src/lib/projectFiles.test.ts`（新增 `describe('importProjectFile')`）。

**Interfaces:** 消费已由 Task 1 校验的 `ProjectFileV1`。产出 `ProjectFileSummary = { id: string; name: string; modifiedAt: number; exampleCount: number }`、`summarizeSnapshot(snapshot: ProjectSnapshot): ProjectFileSummary`、`ProjectFileChoice = { kind: 'open' } | { kind: 'copy' } | { kind: 'replace'; local: ProjectFileSummary }`。`importProjectFile(file: ProjectFileV1, choice?: ProjectFileChoice): Promise<{ kind: 'opened'; projectId: string } | { kind: 'conflict'; local: ProjectFileSummary }>` 默认 `open`，由 `mutations.ts` 重导出；取消不调用写操作。

- [ ] **1. 写状态与回滚测试。** 覆盖的关键用例使用真实 Dexie 事务，而不是验证某个 mock 被调用：

  ```ts
  it('rolls back replacement if an incoming example ID belongs to B', async () => {
    await seed(p('A'), [e('local-only', 'A')]);
    await seed(p('B'), [e('owned-by-B', 'B')]);
    const beforeA = await getProjectSnapshot('A'), beforeB = await getProjectSnapshot('B');
    const file = f({ ...p('A'), name: '文件版本' }, [e('owned-by-B', 'A')]);
    await expect(importProjectFile(file, { kind: 'replace', local: summarizeSnapshot(beforeA) }))
      .rejects.toThrow();
    expect(await getProjectSnapshot('A')).toEqual(beforeA);
    expect(await getProjectSnapshot('B')).toEqual(beforeB);
  });
  ```

  同组测试的输入与断言：

  | 测试名 | 关键断言 |
  |---|---|
  | `opens by ID, not name, exactly once` | 库内先有同名 B；两次并发 `open` A，`expect(results.map(r => r.kind).sort()).toEqual(['conflict','opened'])`；A 的样本只有一套，时间仍取自文件。 |
  | `reports edits and requires a fresh decision` | 本机 A 已改名，项目时间 10，唯一已标记样本时间 50；`expect(result).toEqual({kind:'conflict',local:{id:'A',name:'本机新名',modifiedAt:50,exampleCount:1}})`。将样本时间改为 60，带旧摘要确认，仍返回 `conflict`，本机标记不变。 |
  | `replaces the entire set, even when empty` | 显式覆盖后 `expect(await getProjectSnapshot('A')).toEqual({project:file.project,examples:file.examples})`；分别用只有一条旧标注的文件和空文件，断言本机独有行消失，B 不变。 |
  | `keeps copies independent` | 文件含 `s` 和源自 `s` 的样本，后者有 `meta.sourceExampleId`、`meta.duplicatedFrom`；复制两次得到 `客服对话 (copy)`、`客服对话 (copy 2)`。`expect(copyIds.some(id => originalIds.includes(id))).toBe(false)`；两个来源字段等于副本源样本 ID；`expect(copy.messages).toEqual(source.messages)`（含工具调用）。改副本标记后 `expect(await getProjectSnapshot('A')).toEqual(beforeA)`。 |
  | `does not replace while a target job is active` | 给 A 写入 `running` 的 job；`replace` 拒绝且 A 不变，`copy` 仍返回 `opened`；B 的 job 不阻止覆盖 A。 |
  | `rolls back on quota failure` | 测试中令 `db.examples.bulkAdd` 在删除旧集后的写入抛出 `QuotaExceededError`；断言导入失败，重新读取 A 与 `beforeA` 全等；恢复 spy。对首次导入同样注入失败，`expect(await db.projects.get('A')).toBeUndefined()`。 |

- [ ] **2. 跑红灯。** `pnpm test src/lib/projectFiles.test.ts -t importProjectFile`；预期导入 API 尚不存在。
- [ ] **3. 实现身份与时间比较。** 文件摘要取项目与样本 `updatedAt` 最大值（循环，不展开大数组）；本机在事务内按 `projectId` 计数、借已有 `[projectId+updatedAt]` 索引取最新样本。`open` 命中 ID 直接返回摘要，绝不写入。`replace` 重读并比较用户看到的摘要；摘要变化则重新提示，目标已消失则提示重新打开。时间不作为自动覆盖依据。
- [ ] **4. 实现事务写入。** 项目、样本、用于检查活动任务的 jobs 在同一个 Dexie `rw` 事务内；不写 jobs。新项目用 `add`；覆盖先拒绝目标 `pending/running` 任务，再只删目标项目的行、写项目、分批 `bulkAdd` 文件中的样本（每批 5,000）。批次在同一事务，错误向外抛出以回滚；禁止 `bulkPut` 抢占其他项目的样本主键。不要复用会更新时间的 `bulkAddExamples`、会删除任务的 `deleteProjectCascade` 或全量备份恢复。
- [ ] **5. 实现 `copy` 分支。** 分配新项目 UUID 和完整的旧→新样本 UUID 映射，再写入同一事务；重绑 `Example.projectId`，仅映射确实指向文件内样本的 `meta.sourceExampleId` / `meta.duplicatedFrom`，不替换任意文本、自定义字段或工具调用 ID。用文件中保存的 `project.name` 加首个可用副本后缀，不从磁盘文件名推导项目名；新项目两个时间取同一次 `Date.now()`，保持样本原时间。
- [ ] **6. 跑绿灯。** `pnpm test src/lib/projectFiles.test.ts`、`pnpm typecheck` 应通过，尤其确认回滚断言比较事务结束后重新读取的内容。
- [ ] **7. 提交边界。** `git add src/lib/projectFileRestore.ts src/lib/mutations.ts src/lib/projectFiles.test.ts`；`git commit -m "feat: restore project files with atomic conflict decisions"`。

### Task 4: 主页打开、冲突选择与端到端验收

**Files:** Create `src/components/home/ProjectFileConflictDialog.tsx`; modify `src/pages/HomePage.tsx:29-36,70-98,185-211`, `src/lib/workerClient.ts:188-209`, `src/lib/workerClient.test.ts`, `docs/guides/page-layout.md` §2.1、§3.2。

**Interfaces:** 消费 Task 1 的 `isProjectFileName` / `readProjectFile` 和 Task 3 的 `importProjectFile` / `summarizeSnapshot`。`ProjectFileConflictDialog` 接收 `{ local: ProjectFileSummary; incoming: ProjectFileSummary; busy: boolean; onCancel: () => void; onChoose: (kind: 'copy' | 'replace') => void }`；对话框不访问数据库。成功时导航 `/p/${projectId}/data`。

- [ ] **1. 先固定误入路径。** `src/lib/workerClient.test.ts` 增加 `it('directs project files to Home before row conversion')`：`await expect(importFileToProject(new File([], '客服.DFPROJECT'), 'A')).rejects.toThrow('Open project files from Home → Open file.')`。运行 `pnpm test src/lib/workerClient.test.ts` 观察红灯；在浏览器记录主页打开 `.dfproject` 仍未触发冲突选择的基线。
- [ ] **2. 在主页分流。** 只为主页选择器追加 `PROJECT_FILE_EXTENSION`，不要改两处共用的数据集 `ACCEPT_EXTENSIONS`。选择与拖放复用 `openFiles`：原生后缀在用户事件中 `readProjectFile` → `importProjectFile`，普通文件仍交 `OpenFileDialog`；在 `importFileToProject` 开头对原生后缀给出上一步的指引。读/写期间防重复提交与拖放，不在 StrictMode 可重放的挂载 effect 中自动写库。空主页、已有项目的主页和拖放提示均说明可以打开项目文件。
- [ ] **3. 实现选择框与错误反馈。** 标题 `Project already exists on this device`；并列显示 `Local project` / `File version` 的项目名、本地时区绝对修改时间、样本数。说明 `Replacing removes local examples and edits that are not in the file.` 按钮 `Cancel` / `Keep both` / `Replace local project`；初始焦点在 Cancel，覆盖用 `variant="danger"`。待选择时取消/关闭/Esc 仅丢弃待导入状态；显式选择才二次调用 mutation，写入期间禁止关闭与重复操作。过时摘要可再次进入选择框，失败留在主页、不提示成功，配额错误沿用 `isQuotaError` 提示。
- [ ] **4. 做浏览器验收并更新布局指南。** 在隔离的浏览器配置按 [spec §5](../specs/2026-12-04-single-project-file-design.md#5-如何验收) 跑完五组情形，包含刷新后核对结果。重点做“文件 10 条标记／本机 15 条”三选项、空快照替换、从副本再次保存、选择器和拖入各一次。另用坏 `.dfproject` 及改成该后缀的全量备份确认报错且无写入；普通 JSONL、训练 ZIP、文档和 Settings 旧备份仍走原入口。指南列明实际按钮和冲突语义，不声称是文件自动同步。
- [ ] **5. 做最终回归。** `pnpm test`、`pnpm build` 均应退出 0（build 包含严格类型检查和 Worker 打包）；记录浏览器实测结果，未执行项单列，不把计划中的检查写成已通过。
- [ ] **6. 提交边界。** `git add src/components/home/ProjectFileConflictDialog.tsx src/pages/HomePage.tsx src/lib/workerClient.ts src/lib/workerClient.test.ts docs/guides/page-layout.md`；`git commit -m "feat: open local project files with explicit conflict choices"`。

## 交付记录

以下使用隔离的浏览器存储和应用实际下载的 `.dfproject` 文件验证，未使用真实业务数据。

| 场景 | 实际结果 |
|---|---|
| 下载单项目 | 卡片菜单能保存空项目。Export 页训练预览限制为 1 条、关闭推理时，保存的项目仍与全部 16 条样本逐字段一致（5 种类型），不含相邻项目正文或设置哨兵值。 |
| 换浏览器、分享 | 在空白浏览器环境的主页拖入下载文件，直接打开项目；恢复 16 条样本、10 条标记和 8 条已审核状态。生产构建在 `/dataforge/` 部署路径也能打开并再次保存文件。 |
| 本机已有同一项目 | 改名仍提示；取消、Esc 和关闭均保留本机 15 条标记。保留两份后，原件为 15，副本为 10；在网格中给副本再标一条，原件仍为 15。再次下载副本，文件中的项目和样本 ID 均独立。 |
| 覆盖与失败保护 | 确认覆盖后刷新，原件回到文件的 10 条标记，本机独有行已移除；改过的副本及相邻项目不变。用空文件覆盖后项目仍存在，样本为 0。确认信息过时会重新提示；跨项目样本 ID 冲突时真实 IndexedDB 事务回滚。 |
| 两个标签页同时工作 | 一个标签页的生成或清洗操作尚未写回，在另一个标签页用空存档完成覆盖，再释放旧操作，样本数仍为 0。弹框打开期间在另一页撤销标记，即使显示时间和数量都不变，也要重新确认。此保护要求参与操作的标签页均已加载新版应用。 |
| 旧入口 | 损坏文件、未知版本、误改后缀的全量备份均报错且不写数据。普通 JSONL、训练 ZIP 和 Markdown 仍进入原打开流程；旧全量备份可在 Settings 恢复。把项目文件拖进追加样本入口会得到回主页的提示。 |
| 路由和键盘 | 使用含 `/`、字面量 `%2F` 和类似转义串 `~002f` 的三个项目，在生产构建打开、刷新和切换，旧书签仍指向原项目。冲突弹框初始焦点在 Cancel，退出后回到 Open file；已开始写入时不能关闭，尚在读取文件时转去新建项目则不会覆盖草稿。 |

交付时 `pnpm test` 通过 765 项，`pnpm build` 成功，Vite 仍提示部分分块大于 1,500 kB。本次只在 Chromium 实测，没有宣称已做 Safari 或 Firefox 兼容性验收。
