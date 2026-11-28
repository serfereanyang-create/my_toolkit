export type MemorySaveSignal = 'user_corrected' | 'user_preference' | 'user_skeptical' | 'env_surprise' | 'env_missing';

const CORRECTION_PATTERNS = [
  /不对|错误|错了|重做|重新|改成|删掉|去掉|别这样|不要这样|不是这个|再看|死试|重复尝试|换一种方法|换验证方式/i,
  /\b(?:wrong|incorrect|redo|rework|rewrite|instead|don't|do not|stop|remove|drop|cut|shorten)\b/i,
];
const PREFERENCE_PATTERNS = [
  /以后|从现在开始|默认|我需要|我希望|我不需要|一直|每次都|不要再|记住/i,
  /\b(?:from now on|going forward|always|never|i prefer|i want|i need|remember)\b/i,
];
const SKEPTICAL_PATTERNS = [
  /为什么|怎么还|确定吗|会不会|估计|前后矛盾|不应该|难道/i,
  /\b(?:are you sure|why|shouldn't|won't|doesn't|will this|could this)\b/i,
];

export function detectMemorySaveSignals(userText: string, toolError?: string): MemorySaveSignal[] {
  const signals: MemorySaveSignal[] = [];
  if (CORRECTION_PATTERNS.some((pattern) => pattern.test(userText))) signals.push('user_corrected');
  if (PREFERENCE_PATTERNS.some((pattern) => pattern.test(userText))) signals.push('user_preference');
  if (SKEPTICAL_PATTERNS.some((pattern) => pattern.test(userText))) signals.push('user_skeptical');
  if (toolError && /not found|no such|unavailable|unknown option|不存在|找不到|不可用/i.test(toolError)) signals.push('env_missing');
  return [...new Set(signals)];
}

export function memorySaveReminder(signals: MemorySaveSignal[], tool = 'memory_write'): string | undefined {
  if (signals.length === 0) return undefined;
  const reason = signals.includes('user_corrected')
    ? '本条消息纠正了之前的行为。'
    : signals.includes('user_preference')
      ? '本条消息表达了可能跨会话有效的偏好。'
      : signals.includes('user_skeptical')
        ? '本条消息指出了风险或前后矛盾。'
        : '工具结果推翻了一个既有假设。';
  return `${reason}如果形成了可复用、跨任务有效的规则，先判断现有记忆是否可更新，再在本回合结束前使用 ${tool} 保存；一次性状态、当前任务进度和代码中已经明确的事实不要写入记忆。`;
}
