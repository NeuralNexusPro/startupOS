# ACB.8 测试矩阵

**状态** 规划用例，尚未执行。目标是覆盖[全部验收标准](requirements.md)并保留现有路径的回归证据。

## 测试数据

创建 20 份带唯一来源键的合成文件，包括两份不同内容的同名文件。另备一条排除记录、跨运行引用、缺失文件与可篡改的清单副本，测试资产使用临时目录。

## 用例与断言

| 用例 | 对应标准 | 层次 | 操作与可核对结果 |
|---|---|---|---|
| ACB.8-C1 | AC1 | 接口与集成 | 各走一次真实请求绑定和模拟清单工具。比对 20 个输入摘要、顺序与 20 个唯一子项，检查无前台二次派发。 |
| ACB.8-C2 | AC2 | 门控 | 分别传待审批、空数组、重复键、伪造文本回执。断言零建模调用、无半份清单，排除原因可查。 |
| ACB.8-C3 | AC3 | 持久化 | 并发提交相同回执、重启后再提交，然后用同一批次号换一张图。比较子项 ID 和摘要，冻结计划保持三个步骤。 |
| ACB.8-C4 | AC4 | 集成 | 使用 A/01.dwg 和 B/01.dwg，反序提交两套 GLB、STEP，核对每对文件所属子项与尝试，输出目录互异。 |
| ACB.8-C5 | AC5 | 安全 | 交换两个运行的引用、替换文件内容、使用越界链接或不符的操作号。逐个断言拒绝，其余合法文件仍可访问。 |
| ACB.8-C6 | AC6 | 恢复 | 增删原目录文件后重开，断言无重新扫描。篡改子项归属或清单摘要后应停止该批次派发。 |

## 自动化命令

在仓库根目录执行。实施时将本表用例补入对应测试目录，核对用例名和断言，目录内已有测试通过不能代替新增用例。

```bash
pnpm --filter @originos/core exec vitest run src/lib/features/agent-collaboration src/modules/collaboration-runtime/facade/__tests__/standalone src/modules/collaboration-runtime/facade/__tests__/task-board-projection
pnpm --filter @originos/web test src/app/api/agent-collaborations src/app/api/collaboration/task-board
```

## 实机验证与剩余风险

用真实分发 Agent 分别试一次多附件和本机目录，核对原名、摘要、有效数、排除数和实际建模输入。确认协作模式没有同时运行普通会话的前台队列。模拟工具无法验证不同系统的目录授权与私有工具协议兼容性。

## 结果记录

实施完成后创建目标“通过 ACB.8 中定义的测试 case”，逐项记录提交、环境、命令、结果、未覆盖项和证据。
