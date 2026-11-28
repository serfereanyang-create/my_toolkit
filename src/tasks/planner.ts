import { randomUUID } from 'node:crypto';
import { inspectTaskGraph } from './graph.js';
import { analyzeTaskComplexity } from './complexity.js';
import type { TaskBoard, TaskItem } from './types.js';

/** Keep the task-board decision on the shared prompt-level complexity result. */
export function shouldUseTaskBoard(prompt: string): boolean {
  const analysis = analyzeTaskComplexity(prompt);
  if (analysis.complexity === 'large') return true;
  if (!analysis.hasWriteIntent) return false;

  // Keep the research/confirm gate for ordinary edits. The narrow exception is
  // a concrete mechanical chain whose dependency is explicit: create/write a
  // new target, then read it back. A task board adds no useful decision point to
  // that two-tool transaction and used to create unrelated follow-up nodes.
  return !isExplicitWriteReadback(prompt);
}

function isExplicitWriteReadback(prompt: string): boolean {
  const text = prompt.toLowerCase();
  const write = /创建|新建|写入|生成|create|write|generate/.test(text);
  const readback = /回读|读取确认|写入后读取|写入后回读|read\s*back|readback/.test(text);
  const hasLargeMarker = /分步|多步骤|任务板|完整流程|跨模块|跨文件|一并测试|并补测试|验收|multi[- ]step|task board|complete workflow|cross[- ]module|cross[- ]file|with tests|then verify/i.test(text);
  return write && readback && !hasLargeMarker;
}

/**
 * A narrow runtime hint for a newly-created target. This is stricter than the
 * task-board exception because forcing write_file on an existing target could
 * overwrite content before the agent has inspected it.
 */
export function isExplicitCreateReadback(prompt: string): boolean {
  const text = prompt.toLowerCase();
  const create = /创建|新建|新文件|create\s+(?:a|an|the\s+)?new|new\s+file/.test(text);
  const write = /写入|生成|write|generate/.test(text);
  const readback = /回读|读取确认|写入后读取|写入后回读|read\s*back|readback/.test(text);
  return create && write && readback;
}

/**
 * Instruction appended to the newest user message of a planning turn.
 *
 * It lives here rather than in the system prompt because the system prompt is
 * the cached prefix: a per-turn instruction in it would invalidate the cache
 * from byte zero on every planning turn. The newest message sits after the
 * sliding cache breakpoint, so it costs nothing.
 */
export const PLANNING_TURN_INSTRUCTION = [
  '<planning-turn>',
  '这是一个多步骤任务，先写计划、不要动手改代码。',
  '',
  '1. 先调查，但要有度：读关键文件和资料，信息已经足够落到真实路径时就停。',
  '   不要为了"看全"反复读同一批文件；重复且没有新结果时换方法，或直接提交计划。',
  '2. 调用 propose_plan 提交计划：planMarkdown 写计划正文，tasks 写可执行步骤。',
  '3. 提交后本轮结束，等用户批准。不要开始执行。',
  '',
  '计划正文要写清：目标、关键改动点与涉及文件、风险与取舍、验证方式。',
  '信息不足的地方在计划里标为待确认；不要为了消除所有不确定性无限读取。',
  '</planning-turn>',
].join('\n');

export function planBoardFromGoal(goal: string, now = new Date()): TaskBoard {
  const createdAt = now.toISOString();
  const id = `board_${createdAt.replace(/[-:.TZ]/g, '').slice(0, 14)}_${randomUUID().slice(0, 8)}`;
  const titles = defaultTaskTitles(goal);
  const tasks: TaskItem[] = titles.map((title, index) => ({
    id: `task_${index + 1}`,
    title,
    detail: index === 0 ? `Goal: ${goal}` : undefined,
    status: 'pending',
    dependsOn: index === 0 ? [] : [`task_${index}`],
    acceptance: defaultAcceptance(title),
  }));

  return {
    id,
    title: summarizeTitle(goal),
    goal,
    status: 'draft',
    createdAt,
    updatedAt: createdAt,
    tasks,
  };
}

/** One task as the model proposed it in `propose_plan`. */
export type ProposedTask = {
  id?: string;
  title: string;
  detail?: string;
  acceptance?: string;
  dependsOn?: string[];
};

export type ProposedPlan = {
  title?: string;
  planMarkdown: string;
  tasks: ProposedTask[];
};

/**
 * Build a draft board from a plan the model actually wrote.
 *
 * Unlike `planBoardFromGoal` this carries the model's prose (`planMarkdown`) and
 * its own task decomposition, so the desktop can show a real plan document. The
 * board still starts as `draft` — nothing executes until the user approves it.
 */
export function planBoardFromModel(goal: string, proposal: ProposedPlan, now = new Date()): TaskBoard {
  const createdAt = now.toISOString();
  const id = `board_${createdAt.replace(/[-:.TZ]/g, '').slice(0, 14)}_${randomUUID().slice(0, 8)}`;
  const tasks = normalizeProposedTasks(proposal.tasks, goal);
  const graph = inspectTaskGraph(tasks);
  if (graph.issues.length) throw new Error(`计划依赖无效：${graph.issues.join('；')}`);

  return {
    id,
    title: summarizeTitle(proposal.title?.trim() || goal),
    goal,
    status: 'draft',
    createdAt,
    updatedAt: createdAt,
    planMarkdown: proposal.planMarkdown.trim(),
    tasks,
  };
}

/**
 * Resolve omitted ids without changing explicit dependency relationships.
 * The graph check rejects ambiguous references before a proposal is persisted.
 */
function normalizeProposedTasks(tasks: ProposedTask[], goal: string): TaskItem[] {
  const explicitIds = new Set<string>();
  for (const task of tasks) {
    const id = task.id?.trim();
    if (!id) continue;
    if (explicitIds.has(id)) throw new Error(`任务编号重复：${id}`);
    explicitIds.add(id);
  }
  const finalIds = new Set<string>();
  const resolved = tasks.map((task, index) => {
    let id = (task.id ?? '').trim() || `task_${index + 1}`;
    // A duplicate id would make `dependsOn` ambiguous and let one task's
    // completion satisfy two nodes.
    let suffix = 2;
    while (finalIds.has(id) || !task.id?.trim() && explicitIds.has(id)) id = `task_${index + 1}_${suffix++}`;
    finalIds.add(id);
    return { task, index, id };
  });

  return resolved.map(({ task, index, id }) => {
    const dependsOn = [...new Set((task.dependsOn ?? []).map(dep => dep.trim()))];
    return {
      id,
      title: task.title.trim() || `Step ${index + 1}`,
      detail: task.detail?.trim() || (index === 0 ? `Goal: ${goal}` : undefined),
      status: 'pending' as const,
      dependsOn,
      acceptance: task.acceptance?.trim() || undefined,
    };
  });
}

function defaultTaskTitles(goal: string): string[] {
  const normalized = goal.toLowerCase();
  if (hasAny(normalized, ['登录', 'login', 'auth'])) {
    return ['Inspect existing auth/login code', 'Implement login changes', 'Add or update tests', 'Verify login behavior'];
  }
  if (hasAny(normalized, ['任务板', 'task board', '看板'])) {
    return [
      'Design and persist task board model',
      'Implement plan confirm and auto-run loop',
      'Add /plan controls and resume support',
      'Cover with automated tests',
    ];
  }
  return [
    'Inspect relevant project context',
    'Implement the core change',
    'Add or update tests',
    'Verify the result and summarize',
  ];
}

function defaultAcceptance(title: string) {
  return `Done when: ${title.toLowerCase()} is complete and residual risks are noted.`;
}

function summarizeTitle(goal: string) {
  const compact = goal.replace(/\s+/g, ' ').trim();
  return compact.length <= 60 ? compact : `${compact.slice(0, 57)}...`;
}

function hasAny(value: string, needles: string[]) {
  return needles.some((needle) => value.includes(needle));
}
