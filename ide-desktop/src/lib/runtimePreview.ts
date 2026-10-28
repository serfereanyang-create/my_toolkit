import type { ProjectDescriptor } from '../types';

export function runtimeRetryMode(descriptor: Pick<ProjectDescriptor, 'recommendedScript'>): 'static' | 'dev' {
  return descriptor.recommendedScript ? 'dev' : 'static';
}

export function runtimeFailureMessage(cause: unknown): string {
  if (cause instanceof Error && cause.message.trim()) return cause.message;
  if (typeof cause === 'string' && cause.trim()) return cause;
  return '预览启动失败';
}
