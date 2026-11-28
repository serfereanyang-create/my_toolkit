import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createOpenAIProvider } from '../dist/src/providers/openai.js';
import { createDefaultToolRegistry } from '../dist/src/tools/index.js';

const baseUrl = process.env.APILING_BASE_URL ?? 'https://api.apiling.xyz/v1';
const apiKey = process.env.APILING_API_KEY ?? process.env.OPENAI_API_KEY;
const model = process.env.APILING_MODEL ?? 'deepseek-v4.1-flash';
const targetTokens = positiveInt('AICODE_STRESS_TARGET_TOKENS', 100_000_000);
const concurrency = positiveInt('AICODE_STRESS_CONCURRENCY', 2);
const promptWords = positiveInt('AICODE_STRESS_PROMPT_WORDS', 75_000);
const maxRequests = positiveInt('AICODE_STRESS_MAX_REQUESTS', 20_000);
const initialProcessedTokens = positiveInt('AICODE_STRESS_INITIAL_TOKENS', 0);
const maxConsecutiveFailures = positiveInt('AICODE_STRESS_MAX_CONSECUTIVE_FAILURES', 20);
const cachePilotRequests = positiveInt('AICODE_STRESS_CACHE_PILOT_REQUESTS', 5);
const minCacheRate = Number(process.env.AICODE_STRESS_MIN_CACHE_RATE ?? '0.5');

if (!apiKey) throw new Error('APILING_API_KEY or OPENAI_API_KEY is required');

const runId = new Date().toISOString().replace(/[:.]/g, '-');
const reportDir = join(process.cwd(), 'out', `live-100m-token-stress-${runId}`);
await mkdir(reportDir, { recursive: true });

const registry = createDefaultToolRegistry();
const trimTool = registry.specs().find((tool) => tool.name === 'trim_text');
if (!trimTool) throw new Error('trim_text is not registered');

const provider = createOpenAIProvider({ apiKey, baseUrl, model });
const padding = Array.from({ length: promptWords }, () => 'context').join(' ');
const totals = {
  requests: 0,
  successfulRequests: 0,
  failedRequests: 0,
  retries: 0,
  inputTokens: 0,
  cacheReadTokens: 0,
  outputTokens: 0,
  processedTokens: initialProcessedTokens,
  estimatedRequests: 0,
  startedAt: new Date().toISOString(),
};
const failures = [];
let nextRequest = 0;
let lastReportAt = 0;
let stop = false;
let stopReason = 'target pending';
let consecutiveFailures = 0;
let cacheGuardChecked = false;

process.once('SIGINT', () => { stop = true; stopReason = 'interrupted by user'; });
process.once('SIGTERM', () => { stop = true; stopReason = 'terminated by runner'; });

function progressLog(force = false) {
  const now = Date.now();
  if (!force && now - lastReportAt < 5_000) return;
  lastReportAt = now;
  process.stdout.write(`[STRESS] requests=${totals.requests} ok=${totals.successfulRequests} failed=${totals.failedRequests} processedTokens=${totals.processedTokens} target=${targetTokens} retries=${totals.retries}\n`);
}

async function worker(workerId) {
  while (!stop) {
    const id = nextRequest++;
    if (id >= maxRequests || totals.processedTokens >= targetTokens) {
      stop = true;
      return;
    }
    const started = Date.now();
    const content = [
      'Production stress request.',
      `request=${id} worker=${workerId} nonce=${runId}-${id}`,
      'Use the trim_text tool exactly once with text "STRESS_OK". Then stop.',
      padding,
    ].join('\n');
    let response;
    let lastError;
    for (let attempt = 0; attempt <= 3; attempt += 1) {
      try {
        response = await provider.complete({
          messages: [{ role: 'user', content, createdAt: new Date().toISOString() }],
          tools: [trimTool],
          toolChoice: { name: 'trim_text' },
          workspaceRoot: process.cwd(),
          customProvider: true,
          reasoningEffort: 'off',
        });
        break;
      } catch (error) {
        lastError = error;
        if (attempt >= 3) break;
        totals.retries += 1;
        await delay(250 * 2 ** attempt);
      }
    }
    totals.requests += 1;
    if (!response) {
      totals.failedRequests += 1;
      consecutiveFailures += 1;
      failures.push({ request: id, worker: workerId, error: redact(String(lastError)), durationMs: Date.now() - started });
      if (consecutiveFailures >= maxConsecutiveFailures) {
        stop = true;
        stopReason = `provider failure circuit opened after ${maxConsecutiveFailures} consecutive failures`;
      }
      progressLog();
      continue;
    }
    totals.successfulRequests += 1;
    consecutiveFailures = 0;
    const usage = response.usage;
    const input = usage?.inputTokens ?? 0;
    const cacheRead = usage?.cacheReadTokens ?? 0;
    const output = usage?.outputTokens ?? 0;
    const processed = input + cacheRead + output;
    totals.inputTokens += input;
    totals.cacheReadTokens += cacheRead;
    totals.outputTokens += output;
    if (processed > 0) totals.processedTokens += processed;
    else {
      totals.estimatedRequests += 1;
      failures.push({ request: id, worker: workerId, error: 'provider returned no usage', durationMs: Date.now() - started });
    }
    if (!cacheGuardChecked && totals.successfulRequests >= cachePilotRequests) {
      cacheGuardChecked = true;
      const measuredPrompt = totals.inputTokens + totals.cacheReadTokens;
      const measuredRate = measuredPrompt > 0 ? totals.cacheReadTokens / measuredPrompt : 0;
      if (totals.cacheReadTokens <= 0 || !Number.isFinite(measuredRate) || measuredRate < minCacheRate) {
        stop = true;
        stopReason = `cache guard stopped run after ${totals.successfulRequests} pilot requests: measured cache rate ${(measuredRate * 100).toFixed(1)}% < ${(minCacheRate * 100).toFixed(1)}%`;
      }
    }
    progressLog();
    if (totals.processedTokens >= targetTokens) {
      stop = true;
      stopReason = 'target reached';
    }
  }
}

process.stdout.write(`[STRESS] start baseUrl=${baseUrl} model=${model} targetTokens=${targetTokens} concurrency=${concurrency} promptWords=${promptWords}\n`);
await Promise.all(Array.from({ length: concurrency }, (_, index) => worker(index + 1)));
totals.finishedAt = new Date().toISOString();
totals.durationMs = Date.parse(totals.finishedAt) - Date.parse(totals.startedAt);
const finalReport = {
  runId,
  baseUrl,
  model,
  targetTokens,
  initialProcessedTokens,
  concurrency,
  promptWords,
  cachePilotRequests,
  minCacheRate,
  totals,
  failureSamples: failures.slice(0, 100),
  targetReached: totals.processedTokens >= targetTokens,
  stopReason,
  credentialHandling: 'API key was read from the process environment only; prompts and key values were not written to the report.',
};
await writeFile(join(reportDir, 'report.json'), `${JSON.stringify(finalReport, null, 2)}\n`, 'utf8');
progressLog(true);
process.stdout.write(`[STRESS] complete targetReached=${finalReport.targetReached} report=${join(reportDir, 'report.json')}\n`);
if (!finalReport.targetReached) process.exitCode = 2;

function positiveInt(name, fallback) {
  const value = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function redact(value) {
  return value.replace(/sk-[A-Za-z0-9_-]{12,}/g, '[REDACTED_KEY]');
}
