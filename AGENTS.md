# OriginOS 架构规约 (AGENTS.md)

**版本：** 2.6.48
**日期：** 2026-12-27
**状态：** 强制执行

> **单一事实源声明：** 本文件是 OriginOS 唯一的架构规约。根目录 `CLAUDE.md` 仅为工具兼容指针（内容为 `@AGENTS.md` 导入），不承载任何规约内容。历史版本（≤ 2.6.2）中与本文冲突的描述一律以本文为准。

---

## 📋 文档目的

本文档是 OriginOS 项目的**架构规约和项目地图**，定义了所有实施必须遵守的架构约束、技术决策和开发规范。

**所有实施工作不得违反本规约。**

**相关文档：**
- [文档协作管理规范](docs/DOCUMENTATION-MANAGEMENT.md) - Story 文档管理流程
- [文档索引](docs/index.md) - 所有文档的快速导航

---

## 🎯 项目概览

### 核心定位

OriginOS 是一个面向个人用户的 AI Native 操作系统，基于 Next.js App Router 的 Web 应用实现。核心交互由 **Pi Agent** 驱动，支持技能（Skills）和 Agent 的会话式交互。

### MVP 范围

- **首页内置应用**：配置驱动（`packages/web/src/config/homeApps.ts`），支持 skill 类型和 action 类型入口
- **技能系统**：多源加载（bundled / project / user），通过 `SkillDialog` 驱动 Pi Agent 会话
- **会话交互层**：Pi Agent 流式会话，支持历史记录与会话切换
- **文件管理层**：文件目录组织和版本追溯
- **工作空间编辑器**：Markdown 编辑
- **窗体与可视化**：基于 `AppWindowManager` 的多窗体管理
- **本体构建系统**：项目访谈模块 + 手动构建 + Ontology Skills 辅助

### Post-MVP（不在当前实施范围）

- 技能管理系统（FR32-37）
- 认知系统自动演化（FR38-42）

---

## 🏗️ 技术栈约束

### 必须使用的技术

| 层级 | 技术选型 | 版本要求 | 说明 |
|------|---------|---------|------|
| **Monorepo** | pnpm workspace | 9.x+ | Monorepo 包管理（`nodeLinker: hoisted`） |
| **框架** | Next.js (App Router) | 14.x+ | 必须使用 App Router，禁止 Pages Router |
| **桌面应用** | Electron | 32.x+ | CE 桌面版（主进程 + preload + IPC，渲染层复用 Web 应用） |
| **UI 库** | React | 18.x+ | 函数式组件 + Hooks |
| **语言** | TypeScript | 5.x+ | 严格模式，禁止 any 类型 |
| **样式** | Tailwind CSS | 3.x+ | 禁止内联样式和 CSS Modules |
| **组件库** | shadcn/ui | latest | 基于 Radix UI |
| **状态管理** | Zustand | 4.x+ | 禁止 Redux、MobX 等其他方案 |
| **数据存储** | 本地文件系统 (JSON) | - | MVP 阶段禁止使用数据库 |

### 禁止使用的技术

❌ **禁止：**
- Pages Router（必须使用 App Router）
- Class 组件（必须使用函数式组件）
- CSS Modules、Styled Components（必须使用 Tailwind）
- Redux、MobX（必须使用 Zustand）
- 任何数据库（PostgreSQL、MongoDB 等）
- 任何后端框架（Express、Koa 等）

---

## 📁 目录结构规约

### 强制目录结构

```
originos/
├── packages/
│   ├── web/                      # Next.js App Router Web 应用
│   │   ├── src/
│   │   │   ├── app/              # 页面与 API Routes（禁止放业务逻辑）
│   │   │   │   ├── api/          # agent / skills / projects / ontology / collaboration 等 API
│   │   │   │   ├── desktop/      # 桌面主界面路由
│   │   │   │   ├── dock/         # Dock 路由
│   │   │   │   └── page.tsx      # 首页
│   │   │   ├── components/       # Web UI 组件
│   │   │   │   ├── framework/
│   │   │   │   ├── molecules/
│   │   │   │   ├── os/
│   │   │   │   ├── project/
│   │   │   │   ├── sandbox/
│   │   │   │   ├── skills/
│   │   │   │   ├── solution/
│   │   │   │   ├── taste/
│   │   │   │   └── ui/
│   │   │   ├── config/           # homeApps / system-apps 等入口配置
│   │   │   ├── services/         # Web 侧服务适配（如 AppWindowManager）
│   │   │   ├── store/            # Zustand stores
│   │   │   ├── styles/           # Tailwind / 全局样式入口
│   │   │   └── modules/          # Web 侧模块适配，不承载 core 业务主实现
│   │   └── public/               # 静态资源（packages/web/data 运行数据副本已于 AG.11 移出 git，运行数据只写数据根 data/）
│   │
│   ├── core/                     # 共享核心业务、集成、模块与类型
│   │   ├── src/
│   │   │   ├── lib/
│   │   │   │   ├── features/     # agent / skills / project / ontology / taste 等业务功能
│   │   │   │   ├── integrations/ # pi-agent / electron 等集成抽象
│   │   │   │   │   └── pi-agent/
│   │   │   │   │       ├── core/
│   │   │   │   │       ├── role-agent/
│   │   │   │   │       ├── project-agent/
│   │   │   │   │       ├── cognitive/
│   │   │   │   │       ├── hooks/
│   │   │   │   │       ├── system/
│   │   │   │   │       └── tools/
│   │   │   │   ├── storage/      # JSON / 文件存储基础设施
│   │   │   │   ├── hooks/        # React hooks（含 zustand store）
│   │   │   │   └── shared/
│   │   │   ├── modules/
│   │   │   │   ├── collaboration-runtime/
│   │   │   │   │   ├── engine/
│   │   │   │   │   ├── facade/
│   │   │   │   │   ├── protocol/
│   │   │   │   │   ├── sandbox/
│   │   │   │   │   ├── session/
│   │   │   │   │   └── ui/
│   │   │   │   ├── memory-core/
│   │   │   │   ├── scheduler/
│   │   │   │   ├── neural-channel/
│   │   │   │   ├── view-manager/
│   │   │   │   └── view-reconciler/
│   │   │   └── types/
│   │   └── vitest.config.ts
│   │
│   ├── desktop/                  # Electron 桌面壳与主进程服务
│   │   ├── src/
│   │   │   ├── main/             # Electron main / preload / IPC / 服务
│   │   │   │   └── services/     # agent-session / project / ontology / skill 等桌面服务
│   │   │   └── lib/              # Electron 集成适配（渲染层 UI 复用 packages/web，无独立 renderer 目录）
│   │   ├── scripts/              # 打包、发布、校验脚本
│   │   └── dist-electron/        # 编译产物（禁止作为源码修改入口）
│   │
│   ├── agent/                    # @originos/pi-agent-adapter 运行时适配边界
│   ├── perception-plugins/       # 感知渠道插件（仅依赖 core Plugin SDK）
│   │   ├── email/
│   │   ├── wecom/
│   │   ├── feishu/
│   │   └── dingtalk/
│   └── (packages/service 已删除 — AG.11：零源码零引用空壳)
│
├── docs/
│   ├── specs/                    # Epic / Story 规格文档
│   ├── templates/
│   │   └── story-spec-template/  # Story 模板（README/requirements/interaction/architecture/implementation/testing）
│   ├── changes/                  # 变更记录（全量流水 + 版本归档）
│   └── index.md
│
├── templates/
│   └── project-interview/        # Project Agent 初始化模板
│
├── .claude/
│   └── skills/                   # 系统内置技能定义（只读，禁止写入产物）
│
└── data/                         # 运行时数据根（见数据存储规约；桌面/Web 开发态也可能有包内 data）
```

### 目录规则

1. **禁止在 `packages/web/src/app/` 下放置业务逻辑**
   - `packages/web/src/app/` 仅用于 App Router 页面、布局和 API route 边界
   - API route 只能做参数解析、权限/环境拼装、调用下层服务和响应映射
   - 共享业务逻辑必须下沉到 `packages/core/src/lib/` 或 `packages/core/src/modules/`
   - Web 私有展示适配可放在 `packages/web/src/services/`、`packages/web/src/store/`、`packages/web/src/components/`

2. **组件分层必须严格遵守**
   - `packages/web/src/components/ui/`、`molecules/` 不依赖业务逻辑组件
   - `packages/web/src/components/os/`、`skills/`、`project/`、`solution/` 可依赖 `@originos/core` 公共 API
   - `packages/core/src/components/` 不得依赖 `packages/web/src/app/` 或 Electron main

3. **功能模块必须独立**
   - 每个 feature 必须有独立的 types.ts
   - 禁止跨 feature 直接导入内部实现
   - 必须通过 index.ts 导出公共 API

4. **`.claude/skills/` 是只读定义目录**
   - 仅存放技能定义文件（skill.md、参考文件）
   - Agent 不得向此目录写入任何产物

5. **编译与运行时产物不是源码入口**
   - 禁止把 `packages/desktop/dist-electron/`、`packages/web/.next/`、`packages/*/node_modules/` 作为修复入口
   - 如需修复打包运行问题，必须修改对应 `packages/*/src` 或 `packages/desktop/scripts`

6. **感知渠道必须通过插件边界接入**
   - 平台 SDK、协议解析与连接生命周期放在 `packages/perception-plugins/{plugin}/`
   - 插件只能依赖 `packages/core` 对外导出的 Perception Plugin SDK，禁止依赖 Web 或 Desktop 内部实现
   - Core 保留平台无关的事件、规则、授权、路由、Plugin Contract/Registry/Host

---

## 🔗 模块依赖规约

### 单向按序依赖原则（强制）

**核心原则：** 服务端的模块依赖只能是单向按序依赖，严格禁止双向依赖和循环依赖。

### 依赖层级定义

模块按照以下层级组织，**只能依赖同层或下层模块，禁止依赖上层模块**：

```
Layer 6: packages/desktop/src/main/        # Electron 主进程与 IPC 边界
         ↓ 单向依赖
Layer 5: packages/web/src/app/             # Next.js 应用层（页面、API routes）
         ↓ 单向依赖
Layer 4: packages/web/src/components/      # Web 组件层
         ↓ 单向依赖
Layer 3: packages/web/src/services/        # Web 服务适配层
         packages/web/src/store/           # Zustand 状态层
         ↓ 单向依赖
Layer 2: packages/core/src/lib/features/   # 共享业务功能层
         packages/core/src/modules/        # 共享模块层
         ↓ 单向依赖
Layer 1: packages/core/src/lib/storage/    # 存储层
         packages/core/src/lib/integrations/ # 集成层
         packages/core/src/lib/shared/     # 共享工具层
         packages/core/src/types/          # 类型层
```

### 依赖规则

#### 1. Electron 主进程层 (`packages/desktop/src/main/`)
- ✅ 可以依赖：`packages/core` 公共 API、`packages/desktop/src/lib/`、Node/Electron API
- ❌ 禁止依赖：`packages/web/src/app/`、`packages/web/src/components/` 的 UI 实现
- ❌ 禁止：把 core 业务逻辑复制到 desktop service；应通过 core 公共 API 复用

#### 2. Web 应用层 (`packages/web/src/app/`)
- ✅ 可以依赖：`packages/web/src/components/`、`packages/web/src/services/`、`packages/web/src/store/`、`@originos/core`
- ❌ 禁止依赖：无上层
- ❌ 禁止：在 `app/` 中定义业务逻辑

#### 3. Web 组件层 (`packages/web/src/components/`)
- ✅ 可以依赖：`packages/web/src/services/`、`packages/web/src/store/`、`@originos/core`
- ❌ 禁止依赖：`packages/web/src/app/`、`packages/desktop/src/main/`

#### 4. Web 服务与状态层 (`packages/web/src/services/`, `packages/web/src/store/`)
- ✅ 可以依赖：`@originos/core` 公共 API、Web 侧工具
- ❌ 禁止依赖：`packages/web/src/app/`、`packages/web/src/components/`、`packages/desktop/src/main/`

#### 5. 共享业务层 (`packages/core/src/lib/features/`, `packages/core/src/modules/`)
- ✅ 可以依赖：`packages/core/src/lib/storage/`、`packages/core/src/lib/integrations/`、`packages/core/src/lib/shared/`、`packages/core/src/types/`
- ❌ 禁止依赖：`packages/web/`、`packages/desktop/`（`packages/service` 空壳已于 AG.11 删除）
- **Feature 之间依赖规则：**
  - 必须通过 index.ts 导出公共 API
  - 禁止直接导入其他 feature 的内部实现

#### 6. 基础设施层 (`packages/core/src/lib/storage/`, `integrations/`, `shared/`, `types/`)
- ✅ 可以依赖：`packages/core/src/lib/shared/`、`packages/core/src/types/`
- ❌ 禁止依赖：`packages/web/`、`packages/desktop/`、`packages/core/src/lib/features/`、`packages/core/src/modules/`

### 依赖检查规则

#### ❌ 禁止的依赖模式

```typescript
// ❌ 错误：双向依赖
// ontology.ts
import { queryGraph } from './knowledge';
// knowledge.ts
import { buildOntology } from './ontology'; // 禁止！形成循环

// ❌ 错误：上层依赖下层
// packages/core/src/lib/features/ontology/index.ts
import { CUIComponent } from '@/components/organisms/CommandInterface'; // 禁止！

// ❌ 错误：跨 feature 直接导入内部实现
// packages/core/src/lib/features/ontology/ontology-builder.ts
import { GraphStore } from '@/lib/features/knowledge/graph-store'; // 禁止！
```

#### ✅ 正确的依赖模式

```typescript
// ✅ 正确：单向依赖
// packages/core/src/lib/features/knowledge/index.ts
import { OntologyService } from '@/lib/features/ontology'; // 通过公共 API

// ✅ 正确：依赖下层
// packages/core/src/lib/features/ontology/ontology-store.ts
import { JsonStore } from '@/lib/storage/json-store';

// ✅ 正确：组件依赖业务逻辑
// packages/web/src/components/skills/SkillDialog.tsx
import { usePiAgent } from '@originos/core/lib/integrations/pi-agent/hooks';
```

#### 跨包导入必须使用包名说明符（强制，v2.6.3）

`packages/web`、`packages/desktop` 等下游包访问 core 的**唯一合法方式**是包名说明符（`@originos/core/...`），它由 `packages/core/package.json` 的 `exports` 字段显式声明，是跨包公共 API 的第一道门。

```typescript
// ✅ 正确：包名说明符（路径必须在 core 的 exports 白名单内）
// packages/desktop/src/main/setup-data-root.ts
import { setElectronDataRoot } from '@originos/core/lib/paths';

// ❌ 错误：跨包相对路径穿透（任何形式都禁止，包括 tsc 路径巧合可达）
// packages/desktop/src/main/setup-data-root.ts
import { setElectronDataRoot } from '../../../core/src/lib/paths';
```

- 禁止在 `packages/web/`、`packages/desktop/`、感知插件中出现解析到其他包 `src/` 的相对导入（`../../core/src/...` 等模式）。
- 存量违规清单与迁移方案见 Story AG.8（`docs/specs/epic-AG/story-AG.8/`）。
- `import type` 的跨包相对导入同样禁止（编译产物中虽被擦除，但源码边界已破坏，且会诱使后续改为值导入）。

#### core exports 白名单（强制，v2.6.5）

`packages/core/package.json` 的 `exports` 已收敛为**全显式白名单**（132 条 / 0 通配，Story AG.9）：每条 `@originos/core/<spec>` 导入 MUST 在 exports 中精确命中且目标文件存在；低热度深路径条目为过渡态，按热度渐进收口（AG.11）。

- 新增 core 深路径导入前，先确认对应 exports 条目存在；无条目时应优先消费 feature 门面（`./lib/features/<name>`）或补门面导出。
- 提交前运行 `node scripts/expand-core-exports.cjs --verify`（只读门禁：零通配 + 消费闭集精确命中 + 门面下限 + 无悬空条目，任一失败非零退出）。
- 规格约束见 `openspec/specs/core-exports-whitelist/spec.md`；core 定位与用法见 `packages/core/README.md`。

### 依赖验证

**在每次提交前必须运行：**

```bash
pnpm lint  # Web lint，架构规则保持 warning 级兼容
pnpm lint:boundaries  # Web/Core/Desktop/感知插件生产源码架构扫描
node scripts/check-architecture-boundaries.cjs --self-test  # 检查器正反例验收
node scripts/expand-core-exports.cjs --verify  # core exports 白名单门禁（改动 core 导入/exports 时）
```

架构检查规则以仓库根目录定位，根目录或包目录运行必须得到一致结果。`lint:boundaries` 对违规、配置失败或空扫描集合非零退出；产物、测试与运行数据不属于生产扫描范围。动态计算 import、跨 feature 私有导入和循环依赖仍需其他检查或审查，不能将本命令通过等同于全部架构规约满足。

AG5-T1 首轮以建立真实存量基线为验收目标，既有违规仍属待治理项；本次不将有存量失败的独立扫描接为全量 CI 合并门禁，不通过 allowlist 隐藏违规。该阶段说明不放宽依赖规约。

**跨包相对路径检查（v2.6.3 起，v2.6.4 强制执行）：** `lint:boundaries` 必须覆盖「下游包中解析到其他包 `src/` 的相对导入」这一规则（`.eslintrc.cjs` 的 `no-restricted-syntax` 字面量 selector，覆盖 from / side-effect / import type / export / dynamic import / typeof import 全部形态）。存量违规已按 Story AG.8 完成迁移（AG.8-T1 启动关键文件 spike、AG.8-T2 services 批量迁移与 types 重导出补充），规则已升级为 error 强制执行；新增违规直接导致 lint 与架构扫描失败。

### 违规处理

**如果发现依赖违规：**

1. **立即停止开发**
2. **重构代码以符合单向依赖原则**
3. **可能的重构方案：**
   - 提取共享逻辑到下层模块
   - 使用依赖注入
   - 使用事件总线解耦
   - 重新设计模块边界

---

## 🔧 核心架构约束

### 1. 本体构建系统架构

**三层结构（强制）：**

```typescript
// 领域层 (Domain)
interface Domain {
  id: string;
  name: string;
  description: string;
  icon?: string;
  color?: string;
  createdAt: Date;
  updatedAt: Date;
}

// 概念对象层 (Concept)
interface Concept {
  id: string;
  domainId: string;
  name: string;
  type: string;
  attributes: Record<string, unknown>;
  description?: string;
  createdAt: Date;
  updatedAt: Date;
}

// 实例数据层 (Instance)
interface Instance {
  id: string;
  conceptId: string;
  data: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}
```

**存储约束：**
- 所有本体数据存储在 `{project-root}/data/ontology/` 目录
- 每个项目一个独立的 JSON 文件

**旧模型迁移约束：**
- `packages/core/src/lib/features/ontology/` 是旧 `Ontology`、访谈 `OntologyModel` 与 `business-model.json` 转换的唯一业务实现；Web/Desktop 禁止复制转换逻辑
- 迁移必须由调用方显式触发，先支持无写入 dry-run；禁止在读取、启动或升级过程中静默迁移
- 正式迁移必须保留源文件原始字节备份、拒绝覆盖已有 canonical ontology，并记录 started/completed/failed/rolled_back 审计状态
- 回滚只允许删除本次迁移新建且此后未修改的 canonical 快照；旧源文件和备份始终保留
- legacy compatibility projection 仅供读取，不得成为第二写入事实源

**Canonical Validator 与 Action Gate：**
- canonical ontology 的唯一性、交叉引用和状态归属校验统一由 `packages/core/src/lib/features/ontology/` 公共 API 提供；下游不得复制规则
- Action Gate 在任何副作用前校验 ontology ID/version、Action/Concept、当前业务状态和精确权限集合，并返回结构化 `CanonicalValidationResult`
- ONT Validator 是无状态纯函数，不读取或写入 Facts、不执行 `Rule.expression`、不提交 Action；事实查询、revision 和操作回执由后续 OSDK/Action 提交边界负责

**Ontology Facts / Actions OSDK：**
- 类型化 facts 查询与 Action 事实接纳统一通过 ontology feature 公共 OSDK；下游不得绕过 ontology ID/version、FactType、权限和 revision 门控直接拼接业务写入
- Action 提交按 `operationId` 记录 intent、缺失 facts 与 accepted 回执；相同请求幂等恢复，不同请求复用 ID 必须结构化拒绝
- OSDK 不解释 `Rule.expression`、不调用外部副作用、不更新 instance 状态；有 Rule 且无确定性 evaluator 时必须在写入前拒绝
- facts JSONL 与 operations JSONL 分别是事实和操作回执的持久来源；审计 metadata 只用于追踪，不得参与授权或成为业务状态事实源

**Agent / Skill 语义契约校验：**
- Agent/Skill contract 与 SOP facts 连通性统一通过 ontology feature 公共纯函数校验；P2 不得复制 FactType、Action binding 或权限规则
- contract 必须绑定当前 ontology ID/version；FactType 与 flow edge 使用完整 ontology/version/concept/factType 引用精确匹配，不按名称或相似度猜测
- 每个 required input 必须由兼容入边或显式 external input 提供；validator 只证明静态语义连通，不负责 DAG 环、调度或运行时产出

### 2. 项目访谈模块架构

**访谈流程（强制）：**

```typescript
interface InterviewSession {
  id: string;
  projectId: string;
  questions: InterviewQuestion[];
  answers: Record<string, unknown>;
  status: 'in_progress' | 'completed' | 'skipped';
  createdAt: Date;
  completedAt?: Date;
}
```

**本体生成约束：**
- 访谈结果必须在 5 秒内生成初始本体
- 至少生成 1 个领域层和 2-3 个概念对象

### 3. 窗体管理架构

**基于 `AppWindowManager` 服务（强制）：**

```typescript
interface WindowState {
  id: string;
  title: string;
  component: React.ComponentType;
  position: { x: number; y: number };
  size: { width: number; height: number };
  zIndex: number;
  minimized: boolean;
  maximized: boolean;
}
```

**窗体约束：**
- 最小尺寸：400x300px
- 窗体必须支持拖拽、调整大小、最小化、最大化
- 窗体渲染必须在 < 1 秒内完成

### 4. Ontology Skills 架构

**推荐系统（强制）：**

```typescript
interface OntologySkill {
  id: string;
  type: 'domain_recommendation' | 'concept_recommendation' | 'relation_inference';
  execute: (context: OntologyContext) => Promise<Recommendation[]>;
}
```

**性能约束：**
- Ontology Skill 响应时间必须 < 5 秒
- MVP 阶段使用基于规则的推荐算法
- 禁止使用复杂的机器学习模型

---

## 🔌 集成架构约束

### 1. Pi Agent 核心架构

**已实施，位于 `packages/core/src/lib/integrations/pi-agent/`，包含：**

- `core/agent.ts`：OriginOSAgent 主体，管理会话生命周期
- `core/skills.ts`：技能多源加载（bundled / project / user）
- `hooks/`：React 端 `usePiAgent` Hook
- `tools/`：通用工具、registry 与执行协议（bash、file、skill、url）；文档、本体、定时任务等业务工具位于 `packages/core/src/lib/features/agent/tools/`。
- `agent-manager.ts`：底层 Agent 实例管理，按 scope 过滤工具；业务工具与记忆能力由上层注入，组装单例从 `@originos/core/lib/features/agent/server` 获取。
- `session-store.ts`：会话持久化

Agent 私有工具由 tools/asset-runtime.ts 按当前 Agent 的 Tool.md 加载，只绑定当前会话。仅可信本地模块可作为运行时入口，模块须位于 Agent 目录内，工具须列入 allowedTools。业务资产保留在本地 data/agents/，不得提交或作为宿主构建依赖。会话产物经 agent/presentation 公共协议交给 Web 工作台展示。

### 2. RoleAgent 架构

**RoleAgent 专用的思维循环体系，位于 `packages/core/src/lib/integrations/pi-agent/role-agent/`，包含：**

- `role-context.ts`：角色上下文加载器（7 个 .md 文件 + 技能扫描）
- `state-machine.ts`：角色状态机解析与推进
- `skill-resolver.ts`：技能解析器（扫描 .skills/ 软链接，提取 icon/category/tags/frontmatter）
- `system-prompt.ts`：RoleAgent 专用 7 层分层 system prompt 构建
- `memory-tracker.ts`：内存累积器，每 N 轮落盘 Memory.md + JSONL 历史存储
- `dream.ts`：Dream 两阶段自动记忆维护（LLM 分析 + 精准文件编辑）
- `consolidator.ts`：Consolidator 预留接口（token 预算触发式压缩）
- `index.ts`：模块统一导出

**RoleAgent 7 层 System Prompt（`system-prompt.ts`）：**

1. **角色身份**（Agent.md 全文）
2. **状态与记忆**（会话上下文：阶段、Core/Stable Memory、Knowledge/Pattern 有界目录）
3. **思维循环指令**（5 步思考流程）
4. **工具箱**（已安装技能清单 + registry 驱动系统工具列表，含描述）
5. **风格指南**（Taste.md，无内容时跳过）
6. **工作目录（会话上下文）+ 权限授权（稳定策略）**
7. **安全约束**（固定 section）

**RoleAgent 工作目录文件：**

| 文件 | 说明 | 生命周期 |
|------|------|---------|
| `Agent.md` | 角色身份定义 | 创建时写入，手动维护 |
| `Role.md` | 状态机定义（阶段、转换条件） | 创建时写入，可更新 |
| `Tool.md` | 工具配置（allowedTools frontmatter） | 创建时写入，自动更新 |
| `Taste.md` | 风格指南 | 创建时写入，手动维护 |
| `Memory.md` | 历史会话摘要 | 每 N 轮落盘（Dream 自动整理） |
| `Knowledge.md` | 知识库索引快照 | 周期更新（session-end 或每 N 轮） |
| `Patterns.md` | 经验模式索引快照 | 周期更新（session-end 或每 N 轮） |

**RoleAgent Dream 自动记忆维护：**

```
turn_end hook
  ├─ 状态机检查 + 阶段转换（现有）
  ├─ MemoryTracker：记录 turn，JSONL 追加写入 memory/history.jsonl
  │   └─ 达到 flush 阈值 → 追加到 Memory.md
  └─ Dream：每 20 turn 触发
      ├─ Phase 1: LLM 分析对话历史 → [ADD]/[UPDATE]/[REMOVE]/[SKILL] 指令
      └─ Phase 2: 解析指令 → 精准编辑 Memory.md
```

- 运行记忆：pi-agent 消息历史（每轮自动）
- 持久记忆：Memory.md（每 N 轮落盘，默认 50）
- 自动整理：Dream 每 20 turn 触发，去重/过时清理/事实提取
- 历史存储：JSONL 格式，支持 cursor 增量读取

**RoleAgent 通过 `launcher/role-agent.ts` 启动，不影响其他 Agent 类型。**

### 3. Project Agent 架构

**Project Agent（interview 类型项目），位于 `packages/core/src/lib/integrations/pi-agent/project-agent/`，包含：**

- `project-context.ts`：项目上下文加载器（7 个 .md 文件 + 技能扫描）
- `project-prompt.ts`：7 层分层 prompt 构建器（与 RoleAgent 对齐）
- `index.ts`：模块统一导出

**Project Agent 7 层 System Prompt（`project-prompt.ts`）：**

1. **身份**（Agent.md 全文）
2. **状态与记忆**（会话上下文：Core/Stable Memory、business-model.json、Knowledge/Pattern 有界目录）
3. **思维循环指令**（5 步思考流程，project-agent 版本）
4. **工具箱**（已安装技能 + registry 驱动系统工具列表，`project` scope）
5. **风格指南**（Taste.md，无内容时跳过）
6. **工作目录（会话上下文）+ 权限授权（稳定策略）**
7. **安全约束**（固定 section）

**Project Agent 工作目录文件：**

| 文件 | 说明 | 生命周期 |
|------|------|---------|
| `Agent.md` | 项目身份定义 | 创建时写入 |
| `Tool.md` | 工具配置（allowedTools frontmatter） | 创建时写入，自动更新 |
| `Taste.md` | 风格指南 | 创建时写入，可手动维护 |
| `Memory.md` | 历史会话记录 | 每轮/周期更新 |
| `Knowledge.md` | 知识库索引快照 | 周期更新 |
| `Patterns.md` | 经验模式索引快照 | 周期更新 |

**Project Agent 通过 `packages/core/src/lib/features/agent/persistent-agent-manager.ts` 启动，在 `startAgent()` 时加载 `ProjectContext`，构建 7 层 prompt，传入 `PersistentAgent`。**

**会话冻结与渐进认知边界**：Core/Stable Memory、阶段、项目状态、工作目录和 Knowledge/Pattern 有界目录可在会话启动或恢复时组成只读 session context；`Knowledge.md` 与 `Patterns.md` 正文不得进入 stable system prompt。Archival/Cognitive 内容在每个用户 turn 按当前 owner/session 调用 `CognitiveManager.prefetchContext()` 有界召回，作为低信任参考附加到该 turn，不改写 stable system prompt 或持久化用户原文。

### 4. 认知系统架构

**认知系统使 Agent 在服务用户过程中积累知识、沉淀经验、持续进化。位于 `docs/specs/epic-C/`，包含 Stories C.1-C.7。**

**三个核心组件：**

| 组件 | 职责 | 目录 |
|------|------|------|
| **知识库 (Knowledge Base)** | 理解世界 — 领域知识、事实、概念的结构化存储 | `{agentOrProject}/knowledge/` |
| **实践日志 (Practice Log)** | 记录行为 — Agent 决策、工具选择、执行结果的日志 | `{agentOrProject}/practice/` |
| **经验模式库 (Pattern Library)** | 优化行为 — 从实践中提炼的最佳路径、反模式 | `{agentOrProject}/patterns/` |

**每轮 vs 周期性职责分离：**

| 触发时机 | 操作 | 重量级 |
|----------|------|--------|
| `on_turn_end` | 记录实践日志到 JSONL | 轻量（只写磁盘） |
| `on_session_end` | 批量分析日志 → 提取知识 + 沉淀模式 | 重量（LLM 分析） |
| 每 N 轮（可选） | 增量分析最近未处理的日志 | 重量（LLM 分析） |
| Agent 启动/恢复 | 冻结 Core Memory/session context，并只生成 Knowledge/Pattern 有界目录 | 轻量（读文件） |
| 每个用户 turn | 按当前 owner/session 预取有界 Archival/Cognitive 片段 | 轻量（失败安全降级） |

**会话冻结与渐进认知模式：**

```
Agent 启动 / 恢复
  ├─ stable system prompt：身份、规则、安全与工具协议
  └─ readonly session context：Core/Stable Memory、阶段、工作目录、Knowledge/Pattern 有界目录

当前用户 turn
  └─ CognitiveManager.prefetchContext(rawUserQuery)
      ├─ 绑定当前 owner/session
      ├─ 按 Provider 与总预算截断
      └─ 作为 reference 注入当前 turn；不写 stable system 或用户原文

每轮 (on_turn_end)
  └─ 记录实践日志 → practice/turns/turn-{N}.json

Session 结束 / 每 N 轮 (on_session_end)
  ├─ 批量分析实践日志 → 提取新知识
  └─ 提炼经验模式 → 沉淀到 patterns/
```

**认知管理器（CognitiveManager）设计（借鉴 hermes-agent Provider 模式）：**

```
CognitiveManager
├── KnowledgeProvider
│   ├── load_snapshot()     → 启动时加载知识快照
│   ├── run_periodic(logs)  → 周期分析日志，提取知识
│   └── system_prompt_block() → 静态指令注入
├── PatternProvider
│   ├── load_snapshot()     → 启动时加载模式快照
│   ├── run_periodic(logs)  → 周期分析日志，沉淀模式
│   └── system_prompt_block() → 模式使用指南
└── 生命周期钩子
    ├── on_turn_end(turn_data)     → 每轮：记录实践日志
    ├── on_session_end(messages)   → 周期：知识提取 + 模式沉淀
    └── on_delegation(task, result) → 子任务完成后知识合并
```

**知识体系：**
- 结构化知识通过 Ontology 系统存储（实体-关系-属性）
- 非结构化知识通过 wiki markdown 文件存储（LLM 自动编写、更新、交叉引用）
- Agent/Project 维度知识隔离
- 模式有效性评估：工具调用链越短→效率越高，用户纠正次数越多→效果越差

**RoleAgent/Project Agent 通过公共 prompt boundary 分离 stable system 与只读 session context。Core/Stable Memory 可随会话上下文冻结；Knowledge/Patterns 只提供有界目录，正文与当前任务相关片段由 owner-aware turn prefetch 或现有工具按需读取。**

**Agent 工作目录（CWD）优先级（`bash-tools.ts`，从高到低）：**

1. `agentBaseDir`（会话级覆盖，最高优先级）
2. `projectContext.currentPath`
3. 工具调用参数 `workingDirectory`
4. `process.cwd()`

**技能调用流程：**

```
首页 AppCard (type:'skill')
  → SkillDialog 加载技能内容（GET /api/skills/{name}/content）
  → buildSkillSystemPrompt（注入 CLAUDE_SKILL_DIR、工作目录）
  → initialize()（POST /api/agent/sessions，设置 agentBaseDir）
  → 流式会话（POST /api/agent/sessions/{id}/messages）
```

### 5. 多 Agent 协作运行时架构

独立协作的 Flow 编辑和校验使用 `@originos/core/lib/features/agent-collaboration/editor` 纯模块。服务端通过 `@originos/core/lib/features/agent-collaboration` 处理本地存储和发布。依赖以交付任务 `dependsOn` 为准，定义中的可选 `editorLayout` 仅保存节点位置与视口，不参与执行和验收。

工作流 JSON 的导入和导出共用编辑器纯函数 `parseCollaborationFlow`。文件仅包含名称、目标、最终交付物、交付节点及可选画布布局。节点按 ID 引用助手，不携带 Agent 包、宿主能力、运行记录或交付文件。导入时由服务端分配新的草稿 ID，发布仍需核对目标环境的助手和执行能力。

交付节点的可选 `execution` 缺省按单次执行，`forEach` 要求一个直接上游和正安全整数 `maxConcurrency`。上限为 1 时仍按项执行。执行能力 `CollaborationExecutionCapabilities` 只由可信宿主提供，缺省关闭，禁止由草稿、请求或用户消息启用。发布、发起和看板重放复用 Core 校验，旧定义不补写字段。运行绑定按原发布版本保存执行方式和上限，不持久化宿主能力。只读核对必须验证完整冻结计划。运行门面在认领和写入前检查整份计划，普通 Worker 不得接收逐项父节点。详见 [ACB.7 架构](docs/specs/epic-ACB/story-ACB.7/architecture.md)。

看板会话发起的独立协作（ACB.5）经 `@originos/core/modules/collaboration-runtime/facade` 的 `launchStandaloneBoardRun`、`findStandaloneBoardRun` 和 `advanceStandaloneBoardRun` 受理、定位和推进。普通项目继续使用原 Supervisor 会话。

- `data/agent-collaborations/.board-requests/<requestId>.json` 仅持久化请求摘要和运行定位；按请求 ID 幂等，不存任务正文或进度。单次要求放在 `<definitionId>/runs/<runId>/binding.json` 的可选 `boardRequest`，不改写发布快照和冻结计划。
- 从看板发送多份附件（ACB5-T2）时，使用共享聊天输入框逐份向本机同源接口上传。Core 按已发布协作和版本核对暂存文件，将有序回执纳入请求摘要与运行绑定，运行输入保存到该运行的 `inputs/`。纯文字保留旧摘要。客户端不传本机路径作为附件引用，浏览器存储、发起命令和请求索引不保存文件字节。普通首步按授权读取本次输入。旧批量清单只核对绑定的附件，不混用目录、历史批次或散落文件。使用交付物路径模板时，上传文件与上游产出的项数相互独立。逐项会话只取得本项获准的文件。
- 单次交付按认领操作登记 `workerAttempts`。预期会话号只用于启动核对，确认后仍需验证访问权限和会话归属。失败或重试保留旧尝试，禁止用看板运行号代替执行会话号。见 [ACB.6 架构](docs/specs/epic-ACB/story-ACB.6/architecture.md)。
- 会话文件的可选 `workerHistory` 仅存有界公开事件，禁止作为提示或执行状态来源。宿主验证访问者及运行权限后调用 `readStandaloneWorkerSession`，由运行门面反查已确认的尝试并核对历史归属。调用者不得指定真实会话或传入工具回执。Web 限本机同源访问，桌面使用只读专用 IPC 并校验窗口主框架，禁止从通用 IPC 调用。
- 分发清单仅接纳经宿主授权且由指定工具在本次 Worker 会话内产生的结构化回执。首次提交验证实时捕获来源，重启核对原尝试与证据摘要。分发工具只能提交清单，禁止同时派发前台队列。见 [ACB.8 架构](docs/specs/epic-ACB/story-ACB.8/architecture.md)。
- Web 旧运行接口只返回公开的计划、状态、验收与结果字段。`operations` 始终返回空数组，只有运行中的交付保留当前 `claimOperationId` 供恢复使用。不得返回会话号、尝试历史或内部确认操作，执行报错与看板失败详情同样隐藏会话标识。
- 按需并发节点的直接上游可在 `artifactPath` 中使用一个 `${index}` 指代数字编号。前后缀与父目录为字面量，末尾斜线表示一个目录整体交给一个会话。上游使用普通会话在本次尝试专属范围内交付。宿主按已发布的路径模板匹配，冻结文件身份、版本与顺序。只在验收通过后派发，每个匹配结果对应一项。禁止加载旧尝试的残留文件或根据文字推断授权，重放不得重新枚举以增减子项。详见 [ACB8-T5](docs/specs/epic-ACB/story-ACB.8/architecture.md)。
- 只有受信宿主注入 `standaloneBatchHost` 才可执行清单分发。验收成功与 `StandaloneBatch.items` 写入同一版账本，保持顶层工作项数不变。逐项父节点不持有普通 Worker 租约。重启按冻结计划复核冻结的交付项、尝试、验收和证据，不重新扫描输入目录。公开证据引用不得包含会话号。
- 逐项产物通过 `CollaborationExecutionStore.submitStandaloneItemResult` 绑定到已确认的子项尝试，整组引用、证据和操作在同一版账本发布。首次提交须验证实时工具回执、执行权和文件来源。查看端只传定位和文件引用。宿主通过 `standaloneItemAccess` 重新授权，使用 `readStandaloneItemResult` 核验整组，用 `readStandaloneItemFile` 读取单份已核验快照。不得用目录残留或历史尝试替代当前交付。
- 协作账本通过 `FileCollaborationMutationLock` 独占 `data/.collaboration-locks/<key>.lock/` 目录。持有者仅移除自己的唯一标记和空目录。等待超时只报告写入冲突，禁止按路径年龄删除现存的锁文件、目录或标记。获取文件锁的等待时限不限制 Worker 执行时长。
- 子项认领统一调用 Core 的 `claimStandaloneItems`。宿主注入 `standaloneBatchHost` 与 `standaloneItemHost`，以运行和工作项的预期版本参与竞争。按冻结上限扣除正在执行和失联的子项，再受宿主剩余容量限制。只有本次新增的认领允许在锁外启动 Worker。回写按持有者、尝试、子项版本和租约复核，通过 `submitStandaloneItemResult` 提交产物或用 `recordStandaloneItemIssue` 记录异常。过期和失联均不能证明 Worker 已停止。
- `startStandaloneItems` 只派发本次新认领的子项。各项独立确认会话、核验回执和落账。工具已启动后，只有与原尝试匹配的受信工具回执或宿主退出报告能证明失败或缺料并释放名额。不得从异常文本或模型回复推断外部工具已经退出。写锁冲突只重试同一次写入，禁止因此重新调用模型。
- 独立批量协作由长驻服务按数据根和授权范围持有 Core 的 `StandaloneBoardHost`。仅在显式命令下登记运行。查询、切换或关闭窗口不得触发派发或关闭宿主。受同一进程内资源限制的运行共享 `StandaloneItemCapacity`，跨进程的节点上限由账本核验。服务关停调用 `close()`，在写入认领和启动 Worker、Agent、工具前检查进程内关停信号。已启动的执行仍可写回。已落账且未确认退出的尝试保留名额等待核对。关停信号不得进入账本，也不能绑定页面或请求的生命周期。
- 桌面端批量命令只走看板专用的 `window.electron.collaboration.dispatchStandaloneBatch`。主进程核对发送方、数据根与冻结计划，仅受信主进程可安装执行宿主。只有明确返回 `ordinary` 时才沿用普通命令入口。回执未决时只读核对，禁止自动跨通道重发。
- 桌面 `supplementItem` 与 `retryItem` 必须经已就绪且有权操作该运行的宿主受理，返回排队回执，不能回退普通执行入口。`itemHistory` 仅返回当前主体有权查看的尝试摘要，读取不得创建宿主或派发。执行授权关闭后，受信看板仍可查看本机用户的历史。存在明确的运行访问限制时，读取同样核对该限制。
- 看板按运行、父任务和子项定位尝试，通过 Web 的 `GET /api/agent-collaborations/runs?view=itemHistory` 或桌面专用 IPC 只读查询。Web 补料和重试使用同源 POST，由服务端核对本机主体与运行绑定。单项操作的回执必须匹配目标和版本。冲突后刷新，回执未确认时只能查询核对，不得自动重发。
- Web 端只允许受信长驻进程通过 `registerWebBoardHost` 按数据根和本机主体登记宿主。请求只解析调用资格，不能提供工具授权或拥有宿主生命周期。已受理、正在发起或已预留的批次只能按原请求号核对，查询不得补写、补位或触发重发。
- 批次和子项均不设执行时长上限。宿主自动为活跃子项续租，续租只更新当前认领的租约信息。调用 `StandaloneBoardHost.cancel` 先持久化停止标记，再请求停止。受信启动恢复使用 `recover`，显式单项核对使用 `reconcile`。必须在恢复占用后才能重新放行调度。收到停止请求的确认、会话文字、进程缺失或租期届满均不能证明工具已退出。只有确认退出或原回执核对通过后才能释放对应认领的名额，取消后禁止迟到结果晋升。见 [ACB.11 架构](docs/specs/epic-ACB/story-ACB.11/architecture.md)。
- Web 的 `registerWebBoardHost` 与桌面主进程的 `StandaloneBatchIpc.install` 只接受受信宿主登记。启动时先恢复资源池的历史占用，核对完成后再开放派发。桌面回执由主进程使用系统安全存储保护。主进程按本机主体和数据根自动装配批量服务，不读取独立批量授权文件，不预设助手名单。系统安全存储不可用或无法核对历史占用时不得派发。Web 同源请求和受信看板 IPC 只提交操作意图，禁止由客户端提供宿主身份、回执和退出结论。
- 批量编辑、发布、可发起清单与新运行使用当前宿主核验的能力。登记时必须提供共享容量。逐项执行按认领时固定的模式校验受信身份。旧模式复核 `isolatedItemTool`，原生会话模式复核 `readSessionResult` 和 `isSessionReader`。禁止混用或在恢复时切换模式。Web 还必须具备回执记录与恢复核对端口。桌面通过 `dispatchStandaloneBatch` 向主进程查询和发布，`authorizeRun` 分别核对发起前的 `capabilities` 和具体运行授权。未就绪时不得声明支持逐项运行，不能把批量任务降级为单次执行。
- 桌面按看板请求索引、发布版本和冻结步骤定位清单、逐项及下游助手。不同流程共享容量，各自遵守节点并发上限。本机目录须在列举前确认本次读取范围，后续读取复核身份和内容。普通文件交付须核验当前会话的受控工具回执、路径、版本和文件内容。专用多文件结果须完整核验。新服务不得接管旧工具认领或重发旧批次。
- 逐项原生会话由 `openItemAgentSession` 通过普通启动器加载原 Agent。一次认领独占一次会话和工作目录，确认归属后才交付本项附件。宿主核对当前授权和原生工具实际回执，不能要求助手安装批量专用工具，不能从文本、目录扫描或预览推断交付。见 [ACB.8 架构](docs/specs/epic-ACB/story-ACB.8/architecture.md)。
- 只有当前用户在已确认、仍在执行的对应尝试上才能读取和回答原生问题。使用运行、父任务、子项、尝试和问题标识定位，回答在原会话继续。历史仅供查阅，等待应答仍占用执行名额，未确认的提交不得自动重发。
- 单项补料和失败重试由受信宿主调用 `StandaloneBoardHost.resumeItem`。受理前核对当前用户、运行、子项、原尝试、版本及文件授权。仅允许对已确认停止的缺料或失败项执行对应操作。相同操作号与载荷重放原回执，其他竞争请求按子项版本裁决。保留原清单、主输入和历史，重新认领才分配新会话。补充引用必须由宿主按原输入独立授权，工具须读取附加文件后才能提交。
- 看板用 `readSupervisorTaskBoard` 的原行状态在逐项父节点展示进度。无排队、执行和待核对项且只剩失败或缺料时显示等待处理，禁止改写执行状态。依赖连线不得隐式创建工作台入口。Agent 自带 GUI 仅接受已有受信展示动作。普通和逐项执行会话统一校验当前工具、会话、运行和 Agent 的页面或工件回执。平台不按业务名称改写标题、地址或注入查看器脚本。
- 交付定义的 `artifactDisplay` 按发布版本冻结。普通与逐项文件默认只提供下载。显式选择 Markdown 或 HTML 且格式匹配才增加预览。展示方式不能改变审批与交接。仅展示提交版本、实际文件摘要与权限匹配的文件。Core 通过 `readStandaloneDeliverables` 返回元数据，通过 `readStandaloneDeliverableFile` 复核预览或下载。Web 限本机同源 POST，桌面限可信主框架的 `readStandaloneDeliverables` 专用 IPC。批量运行中的普通交付与原行文件都必须核对本次批量宿主和授权，待审交付另验审批人身份。
- HTML 由 Agent 生成。平台仅在无权限沙箱内按允许清单展示静态内容，禁止脚本、外部资源、导航、表单和宿主桥。Markdown 不加载外部内容。过期、撤权或切换提交时关闭旧预览，下载必须重新核权。旧契约可只读核对，不得由扩展名或文字说明推断文件权限。
- 显式受信页面的批次进度通过 Core 运行门面的 `readStandaloneBatchProgress` 只读投影。宿主验证主体、运行及受信工作台登记，Core 核验冻结的直接依赖。查询不派发模型，不创建临时会话。游标不能授权访问。候选文件先经 `readStandaloneBatchCandidate` 核对当前尝试，再由宿主受控读取并在交付字节前复核。
- 逐项父节点沿用集合验收，不创建额外执行会话。下游按普通节点执行，沿用已发布的 Agent、工具、提示词、交付位置与验收条件。集合与其他上游文件和证据可以同时作为输入。受控集合经 `upstreamArtifacts[].collection` 传递。普通私有工具可以在当前会话、本次调用内通过 `getWorkerInputs()` 按授权读取引用。工具名称、报告格式与导出逻辑由 Agent 自行决定。
- 批量运行中的普通交付任务使用 `StandaloneBoardHost.retryTask`。只对未停止、依赖已完成且明确处于 `revision` 的任务开放重试。重试核对运行和任务版本，只执行所选任务，保留已完成的上游交付。租约到期不能代替失败记录。运行目录内的托管文件写入限本轮约定位置，导出副本不得硬链接原件。
- 已验收产物因历史导出硬链接改变版本时，仅允许离线核对原件与副本后拆链。原回执保持不变，`data/.collaboration-file-repairs/` 下的本机只读校验记录仅绑定原输出及一次拆链后的精确版本。读取仍须复核原授权、文件身份和内容。不得用于输入、首次提交或推定任务成功，执行和查询不得生成或更新校验记录。
- 独立批次工作台的 Web 和桌面适配暂缓接入。启用时只加载登记的同源 Agent 页面。宿主校验入口文件摘要、调用窗口、运行与观察节点。文件授权逐份签发，限时、单次、绑定来源，禁止把票据、真实路径或下载地址传入页面。下载由宿主在用户确认后发起，保留原沙箱限制。见 [ACB.10 架构](docs/specs/epic-ACB/story-ACB.10/architecture.md)。
- 运行账本是执行与验收状态的唯一事实源。看板通过 `readSupervisorTaskBoard` 查询独立运行或真实项目，不虚构项目 ID。独立协作不创建项目，通知和历史按协作及运行 ID 只读定位。旧 `agent-collaboration` 项目引用仅兼容历史链接，不进入项目目录。普通会话输入不能代替人工批准。

**已实施，位于 `packages/core/src/modules/collaboration-runtime/`（Epic 9 Phase 1+2 Complete），包含：**

- **Session 层**：事件存储（JSONL）、共享黑板（Blackboard + Provenance + Append-Only）
- **协作引擎**：拓扑解析器、DAG 执行器（Workflow 模式）、Supervisor 模式
- **协议层**：ACL 消息协议、Contract Net 招标-投标、Subscribe-Notify 订阅-通知
- **冲突检测**：ConflictDetector（resource/data/goal/deadlock）+ Circuit Breaker
- **能力匹配**：CapabilityMatcher（基于 Agent Card 发现）
- **沙箱层**：Node.js 沙箱（`@anthropic-ai/sandbox-runtime`）、Agent Spawner
- **桥接层**：Agent Registry（从 Solution Manifest 加载）、PI Agent Bridge
- **可观测性**：Logging、Metrics、Tracing、Cost Controller
- **UI 查看器**：事件时间线、SSE 实时更新、Zustand 状态管理

**协作运行时架构要点：**

| 维度 | 实现 |
|------|------|
| **进程隔离** | Web (Next.js) → Runtime (collaboration-runtime) → Agent (sandbox 子进程) |
| **通信** | HTTP + SSE（Web↔Runtime），stdio（Runtime↔Agent 子进程） |
| **依赖注入** | `CollaborationRuntimeDeps` 接口；engine/session/protocol 等核心子层通过 DI 获得外部能力。facade/ 与 ui/ 作为组装边界，允许 import 上层 `lib/integrations`、`lib/features` 与 `lib/paths`（组装豁免，见下） |
| **执行模式** | Workflow（DAG 单向触发）vs System（黑板协作、notify/depend） |
| **沙箱** | `@anthropic-ai/sandbox-runtime` v0.0.51 |

**模块内分层边界（v2.6.3 修订）：**

- `engine/`、`session/`、`protocol/`、`sandbox/`、`observability/`：核心子层，禁止 import 模块外部（`lib/features`、`lib/integrations`、`lib/paths` 等），外部能力一律通过 `CollaborationRuntimeDeps` 注入。
- `facade/`、`ui/`：组装与展示边界，位于**组合根一侧**，允许直接 import core 内的集成层与业务功能（如 `readUserConfigWithProductDefaults`、`normalizeRuntimeLLMConfig`）；但禁止 import `packages/web/` 或 `packages/desktop/` 的任何实现。
- Electron 主进程（desktop）作为运行时组合根，负责把 core 能力装配进 `CollaborationRuntimeDeps`。

**待实施（Phase 3，Epic 9 Stories 9.19-9.24）：**
- 9.19: Queen-Led 层级协调（动态治理模式）
- 9.20: 黑板 HNSW 语义索引
- 9.21: Agent Pool 预热机制
- 9.22: 三层模型路由（Agent Booster → Haiku → Sonnet/Opus）
- 9.23: 共识投票机制（BFT/Raft/Quorum）
- 9.24: PID 孤儿会话回收

---


### IM 文件回复边界（SENSE12-T4）

- Agent 业务工具 `send_file` 仅把可信会话工作目录内的文件发回触发本轮调用的 IM 会话，不接受收件人或连接 ID。
- 下层 `integrations/pi-agent/channel-file-reply.ts` 维护调用级异步上下文和有效期；Perception 路由注入回复能力，Channel Gateway 注入持久化工作目录。禁止使用全局工具上下文选择文件接收方。
- 文件字节仅通过 Plugin SDK 文件事件传递，不进入 `AgentOutputEvent`、聊天 JSON 或投递回执。Host 校验 `outbound-files` 能力，插件持有平台 SDK、上传协议和生命周期。
- `PluginEventPort.submit` 的接纳回调在入站事件持久化后执行；不得等待 Agent 完成才确认入站，也不得在保存失败时确认。

---

### IM原始消息与发送者边界（SENSE12-T8）

- 感知事件负责规则匹配、授权和目标路由；企微、飞书、钉钉的消息正文不得改写为事件分析或升级评估任务。
- Channel在模型边界编码原文与独立sender/conversation/origin/attachmentRefs字段；发送者显示名仅使用平台提供值，不猜测身份。
- 用户会话保存原文，发送者/会话字段写入metadata.channel；调用级元数据不得使用全局当前发言人变量。聊天与等待用户回复的长任务分支均传递完整消息。
- 不改写角色/Skill指令、不清理历史记忆、不新增模型调用；消息仍以user角色处理，不能绕过授权。非IM调用保持原行为。

### 感知插件诊断日志

- 插件与SDK诊断由Host通过Plugin SDK日志端口注入，宿主绑定pluginId/connectorId；插件不得直接选择日志路径、导入Desktop实现或切换全局console。
- Desktop独立写入应用日志目录`plugins/{email|wecom|feishu|dingtalk}/plugin-YYYY-MM-DD.log`；插件诊断不重复进入desktop/llm日志，使用独立有界异步缓冲与退出flush。
- 渠道失败按调用关联eventId/sessionId/diagnosticId，感知审计保存诊断引用；日志不得成为业务状态事实源，日志故障不得触发业务重试。
- 不记录消息正文、附件字节或凭据；错误按安全类别、HTTP状态、受限源码位置摘要，未知SDK文本不直接落盘。SDK默认日志必须接入实例级受控出口。

### Jev 感知决策边界（SENSE.15）

- Jev 只能在当前存在且已授权的候选目标中决策；调用前和人工确认时均重新校验授权，最多 20 个候选。
- 仅 `route_target.confidence > 0.8`、规则无需 HITL 且 Jev 未要求 HITL 时自动执行；失败、无效响应和边界值一律进入人工处理，不默认路由。
- 自动与人工执行复用现有 `ExecutionLease` 和 dispatch；决策回执存于 `data/perception/decisions/`，非敏感 Provider 配置存于 `data/model-providers/jev.json`。
- Jev API Key 仅由 Desktop safeStorage 或服务端 `TYPESAFE_API_KEY` 持有；renderer、配置 JSON、日志、审计和回执不得读取或保存明文。

---

## 📊 性能约束

### 强制性能指标

| 指标 | 要求 | 验证方式 |
|------|------|---------|
| CUI 消息响应 | < 500ms | 自动化测试 |
| 本体图谱查询 | < 5s (MVP) | 性能测试 |
| Ontology Skill 响应 | < 5s (MVP) | 性能测试 |
| 窗体渲染 | < 1s | 性能测试 |
| 首次页面加载 | < 3s | Lighthouse |
| 并发用户支持 | ≥ 10 (MVP) | 负载测试 |
| 协作运行时 DAG 执行 | DAG 拓扑排序 < 100ms | 自动化测试 |
| 黑板读写延迟 | < 10ms（单操作） | 性能测试 |
| Agent 子进程启动 | < 2s（冷启动） | 性能测试 |

### 性能优化策略

**必须实施：**
- 本体图谱虚拟化渲染（>50 节点时）
- 图谱查询索引优化
- 窗体内容懒加载
- 代码分割和动态导入

**禁止：**
- 阻塞主线程的同步操作
- 未优化的大规模数据渲染
- 内存泄漏

---

## 🔒 数据存储规约

### 文件系统结构（强制）

```
{project-root}/
└── data/
    ├── projects/                 # 项目数据
    │   └── {project-id}/
    │       ├── project.json      # 项目元数据
    │       ├── sessions/         # 项目会话
    │       │   └── {sessionId}.json
    │       ├── files/            # 项目文件
    │       └── cognition/        # Project 独立世界认知
    │           ├── records.json
    │           └── snapshots/
    │               └── world-model.json
    │
    ├── sessions/                 # 全局会话（非项目会话）
    │   └── {sessionId}.json
    │
    ├── users/                    # 全局用户认知（Story M.12）
    │   └── {userId}/
    │       └── cognition/
    │           ├── records.json
    │           ├── versions/
    │           └── snapshots/
    │               └── user-profile.json
    │
    ├── skills/                   # 技能运行时产物
    │   └── {skillName}/          # 从首页内置应用入口触发时的输出目录
    │
    ├── agents/                   # Agent 运行时产物
    │   └── {agentName}/
    │       ├── Agent.md            # Agent 角色定义（身份）
    │       ├── Role.md             # 状态机定义（阶段、转换）
    │       ├── Tool.md             # 工具配置（allowedTools 声明）
    │       ├── Taste.md            # 风格指南
    │       ├── Memory.md           # 历史记忆（每 N 轮落盘）
    │       ├── Knowledge.md        # 知识库索引快照（周期更新）
    │       ├── Patterns.md         # 经验模式索引快照（周期更新）
    │       ├── .skills/            # 已安装技能（软链接）
    │       ├── memory/             # 记忆存储
    │       │   └── history.jsonl   # JSONL 历史记录
    │       ├── cognition/          # Agent/RoleAgent 独立世界认知
    │       │   ├── records.json
    │       │   ├── snapshots/
    │       │   │   └── world-model.json
    │       │   └── migrations/
    │       │       └── legacy-user-signals-v1.json
    │       ├── knowledge/          # 知识库（认知系统）
    │       │   ├── schema.md
    │       │   ├── index.md
    │       │   ├── log.md
    │       │   ├── sources/        # 原始来源
    │       │   ├── ontology/       # 本体知识
    │       │   └── wiki/           # 非结构化 wiki
    │       ├── patterns/           # 经验模式（认知系统）
    │       │   ├── registry.json
    │       │   └── analysis/
    │       └── practice/           # 实践日志
    │           ├── turns/          # 按 turn 编号组织
    │           └── summary.json
    │
    ├── interviews/               # 访谈数据
    │   └── {session-id}.json
    │
    ├── ontology/                 # 本体数据
    ├── chats/                    # 聊天历史
    ├── channels/                 # 渠道绑定与投递（感知渠道运行时）
    ├── perception/               # 感知事件、审计、连接器与 Jev 决策回执
    ├── model-providers/          # Provider 配置（如 jev.json；不含明文密钥）
    ├── notifications/            # 系统通知
    ├── schedules/                # 调度运行时数据
    ├── users/                    # 用户档案（见上方 users 章节）
    ├── user-config.json          # 用户配置
    └── tmp/                      # 临时文件
```

### 数据根目录解析（强制）

数据根目录由 `@originos/core/lib/paths` 的 `getDataRoot()` 统一解析，优先级从高到低：

1. `DATA_ROOT` 环境变量（显式覆盖）
2. Electron 主进程启动时通过 `setElectronDataRoot()` 注入的 `userData/data`（打包模式）
3. Electron 主进程检测（`process.versions.electron` 存在且非 renderer）：动态 require `electron.app.getPath('userData')` 并拼接 `data`
4. 兜底：`getMonorepoRoot()/data`（开发模式，monorepo 根目录下的 `data/`）

monorepo 根由 `getMonorepoRoot()` 解析（优先 `MONOREPO_ROOT` 环境变量，否则向上查找 `pnpm-workspace.yaml`）；Electron 打包模式下由主进程通过 `setMonorepoRoot(process.resourcesPath)` 注入。**禁止在任何业务代码中自行拼接数据根路径或重复实现该解析逻辑。**

### 技能与 Agent 产物目录规则（强制）

| 调用来源 | 产物输出目录 |
|---------|------------|
| **首页内置应用入口**（系统内置技能） | `data/skills/{skillName}/` |
| **首页内置应用入口**（内置 Agent） | `data/agents/{agentName}/` |
| **项目上下文** | `projectContext.currentPath`（项目工作目录） |
| **RoleAgent / Agent 调用技能** | 继承调用方的 CWD |

- **`.claude/skills/`** 是只读的技能定义目录，Agent 绝对不得向此目录写入产物
- `CLAUDE_SKILL_DIR` 变量指向技能**源目录**（供读取参考文件），与产物输出目录无关
- 会话创建时（`POST /api/agent/sessions`），若 `agentBaseDir` 不存在则必须自动创建

### 数据格式约束

**所有 JSON 文件必须包含：**
```typescript
interface DataFile {
  version: string;        // 数据格式版本
  createdAt: string;      // ISO 8601 格式
  updatedAt: string;      // ISO 8601 格式
  data: unknown;          // 实际数据
}
```

### 版本追溯约束

**文件版本管理：**
- 每次保存创建新版本
- 版本文件命名：`{filename}.v{version}.json`
- 保留最近 10 个版本
- 版本元数据存储在 `{filename}.versions.json`

---

## 🎨 UI/UX 规约

### 设计系统约束

**颜色系统（强制使用 Tailwind 预设）：**
- Primary: `blue-600`
- Secondary: `gray-600`
- Success: `green-600`
- Warning: `yellow-600`
- Error: `red-600`

**字体系统：**
- 标题：`font-bold`
- 正文：`font-normal`
- 代码：`font-mono`

**间距系统：**
- 必须使用 Tailwind 间距单位（4px 基准）
- 禁止使用任意值（如 `p-[13px]`）

### 交互规约

**CUI 交互：**
- 输入框必须自动获得焦点
- 支持 Enter 发送，Shift+Enter 换行
- 消息响应必须 < 500ms

**窗体交互：**
- 拖拽必须流畅（60fps）
- 调整大小必须实时预览
- 最小化/最大化必须有动画过渡

**本体图谱交互：**
- 支持鼠标滚轮缩放
- 支持拖拽平移
- 节点点击必须高亮显示关联

---

## 🧪 测试规约

### 测试覆盖率要求

| 层级 | 覆盖率要求 | 测试类型 |
|------|-----------|---------|
| 核心业务逻辑 | ≥ 80% | 单元测试 |
| UI 组件 | ≥ 60% | 组件测试 |
| 集成点 | 100% | 集成测试 |
| 关键用户流程 | 100% | E2E 测试 |

### 必须测试的场景

**本体构建系统：**
- 创建领域、概念、实例
- 定义关系
- 查询和过滤
- 编辑和删除

**项目访谈模块：**
- 完整访谈流程
- 跳过访谈
- 本体生成算法

**窗体管理：**
- 打开、关闭、最小化、最大化
- 拖拽和调整大小
- 多窗体管理

### Epic / Story 测试闭环

- 实施任何 Epic 中的 Story 前，必须先确认 Story 文档中包含该功能的测试 case 或验收用例；若缺失，必须先补齐测试 case 后再开始实现。
- Story 测试 case 必须覆盖核心成功路径、关键失败路径、边界条件，以及涉及 UI/接口/持久化/跨进程通信时的集成验证点。
- Story 功能实现完成后，必须创建一个自动化测试验证 goal；该 goal 的目标必须明确为“通过该 Story 中定义的测试 case”。
- 自动化测试验证 goal 必须执行对应单元测试、集成测试、E2E 或脚本化验收；若某项无法自动化，必须在 goal 输出中说明原因、人工验证步骤和剩余风险。

### Epic / Story 模板约束

**目录命名（强制）：**

```
docs/specs/
└── epic-{N}/
    ├── README.md
    └── story-{N}.{M}/
        ├── README.md
        ├── requirements.md
        ├── interaction.md
        ├── architecture.md
        ├── implementation.md
        ├── testing.md
        └── assets/
            ├── diagrams/
            ├── mockups/
            └── wireframes/
```

**模板来源（强制）：**
- 新建 Story 必须使用 `pnpm docs:init-story <epic-number> <story-number> "<story-title>"` 或等价地复制 `docs/templates/story-spec-template/` 的完整内容。
- Story 目录必须包含 6 个模板文件：`README.md`、`requirements.md`、`interaction.md`、`architecture.md`、`implementation.md`、`testing.md`。
- Epic 目录必须包含 `README.md`，列出 Story 清单、状态、依赖和当前实施进度；缺失时由 `scripts/init-story-spec.js` 自动创建或手工补齐。

**模板填充（强制）：**
- 提交前不得残留模板占位符：`{Story Title}`、`{Date}`、`{Name}`、`{N}`、`{M}`、`{X}`、`{需求描述}`、`{功能描述}` 等。
- `README.md` 必须包含 Story 编号、标题、状态、Owner、User Story、简要验收标准、文档导航和变更历史。
- `requirements.md` 必须包含需求来源、详细需求、Given/When/Then 验收标准、边界条件、异常场景、依赖关系和非功能需求。
- `interaction.md` 对纯后端/纯文档 Story 可标记为“不适用”，但必须说明原因；涉及 UI/UX 时必须包含用户流程、状态、错误提示、响应式/可访问性要求。
- `architecture.md` 必须列出影响模块、依赖方向、数据结构/API/状态方案、性能与安全考虑，并明确证明没有违反本 AGENTS.md。
- `implementation.md` 必须列出实施步骤、文件级改动范围、迁移/兼容策略、审查要点和回滚风险。
- `testing.md` 必须列出测试矩阵、每条 AC 对应的测试 case、自动化命令、测试数据、无法自动化项的人工验证步骤和剩余风险。

**实施门禁（强制）：**
- 未按模板补齐 Story 文档时，禁止开始功能实现。
- Story 文档与代码实现发生偏离时，必须先更新 Story 文档或在实现 PR 中同步更新。
- Story 状态变更必须同时更新 Epic README 的 Story 清单；完成 Story 时必须把测试结果写入 `testing.md`。
- 架构围栏、数据路径、依赖层级或公共 API 发生变化时，必须同步更新 `AGENTS.md` 和 `docs/changes/`。

### Story、OpenSpec Proposal 与 Worktree 隔离（强制）

**核心原则：** Story 是产品需求与验收边界，OpenSpec Proposal 是代码实施与合并边界。Story 不直接对应 Git 分支；Story 中每个可独立实施、测试和验收的 Task 必须一对一创建 OpenSpec Proposal，Git 集成分支必须一对一对应 Proposal。

#### 术语与映射

```text
Epic
  -> Story（需求、交互、架构、验收）
       -> Executable Task（可独立实施和验收的变更单元）
            -> OpenSpec Proposal（1:1）
                 -> proposal.md / design.md / tasks.md / spec deltas
                 -> Proposal integration branch（1:1）
                 -> Subagent work packages（1:N）
                      -> Task branch + worktree（1:1）
```

- “每个 Task 一个 Proposal”中的 Task，指 Story 中可独立交付的实施单元。
- OpenSpec `tasks.md` 中的 checklist item 是 Proposal 内部工作包，不递归创建新的 Proposal。
- 一个 Story 可以对应一个或多个 Proposal；一个 Proposal 只能归属于一个 Story Task。
- Proposal 必须记录 `epic-id`、`story-id` 和 `task-id`，保证需求、实施和变更可追溯。

#### OpenSpec Proposal 门禁

- 实施任何 Story Task 前，必须完成 OpenSpec 初始化，并遵循 `openspec/config.yaml`、当前 schema instructions/templates 和仓库生成的 OpenSpec agent skills。
- OpenSpec 文档的标题、说明、需求、场景、设计、任务和验收正文必须使用中文。仅保留 schema/CLI 要求的固定关键字（如 `ADDED Requirements`、`Requirement`、`Scenario`、`WHEN`、`THEN`、`SHALL`、`MUST`）、代码标识、类型名、路径、命令、包名、协议名和无法准确翻译的专有名词。
- 不得因为 OpenSpec CLI 返回英文模板而直接生成英文正文；生成后必须按上一条完成中文化，再执行 strict validation。
- OpenSpec 1.4.x 的最小项目结构以 `openspec/config.yaml` 为入口；不得强制假设旧版 `openspec/AGENTS.md` 或 `openspec/project.md` 必然存在。
- 开始 Proposal 前必须运行 `openspec list --json`、`openspec list --specs` 和 `openspec status --change {change-id} --json`（创建前可省略 status），并使用 CLI 返回的 `planningHome`、`changeRoot`、`artifactPaths` 和 `actionContext`，不得硬编码旧版目录推断。
- 必须先检查现有 specs 和 active changes，避免重复 Proposal 或冲突能力定义。
- Proposal change-id 必须唯一、kebab-case、动词开头，例如 `add-agent-task-runtime`。
- 每个 Proposal 至少包含：
  - `openspec/changes/{change-id}/proposal.md`
  - `openspec/changes/{change-id}/tasks.md`
  - 涉及跨模块、公共 API、数据结构、性能、安全或迁移时必须包含 `design.md`
  - 对受影响 capability 的 spec delta 及规范化 Scenario
- Proposal 必须运行 `openspec validate {change-id} --strict` 并通过。
- Proposal 未完成审查和批准前，禁止创建实施 worktree、修改应用源码或启动 subagent 实施。
- Story 文档与 Proposal 冲突时，必须先修订 Story 或 Proposal，使两者一致后再实施。
- OpenSpec 生成的通用 `openspec-apply-change` skill 在本项目只作为 Proposal 选择、状态读取和任务编排入口；其中“直接实现 tasks”的通用指令不得覆盖本节规则，应用源码仍必须分派给独立 subagent Task worktree。

#### Proposal 分支与 Worktree

- `dev` 是 Proposal 的最终集成分支。
- Proposal 集成分支从最新 `dev` 创建，命名为 `proposal/{change-id}`。
- Proposal 主 worktree 使用仓库同级目录：`../startupos-proposal-{change-id}`。
- Proposal 集成分支只承载该 Proposal 的规格、实现、测试和变更记录，不混入其他 Proposal。
- 禁止直接在 `dev` 或 `main` 上实施 Proposal。

```bash
# 1. 同步 dev
git switch dev
git pull --ff-only

# 2. 创建 Proposal 集成分支和主 worktree
git worktree add ../startupos-proposal-add-agent-task-runtime \
  -b proposal/add-agent-task-runtime dev

# 3. 在主 worktree 编写、校验并审批 Proposal
cd ../startupos-proposal-add-agent-task-runtime
openspec validate add-agent-task-runtime --strict
```

#### Subagent 并行实施

Proposal 获批后，应依据 `tasks.md` 的依赖关系拆分可并行工作包，并使用 subagents 在多个独立 worktree 中实施：

- Proposal 至少必须创建一个 subagent Task 分支/worktree；应用源码不得直接在 Proposal 主 worktree 中实施。
- Proposal 主 worktree 只用于 Proposal 文档、任务编排、Task 分支集成、冲突处理、完整回归和合并准备。
- 每个 subagent 必须获得明确、互不重叠的写入范围和验收命令。
- 每个 subagent 使用独立 Task 分支，命名为 `proposal-task/{change-id}-{task-id}-{short-slug}`。
- 每个 Task 分支使用独立 worktree，建议命名为 `../startupos-{change-id}-task-{task-id}`。
- 存在两个或以上无依赖且写入范围不重叠的工作包时，必须并行启动多个 subagents/worktrees。
- 有依赖关系或写入范围重叠的工作包不得并行；必须按 `tasks.md` 顺序实施。
- Subagent 不得直接合并到 `dev`，只能提交到自己的 Task 分支。
- Subagent 完成后必须返回改动文件、测试结果、未解决问题和 commit。

```bash
# 在 Proposal 主 worktree 中，为可并行工作包创建独立分支/worktree
git worktree add ../startupos-add-agent-task-runtime-task-1 \
  -b proposal-task/add-agent-task-runtime-1-core \
  proposal/add-agent-task-runtime

git worktree add ../startupos-add-agent-task-runtime-task-2 \
  -b proposal-task/add-agent-task-runtime-2-ui \
  proposal/add-agent-task-runtime
```

#### 合并与完成

1. 每个 subagent Task 分支先完成自身测试和审查。
2. Task 分支逐个合并回 Proposal 集成分支；冲突必须在 Proposal 主 worktree 解决。
3. 每次合并后运行受影响测试；全部工作包合并后运行 Proposal 的完整回归测试。
4. 更新 `tasks.md`，只有真实完成并有 Evidence 的项目才能标记为 `[x]`。
5. 再次运行 `openspec validate {change-id} --strict`、Story 测试验证 goal 和架构检查。
6. 已批准的开发工作可按规约创建、切换分支并提交。Proposal 完整验证和审查通过后，**必须先询问用户是否从 `proposal/{change-id}` 向 `dev` 提 PR、是否同意合并**，仅执行用户明确同意的操作。若只获准提 PR，未经再次确认不得合并或启用自动合并。禁止绕过 PR 直接合入 `dev`，包括本地快进合并。
7. 合并后清理 Proposal/Task worktree 和已合并分支；部署完成后按 OpenSpec 流程归档 Proposal。

#### 禁止与例外

- 禁止以 Story 分支代替 Proposal 分支。
- 禁止一个 Proposal 分支承载多个 Story Task。
- 禁止多个 subagent 共用分支或 worktree。
- 禁止未审查 Proposal 就修改应用源码。
- 禁止在 Proposal 主 worktree 直接实施应用源码。
- 禁止把 subagent Task 分支直接合并到 `dev` 或 `main`。
- 多个 Proposal 存在共享前置能力时，必须先建立独立前置 Task/Proposal 并合并到 `dev`，后续 Proposal 再从更新后的 `dev` 创建或同步。
- 紧急修复若无法遵循该流程，必须获得明确批准，并在 `docs/changes/` 记录原因、范围和补偿措施。

---

## 🚫 禁止事项清单

### 架构层面

❌ **严格禁止：**
1. 违反目录结构规约
2. 使用禁止的技术栈
3. 在 MVP 阶段实施 Post-MVP 功能
4. 跨 feature 直接导入内部实现
5. 在 `packages/web/src/app/` 中放置业务逻辑
6. 使用数据库（MVP 阶段）
7. 向 `.claude/skills/` 目录写入任何产物（只读定义目录）
8. 系统内置技能在首页入口场景下将产物写入技能源目录
9. 跨包相对路径穿透：在 `packages/web/`、`packages/desktop/`、感知插件中通过相对路径 import 其他包的 `src/`（必须使用 `@originos/core/...` 包名说明符，v2.6.3）
10. 绕过 `packages/core/package.json` 的 `exports` 白名单，从下游包导入 core 内部路径
11. 使用 Story 分支代替 OpenSpec Proposal 分支实施代码
12. 在同一分支或 worktree 中混合实施多个 Proposal
13. 未经批准 Proposal 就修改 Story 对应的应用源码
14. 多个 subagent 共用分支或 worktree
15. 将 subagent Task 分支直接合并到 `dev` 或 `main`
16. 在 Proposal 主 worktree 直接实施应用源码

### 代码层面

❌ **严格禁止：**
1. 使用 `any` 类型
2. 使用 Class 组件
3. 内联样式和 CSS Modules
4. 阻塞主线程的同步操作
5. 未处理的 Promise rejection
6. 内存泄漏
7. 硬编码的配置值

### 性能层面

❌ **严格禁止：**
1. 超过性能指标的实现
2. 未优化的大规模数据渲染
3. 不必要的重渲染
4. 未使用虚拟化的长列表

---

## ✅ 实施检查清单

### 开始实施前必须确认

- [ ] 已阅读并理解本架构规约
- [ ] 已确认技术栈符合要求
- [ ] 已确认目录结构符合规约
- [ ] 已确认不会实施 Post-MVP 功能
- [ ] 已确认性能指标可达成
- [ ] 若正在新建 Epic/Story，已使用 `docs/templates/story-spec-template/` 完整初始化文档
- [ ] 若正在实施 Epic/Story，已确认 Story 文档包含功能测试 case；缺失时已先补齐
- [ ] Story 文档中无模板占位符残留，Epic README 状态与 Story README 一致
- [ ] 当前 Story Task 已一对一创建 OpenSpec Proposal，并记录 Epic/Story/Task ID
- [ ] Proposal 已通过 `openspec validate {change-id} --strict`、审查和批准
- [ ] 已从最新 `dev` 创建 Proposal 集成分支和主 worktree
- [ ] 当前 worktree 不包含其他 Proposal 的未提交改动

### 实施过程中必须遵守

- [ ] 每个 PR 必须符合架构规约
- [ ] 每个功能必须有对应测试
- [ ] Epic/Story 的实现必须对齐 Story 中定义的测试 case
- [ ] 代码实现偏离 Story 设计时，已同步更新 requirements/architecture/implementation/testing
- [ ] 当前分支、提交和 PR 只包含一个 Proposal 或其单个工作包的改动
- [ ] 并行 subagent 具有互不重叠的写入范围和独立 Task 分支/worktree
- [ ] 应用源码只在 subagent Task worktree 实施，Proposal 主 worktree 仅负责集成
- [ ] 有依赖或写入冲突的工作包按 `tasks.md` 顺序实施
- [ ] 每个性能指标必须验证
- [ ] 每个集成必须通过抽象层
- [ ] 每个数据文件必须符合格式约束
- [ ] 技能/Agent 产物输出到正确的 `data/` 子目录

### 实施完成后必须验证

- [ ] 已创建自动化测试验证 goal，且 goal 目标为通过该 Story 的测试 case
- [ ] 所有性能指标达标
- [ ] 所有测试通过
- [ ] 代码覆盖率达标
- [ ] 无架构规约违反
- [ ] Story `testing.md` 已记录自动化命令、结果、无法自动化项和剩余风险
- [ ] Epic README 已同步 Story 状态和实施进度
- [ ] 所有 subagent Task 分支已审查并合并回 Proposal 集成分支
- [ ] Proposal 的 `tasks.md` 已按实际完成情况更新
- [ ] Proposal 完整回归、OpenSpec strict validation 和 Story 测试验证 goal 已通过
- [ ] Proposal 集成分支已完成审查并合并到 `dev`
- [ ] Proposal 和 Task worktree 已在合并后清理
- [ ] 文档已更新

---

## 📝 变更管理

### 每次变更必须完成的文档更新

每次需求变更或 bug 修复完成后，**必须**在 `docs/changes/` 下更新变更记录，并按发布版本归档：

- **全量流水**：在 `docs/changes/changelog.md` 追加一条变更摘要（日期、类型、影响模块、简述）
- **版本归档**：在当前发布版本目录 `docs/changes/releases/v<version>/changelog.md` 追加对应变更；目录名必须带版本号，例如 `docs/changes/releases/v0.1.14/changelog.md`
- **架构调整**：同时更新 AGENTS.md 对应章节，并升级版本号
- **Bug 修复**：记录根因和修复方式，更新受影响模块的说明

变更摘要格式（同时用于 `docs/changes/changelog.md` 和 `docs/changes/releases/v<version>/changelog.md`）：

```
## YYYY-MM-DD — <类型>：<标题>

**类型**：feat / fix / refactor / docs
**影响模块**：<模块路径列表>
**摘要**：<1-3 句话描述变更原因和结果>
```

### 架构规约变更流程

1. **提出变更请求**
   - 说明变更原因
   - 评估影响范围
   - 提供替代方案

2. **架构评审**
   - 技术负责人审核
   - 团队讨论
   - 决策记录

3. **更新文档**
   - 在 `docs/changes/changelog.md` 追加变更摘要
   - 在当前版本目录 `docs/changes/releases/v<version>/changelog.md` 追加或整理版本更新说明
   - 更新 AGENTS.md 相关章节及版本号
   - 通知所有开发者

### 紧急变更

如遇到阻塞性问题需要紧急变更架构规约：
1. 立即通知技术负责人
2. 在 `docs/changes/changelog.md` 和当前版本目录 `docs/changes/releases/v<version>/changelog.md` 记录问题和解决方案
3. 24 小时内完成 AGENTS.md 更新

---

## 📞 联系方式

**架构问题咨询：**
- 技术负责人：Archersado
- 文档维护：BMAD 工作流

**规约违反报告：**
- 通过 PR Review 流程
- 通过 Issue 跟踪

---

## 📚 相关文档

- [PRD 文档](/_bmad-output/planning-artifacts/prd.md)
- [架构文档](/_bmad-output/planning-artifacts/architecture.md)
- [UX 设计规范](/_bmad-output/planning-artifacts/ux-design-specification.md)
- [Epic 和 Story](/_bmad-output/planning-artifacts/epics.md)

---

**最后更新：** 2026-12-27（v2.6.48，规定交付物路径模板、逐项文件分组与重放边界）

**历史更新：** 2026-12-26（v2.6.47，明确看板发起时附件的归属、重放和逐项读取边界）

**历史更新：** 2026-12-26（v2.6.46，明确工作流 JSON 的可移植字段与新草稿导入规则）

**历史更新：** 2026-12-26（v2.6.45，明确独立批次工作台的预留范围）

**历史更新：** 2026-12-26（v2.6.44，统一执行会话的受信展示与普通、逐项文件的操作）

**历史更新：** 2026-12-26（v2.6.43，明确批量下游按普通任务执行和重试，以及历史导出拆链后的只读核验）

**历史更新：** 2026-12-25（v2.6.42，明确桌面按已发布的协作流程装配批量服务、目录确认和文件回执核验）

**历史更新：** 2026-12-25（v2.6.41，明确执行节点的进度展示、交付文件读取和隔离预览）

**历史更新：** 2026-12-25（v2.6.40，明确逐项原生会话、在途应答和受信交付核验）

**历史更新：** 2026-12-25（v2.6.39，统一 Web 与桌面批量发布、查询和发起的能力判定）

**历史更新：** 2026-12-25（v2.6.38，明确看板的单项命令、历史查询与冲突处理）

**历史更新：** 2026-12-25（v2.6.37，明确桌面单项命令和历史读取的授权范围）

**历史更新：** 2026-12-25（v2.6.36，明确单项补料和失败重试的受理与授权边界）

**历史更新：** 2026-12-25（v2.6.35，明确逐项父节点验收和正式汇总认领）

**历史更新：** 2026-12-25（v2.6.34，明确 Web 和桌面批次恢复与控制命令的授权边界）

**历史更新：** 2026-12-25（v2.6.33，明确批次自动续租、停止和重启核对边界）

**历史更新：** 2026-12-25（v2.6.32，限定工作台通信、逐文件授权和保存确认）

**历史更新：** 2026-12-25（v2.6.31，限定批次进度的直接依赖、受信页面和候选访问）

**历史更新：** 2026-12-25（v2.6.30，明确协作宿主关停时的执行边界）

**历史更新：** 2026-12-25（v2.6.29，明确 Web 批量宿主登记与未决命令核对边界）

**历史更新：** 2026-12-25（v2.6.28，限定桌面批量命令的发送方、授权和回执）

**历史更新：** 2026-12-25（v2.6.27，限定独立协作后台宿主、容量和关停边界）

**历史更新：** 2026-12-25（v2.6.26，限定协作子项退出证明与重试边界）

**历史更新：** 2026-12-25（v2.6.25，补充子项认领、名额和结果提交约束）

**历史更新：** 2026-12-25（v2.6.24，限定协作账本文件锁的所有权和释放方式）

**历史更新：** 2026-12-24（v2.6.23，限定逐项尝试的成组登记、重放和文件授权）

**历史更新：** 2026-12-24（v2.6.22，限定清单验收、账本子项和重启核对）

**历史更新：** 2026-12-24（v2.6.21，限定旧运行接口与失败详情的可见字段）

**历史更新：** 2026-12-24（v2.6.20，明确批量分发工具的授权与回执边界）

**历史更新：** 2026-12-24（v2.6.19，明确看板执行会话的宿主授权与桌面 IPC 边界）

**历史更新：** 2026-12-24（v2.6.18，明确独立协作的工作项执行保护）

**历史更新：** 2026-12-24（v2.6.17，补充执行会话公开事件存储与只读查询边界）

**历史更新：** 2026-12-24（v2.6.16，明确协作运行绑定与看板重放的能力校验）

**历史更新：** 2026-12-24（v2.6.15，补充独立协作执行尝试与会话确认边界）

**历史更新：** 2026-12-24（v2.6.14，补充独立协作的节点执行契约和宿主能力边界）

**历史更新：** 2026-12-24（v2.6.13，模块实现细节移至对应 Story 的架构文档）

**历史更新：** 2026-12-23（v2.6.10，明确提 PR 和合并前的用户确认要求）

**历史更新：** 2026-09-30（v2.6.6：AG.11 完成——`packages/service` 空壳删除、`packages/web/data` 运行数据副本移出 git、`.teamai/docs` 快照移出 git（`.gitignore` 增 `.teamai/`）、knip dead-code 基线入库（`knip.json` + story AG.11 基线报告，只记录不阻塞）；目录树与数据存储章节同步）
**下次审查：** Story AG.10 / AG.11 完成后
