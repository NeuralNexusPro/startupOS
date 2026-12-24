import { dialog, type BrowserWindow, type MessageBoxOptions } from 'electron';
import { assistantWindowService, type AssistantNativeHost } from '@originos/core/lib/features/agent/server';
import { assistantWindowFailure } from '@originos/core/lib/integrations/electron';

type Plan = ReturnType<typeof assistantWindowService.prepareNativeClose>;
type Receipts = Awaited<ReturnType<Plan['finish']>>;

async function ask(parent: BrowserWindow | undefined, message: string, detail: string, retry = false) {
  const options: MessageBoxOptions = {
    type: 'warning',
    message,
    detail,
    buttons: retry ? ['返回窗口', '重试'] : ['取消', '停止并关闭'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
  if (parent?.isDestroyed()) return false;
  const answer = parent ? await dialog.showMessageBox(parent, options) : await dialog.showMessageBox(options);
  return answer.response === 1;
}

function describe(plan: Plan, receipts?: Receipts): string[] {
  const lines: string[] = [];
  for (const [index, { windowId, preview }] of plan.previews.entries()) {
    const prefix = plan.previews.length > 1 ? `窗口 ${index + 1} · ` : '';
    const title = (value: string) => prefix + value.replace(/[\r\n\t]/g, ' ');
    const receipt = receipts?.find(item => item.windowId === windowId)?.result;
    if (receipt?.outcome === 'incomplete') {
      for (const item of receipt.results) {
        const name = preview.executions.find(turn => turn.sessionId === item.sessionId)?.title;
        const state = item.state === 'completed' ? '已完成' : item.state === 'stopped' ? '已停止'
          : item.code ? assistantWindowFailure(item.code).error.message : '停止状态待核实';
        lines.push(`${title(name ?? '会话 ' + item.sessionId.slice(-8))}（${state}）`);
      }
    } else {
      for (const turn of preview.executions) {
        lines.push(title(turn.title) + (receipts ? '（已保存）' : ''));
      }
    }
  }
  return lines;
}

/** One modal for the entire plan. Core arbitrates natural completion and retries only pending work. */
export async function confirmAssistantClose(parent?: BrowserWindow, host?: AssistantNativeHost): Promise<boolean> {
  for (;;) {
    let plan: Plan | undefined;
    try {
      plan = host ? assistantWindowService.prepareNativeClose(host) : assistantWindowService.prepareNativeClose();
      const titles = describe(plan);
      if (titles.length && !await ask(parent, `还有 ${titles.length} 个会话正在运行`,
        `关闭将停止以下会话，已生成的内容会保留。\n\n${titles.join('\n')}`)) {
        await plan.finish('cancel');
        return false;
      }
      const pending = new Set(plan.previews.map(item => item.windowId));
      let action: 'confirm' | 'retry' = 'confirm';
      for (;;) {
        const indicateProgress = titles.length && parent && !parent.isDestroyed();
        if (indicateProgress) parent.setProgressBar(2);
        let receipts: Receipts;
        try {
          receipts = await plan.finish(action);
        } finally {
          if (indicateProgress && !parent.isDestroyed()) parent.setProgressBar(-1);
        }
        for (const { windowId, result } of receipts) {
          if (result.outcome === 'closed') pending.delete(windowId);
        }
        if (receipts.some(item => item.result.outcome === 'reconfirm')) break;
        if (!pending.size && receipts.every(item => item.result.outcome === 'closed')) return true;
        if (!receipts.some(item => item.result.outcome === 'incomplete')) throw new Error('Missing close receipt');
        if (!await ask(parent, '部分会话尚未停止或保存，窗口已保留', describe(plan, receipts).join('\n'), true)) {
          await plan.finish('cancel');
          return false;
        }
        action = 'retry';
      }
    } catch (error) {
      // Never convert a failed lookup, dialog or missing receipt into an idle close.
      if (plan) await plan.finish('cancel').catch(() => undefined);
      if (error instanceof Error && 'code' in error && error.code === 'CLOSE_CHANGED') continue;
      if (!await ask(parent, '无法确认运行状态，窗口已保留', '请稍后重试。', true).catch(() => false)) return false;
    }
  }
}

/** Electron requires synchronous prevention. Normal quit and the installer share the same pending decision. */
export function createAssistantExitHandler(
  confirmExit: () => Promise<boolean>,
  prepareForExit: () => Promise<void>,
  quit: () => void,
) {
  let pending: Promise<boolean> | undefined;
  let approved = false;
  function requestExit(): Promise<boolean> {
    if (approved) return Promise.resolve(true);
    return pending ??= confirmExit().then(async confirmed => {
      if (!confirmed) return false;
      await prepareForExit();
      approved = true;
      return true;
    }).catch(() => {
      console.warn('[electron] Could not complete shutdown');
      return false;
    }).finally(() => { pending = undefined; });
  }
  function beforeQuit(event: { preventDefault(): void }) {
    if (approved) return;
    event.preventDefault();
    if (pending) return;
    void requestExit().then(ready => { if (ready) quit(); });
  }
  return { requestExit, beforeQuit };
}
