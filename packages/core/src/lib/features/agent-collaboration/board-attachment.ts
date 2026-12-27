import path from 'node:path';

import { z } from 'zod';

import { isPathCollection } from './delivery-path';
import { imageMime } from '../../integrations/pi-agent/chat-images';

import type { CollaborationPlanStep } from './execution-plan';
import type { BoardAttachment, CollaborationDelivery } from './types';

export const maxBoardFileBytes = 32 * 1024 * 1024;
const batchFormats = new Set(['.dwg', '.dxf', '.pdf', '.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.jsonl']);
const images = new Map([['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'], ['.webp', 'image/webp']]);
const office = new Set(['.docx', '.xlsx', '.pptx']);

function safeName(name: string): boolean {
  const ext = path.extname(name).toLowerCase();
  return (batchFormats.has(ext) || images.has(ext) || office.has(ext))
    && [name, name.normalize('NFKC')].every(value => value.trim() === value && !value.startsWith('.')
      && Buffer.byteLength(value) <= 255 && !/[\\/:*?"<>|\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value));
}

const receiptSchema = z.object({
  id: z.string().uuid().regex(/^[a-f0-9-]+$/), name: z.string().max(255).refine(safeName),
  size: z.number().int().positive().max(maxBoardFileBytes), sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

export const boardAttachmentsSchema = z.array(receiptSchema).min(1).max(100)
  .refine(rows => new Set(rows.map(row => row.id)).size === rows.length, '附件引用不得重复');

export function boardAttachmentFileName(receipt: BoardAttachment): string {
  const parsed = receiptSchema.safeParse(receipt);
  if (!parsed.success) throw new TypeError('附件引用无效');
  return parsed.data.id + path.extname(parsed.data.name).toLowerCase();
}

/** Upload and binding must agree. A mixed graph still has to satisfy every legacy manifest. */
export function boardInputMode(steps: readonly (CollaborationDelivery | CollaborationPlanStep)[]): 'ordinary' | 'paths' | 'manifest' {
  const sources = new Set(steps.filter(step => step.execution?.mode !== 'forEach' && isPathCollection(step.artifactPath))
    .map(step => 'deliveryId' in step ? step.deliveryId : step.id));
  const batches = steps.filter(step => step.execution?.mode === 'forEach');
  if (!batches.length) { return 'ordinary'; }
  return batches.every(step => step.dependsOn.length === 1 && sources.has(step.dependsOn[0]!)) ? 'paths' : 'manifest';
}

/** Only the source forms recognized by the desktop count. Instructions remain opaque text. */
export function hasBoardFileSource(message: string): boolean {
  return message.split(/\r?\n/).some(text => {
    const line = text.trim();
    const batch = line.replace(/^(?:图纸)?批次(?:号|引用)?\s*[:：]?\s*/, '');
    const location = line.replace(/^(?:图纸目录|输入目录|目录|文件夹)\s*[:：]?\s*/, '').replace(/^["“](.*)["”]$/, '$1');
    return batch.startsWith('bm-') || path.posix.isAbsolute(location) || path.win32.isAbsolute(location);
  });
}

export function validateBoardFile(name: string, bytes: Buffer, batch: boolean): void {
  if (!safeName(name)) throw new TypeError('附件名称或格式无效');
  const ext = path.extname(name).toLowerCase();
  if (batch) {
    const normalized = name.normalize('NFKC');
    if (!batchFormats.has(ext)
      || /(?:password|passwd|credential|secret|token|api[-_ ]?key|private[-_ ]?key|id_(?:rsa|ed25519|ecdsa)|密码|口令|私钥|密钥|凭据|令牌)/i.test(normalized)
      || /(?:^|[._ -])(?:env|auth|cookies?|keychain|config|settings|pem|key|p12|pfx|kubeconfig|ssh)(?:[._ -]|$)/i.test(normalized)
      || /\.(?:sh|bash|zsh|command|bat|cmd|ps1|exe|dll|com|js|mjs|cjs|vbs|py|app|lnk|url)(?:\.|$)/i.test(normalized)) {
      throw new TypeError('批量协作不支持该文件');
    }
  }
  if (!validContent(ext, bytes, batch)) throw new TypeError('附件内容与格式不匹配或包含不支持的内容');
}

function validContent(ext: string, bytes: Buffer, batch: boolean): boolean {
  const head = bytes.toString('latin1', 0, 1024);
  if (ext === '.pdf') return head.startsWith('%PDF-');
  if (ext === '.dwg') return /^AC10\d{2}/.test(head);
  if (ext === '.dxf') return head.startsWith('AutoCAD Binary DXF') || /(?:^|\r?\n)\s*SECTION\s*\r?\n/.test(head);
  if (images.has(ext)) return imageMime(bytes) === images.get(ext);
  if (office.has(ext)) return head.startsWith('PK\x03\x04');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (/[\x00-\x08\x0b\x0e-\x1f]/.test(text)) return false;
  return !batch || !text.startsWith('#!')
    && !/-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:password|passwd|api[_-]?key|access[_-]?key|token|secret|authorization|密码|密钥|令牌)["']?\s*[:=]/i.test(text);
}
