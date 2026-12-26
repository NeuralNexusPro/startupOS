import { useRef, useState } from 'react';

import { parseCollaborationFlow } from '@originos/core/lib/features/agent-collaboration/editor';
import { Download, Upload } from 'lucide-react';

import { downloadAttachment } from '@/services/download-attachment';

import { Button } from '@/components/ui/button';

import type { CollaborationFlowData } from '@originos/core/lib/features/agent-collaboration/types';

interface Props {
  disabled: boolean;
  onImport: (flow: CollaborationFlowData) => void;
  onExport: () => CollaborationFlowData;
  onError: (message: string) => void;
}

const maxBytes = 2 * 1024 * 1024;
const sizeError = '工作流文件不能超过 2 MB';
const buttonClass = 'w-8 gap-1 px-0 [@container_(min-width:960px)]:w-auto [@container_(min-width:960px)]:px-2';

export const FlowFileActions = ({ disabled, onImport, onExport, onError }: Props): React.JSX.Element => {
  const picker = useRef<HTMLInputElement>(null);
  const [reading, setReading] = useState(false);

  const read = async (input: HTMLInputElement): Promise<void> => {
    const file = input.files?.[0];
    input.value = '';
    if (!file) {return;}
    if (file.size > maxBytes) {onError(sizeError); return;}
    setReading(true);
    try {
      const text = await file.text();
      // Changing workflows unmounts this picker. Ignore its late read.
      if (picker.current !== input) {return;}
      const flow = parseCollaborationFlow(JSON.parse(text));
      onImport(flow);
    } catch (error) {
      if (picker.current !== input) {return;}
      if (error instanceof SyntaxError) {onError('文件不是有效的 JSON，请选择工作流文件');}
      else {onError(error instanceof Error ? error.message : '无法读取工作流文件');}
    } finally {
      setReading(false);
    }
  };

  const download = (): void => {
    try {
      const flow = onExport();
      const bytes = new TextEncoder().encode(`${JSON.stringify(flow, null, 2)}\n`);
      if (bytes.byteLength > maxBytes) {onError(sizeError); return;}
      const name = flow.name.replace(/[\\/:*?"<>|\p{Cc}]/gu, '-').trim().slice(0, 60) || '未命名协作';
      downloadAttachment(`${name}.json`, bytes);
      onError('');
    } catch (error) {
      onError(error instanceof Error ? error.message : '工作流导出失败');
    }
  };

  return <>
    <input ref={picker} type="file" hidden accept=".json,application/json" aria-label="选择工作流文件"
      onChange={event => void read(event.currentTarget)} />
    <Button size="sm" variant="ghost" className={buttonClass} aria-label="导入工作流" title="导入 JSON 为新草稿，Agent 包需单独安装"
      disabled={disabled || reading} onClick={() => picker.current?.click()}>
      <Upload size={16}/><span className="hidden [@container_(min-width:960px)]:inline">导入</span>
    </Button>
    <Button size="sm" variant="ghost" className={buttonClass} aria-label="导出工作流" title="导出工作流 JSON，不含 Agent 包和运行记录"
      disabled={disabled || reading} onClick={download}>
      <Download size={16}/><span className="hidden [@container_(min-width:960px)]:inline">导出</span>
    </Button>
  </>;
};
