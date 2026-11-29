import type { WorkStage } from '../types';

export type WorkStageMeta = {
  label: string;
  shortLabel: string;
  description: string;
};

export const WORK_STAGE_ORDER: WorkStage[] = ['discover', 'research', 'route', 'execute', 'verify'];

export const WORK_STAGE_META: Record<WorkStage, WorkStageMeta> = {
  discover: { label: '发现', shortLabel: '发现', description: '定位文件、应用和可用能力' },
  research: { label: '调研', shortLabel: '调研', description: '搜索资料并读取参考内容' },
  route: { label: '路由', shortLabel: '路由', description: '选择当前任务的执行路径' },
  execute: { label: '执行', shortLabel: '执行', description: '调用工具并落实操作' },
  verify: { label: '验证', shortLabel: '验证', description: '运行检查并确认结果' },
};

const STAGES = new Set<WorkStage>(WORK_STAGE_ORDER);

export function normalizeWorkStage(value: unknown): WorkStage | undefined {
  return typeof value === 'string' && STAGES.has(value as WorkStage) ? value as WorkStage : undefined;
}

/**
 * Renderer-side fallback for older CLI events that do not carry an explicit
 * stage. The name patterns intentionally describe intent, not implementation,
 * so native, Claude and ZCode tool names render the same workflow.
 */
export function inferWorkStage(tool: string, input?: unknown, explicit?: unknown): WorkStage {
  const given = normalizeWorkStage(explicit);
  if (given) return given;
  const name = tool.toLowerCase();
  const inputRecord = input && typeof input === 'object' ? input as Record<string, unknown> : undefined;
  const action = typeof inputRecord?.action === 'string' ? inputRecord.action.toLowerCase() : '';
  const command = typeof inputRecord?.command === 'string' ? inputRecord.command.toLowerCase() : '';

  if (/(discover|application_discovery|resolve_app|locate_app|inspect_workspace|project_index|file_info)/.test(name)) return 'discover';
  if (/(web_search|search_web|fetch_url|background_browser|browser_search|research|http|download|url)/.test(name)) return 'research';
  if (/(route|routing|dispatch|select_backend|resolve_route|plan_route)/.test(name)) return 'route';
  if (/(verify|validate|typecheck|lint|test|build|audit|check|review|diff)/.test(name)
    || /(\btest\b|typecheck|lint|build|audit|validate|verify)/.test(command)) return 'verify';
  if (action === 'verify' || action === 'validate' || action === 'check') return 'verify';
  if (/(read|list|glob|find|grep|tree|search)/.test(name)) return 'discover';
  return 'execute';
}
