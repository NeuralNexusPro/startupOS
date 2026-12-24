# ACB.9 测试矩阵

**状态** 规划用例，尚未执行。目标是覆盖[全部验收标准](requirements.md)并保留现有路径的回归证据。

## 测试数据

采用可释放的模拟 Worker、假时钟、独立进程或独立文件锁实例。记录每一项的起止、认领、释放、尝试号和运行版本，控制第 1 项最慢。

## 用例与断言

| 用例 | 对应标准 | 层次 | 操作与可核对结果 |
|---|---|---|---|
| ACB.9-C1 | AC1 | 调度集成 | 用可控 Promise 记录开始与完成序列，每次放行一项。检查全程 running ≤ 4、启动次数和唯一输入数均为 20。 |
| ACB.9-C2 | AC2 | 边界 | 重复参数化运行，验证每项只认领一次，尾项完成后无多余 Worker。 |
| ACB.9-C3 | AC3 | 异常集成 | 让两项分别返回明确等待回执和已知失败，校验后续任务启动，未出现对 3 和 7 的隐式重试。 |
| ACB.9-C4 | AC4 | 并发持久化 | 用两个独立 store 指向同一临时目录，制造全局 revision 竞争。断言每个 operation 只启动一次，冲突不会让无关结果变成失败。 |
| ACB.9-C5 | AC5 | 服务集成 | 断开客户端，等待测试 Worker 放行并检查账本。另对未启动运行连续查询，比较前后字节和启动数。 |
| ACB.9-C6 | AC6 | 故障注入 | 占用 4 个名额后断开 1 个，放行另外 3 个。核对仅补 3 个，旧执行终止前不会超配或重发。 |
| ACB.9-C7 | AC7 | 集成 | 前 4 项已生成候选，校验第 5 项能启动，无逐项审批待办。篡改整批摘要后再次推进，断言停止新派发且未放行下游。 |

## 自动化命令

在仓库根目录执行。实施时将本表用例补入对应测试目录，核对用例名和断言，目录内已有测试通过不能代替新增用例。

```bash
pnpm --filter @originos/core exec vitest run src/modules/collaboration-runtime/facade/__tests__/standalone src/modules/collaboration-runtime/facade/__tests__/contract-execution
pnpm --filter @originos/web test src/components/os/task-board src/app/api/agent-collaborations
```

## 实机验证与剩余风险

在桌面启动一批任务，关闭工作台但保留宿主。重新进入并对照开始时间、实际进程数和峰值内存，验证第 5 项的补位顺序。真实 CAD 资源消耗、宿主暂停和外部服务限额需在目标机器复测。

## 结果记录

实施完成后创建目标“通过 ACB.9 中定义的测试 case”，逐项记录提交、环境、命令、结果、未覆盖项和证据。
