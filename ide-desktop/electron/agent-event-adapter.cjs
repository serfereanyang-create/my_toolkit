'use strict';

/**
 * Normalize external agent streams at the Electron boundary.
 *
 * YOYcode's native CLI already emits the renderer-facing protocol. Claude Code
 * and standalone ZCode headless mode emit different envelopes, however:
 * Claude wraps Anthropic stream events in `stream_event`, while headless ZCode
 * ends with a `result` summary. This adapter keeps those differences out of
 * the renderer and preserves every native event byte-for-byte.
 */

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stringValue(value) {
  return typeof value === 'string' ? value : value == null ? '' : String(value);
}

function numberValue(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return 0;
}

function sessionIdFrom(value) {
  if (!isRecord(value)) return undefined;
  return typeof value.sessionId === 'string' && value.sessionId
    ? value.sessionId
    : typeof value.session_id === 'string' && value.session_id
      ? value.session_id
      : undefined;
}

function textFromContent(value) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) {
    if (isRecord(value) && typeof value.text === 'string') return value.text;
    return '';
  }
  return value
    .map((block) => {
      if (typeof block === 'string') return block;
      if (!isRecord(block)) return '';
      if (typeof block.text === 'string') return block.text;
      if (typeof block.content === 'string') return block.content;
      return '';
    })
    .filter(Boolean)
    .join('');
}

function parseJsonObject(value) {
  if (isRecord(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return isRecord(parsed) ? parsed : { value: parsed };
  } catch {
    return value.trim() ? { raw: value } : {};
  }
}

function usageRecord(event) {
  if (!isRecord(event)) return undefined;
  const message = isRecord(event.message) ? event.message : undefined;
  const result = isRecord(event.result) ? event.result : undefined;
  const candidates = [event.usage, message?.usage, result?.usage, event];
  return candidates.find((candidate) => isRecord(candidate) && (
    'input_tokens' in candidate || 'inputTokens' in candidate ||
    'output_tokens' in candidate || 'outputTokens' in candidate ||
    'cache_read_input_tokens' in candidate || 'cacheReadTokens' in candidate ||
    'cache_creation_input_tokens' in candidate || 'cacheCreationTokens' in candidate ||
    'prompt_tokens' in candidate || 'promptTokens' in candidate ||
    'prompt_cache_hit_tokens' in candidate || 'prompt_tokens_details' in candidate
  ));
}

function contextStatsEvent(event, meta) {
  const usage = usageRecord(event);
  if (!usage) return undefined;
  const promptTokens = numberValue(usage.prompt_tokens, usage.promptTokens);
  const cacheDetails = isRecord(usage.prompt_tokens_details)
    ? usage.prompt_tokens_details
    : isRecord(usage.promptTokensDetails) ? usage.promptTokensDetails : undefined;
  const cacheReadTokens = numberValue(
    usage.cache_read_input_tokens,
    usage.cacheReadTokens,
    usage.cache_read_tokens,
    usage.prompt_cache_hit_tokens,
    cacheDetails?.cached_tokens,
    cacheDetails?.cachedTokens,
  );
  const hasNetInput = Object.prototype.hasOwnProperty.call(usage, 'input_tokens')
    || Object.prototype.hasOwnProperty.call(usage, 'inputTokens');
  // Anthropic's input_tokens and YOYcode's inputTokens are already net of the
  // cached portion. OpenAI/DeepSeek prompt_tokens includes cached input, so
  // subtract the reported hit before sending the event to the renderer.
  const inputTokens = hasNetInput
    ? numberValue(usage.input_tokens, usage.inputTokens)
    : Math.max(0, promptTokens - cacheReadTokens);
  const outputTokens = numberValue(usage.output_tokens, usage.outputTokens, usage.completion_tokens, usage.completionTokens);
  const cacheCreationTokens = numberValue(usage.cache_creation_input_tokens, usage.cacheCreationTokens, usage.cache_creation_tokens);
  if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheCreationTokens === 0) return undefined;
  const projection = isRecord(event.projection) ? event.projection : isRecord(event.result) && isRecord(event.result.projection) ? event.result.projection : undefined;
  const contextWindow = numberValue(event.contextWindow, event.context_window, projection?.contextWindow, projection?.context_window);
  const autoCompactLimit = numberValue(event.autoCompactLimit, event.auto_compact_limit);
  const provider = stringValue(event.provider || meta.provider || 'anthropic');
  const model = stringValue(event.model || meta.model || '');
  return {
    type: 'context_stats',
    ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
    provider,
    model,
    ...(contextWindow > 0 ? { contextWindow } : {}),
    ...(autoCompactLimit > 0 ? { autoCompactLimit } : {}),
    inputTokens,
    outputTokens,
    providerCacheReported: cacheReadTokens > 0 || cacheCreationTokens > 0,
    cacheReadTokens,
    cacheCreationTokens,
    predictedPromptCacheRate: null,
    categories: {
      messages: inputTokens,
      systemTools: 0,
      mcpTools: 0,
      skills: 0,
      systemPrompt: 0,
      other: 0,
    },
    localCache: {
      totalHits: 0,
      totalMisses: 0,
      totalLookups: 0,
      hitRate: null,
      buckets: [],
    },
  };
}

function normalizeCliEvent(event) {
  if (!isRecord(event)) return event;
  if (event.type === 'assistant') {
    const { content, text, ...rest } = event;
    return { ...rest, type: 'assistant_message', text: content || text || '' };
  }
  if (event.type === 'assistant_delta') {
    const { content, text, ...rest } = event;
    return { ...rest, type: 'assistant_delta', text: content || text || '' };
  }
  return event;
}

class AgentEventAdapter {
  constructor(options = {}) {
    this.sessionId = options.sessionId || null;
    this.provider = options.provider || '';
    this.model = options.model || '';
    this.workspaceRoot = options.workspaceRoot;
    this.turnOpen = false;
    this.thinkingOpen = false;
    this.thinkingStartedAt = 0;
    this.assistantText = '';
    // Claude indices are local to a model message; call IDs live for the turn.
    this.contentBlocks = new Map();
    this.blocks = new Map();
    this.streamToolInputs = new Map();
    this.emittedToolIds = new Set();
    this.completedToolIds = new Set();
  }

  adapt(raw) {
    if (!isRecord(raw) || typeof raw.type !== 'string') return [];
    const sid = sessionIdFrom(raw);
    if (sid) this.sessionId = sid;

    if (raw.type === 'stream_event' && isRecord(raw.event)) {
      return this.adaptClaudeEvent(raw.event, raw);
    }
    const nativeAssistant = raw.type === 'assistant'
      && !isRecord(raw.message)
      && (typeof raw.content === 'string' || typeof raw.text === 'string');
    const claudeProgress = raw.type === 'tool_progress'
      && ('tool_use_id' in raw || 'toolUseId' in raw || 'tool_name' in raw);
    if (raw.type === 'system' || (raw.type === 'assistant' && !nativeAssistant) || raw.type === 'user' || raw.type === 'result' || claudeProgress) {
      return this.adaptClaudeEnvelope(raw);
    }
    if (raw.type === 'message_start' || raw.type === 'message_delta' || raw.type === 'message_stop' || raw.type === 'content_block_start' || raw.type === 'content_block_delta' || raw.type === 'content_block_stop') {
      return this.adaptClaudeEvent(raw, raw);
    }

    return this.adaptNative(raw);
  }

  adaptNative(raw) {
    const event = normalizeCliEvent(raw);
    if (!isRecord(event)) return [];
    if (event.type === 'bridge_ready') {
      this.sessionId = sessionIdFrom(event) || this.sessionId;
      this.provider = stringValue(event.provider || this.provider);
      this.model = stringValue(event.model || this.model);
      this.resetTurn();
      return [event];
    }
    if (event.type === 'turn_start') {
      this.resetTurn();
      this.turnOpen = true;
      return [event];
    }
    if (event.type === 'turn_done') {
      const out = this.thinkingOpen ? [this.endThinking(), event] : [event];
      this.resetTurn();
      return out;
    }
    if (event.type === 'text_delta') {
      const text = stringValue(event.text || event.delta);
      if (!text) return [];
      this.assistantText += text;
      return [...this.ensureTurn(), this.withSession({ type: 'assistant_delta', text, source: 'zcode-stream-json' })];
    }
    if (event.type === 'reasoning_start') return [...this.ensureTurn(), this.startThinking()];
    if (event.type === 'reasoning_delta') {
      const text = stringValue(event.text || event.delta);
      const events = [...this.ensureTurn()];
      if (!this.thinkingOpen) events.push(this.startThinking());
      if (text) events.push(this.withSession({ type: 'thinking_delta', text, source: 'zcode-stream-json' }));
      return events;
    }
    if (event.type === 'reasoning_end') return [this.endThinking()];
    if (event.type === 'tool_input_start') {
      const id = stringValue(event.id || event.toolCallId);
      if (id && (this.emittedToolIds.has(id) || this.completedToolIds.has(id))) return [];
      const pending = {
        id,
        name: stringValue(event.toolName || event.tool || 'tool'),
        json: '',
        started: true,
      };
      this.streamToolInputs.set(id, pending);
      return [...this.ensureTurn(), ...this.emitToolStart(id, pending.name, {}, 'zcode-stream-json')];
    }
    if (event.type === 'tool_input_delta') {
      const id = stringValue(event.id || event.toolCallId);
      const pending = this.streamToolInputs.get(id);
      if (!pending) return [];
      pending.json += stringValue(event.delta || event.partial_json || event.text);
      return this.emitToolUpdate(id, pending.name, parseJsonObject(pending.json), 'zcode-stream-json', true);
    }
    if (event.type === 'tool_input_end') return [];
    if (event.type === 'tool_call') {
      const call = isRecord(event.toolCall) ? event.toolCall : event;
      const id = stringValue(call.id || call.toolCallId);
      if (id && this.completedToolIds.has(id)) return [];
      const pending = this.streamToolInputs.get(id);
      const input = call.input ?? call.arguments ?? (pending?.json ? parseJsonObject(pending.json) : this.blocks.get(id)?.input ?? {});
      const name = call.name || call.toolName || pending?.name || this.blocks.get(id)?.name || 'tool';
      this.streamToolInputs.delete(id);
      if (pending?.started || (id && this.emittedToolIds.has(id))) {
        return [...this.ensureTurn(), ...this.emitToolUpdate(id, name, input, 'zcode-stream-json', false)];
      }
      return [...this.ensureTurn(), ...this.emitTool(id, name, input, 'zcode-stream-json')];
    }
    if (event.type === 'finish') {
      const events = [];
      if (this.thinkingOpen) events.push(this.endThinking());
      events.push(this.withSession({ type: 'model_end', model: this.model, source: 'zcode-stream-json' }));
      return events;
    }
    if (event.type === 'tool_result') this.completeTool(stringValue(event.toolCallId));
    if (event.type === 'assistant_delta') this.assistantText += stringValue(event.text);
    if (event.type === 'assistant_message') this.assistantText = stringValue(event.text) || this.assistantText;
    return [event];
  }

  adaptClaudeEnvelope(raw) {
    if (raw.type === 'system') {
      if (raw.subtype === 'init') {
        this.resetTurn();
        this.provider = stringValue(raw.provider || 'anthropic');
        this.model = stringValue(raw.model || this.model);
        const ready = {
          type: 'bridge_ready',
          sessionId: this.sessionId || undefined,
          provider: this.provider,
          model: this.model,
          ...(typeof raw.cwd === 'string' ? { workspaceRoot: raw.cwd } : this.workspaceRoot ? { workspaceRoot: this.workspaceRoot } : {}),
          source: 'claude-cli',
        };
        return [this.withSession(ready)];
      }
      const message = stringValue(raw.message || raw.subtype || '').trim();
      return message ? [this.withSession({ type: 'info', message, source: 'claude-cli' })] : [];
    }
    if (raw.type === 'assistant') return this.adaptClaudeAssistant(raw);
    if (raw.type === 'user') return this.adaptClaudeUser(raw);
    if (raw.type === 'result') return this.adaptResult(raw);
    if (raw.type === 'tool_progress') {
      return [this.withSession({
        type: 'tool_progress',
        toolCallId: stringValue(raw.tool_use_id || raw.toolUseId),
        tool: stringValue(raw.tool_name || raw.toolName || 'tool'),
        elapsedMs: numberValue(raw.elapsed_time_seconds) * 1000 || numberValue(raw.elapsedMs),
        detail: stringValue(raw.status || raw.message || ''),
        source: 'claude-cli',
      })];
    }
    if (raw.type === 'error') {
      const message = stringValue(raw.error || raw.message || raw.reason || 'Claude CLI 执行失败');
      return [this.withSession({ type: 'error', message, source: 'claude-cli' })];
    }
    return [];
  }

  adaptClaudeAssistant(raw) {
    const message = isRecord(raw.message) ? raw.message : raw;
    const events = this.ensureTurn();
    const content = Array.isArray(message.content) ? message.content : [];
    const text = textFromContent(content.filter((block) => isRecord(block) && block.type === 'text'));
    if (text) {
      this.assistantText = text;
      events.push(this.withSession({ type: 'assistant_message', text, source: 'claude-cli' }));
    }
    for (const block of content) {
      if (!isRecord(block)) continue;
      if (block.type === 'thinking' && typeof block.thinking === 'string') {
        if (!this.thinkingOpen) events.push(this.startThinking());
        events.push(this.withSession({ type: 'thinking_delta', text: block.thinking, source: 'claude-cli' }));
        events.push(this.endThinking());
      }
      if (block.type === 'tool_use' || block.type === 'server_tool_use') {
        // The complete assistant envelope supersedes any delayed JSON fragments.
        this.clearToolInput(stringValue(block.id));
        events.push(...this.emitTool(block.id, block.name, block.input));
      }
    }
    const stats = contextStatsEvent(raw, this.meta());
    if (stats) events.push(stats);
    return events;
  }

  adaptClaudeUser(raw) {
    const message = isRecord(raw.message) ? raw.message : raw;
    const content = Array.isArray(message.content) ? message.content : [];
    const events = [];
    for (const block of content) {
      if (!isRecord(block) || block.type !== 'tool_result') continue;
      const toolId = stringValue(block.tool_use_id || block.toolUseId);
      const tool = this.blocks.get(toolId)?.name || `tool:${toolId || 'unknown'}`;
      const output = textFromContent(block.content) || stringValue(block.content || '');
      events.push(this.withSession({
        type: 'tool_result',
        tool,
        toolCallId: toolId || undefined,
        ok: block.is_error !== true,
        output,
        data: { toolCallId: toolId || undefined, source: 'claude-cli' },
      }));
      this.completeTool(toolId);
    }
    return events;
  }

  adaptResult(raw) {
    const events = [];
    if (this.thinkingOpen) events.push(this.endThinking());
    const resultText = typeof raw.result === 'string'
      ? raw.result
      : typeof raw.response === 'string'
        ? raw.response
        : isRecord(raw.result) && typeof raw.result.response === 'string'
          ? raw.result.response
          : '';
    if (resultText && resultText !== this.assistantText) {
      this.assistantText = resultText;
      events.push(this.withSession({ type: 'assistant_message', text: resultText, source: 'claude-cli' }));
    } else if (resultText && this.assistantText) {
      events.push(this.withSession({ type: 'assistant_message', text: resultText, source: 'claude-cli' }));
    }
    const stats = contextStatsEvent(raw, this.meta());
    if (stats) events.push(stats);
    const subtype = stringValue(raw.subtype).toLowerCase();
    const status = raw.is_error === true || /error|fail/.test(subtype)
      ? 'error'
      : /cancel|interrupt|abort/.test(subtype)
        ? 'cancelled'
        : 'ok';
    const done = {
      type: 'turn_done',
      status,
      ...(status === 'error' ? { reason: stringValue(raw.error || raw.result || 'Claude CLI 执行失败') } : {}),
      ...(typeof raw.duration_ms === 'number' ? { durationMs: raw.duration_ms } : {}),
      ...(typeof raw.num_turns === 'number' ? { steps: raw.num_turns } : {}),
      producedActivity: true,
      source: 'claude-cli',
    };
    events.push(this.withSession(done));
    this.resetTurn();
    return events;
  }

  adaptClaudeEvent(inner, envelope) {
    const sid = sessionIdFrom(envelope) || sessionIdFrom(inner);
    if (sid) this.sessionId = sid;
    if (inner.type === 'message_start') {
      this.contentBlocks.clear();
      const message = isRecord(inner.message) ? inner.message : {};
      this.model = stringValue(message.model || this.model);
      const events = this.ensureTurn();
      events.push(this.withSession({ type: 'model_start', model: this.model, provider: this.provider || 'anthropic', source: 'claude-cli' }));
      const stats = contextStatsEvent(inner, this.meta());
      if (stats) events.push(stats);
      return events;
    }
    if (inner.type === 'content_block_start') {
      const block = isRecord(inner.content_block) ? inner.content_block : {};
      const index = String(inner.index ?? this.contentBlocks.size);
      if (block.type === 'thinking') {
        this.contentBlocks.set(index, { kind: 'thinking' });
        return [this.startThinking()];
      }
      if (block.type === 'tool_use' || block.type === 'server_tool_use') {
        const id = stringValue(block.id);
        if (id && (this.emittedToolIds.has(id) || this.completedToolIds.has(id))) return [];
        const tool = {
          kind: 'tool',
          id,
          name: stringValue(block.name || 'tool'),
          json: '',
          input: isRecord(block.input) ? block.input : {},
          started: true,
        };
        this.contentBlocks.set(index, tool);
        return [...this.ensureTurn(), ...this.emitToolStart(tool.id, tool.name, tool.input, 'claude-cli')];
      }
      return [];
    }
    if (inner.type === 'content_block_delta') {
      const delta = isRecord(inner.delta) ? inner.delta : {};
      if (delta.type === 'text_delta') {
        const text = stringValue(delta.text);
        this.assistantText += text;
        return text ? [this.withSession({ type: 'assistant_delta', text, source: 'claude-cli' })] : [];
      }
      if (delta.type === 'thinking_delta') {
        const text = stringValue(delta.thinking || delta.text);
        const events = [];
        if (!this.thinkingOpen) events.push(this.startThinking());
        if (text) events.push(this.withSession({ type: 'thinking_delta', text, source: 'claude-cli' }));
        return events;
      }
      if (delta.type === 'input_json_delta') {
        const block = this.contentBlocks.get(String(inner.index ?? ''));
        if (block?.kind !== 'tool') return [];
        block.json += stringValue(delta.partial_json);
        return this.emitToolUpdate(block.id, block.name, parseJsonObject(block.json), 'claude-cli', true);
      }
      return [];
    }
    if (inner.type === 'content_block_stop') {
      const index = String(inner.index ?? '');
      const block = this.contentBlocks.get(index);
      if (block?.kind === 'thinking') {
        this.contentBlocks.delete(index);
        return [this.endThinking()];
      }
      if (block?.kind === 'tool') {
        this.contentBlocks.delete(index);
        const input = block.json && block.json.trim().length > 0 ? parseJsonObject(block.json) : block.input;
        if (block.started || (block.id && this.emittedToolIds.has(block.id))) {
          return this.emitToolUpdate(block.id, block.name, input, 'claude-cli', false);
        }
        return this.emitTool(block.id, block.name, input);
      }
      return [];
    }
    if (inner.type === 'message_delta') {
      const stats = contextStatsEvent(inner, this.meta());
      return stats ? [stats] : [];
    }
    if (inner.type === 'message_stop') {
      const events = [];
      this.contentBlocks.clear();
      if (this.thinkingOpen) events.push(this.endThinking());
      events.push(this.withSession({ type: 'model_end', model: this.model, source: 'claude-cli' }));
      return events;
    }
    return [];
  }

  ensureTurn() {
    if (this.turnOpen) return [];
    this.turnOpen = true;
    return [this.withSession({ type: 'turn_start', source: 'claude-cli' })];
  }

  startThinking() {
    if (this.thinkingOpen) return this.withSession({ type: 'thinking_delta', text: '', source: 'claude-cli' });
    this.thinkingOpen = true;
    this.thinkingStartedAt = Date.now();
    return this.withSession({ type: 'thinking_start', source: 'claude-cli' });
  }

  endThinking() {
    if (!this.thinkingOpen) return this.withSession({ type: 'thinking_end', source: 'claude-cli' });
    const durationMs = Math.max(0, Date.now() - this.thinkingStartedAt);
    this.thinkingOpen = false;
    this.thinkingStartedAt = 0;
    return this.withSession({ type: 'thinking_end', durationMs, source: 'claude-cli' });
  }

  emitTool(id, name, input, source = 'claude-cli') {
    const toolId = stringValue(id);
    if (toolId && this.completedToolIds.has(toolId)) return [];
    if (toolId && this.emittedToolIds.has(toolId)) return this.emitToolUpdate(toolId, name, input, source);
    if (toolId) this.emittedToolIds.add(toolId);
    if (toolId) this.blocks.set(toolId, { kind: 'tool', id: toolId, name: stringValue(name || 'tool'), input: parseJsonObject(input) });
    return [this.withSession({
      type: 'tool_start',
      tool: stringValue(name || 'tool'),
      toolCallId: toolId || undefined,
      input: parseJsonObject(input),
      source,
    })];
  }

  emitToolStart(id, name, input, source = 'claude-cli') {
    const toolId = stringValue(id);
    if (toolId && (this.emittedToolIds.has(toolId) || this.completedToolIds.has(toolId))) return [];
    if (toolId) this.emittedToolIds.add(toolId);
    if (toolId) this.blocks.set(toolId, { kind: 'tool', id: toolId, name: stringValue(name || 'tool'), input: parseJsonObject(input) });
    return [this.withSession({
      type: 'tool_start',
      tool: stringValue(name || 'tool'),
      ...(toolId ? { toolCallId: toolId } : {}),
      input: parseJsonObject(input),
      source,
    })];
  }

  emitToolUpdate(id, name, input, source = 'claude-cli', partial = false) {
    const toolId = stringValue(id);
    if (toolId && this.completedToolIds.has(toolId)) return [];
    if (toolId) this.blocks.set(toolId, { kind: 'tool', id: toolId, name: stringValue(name || 'tool'), input: parseJsonObject(input) });
    return [this.withSession({
      type: 'tool_update',
      tool: stringValue(name || 'tool'),
      ...(toolId ? { toolCallId: toolId } : {}),
      input: parseJsonObject(input),
      ...(partial ? { partial: true } : {}),
      source,
    })];
  }

  clearToolInput(id) {
    if (!id) return;
    this.streamToolInputs.delete(id);
    for (const [index, block] of this.contentBlocks) {
      if (block.kind === 'tool' && block.id === id) this.contentBlocks.delete(index);
    }
  }

  completeTool(id) {
    if (!id) return;
    this.blocks.delete(id);
    this.clearToolInput(id);
    // Keep a turn-scoped tombstone so delayed input cannot reopen a result.
    this.completedToolIds.add(id);
  }

  meta() {
    return { sessionId: this.sessionId, provider: this.provider || 'anthropic', model: this.model };
  }

  withSession(event) {
    if (!this.sessionId || event.sessionId) return event;
    return { ...event, sessionId: this.sessionId };
  }

  resetTurn() {
    this.turnOpen = false;
    this.thinkingOpen = false;
    this.thinkingStartedAt = 0;
    this.assistantText = '';
    this.contentBlocks.clear();
    this.blocks.clear();
    this.streamToolInputs.clear();
    this.emittedToolIds.clear();
    this.completedToolIds.clear();
  }
}

module.exports = { AgentEventAdapter, normalizeCliEvent, contextStatsEvent, textFromContent };
