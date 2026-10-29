import type { GuardConfirmation } from '../types';

type GuardReply = { ok: boolean; resolved?: boolean; reason?: string };

export async function submitGuardResponse(
  request: GuardConfirmation,
  label: string,
  handlers: {
    respond: (requestId: string, label: string, sessionId: string) => Promise<GuardReply>;
    decide: (requestId: string) => void;
  },
): Promise<void> {
  const result = await handlers.respond(request.requestId, label, request.sessionId);
  if (result?.ok !== true || result.resolved !== true) {
    throw new Error(result?.reason || '确认没有被智能体接收，请重试或停止当前任务');
  }
  handlers.decide(request.requestId);
}
