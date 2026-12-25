/**
 * Shared ToolExecutionFrame component
 * Displays tool execution status in agent/skill/skill dialog messages
 */

import { Loader2, CheckCircle, AlertCircle } from 'lucide-react';

export interface ToolExecution {
  id: string;
  name: string;
  status: 'running' | 'completed' | 'error';
  args?: unknown;
  result?: unknown;
  timestamp: number;
  canOpenInWorkbench?: boolean;
  /** A recorded transition is a snapshot, not necessarily an active operation. */
  history?: { label: string; active: boolean };
}

interface ToolExecutionFrameProps {
  executions: ToolExecution[];
  onOpenInWorkbench?: (execution: ToolExecution) => void;
}

/**
 * 工具名称中文映射
 */
const TOOL_NAME_CN: Record<string, string> = {
  submit_drawing_manifest: '核对图纸清单',
  build_model_item: '图纸三维建模',
  summarize_model_collection: '汇总建模结果',
  engine3d_inspect_project: '检查图纸和项目',
  engine3d_review_cad: '核对 CAD 图纸',
  engine3d_review_cad_region: '核对 CAD 局部区域',
  engine3d_review_pdf_overview: '查看 PDF 全图',
  engine3d_review_region: '核对图纸局部区域',
  engine3d_search_cad: '查找图纸标注',
  engine3d_read_captured_evidence: '读取已核对的图纸依据',
  engine3d_begin_evidence_revision: '更新图纸依据',
  engine3d_get_modeling_guidance: '读取建模规范',
  engine3d_check_prerequisites: '检查建模条件',
  engine3d_begin_modeling_staging: '开始分步建模',
  engine3d_restart_modeling_staging: '重新开始分步建模',
  engine3d_read_modeling_staging: '读取建模进度',
  engine3d_validate_component: '校验组件',
  engine3d_append_modeling_batch: '添加建模组件',
  engine3d_revise_part: '修订部件',
  engine3d_execute_staged_quality_chain: '构建并核验分步模型',
  engine3d_execute_quality_chain: '构建并核验模型',
  read_file: '读取文件',
  write_file: '写入文件',
  list_files: '列出目录',
  delete_file: '删除文件',
  query_ontology: '查询本体',
  create_domain: '创建领域',
  create_concept: '创建概念',
  search_ontology: '搜索本体',
  get_current_time: '获取时间',
  get_system_info: '系统信息',
  calculate: '计算',
  get_help: '帮助',
  execute_command: '执行命令',
  send_system_message: '发送系统消息',
};

/**
 * ToolExecutionFrame - 工具执行帧组件
 * 在对话流中以友好的方式展示工具调用过程
 */
export default function ToolExecutionFrame({ executions, onOpenInWorkbench }: ToolExecutionFrameProps) {
  if (executions.length === 0) return null;

  return (
    <div className="space-y-1.5">
      {executions.map((tool) => {
        const isRunning = tool.status === 'running';
        const isCompleted = tool.status === 'completed';
        const isError = tool.status === 'error';
        const cnName = Object.hasOwn(TOOL_NAME_CN, tool.name) ? TOOL_NAME_CN[tool.name] : tool.name;
        const active = isRunning && (!tool.history || tool.history.active);

        return (
          <div
            key={tool.id}
            className={tool.history ? "relative rounded-lg border border-border bg-muted px-3 py-2 text-sm text-foreground"
              : "relative rounded-lg border border-white/30 bg-white/40 px-3 py-2 text-xs"}
          >
            <div className="flex flex-wrap items-center gap-2">
              {isRunning && <Loader2 aria-hidden="true" className={active ? "size-4 shrink-0 animate-spin motion-reduce:animate-none" : "size-4 shrink-0"} />}
              {isCompleted && <CheckCircle className="w-3.5 h-3.5 text-teal-500 shrink-0" />}
              {isError && <AlertCircle className="w-3.5 h-3.5 text-red-500 shrink-0" />}
              <span className={tool.history ? "min-w-0 break-all font-medium" : "text-gray-700 font-medium truncate"} title={tool.name}>{cnName}</span>
              {tool.history && <>
                <span className="text-sm">{tool.history.label}</span>
                <span className="ml-auto text-xs tabular-nums text-foreground">{new Date(tool.timestamp).toLocaleTimeString('zh-CN')}</span>
              </>}
              {isRunning && !tool.history && <span className="text-gray-400 ml-auto shrink-0">执行中...</span>}
              {tool.canOpenInWorkbench && onOpenInWorkbench && (
                <button type="button" className="ml-auto shrink-0 rounded-md border border-primary/20 px-2 py-1 text-primary hover:bg-primary/10" onClick={() => onOpenInWorkbench(tool)}>
                  在工作台重新打开
                </button>
              )}
            </div>
            {/* 进度条（运行时） */}
            {active && (
              <div className="absolute bottom-0 left-0 right-0 h-px bg-gradient-to-r from-primary/30 to-transparent rounded-full" />
            )}
          </div>
        );
      })}
    </div>
  );
}
