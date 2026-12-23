export interface AgentDialogPresentation {
  workbench: 'auto' | 'always' | 'off';
  welcome: string;
}

function readWorkbench(lines: string[]): AgentDialogPresentation['workbench'] {
  const fields = lines.filter(line => /^workbench[ \t]*:/.test(line));
  if (fields.length !== 1) {
    return 'auto';
  }
  const value = /^workbench[ \t]*:[ \t]+(["']?)(\w+)\1(?:[ \t]+#.*)?[ \t]*$/.exec(fields[0] ?? '')?.[2];
  return value === 'always' || value === 'off' ? value : 'auto';
}

function findWelcomeHeading(lines: string[]): number {
  let fence = '';
  let inComment = false;
  return lines.findIndex(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && marker === line.trim()) {
        fence = '';
      }
    } else if (inComment || line.trimStart().startsWith('<!--')) {
      inComment = !line.includes('-->');
    } else if (marker) {
      fence = marker;
    } else {
      return /^ {0,3}##[ \t]+欢迎语(?:[ \t]+#+)?[ \t]*$/.test(line);
    }
    return false;
  });
}

function readWelcome(lines: string[]): string {
  const heading = findWelcomeHeading(lines);
  if (heading < 0) {
    return '';
  }
  const paragraph: string[] = [];
  for (const line of lines.slice(heading + 1)) {
    const text = line.trim();
    if (!text && !paragraph.length) {
      continue;
    }
    // A new Markdown block can interrupt a paragraph without a blank line.
    const block = /^(?:#|>|`{3}|~{3}|<!--|(?:[-+*]|\d+[.)])\s)/.test(text);
    const divider = /^(?:-{3,}|={3,}|\*{3,}|_{3,})$/.test(text);
    if (!text || block || divider || /^(?: {4}|\t)/.test(line)) {
      break;
    }
    paragraph.push(line);
  }
  return paragraph.join('\n').trim();
}

export function parseAgentDialogPresentation(markdown: string): AgentDialogPresentation {
  const lines = markdown.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines[0]?.trimEnd() !== '---') {
    return { workbench: 'auto', welcome: readWelcome(lines) };
  }
  const end = lines.findIndex((line, index) => index > 0 && line.trimEnd() === '---');
  if (end < 0) {
    return { workbench: 'auto', welcome: '' };
  }
  return { workbench: readWorkbench(lines.slice(1, end)), welcome: readWelcome(lines.slice(end + 1)) };
}
