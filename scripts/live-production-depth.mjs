import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createAgentRuntime } from '../dist/src/runtime/createRuntime.js';
import { runPromptMode } from '../dist/src/cli/repl.js';
import { DEFAULT_NETWORK_ALLOWLIST } from '../dist/src/config/config.js';

const baseUrl = process.env.APILING_BASE_URL ?? 'https://api.apiling.xyz/v1';
const apiKey = process.env.APILING_API_KEY ?? process.env.OPENAI_API_KEY;
const model = process.env.APILING_MODEL ?? 'deepseek-v4.1-flash';
if (!apiKey) throw new Error('APILING_API_KEY or OPENAI_API_KEY is required');

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const root = join(process.cwd(), 'out', `live-production-depth-${stamp}`);
const workspace = join(root, 'workspace');
const sessionDir = join(workspace, '.aicode', 'sessions');
await mkdir(workspace, { recursive: true });
await writeFile(join(workspace, 'input.txt'), 'LIVE_DEPTH_MARKER_20261128\n', 'utf8');
await writeFile(join(workspace, 'notes.txt'), 'route=local\nmarker=SECOND_FILE\n', 'utf8');

const config = {
  provider: 'openai',
  model,
  baseUrl,
  apiKey,
  customProvider: true,
  approval: 'auto',
  toolScope: 'full',
  delegation: 'off',
  reasoningEffort: 'off',
  network: { enabled: true, allowlist: DEFAULT_NETWORK_ALLOWLIST },
  workspaceRoot: workspace,
  sessionDir,
  maxSteps: 12,
  requestTimeoutMs: 90_000,
  noBanner: true,
  quiet: true,
  noColor: true,
  json: false,
  confirmPlan: false,
};

const created = await createAgentRuntime(config);
const originalProvider = created.provider;
let modelCalls = 0;
let retrySignals = 0;
const requestTrace = [];
const provider = {
  ...originalProvider,
  async complete(request) {
    modelCalls += 1;
    requestTrace.push({
      choice: request.toolChoice ?? null,
      tools: request.tools.map((tool) => tool.name),
    });
    try {
      return await originalProvider.complete(request);
    } catch (error) {
      retrySignals += 1;
      throw error;
    }
  },
};
created.runtime.provider = provider;

const session = created.runtime.session;
const cases = [
  ['read-file', '读取 input.txt，告诉我其中的 marker。'],
  ['short-write-read', '创建 fixtures/short.txt，写入 SHORT_LIVE_OK，然后回读确认内容。'],
  ['same-context-read', '现在只读取 fixtures/short.txt，回答它的完整内容。'],
  ['list-and-search', '在工作区查找包含 SECOND_FILE 的文件并告诉我文件名。'],
  ['failure-recovery', '先读取 missing-file.txt；如果不存在，就换用 list_files 找到工作区实际存在的 txt 文件，然后告诉我结果。'],
  ['command', '在终端运行 node --version，并只告诉我版本。'],
  ['web-research', '联网搜索 Node.js 当前 LTS 版本，给出来源标题和版本；如果联网工具失败，明确报告失败原因。'],
  ['large-plan-gate', '分步骤实现一个完整的多文件功能并补测试，先调研并提交计划，不要执行写操作。'],
];

const results = [];
for (const [name, prompt] of cases) {
  const beforeTools = session.toolCalls.length;
  const beforeMessages = session.messages.length;
  const beforeModelCalls = modelCalls;
  const beforeRetrySignals = retrySignals;
  const beforeBoards = await listBoards(workspace);
  const started = Date.now();
  process.stdout.write(`[LIVE] ${name} start\n`);
  let result;
  try {
    result = await runPromptMode(created.runtime, prompt);
  } catch (error) {
    result = { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  const afterBoards = await listBoards(workspace);
  const calls = session.toolCalls.slice(beforeTools).map((call) => ({
    tool: call.tool,
    ok: call.ok,
    outcome: call.outcome,
  }));
  const row = {
    name,
    ok: result.ok,
    reason: redact(result.reason),
    finalAnswer: redact(result.finalAnswer?.slice(0, 500)),
    durationMs: Date.now() - started,
    modelCallsDelta: modelCalls - beforeModelCalls,
    retrySignalsDelta: retrySignals - beforeRetrySignals,
    toolCalls: calls,
    messageCountDelta: session.messages.length - beforeMessages,
    boardsBefore: beforeBoards.length,
    boardsAfter: afterBoards.length,
    contextStats: session.contextStats ?? null,
    cacheStats: session.lastCacheStats ?? null,
    requestTrace: requestTrace.slice(),
  };
  results.push(row);
  process.stdout.write(`[LIVE] ${name} end ok=${row.ok} tools=${calls.length} totalModelCalls=${modelCalls} boards=${afterBoards.length}\n`);
}

const files = {};
for (const relative of ['fixtures/short.txt', 'input.txt', 'notes.txt']) {
  try { files[relative] = await readFile(join(workspace, relative), 'utf8'); } catch { files[relative] = null; }
}

const report = {
  generatedAt: new Date().toISOString(),
  baseUrl,
  model,
  sessionId: session.id,
  requestCount: modelCalls,
  providerFailuresObserved: retrySignals,
  results,
  files,
  finalContextStats: session.contextStats ?? null,
  finalCacheStats: session.lastCacheStats ?? null,
};
await writeFile(join(root, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
process.stdout.write(`[LIVE] report=${join(root, 'report.json')} requests=${modelCalls}\n`);
await created.close();

async function listBoards(workspaceRoot) {
  try {
    const entries = await (await import('node:fs/promises')).readdir(join(workspaceRoot, '.aicode', 'tasks'));
    return entries.filter((entry) => entry.startsWith('board_') && entry.endsWith('.json') && !entry.endsWith('.lease.json'));
  } catch {
    return [];
  }
}

function redact(value) {
  if (!value) return value ?? '';
  return value.replace(/sk-[A-Za-z0-9_-]{12,}/g, '[REDACTED_KEY]');
}
