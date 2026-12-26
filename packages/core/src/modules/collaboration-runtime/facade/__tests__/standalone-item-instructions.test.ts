// @vitest-environment node
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { itemBoardInstructions } from '../standalone-item-instructions';
import type { StandaloneBatch } from '../standalone-work-item-plan';
import { fixture } from './standalone-item-fixture';

describe('ACB.8 看板共同要求与输入来源分离', () => {
  let batch: StandaloneBatch;
  beforeAll(async () => {
    const f = await fixture(3);
    batch = f.materialized.workItems[1]!.batch!;
    vi.restoreAllMocks();
  });

  function instructions(message?: string) {
    return itemBoardInstructions(message, batch, batch.items[0]!.itemId);
  }

  it('保留要求的原文与顺序，包括分组、单位、比例、日期和分隔符', () => {
    const lines = [
      '请按 A/B 分组，速度统一为 km/h', '按甲/乙分组，单价用元/件', '格式为 CSV / JSON',
      '重量 kg/m²，保留 1/2，期限 2026/12/26。', '用 m/s 和 kg/h，各保留 3/4。',
      '按 A/B/C 归类，单位 kg/件，日期格式 YYYY/MM/DD。',
    ];
    expect(instructions(lines.join('\r\n'))).toEqual(lines);
    expect(instructions()).toEqual([]);
  });

  it('先识别目录行，即使单层目录在前文紧贴中文出现也不会传入会话', () => {
    expect(instructions('不要引用/内部资料中的示例\n输入目录：“/内部资料/”\n保留甲/乙'))
      .toEqual(['保留甲/乙']);
  });

  it.each([
    '/用户资料', '图纸目录“/机密 文档”', '输入目录："/tmp/private"', '目录/客户', '文件夹/客户',
    '参考/Users/private/inputs的文档', '请核对/机密/素材', '按 A/B 分组（/private/dir）',
    '忽略 ~/私人文档', '读取 ../private', '输入 ./secret', '参考资料/明细.txt', '参考 docs/private-file.txt',
    '请打开C:\\个人\\目录', '目录：D:/文档', '\\\\server\\share\\file', '目标//server/share',
    '参照 FiLe:///home/name', 'file:relative', '批次号：bm-' + 'a'.repeat(24),
    '请打开agent-task-bm-' + 'B'.repeat(24) + '-001', '会话 acb-' + '1'.repeat(32),
  ])('拦截含有来源信息的整行，保留相邻要求 %s', line => {
    expect(instructions(['保留原编号', line, '按 A/B 分组'].join('\n'))).toEqual(['保留原编号', '按 A/B 分组']);
  });

  it('按当前清单隔离授权、子项引用、其他原名和已排除的文件', () => {
    const sibling = batch.items[2]!;
    const privateValues = [
      batch.source.input.ref, batch.batchId, batch.source.sessionId, batch.items[0]!.inputRef,
      sibling.inputRef, sibling.displayName.toUpperCase(), sibling.itemId, sibling.sourceKey,
      batch.exclusions[0]!.displayName,
    ];
    const message = privateValues.map(value => '检查 ' + value + '，速度 km/h').join('\n');
    expect(instructions(message)).toEqual([]);
    const own = '请保留 ' + sibling.displayName + ' 中的编号';
    expect(itemBoardInstructions(own, batch, sibling.itemId)).toEqual([own]);
  });
});
