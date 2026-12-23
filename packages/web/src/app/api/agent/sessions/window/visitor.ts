import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import path from 'node:path';

import type { NextRequest, NextResponse } from 'next/server';

import { getUserAgent } from '@originos/core/lib/features/user-registry';
import { ASSISTANT_WINDOW_ENDPOINT, type AssistantWindowRequestV1, type AssistantWindowScopeV1 } from '@originos/core/lib/integrations/electron';
import { getAgentsDataDir } from '@originos/core/lib/paths';

// Keep the signing key for exactly the lifetime of Core's process-local window registry.
const key = Symbol.for('originos.assistantWindowVisitorKey.v1');
const state = globalThis as typeof globalThis & { [key]?: Buffer };
const secret = state[key] ??= randomBytes(32);
const prefix = 'originos-assistant-';

export function sameOrigin(request: NextRequest): boolean {
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'none') { return false; }
  const origin = request.headers.get('origin');
  const host = request.headers.get('host') ?? request.nextUrl.host;
  return !origin || origin === `${request.nextUrl.protocol}//${host}`;
}

// The registry preserves legacy "agent" values and defaults missing agentType to "unknown".
// Never turn client-supplied paths into a launch directory, or follow a linked entry.
async function registeredDirectory(entryId: string): Promise<string | null> {
  const root = getAgentsDataDir();
  const directory = path.join(root, entryId);
  if (path.dirname(directory) !== root || path.basename(directory) !== entryId) { return null; }
  const [base, entry, definition] = await Promise.all([root, directory, path.join(directory, 'Agent.md')]
    .map(file => lstat(file).catch(() => null)));
  if (!base?.isDirectory() || !entry?.isDirectory() || !definition?.isFile()) { return null; }
  const agent = getUserAgent(entryId);
  if (!agent || agent.dirPath !== directory || !['agent', 'assistant', 'unknown'].includes(agent.agentType)) { return null; }
  return directory;
}

export async function authorizedScope(input: AssistantWindowRequestV1): Promise<AssistantWindowScopeV1 | null> {
  const { entryId, projectId } = input.op === 'issue' ? input.scope : input.window;
  if (entryId !== projectId) { return null; }
  if (input.op === 'issue' || input.op === 'create' || input.op === 'restore') {
    const directory = await registeredDirectory(entryId);
    if (!directory) { return null; }
    if (input.op === 'create' && [input.agentBaseDir, input.outputDir].some(dir => dir && dir !== directory)) { return null; }
  }
  // Other operations use the signed scope, so removing an agent cannot prevent stop/close.
  return { entryType: 'agent', entryId, projectId };
}

function signature(scope: AssistantWindowScopeV1, windowId: string, visitorId: string, issue: string): string {
  return createHmac('sha256', secret).update(JSON.stringify([scope, windowId, visitorId, issue])).digest('base64url');
}

function issueHash(requestId: string): string {
  return createHash('sha256').update(requestId).digest('base64url');
}

// Each issue gets its own cookie name. Concurrent first opens have no common cookie
// yet and must not overwrite one another. A repeated issue still reaches Core with
// the same visitor and request ID.
export function visitorFor(request: NextRequest, input: AssistantWindowRequestV1, scope: AssistantWindowScopeV1): string | null {
  const expected = input.op === 'issue' ? issueHash(input.requestId) : undefined;
  for (const { name, value } of request.cookies.getAll()) {
    if (!name.startsWith(prefix)) { continue; }
    const id = name.slice(prefix.length);
    if (input.op !== 'issue' && id !== input.window.windowId) { continue; }
    const parts = value.split('.');
    if (parts.length !== 3) { continue; }
    const [visitorId, issue, proof] = parts;
    if (!visitorId || !issue || !proof || (expected && issue !== expected)) { continue; }
    const valid = Buffer.from(signature(scope, id, visitorId, issue));
    const provided = Buffer.from(proof);
    if (provided.length === valid.length && timingSafeEqual(provided, valid)) { return visitorId; }
  }
  return input.op === 'issue' ? randomUUID() : null;
}

export function setVisitor(request: NextRequest, response: NextResponse, windowId: string,
  scope: AssistantWindowScopeV1, visitorId: string, issueId?: string): void {
  const issue = issueId && issueHash(issueId);
  const value = issue ? [visitorId, issue, signature(scope, windowId, visitorId, issue)].join('.') : '';
  response.cookies.set(prefix + windowId, value, {
    path: ASSISTANT_WINDOW_ENDPOINT, httpOnly: true, sameSite: 'strict',
    secure: request.nextUrl.protocol === 'https:', ...(!issue && { maxAge: 0 }),
  });
  // NextResponse.cookies also produces a middleware-only header, which must
  // never expose this HttpOnly credential as a readable response header.
  response.headers.delete('x-middleware-set-cookie');
}
