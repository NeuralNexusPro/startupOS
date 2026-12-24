import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import path from 'node:path';

import type { NextRequest, NextResponse } from 'next/server';

import { getUserAgent } from '@originos/core/lib/features/user-registry';
import {
  ASSISTANT_WINDOW_ENDPOINT, type AssistantWindowDetachV1, type AssistantWindowRequestV1, type AssistantWindowScopeV1,
} from '@originos/core/lib/integrations/electron';
import { getAgentsDataDir } from '@originos/core/lib/paths';

// The strict DELETE payload has no command discriminator.
export type WindowInput = AssistantWindowRequestV1 | (AssistantWindowDetachV1 & { op?: never });

// Share signing material across route bundles for the lifetime of Core's process-local registry.
// Retain only the digest for issue retries (no token in that request) and revoke it on close.
const key = Symbol.for('originos.assistantWindowVisitors.v2');
const state = globalThis as typeof globalThis & { [key]?: { secret: Buffer; tokenHashes: Map<string, string> } };
const { secret, tokenHashes } = state[key] ??= { secret: randomBytes(32), tokenHashes: new Map<string, string>() };
const prefix = 'originos-assistant-';

export function sameOrigin(request: NextRequest): boolean {
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'none') { return false; }
  const origin = request.headers.get('origin');
  const host = request.headers.get('host') ?? request.nextUrl.host;
  if (!origin) { return request.method !== 'DELETE' || site === 'same-origin'; }
  return origin === `${request.nextUrl.protocol}//${host}`;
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

export async function authorizedScope(input: WindowInput): Promise<AssistantWindowScopeV1 | null> {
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

function signature(scope: AssistantWindowScopeV1, windowId: string, visitorId: string, issue: string, tokenHash: string): string {
  return createHmac('sha256', secret).update(JSON.stringify([scope, windowId, visitorId, issue, tokenHash])).digest('base64url');
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
}

function matches(expected: string, actual: string): boolean {
  const left = Buffer.from(expected);
  const right = Buffer.from(actual);
  return left.length === right.length && timingSafeEqual(left, right);
}

function verifiedVisitor(value: string, scope: AssistantWindowScopeV1, windowId: string, tokenHash: string,
  expectedIssue?: string): string | null {
  const parts = value.split('.');
  if (parts.length !== 3) { return null; }
  const [visitorId, issue, proof] = parts;
  if (!visitorId || !issue || !proof || (expectedIssue && issue !== expectedIssue)) { return null; }
  return matches(signature(scope, windowId, visitorId, issue, tokenHash), proof) ? visitorId : null;
}

// Each issue gets its own cookie name. Concurrent first opens have no common cookie
// yet and must not overwrite one another. A repeated issue still reaches Core with
// the same visitor and request ID.
export function visitorFor(request: NextRequest, input: WindowInput, scope: AssistantWindowScopeV1): string | null {
  const issuing = input.op === 'issue';
  const expected = issuing ? digest(input.requestId) : undefined;
  for (const { name, value } of request.cookies.getAll()) {
    if (!name.startsWith(prefix)) { continue; }
    const id = name.slice(prefix.length);
    if (!issuing && id !== input.window.windowId) { continue; }
    // Core's destroy() trusts the host. Only issue retries may omit the original token.
    const tokenHash = tokenHashes.get(id);
    if (!tokenHash || (!issuing && !matches(tokenHash, digest(input.window.windowToken)))) { continue; }
    const visitorId = verifiedVisitor(value, scope, id, tokenHash, expected);
    if (visitorId) { return visitorId; }
  }
  return issuing ? randomUUID() : null;
}

export function setVisitor(request: NextRequest, response: NextResponse, windowId: string,
  grant?: { scope: AssistantWindowScopeV1; visitorId: string; requestId: string; windowToken: string }): void {
  let value = '';
  if (grant) {
    const { scope, visitorId, requestId, windowToken } = grant;
    const issue = digest(requestId);
    const tokenHash = digest(windowToken);
    value = [visitorId, issue, signature(scope, windowId, visitorId, issue, tokenHash)].join('.');
    tokenHashes.set(windowId, tokenHash);
  } else {
    tokenHashes.delete(windowId);
  }
  response.cookies.set(prefix + windowId, value, {
    path: ASSISTANT_WINDOW_ENDPOINT, httpOnly: true, sameSite: 'strict',
    secure: request.nextUrl.protocol === 'https:', ...(!grant && { maxAge: 0 }),
  });
  // NextResponse.cookies also produces a middleware-only header, which must
  // never expose this HttpOnly credential as a readable response header.
  response.headers.delete('x-middleware-set-cookie');
}
