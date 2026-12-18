/**
 * Ask User Question Tool
 * 让 Agent 主动向用户提出问题（单选/多选）
 */

import type { Static } from "@sinclair/typebox";
import { Type } from "@sinclair/typebox";
import type { AgentToolResult } from "@originos/pi-agent-adapter";
import type { AgentToolUpdateCallback } from "@originos/pi-agent-adapter";
import type { ToolRegistration } from "../types";

const AskUserQuestionParamsSchema = Type.Object({
  question: Type.String({
    description: "要问用户的问题内容",
  }),
  options: Type.Array(
    Type.Object({
      label: Type.String({ description: "选项显示文字" }),
      description: Type.String({ description: "选项说明" }),
    }),
    { description: "可选项列表" }
  ),
  multiSelect: Type.Boolean({
    description: "是否允许多选",
    default: false,
  }),
});

const AskUserQuestionTool: ToolRegistration = {
  name: "ask_user_question",
  label: "向用户提问",
  description:
    "向用户提出一个问题并在对话窗口显示交互卡片。用户选择后会在下一轮以‘已回答上一个问题’消息回传；收到该消息后继续执行，不要重复提问。支持单选和多选。",
  parameters: AskUserQuestionParamsSchema,
  category: "system",
  enabled: true,
  async execute(
    toolCallId: string,
    params: Static<typeof AskUserQuestionParamsSchema>,
    signal?: AbortSignal,
    onUpdate?: AgentToolUpdateCallback<unknown>
  ): Promise<AgentToolResult<unknown>> {
    if (signal?.aborted) {
      return {
        content: [{ type: "text" as const, text: "操作已取消" }],
        details: undefined,
      };
    }

    // Send the question as a tool update so the client can render an interactive card
    if (onUpdate) {
      onUpdate({
        content: [],
        details: {
          type: "progress",
          toolCallId,
          toolName: "ask_user_question",
          status: "in_progress",
          message: params.question,
          data: {
            question: params.question,
            options: params.options,
            multiSelect: params.multiSelect,
            questionId: toolCallId,
          },
          timestamp: Date.now(),
        },
      });
    }

    // The tool result closes the current model turn. The frontend renders the
    // interactive card and sends the user's selection as the next user turn.
    const yaml = `\`\`\`yaml
question: ${JSON.stringify(params.question)}
options:
${params.options.map(o => `  - label: ${JSON.stringify(o.label)}\n    description: ${JSON.stringify(o.description)}`).join('\n')}
multiSelect: ${params.multiSelect}
\`\`\``;

    return {
      terminate: true,
      content: [
        {
          type: "text" as const,
          text: yaml,
        },
      ],
      // Keep the interactive payload structured. The YAML text above remains
      // for older persisted sessions, while current Agent/RoleAgent/Skill
      // windows can render the same payload without reparsing user text.
      details: {
        type: "ask_user_question",
        question: params.question,
        options: params.options,
        multiSelect: params.multiSelect,
        questionId: toolCallId,
      },
    };
  },
};

export const askUserQuestionTools: ToolRegistration[] = [AskUserQuestionTool];
