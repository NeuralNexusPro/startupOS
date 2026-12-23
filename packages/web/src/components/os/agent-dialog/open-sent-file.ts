import { openLocalFile } from '@originos/core/lib/integrations/electron/local-fs';

// FS_OPEN uses the system file association. Only launch known document and media formats.
const openableExtensions = new Set([
  'pdf', 'txt', 'md', 'markdown', 'log', 'csv', 'tsv', 'json', 'yaml', 'yml', 'rtf',
  'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'pages', 'numbers', 'key',
  'dwg', 'dxf', 'dwf', 'step', 'stp', 'igs', 'iges', 'stl', '3mf', 'obj', 'glb', 'gltf', 'skp', 'sldprt', 'sldasm', 'slddrw',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'tif', 'tiff', 'heic', 'avif',
  'mp3', 'wav', 'm4a', 'mp4', 'mov', 'webm', 'zip', '7z', 'rar', 'tar', 'gz',
]);

export async function openSentFile(workingDirectory: string | undefined, fileName: string): Promise<void> {
  const directory = workingDirectory?.replace(/\\/g, '/').replace(/\/+$/, '');
  const dot = fileName.lastIndexOf('.');
  if (
    !directory || directory.split('/').includes('..') ||
    /[\\/:*?"<>|\p{Cc}]/u.test(fileName) ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]) *\./i.test(fileName) ||
    dot < 1 || !openableExtensions.has(fileName.slice(dot + 1).toLowerCase())
  ) {
    throw new Error('无法打开此附件');
  }

  // Uploads accept a data/ prefix, whereas FS_OPEN already resolves relative paths from dataRoot.
  await openLocalFile(`${directory}/${fileName}`.replace(/^data\/+/, ''));
}
