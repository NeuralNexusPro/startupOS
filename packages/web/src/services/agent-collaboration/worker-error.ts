/** Execution failures can echo the reserved session ID or the ledger's confirmation operation. */
export function publicWorkerError(message: string): string {
  return message.replace(/(?:confirm-)?acb-[a-f0-9]{32}/gi, '[已隐藏]');
}
