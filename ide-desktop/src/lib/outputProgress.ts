import type { AppState, ChatItem, ToolChatItem } from '../types';
import { activeTurnProgress } from './state';
import { elapsedTurnMs } from './workProgress';

export function formatCompactDuration(ms: number) {
  const seconds = Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : 0;
  if (seconds < 60) return `${seconds}秒`;
  const pad = (value: number) => String(value).padStart(2, '0');
  if (seconds < 3600) return `${Math.floor(seconds / 60)}分${pad(seconds % 60)}秒`;
  return `${Math.floor(seconds / 3600)}时${pad(Math.floor(seconds % 3600 / 60))}分${pad(seconds % 60)}秒`;
}

function describeStep(step: ToolChatItem) {
  const input = step.input && typeof step.input === 'object' ? step.input as Record<string, unknown> : {};
  const command = input.command ?? input.cmd;
  const path = input.path ?? input.relativePath ?? input.directory;
  const query = input.query ?? input.pattern;
  const detail = command ?? path ?? query ?? input.url;
  return `${step.tool}${detail ? ` · ${String(detail)}` : ''}`.replace(/\s+/g, ' ').slice(0, 300);
}

export function taskOutputStatus(state: AppState) {
  const progress = activeTurnProgress(state);
  if (!progress) return null;
  const turn = [...state.chat].reverse().find((item): item is Extract<ChatItem, { kind: 'turn' }> => item.kind === 'turn' && item.endedAt === undefined);
  if (!turn) return null;
  const guard = state.guardRequests.find(request => request.sessionId === state.activeSessionId);
  const approval = state.chat.find(item => item.kind === 'approval' && !item.decided);
  const paused = !!guard || !!approval || turn.pausedAt !== undefined;
  const running = turn.steps.filter(step => step.status === 'running' && !['think', 'reasoning'].includes(step.tool));
  const live = state.chat.at(-1);
  const streamingChars = live?.kind === 'assistant' && live.id === 'assistant-live' ? live.text.length : 0;
  const title = paused ? guard ? '等待回复' : '等待确认'
    : running.length ? state.workPhase === 'exploring' ? '正在查阅' : '正在执行'
    : streamingChars ? '正在生成' : state.workPhase === 'thinking' ? '思考中' : '正在工作';
  const details = guard ? [guard.question || guard.title]
    : approval?.kind === 'approval' ? [approval.message || approval.tool]
    : running.length ? running.slice(-3).map(describeStep)
    : streamingChars ? ['正在整理回复']
    : [state.workPhase === 'thinking' ? '分析当前任务' : '等待下一步结果'];
  return { ...progress, title, details, paused, streamingChars, turnId: turn.id };
}

export function finalReplySeparators(chat: ChatItem[]) {
  const separators = new Map<string, string>();
  for (let i = 0; i < chat.length; i++) {
    const turn = chat[i];
    if (turn.kind !== 'turn' || turn.endedAt === undefined) continue;
    let answer: Extract<ChatItem, { kind: 'assistant' }> | undefined;
    for (let j = i + 1; j < chat.length && !['user', 'turn'].includes(chat[j].kind); j++) if (chat[j].kind === 'assistant') answer = chat[j] as typeof answer;
    if (!answer) continue;
    const elapsed = elapsedTurnMs(turn, turn.endedAt);
    separators.set(answer.id, !turn.elapsedUnknown && elapsed > 60000 ? `已工作 ${formatCompactDuration(elapsed)}` : '');
  }
  return separators;
}
