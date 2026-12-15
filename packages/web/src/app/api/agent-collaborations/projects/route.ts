import { NextResponse } from 'next/server';

/** Older desktop clients used this endpoint when opening the board. */
export async function POST(): Promise<NextResponse> {
  return NextResponse.json({ error: '协作运行已独立展示，请从任务看板查看。' }, { status: 410 });
}
