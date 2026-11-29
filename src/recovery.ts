import { errorMessage, redact, UserError } from './util.js';

export type RecoveryAction = 'retry' | 'repair' | 'human' | 'cancelled';
export type RecoveryState =
  | 'running'
  | 'investigating'
  | 'repairing'
  | 'awaiting_approval'
  | 'waiting_input'
  | 'waiting_retry'
  | 'exhausted'
  | 'cancelled'
  | 'completed';

// Operations report evidence and the authority needed to proceed. They do not decide
// whether their caller is a CLI or worker, or silently opt out of recovery.
export class RecoveryFailure extends UserError {
  constructor(
    message: string,
    public action: RecoveryAction,
    public retryAt?: number,
  ) {
    super(redact(message));
  }
}

export function recoveryAction(error: unknown, signal?: AbortSignal): RecoveryAction {
  if (signal?.aborted || (error as Error)?.name === 'AbortError') return 'cancelled';
  if (error instanceof RecoveryFailure) return error.action;
  // GitHub errors retain rate-limit timing; filesystem/network outages share the policy.
  if (
    (error as { retryable?: boolean })?.retryable === true ||
    (error instanceof TypeError && /fetch|network/i.test(error.message)) ||
    ['EIO', 'EAGAIN', 'EBUSY', 'EMFILE', 'ENFILE', 'ENOENT', 'ECONNRESET', 'ETIMEDOUT'].includes(
      (error as NodeJS.ErrnoException)?.code ?? '',
    )
  )
    return 'retry';
  return 'human'; // Integrity, authorization, and changed-input guards are never bypassed.
}

export function recoveryDecision(action: RecoveryAction, used: number, limit: number) {
  if (action === 'human' || action === 'cancelled') return action;
  return used < limit ? action : 'exhausted';
}

export const failureEvidence = (error: unknown) => redact(errorMessage(error)).slice(-8192);

export async function withRecoverySignal<T>(
  work: (signal: AbortSignal) => Promise<T>,
  parent?: AbortSignal,
) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);
  try {
    return await work(parent ? AbortSignal.any([parent, controller.signal]) : controller.signal);
  } finally {
    process.removeListener('SIGINT', abort);
    process.removeListener('SIGTERM', abort);
  }
}
