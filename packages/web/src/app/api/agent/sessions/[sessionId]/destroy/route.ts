import type { NextRequest } from 'next/server';

import { destroyLegacy } from '../../legacy-destroy';

type Params = { sessionId: string };

export async function POST(_request: NextRequest, { params }: { params: Params | Promise<Params> }): Promise<Response> {
  const { sessionId } = 'sessionId' in params ? params : await params;
  return destroyLegacy(sessionId, undefined, true);
}
