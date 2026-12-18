export interface UploadHintFile {
  name: string;
  path?: string;
  inputArtifactId?: string;
}

export function extractAgentWelcomeMessage(agentMarkdown: string): string {
  const normalized = agentMarkdown.replace(/\r\n/g, '\n');
  const welcomeSection = /^##\s+欢迎语\s*$\n([\s\S]*?)(?=^##\s+|(?![\s\S]))/m.exec(normalized)?.[1]?.trim();
  if (welcomeSection) return welcomeSection;

  const body = normalized.replace(/^---\n[\s\S]*?\n---\n?/, '').trim();
  return body.split(/\n\s*\n/)
    .map(paragraph => paragraph.trim())
    .find(paragraph => paragraph.length > 0 && !paragraph.startsWith('#')) ?? '';
}

export function buildUploadHint(files: readonly UploadHintFile[]): string {
  return files.map((file) => file.inputArtifactId
    ? `文件名: ${file.name}, 输入制品 ID: ${file.inputArtifactId}`
    : file.path
      ? `文件名: ${file.name}, 路径: ${file.path}`
      : file.name).join('\n');
}
