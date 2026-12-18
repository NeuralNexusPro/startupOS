import { afterEach, describe, expect, it, vi } from 'vitest';

import { uploadWorkspaceFiles } from '../workspace';

function readBlob(blob: Blob): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.readAsArrayBuffer(blob);
  });
}

describe('browser workspace upload bridge', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('decodes base64 into original bytes without domain-specific context', async () => {
    const original = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
    const encoded = btoa(String.fromCharCode(...original));
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const form = init?.body as FormData;
      const file = form.get('files') as File;
      expect(Array.from(await readBlob(file))).toEqual(Array.from(original));
      expect(file.type).toBe('image/png');
      return new Response(JSON.stringify({ success: true, data: { files: [] }, timestamp: 'now' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await uploadWorkspaceFiles({
      basePath: 'ignored',
      files: [{ name: 'drawing.png', content: encoded, encoding: 'base64', mediaType: 'image/png' }],
    });

    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
