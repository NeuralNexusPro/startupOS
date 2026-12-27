import type { AgentTool } from '@originos/pi-agent-adapter';

import { isDeliveryArtifactPath, matchDeliveryPath } from '../../../lib/features/agent-collaboration';
import { readManagedPath } from '../../../lib/integrations/pi-agent/tools/managed-file';
import { resolveToolPath } from '../../../lib/integrations/pi-agent/tools/path-utils';
import { workerDelivery } from '../../../lib/integrations/pi-agent/tools/worker-inputs';

/** The editor owns matching. For a directory match only the root is an item, never its members. */
export function pathDelivery(directory: string, template: string, upstreamFiles: readonly string[]) {
  const depth = template.endsWith('/') ? template.split('/').length - 1 : 0;
  return {
    directory, template, upstreamFiles,
    allows(relative: string) {
      if (!isDeliveryArtifactPath(relative)) return false;
      if (!depth) return matchDeliveryPath(template, relative) !== undefined;
      const parts = relative.split('/');
      return parts.length > depth && isDeliveryArtifactPath(parts.slice(depth).join('/'))
        && matchDeliveryPath(template, parts.slice(0, depth).join('/') + '/') !== undefined;
    },
  };
}

export function pathInstructions(template: string, directory: string, copyName?: string): string[] {
  return [
    `本轮交付根目录：${directory}`,
    `交付路径模板：${template}`,
    '请用普通文件工具在本轮根目录内交付。相对路径以此目录为准，不能访问其他任务或上次尝试。',
    ...(template.includes('${index}') ? [
      '将 ${index} 替换为一串 0 到 9 的数字。可保留前导零或跳号，同一编号只能使用一种写法。',
    ] : []),
    template.endsWith('/')
      ? '每个匹配目录是一项。将同组文件放在该目录内，目录不能为空。'
      : '每个匹配文件是一项。请按任务要求决定文件数量。',
    ...(copyName ? [`原样交付附件时请用 ${copyName}，传入附件序号 number 和目标文件相对路径 relativePath。无需读取或转码二进制内容。`] : []),
    '完成后系统会自动核对本轮交付，不需要另写清单。',
  ];
}

// These routes can bypass the managed file boundary, including via arbitrary processes.
// Trusted Agent modules and the normal file, skill and conversation tools remain installed.
const unmanaged = new Set(['execute_command', 'open_file', 'generate_file_url', 'send_file', 'search_code', 'glob_files']);
const documentReaders = new Set(['read_document', 'read_spreadsheet', 'list_document_structure', 'extract_document_tables']);

export function pathDeliveryTools(
  tools: readonly AgentTool[], dispatchTool: string, delivery: ReturnType<typeof pathDelivery>,
  assertCurrent: () => Promise<void>, cancellation?: AbortSignal,
): AgentTool[] {
  return tools.filter(tool => tool.name !== dispatchTool && !unmanaged.has(tool.name)).map(tool => ({
    ...tool,
    async execute(...args: Parameters<typeof tool.execute>) {
      cancellation?.throwIfAborted();
      if (workerDelivery() !== delivery) throw new Error('本轮交付授权已失效');
      await assertCurrent();
      cancellation?.throwIfAborted();
      // The document parsers resolve lexical paths but need the same link and version checks as read_file.
      if (documentReaders.has(tool.name)) {
        const params: unknown = args[1];
        if (!params || typeof params !== 'object' || !('filePath' in params) || typeof params.filePath !== 'string') {
          throw new Error('文档路径无效');
        }
        const target = resolveToolPath(params.filePath);
        return (await readManagedPath(target, args[2], () => tool.execute(...args))).content;
      }
      return tool.execute(...args);
    },
  }));
}
