import { parseAgentDialogPresentation } from './agent-dialog-presentation';

export interface UploadHintFile {
  name: string;
  path?: string;
  inputArtifactId?: string;
}

export function extractAgentWelcomeMessage(agentMarkdown: string): string {
  return parseAgentDialogPresentation(agentMarkdown).welcome;
}

export function buildUploadHint(files: readonly UploadHintFile[]): string {
  return files.map((file) => file.inputArtifactId
    ? `文件名: ${file.name}, 输入制品 ID: ${file.inputArtifactId}`
    : file.path
      ? `文件名: ${file.name}, 路径: ${file.path}`
      : file.name).join('\n');
}
