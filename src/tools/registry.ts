import { readFile } from 'node:fs/promises';
import { decideApproval, pathScopeFor, resolveWorkspacePath } from '../safety/policy.js';
import { formatApprovalOutcome, formatApprovalPrompt } from '../i18n/messages.js';
import { toolToProviderSpec, type ApprovalRequest, type ToolContext, type ToolDefinition, type ToolResult } from './types.js';
import { throwIfAborted } from '../utils/cancellation.js';
import { compareToolNames } from '../session/modelTrajectory.js';
import { parseToolInput } from './schema.js';

export interface PreparedToolCall {
  readonly canonicalName: string;
  readonly input: unknown;
  execute(context: ToolContext): Promise<ToolResult>;
}

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  register(tool: ToolDefinition, options?: { replace?: boolean }) {
    if (this.tools.has(tool.name) && !options?.replace) {
      throw new Error(`Tool already registered: ${tool.name}`);
    }
    if (!options?.replace) {
      if (this.list().some((candidate) => candidate.aliases?.includes(tool.name))) {
        throw new Error(`Tool name or alias already registered: ${tool.name}`);
      }
      for (const alias of tool.aliases ?? []) {
        if (alias === tool.name || this.tools.has(alias) || this.list().some((candidate) => candidate.aliases?.includes(alias))) {
          throw new Error(`Tool name or alias already registered: ${alias}`);
        }
      }
    }
    this.tools.set(tool.name, tool);
  }

  get(name: string) {
    const direct = this.tools.get(name);
    if (direct) return direct;
    return this.list().find((tool) => tool.aliases?.includes(name));
  }

  resolve(name: string) {
    return this.get(name);
  }

  unregister(name: string) {
    return this.tools.delete(name);
  }

  /**
   * The registry as one deterministically ordered array.
   *
   * The order is load-bearing: `specs()` maps this array straight into the
   * provider payload, so any unstable position re-serialises the whole tool
   * block and kills the cached prefix from byte 0.
   *
   * The sort used to be `localeCompare`, which is neither total nor
   * machine-stable:
   *   - it reports 0 for distinct strings (ICU ignores an invisible SOFT
   *     HYPHEN, and treats NFC/NFD forms of "café" as equal), so ties fell
   *     through to Array.prototype.sort, i.e. to Map insertion order;
   *   - it orders non-ASCII by locale (ICU 78.3 on this machine: "z" sorts
   *     before "ä" in sv, after it in en/zh), so the same names could
   *     serialise in two orders on two machines.
   * For the 363 built-in names — all `[a-z][a-z0-9_]*` — the two comparators
   * agree except for the base64 block (localeCompare puts `base_convert`
   * first, code units put `base64_*` first). The sent order is explicitly a
   * byte order now. `localeCompare` stays appropriate for human-facing lists
   * (file names, session titles) and is not used here.
   */
  list() {
    return Array.from(this.tools.values()).sort((a, b) => compareToolNames(a.name, b.name));
  }

  static fromTools(tools: ToolDefinition[]) {
    const registry = new ToolRegistry();
    for (const tool of tools) registry.register(tool);
    return registry;
  }

  specs() {
    return this.list().map(toolToProviderSpec);
  }

  async execute(name: string, input: unknown, context: ToolContext): Promise<ToolResult> {
    if (context.signal?.aborted) {
      return cancelledResult(context.locale ?? 'en', name);
    }
    return this.prepare(name, input).execute(context);
  }

  /** Prepare once so retry identity and execution use exactly the same input. */
  prepare(name: string, input: unknown): PreparedToolCall {
    const tool = this.resolve(name);
    const rejected = (result: (locale: import('../i18n/locale.js').Locale) => ToolResult): PreparedToolCall => ({
      canonicalName: tool?.name ?? name,
      input,
      async execute(context) {
        const locale = context.locale ?? 'en';
        return context.signal?.aborted ? cancelledResult(locale, name) : result(locale);
      },
    });
    if (!tool) {
      return rejected(locale => ({ ok: false, output: formatApprovalOutcome({ locale, kind: 'unknown_tool', tool: name }) }));
    }

    let parsed: unknown;
    try {
      const shaped = parseToolInput(tool.inputSchema, input, tool.coerceInput);
      if (!shaped.ok) {
        return rejected(locale => ({
          ok: false,
          output: formatApprovalOutcome({ locale, kind: 'invalid_input', tool: name, detail: `schema validation failed: ${shaped.message}` }),
          data: { invalidInput: true, schemaIssues: shaped.issues },
          outcome: 'invalid_input',
        }));
      }
      parsed = tool.validate(shaped.input);
    } catch (error) {
      return rejected(locale => ({
        ok: false,
        output: formatApprovalOutcome({
          locale,
          kind: 'invalid_input',
          tool: name,
          detail: invalidInputDetail(tool, input, error, locale),
        }),
        data: { invalidInput: true },
        outcome: 'invalid_input',
      }));
    }

    return {
      canonicalName: tool.name,
      input: parsed,
      execute: context => this.executePrepared(name, tool, parsed, context),
    };
  }

  private async executePrepared(name: string, tool: ToolDefinition, parsed: unknown, context: ToolContext): Promise<ToolResult> {
    const locale = context.locale ?? 'en';
    const inputRecord = isRecord(parsed) ? parsed : {};
    try {
      throwIfAborted(context.signal);
      const decision = decideApproval({
        mode: context.approval,
        risk: tool.risk,
        // Policy authority follows the resolved definition. Keep `name` below
        // for approval displays, hooks and errors so alias calls stay traceable.
        toolName: tool.name,
        workspaceRoot: context.workspaceRoot,
        command: typeof inputRecord.command === 'string' ? inputRecord.command : undefined,
        targetPath: approvalTargetPath(inputRecord),
        url: typeof inputRecord.url === 'string' ? inputRecord.url : undefined,
        networkAllowlist: context.networkAllowlist,
        autoApprove: tool.autoApprove === true,
        alwaysPrompt: resolveAlwaysPrompt(tool, inputRecord),
        computerAnyApp: context.computerAnyApp === true,
        allowedApps: context.computerAllowedApps,
        computerUse: context.computerUse === true,
      });

      if (!decision.allowed) {
        return {
          ok: false,
          output: formatApprovalOutcome({ locale, kind: 'blocked', tool: name, reason: decision.reason }),
          outcome: 'blocked',
        };
      }

      if (decision.needsPrompt) {
        if (!context.confirm) {
          return {
            ok: false,
            output: formatApprovalOutcome({ locale, kind: 'no_confirm', tool: name, reason: decision.reason }),
            outcome: 'blocked',
          };
        }
        let approved = false;
        try {
          context.beforeConfirm?.();
          const message = await approvalMessage(name, tool.risk, inputRecord, context, locale);
          // Attach a structured before/after diff for write tools so desktop UIs
          // can render the real change during confirmation. Zero disk access after
          // this point if the user denies.
          const diff = tool.risk === 'write' ? await buildWriteDiff(name, inputRecord, context) : undefined;
          const request: ApprovalRequest = {
            tool: name,
            risk: tool.risk,
            input: inputRecord,
            reason: decision.reason,
            message,
            diff,
          };

          // Automatic review, before the user is asked.
          //
          // This is the only place it can go and still be safe: `!decision.allowed`
          // returned above, so the command blocklist, the SSRF guard, `deny` mode
          // and `alwaysPrompt` destructive tools are all already decided and out of
          // the reviewer's reach. Nothing has touched disk yet either — the diff
          // above is computed from the arguments.
          //
          // A verdict only decides whether to ASK. Approving must not bypass the
          // execution path below (hooks, the tool call itself) — returning early
          // here once skipped the tool entirely.
          const autoReview = await context.autoReview?.(request);
          throwIfAborted(context.signal);
          if (autoReview?.decision === 'allow') {
            approved = true;
          } else if (autoReview?.decision === 'deny') {
            return {
              ok: false,
              output: `${formatApprovalOutcome({ locale, kind: 'cancelled', tool: name })}\n自动审核拒绝：${autoReview.rationale}\n这是审核判定，不是执行失败；可以换一种更窄的做法，或请用户明确授权。`,
              data: { autoReviewed: true, decision: 'deny', riskLevel: autoReview.riskLevel, rationale: autoReview.rationale },
              outcome: 'approval_declined',
            };
          } else {
            // abstain → ask the user, which is the pre-existing behaviour.
            const decisionFromUser = await context.confirm(message, request);
            approved = decisionFromUser === true || decisionFromUser === 'allow_session';
          }
        } finally {
          context.afterConfirm?.();
        }
        if (!approved) {
          return { ok: false, output: formatApprovalOutcome({ locale, kind: 'cancelled', tool: name }), outcome: 'approval_declined' };
        }
      }

      throwIfAborted(context.signal);
      await context.hooks?.beforeTool({ tool: name, input: parsed });
      throwIfAborted(context.signal);
      const rawResult = await tool.execute(parsed, context);
      if (context.signal?.aborted) return cancelledResult(locale, name);
      const result = normalizeToolResult(rawResult, name, locale);
      await context.hooks?.afterTool({ tool: name, input: parsed, result });
      return result;
    } catch (error) {
      if (context.signal?.aborted) return cancelledResult(locale, name);
      try {
        await context.hooks?.onError({ tool: name, input: parsed, error });
      } catch {
        // Error reporting must never turn a recoverable tool failure into an
        // unhandled rejection at the registry boundary.
      }
      return {
        ok: false,
        output: formatApprovalOutcome({
          locale,
          kind: 'failed',
          tool: name,
          detail: errorMessage(error),
        }),
        outcome: 'failed',
      };
    }
  }
}

function cancelledResult(locale: import('../i18n/locale.js').Locale, tool: string): ToolResult {
  return { ok: false, output: formatApprovalOutcome({ locale, kind: 'cancelled', tool }), data: { cancelled: true }, outcome: 'cancelled' };
}

function normalizeToolResult(value: unknown, tool: string, locale: import('../i18n/locale.js').Locale): ToolResult {
  if (isRecord(value) && typeof value.ok === 'boolean' && typeof value.output === 'string') return value as ToolResult;
  return {
    ok: false,
    output: formatApprovalOutcome({
      locale,
      kind: 'failed',
      tool,
      detail: 'tool returned an invalid result; expected { ok: boolean, output: string }',
    }),
    data: { invalidResult: true },
    outcome: 'failed',
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function approvalTargetPath(input: Record<string, unknown>) {
  if (typeof input.path === 'string') return input.path;
  if (typeof input.to === 'string') return input.to;
  if (typeof input.from === 'string') return input.from;
  if (typeof input.output === 'string') return input.output;
  return undefined;
}

/**
 * Resolve the tool's alwaysPrompt flag against the call's validated input.
 * A predicate lets one tool gate only its destructive inputs (e.g.
 * `git restore` without `--staged`, which discards uncommitted edits) while
 * letting the recoverable ones (unstaging) follow the normal policy.
 */
function resolveAlwaysPrompt(tool: ToolDefinition, input: Record<string, unknown>): boolean {
  if (tool.alwaysPrompt === undefined) return false;
  if (typeof tool.alwaysPrompt === 'boolean') return tool.alwaysPrompt;
  try {
    return tool.alwaysPrompt(input) === true;
  } catch {
    // A throwing predicate must fail CLOSED: an unevaluable destructive guard
    // is not evidence that the action is safe.
    return true;
  }
}

async function approvalMessage(
  name: string,
  risk: 'read' | 'write' | 'shell' | 'network',
  input: Record<string, unknown>,
  context: ToolContext,
  locale: import('../i18n/locale.js').Locale,
) {
  const preview = await diffPreview(name, input, context);
  return formatApprovalPrompt({
    locale,
    tool: name,
    risk,
    path: typeof input.path === 'string' ? input.path : undefined,
    // Multi-target tools (git_restore/git_add) carry `paths`; surface every
    // target so the user approves the exact list, not just the tool name.
    paths: Array.isArray(input.paths)
      ? input.paths.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
      : undefined,
    from: typeof input.from === 'string' ? input.from : undefined,
    to: typeof input.to === 'string' ? input.to : undefined,
    command: typeof input.command === 'string' ? input.command : undefined,
    preview,
  });
}

function simpleDiff(before: string[], after: string[]) {
  if (before.join('\n') === after.join('\n')) return ['(no textual changes)'];
  const lines: string[] = [];
  const max = Math.max(before.length, after.length);
  for (let index = 0; index < max; index += 1) {
    if (before[index] === after[index]) continue;
    if (before[index] !== undefined) lines.push(`- ${before[index]}`);
    if (after[index] !== undefined) lines.push(`+ ${after[index]}`);
    if (lines.length >= 12) break;
  }
  return lines;
}

async function diffPreview(name: string, input: Record<string, unknown>, context: ToolContext) {
  if (name !== 'write_file' || typeof input.path !== 'string' || typeof input.content !== 'string') return '';
  try {
    const target = resolveWorkspacePath(context.workspaceRoot, input.path, pathScopeFor(context.approval));
    const before = await readFile(target, 'utf8').catch(() => '');
    const beforeLines = before.split(/\r?\n/);
    const afterLines = input.content.split(/\r?\n/);
    return [`\n--- ${input.path}`, `+++ ${input.path}`, ...simpleDiff(beforeLines, afterLines).slice(0, 12)].join('\n');
  } catch {
    return '';
  }
}

/**
 * Structured before/after for the three write tools, computed WITHOUT touching
 * disk. Attached to the ApprovalRequest so desktop UIs can render a real diff
 * during confirmation. Deny at this point is zero-side-effect (no checkpoint,
 * no write). Mirrors each tool's execute() transformation logic.
 */
async function buildWriteDiff(
  name: string,
  input: Record<string, unknown>,
  context: ToolContext,
): Promise<import('./types.js').ApprovalRequest['diff']> {
  if (typeof input.path !== 'string' || !input.path) return undefined;
  try {
    const target = resolveWorkspacePath(context.workspaceRoot, input.path, pathScopeFor(context.approval));
    const originalContent = await readFile(target, 'utf8').catch(() => '');
    let modifiedContent: string | undefined;

    if (name === 'write_file' && typeof input.content === 'string') {
      modifiedContent = input.content;
    } else if (name === 'apply_patch' && typeof input.newText === 'string') {
      if (input.oldText === undefined) {
        modifiedContent = input.newText;
      } else if (typeof input.oldText === 'string' && originalContent.includes(input.oldText)) {
        modifiedContent = originalContent.replace(input.oldText, input.newText);
      } else {
        return undefined; // tool will fail later anyway
      }
    } else if (name === 'edit_lines') {
      const beforeLines = originalContent === '' ? [] : originalContent.replace(/\r\n/g, '\n').split('\n');
      let lines = [...beforeLines];
      const start = typeof input.start === 'number' ? input.start : NaN;
      const end = typeof input.end === 'number' ? input.end : NaN;
      const text = typeof input.text === 'string' ? input.text : '';
      const mode = typeof input.mode === 'string' ? input.mode : 'replace';
      if (Number.isNaN(start)) return undefined;
      const replaceMode = mode === 'replace' || mode === 'insert';
      if (replaceMode) {
        const inserted = text.length ? text.split(/\r?\n/) : [];
        lines.splice(start - 1, mode === 'replace' ? Math.max(0, end - start + 1) : 0, ...inserted);
      } else if (mode === 'delete') {
        lines.splice(start - 1, Math.max(1, end - start + 1));
      } else {
        return undefined;
      }
      modifiedContent = lines.join('\n');
    } else {
      return undefined;
    }

    if (modifiedContent === undefined || modifiedContent === originalContent) return undefined;
    return { path: input.path, originalContent, modifiedContent };
  } catch {
    return undefined;
  }
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Validation failures used to report only the schema complaint ("path is
 * required"), which told the model nothing it could act on: it could not see
 * that its whole payload had arrived as `{ raw: "..." }`. Echo what was
 * received plus the tool's own hint so the retry can actually differ.
 */
function invalidInputDetail(tool: ToolDefinition, input: unknown, error: unknown, locale: string) {
  const reason = errorMessage(error);
  const zh = locale === 'zh';
  const record = isRecord(input) ? input : {};
  const hint = typeof tool.inputHint === 'string' && tool.inputHint.trim() ? tool.inputHint.trim() : '';
  const expected = hint ? (zh ? `期望的参数：${hint}` : `expected: ${hint}`) : '';
  const raw = typeof record.raw === 'string' ? record.raw : undefined;
  if (raw !== undefined) {
    const preview = raw.length > 200 ? `${raw.slice(0, 200)}…` : raw;
    // `reason` is the schema's complaint, not the reason the repair failed — the
    // SyntaxError is lost by the time we get here. Listing it as a separate
    // part stops the message from claiming "could not be repaired (path is
    // required)", which the model cannot act on.
    const parts = [
      zh ? '参数不是合法 JSON，自动修复后仍无法解析' : 'arguments were not valid JSON and could not be repaired',
      zh ? `校验结果：${reason}` : `validation: ${reason}`,
      expected,
      zh ? `收回的原文：${preview}` : `received: ${preview}`,
    ].filter(Boolean);
    return parts.join(zh ? '；' : '; ');
  }
  const keys = Object.keys(record);
  // This text becomes the tool result and enters the model's context, so it is
  // bounded the same way the raw preview is: twenty keys, 200 characters.
  const echoed = keys.length > 20 ? [...keys.slice(0, 20), '…'] : keys;
  const keyList = echoed.join(', ');
  const keyText = keyList.length > 200 ? `${keyList.slice(0, 200)}…` : keyList;
  const parts = [
    reason,
    keys.length ? (zh ? `收到的键：${keyText}` : `received keys: ${keyText}`) : '',
    expected,
  ].filter(Boolean);
  return parts.join(zh ? '；' : '; ');
}
