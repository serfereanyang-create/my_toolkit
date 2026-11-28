const DAY_MS = 86_400_000;

export type MemoryFreshness = {
  ageDays: number;
  notice: string;
};

export function memoryFreshness(updatedAt: string, now = Date.now()): MemoryFreshness {
  const timestamp = Date.parse(updatedAt);
  if (!Number.isFinite(timestamp)) return { ageDays: 0, notice: '' };
  const ageDays = Math.max(0, Math.floor((now - timestamp) / DAY_MS));
  if (ageDays <= 1) return { ageDays, notice: '' };
  return {
    ageDays,
    notice: `这条记忆已有 ${ageDays} 天。它是过去的观察，不是当前事实；涉及代码、行为或文件位置的结论，使用前先对照现状验证。`,
  };
}
