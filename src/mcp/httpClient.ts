import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { McpConnection, McpJsonRpcNotification, McpJsonRpcRequest, McpJsonRpcResponse, McpStreamableHttpServerConfig, McpToolDescriptor, McpToolsCallResult } from './types.js';

const PROTOCOL_VERSION = '2024-11-05';
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_CALL_TIMEOUT_MS = 60_000;

export type McpHttpClientOptions = {
  workspaceRoot: string;
  server: McpStreamableHttpServerConfig;
  initializeTimeoutMs?: number;
  listTimeoutMs?: number;
  callTimeoutMs?: number;
  /** Test-only escape hatch for an isolated loopback fixture. */
  allowLocalhost?: boolean;
  fetchImpl?: typeof fetch;
};

type ParsedResponse = { message: McpJsonRpcResponse; sessionId?: string };

export class McpHttpClient implements McpConnection {
  readonly name: string;
  private readonly server: McpStreamableHttpServerConfig;
  private readonly initializeTimeoutMs: number;
  private readonly listTimeoutMs: number;
  private readonly callTimeoutMs: number;
  private readonly allowLocalhost: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly controllers = new Set<AbortController>();
  private tools: McpToolDescriptor[] = [];
  private sessionId: string | undefined;
  private connected = false;
  private closed = false;
  private lastError: string | undefined;
  private nextId = 1;

  constructor(options: McpHttpClientOptions) {
    this.name = options.server.name;
    this.server = options.server;
    this.initializeTimeoutMs = positiveTimeout(options.initializeTimeoutMs, DEFAULT_TIMEOUT_MS);
    this.listTimeoutMs = positiveTimeout(options.listTimeoutMs, DEFAULT_TIMEOUT_MS);
    this.callTimeoutMs = positiveTimeout(options.callTimeoutMs, DEFAULT_CALL_TIMEOUT_MS);
    this.allowLocalhost = options.allowLocalhost === true;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  getTools() { return this.tools.slice(); }
  getLastError() { return this.lastError; }
  isConnected() { return this.connected && !this.closed; }

  async connect(): Promise<void> {
    if (!this.server.enabled) throw new Error(`MCP server ${this.name} is disabled`);
    this.closed = false;
    this.connected = false;
    try {
      await validateRemoteUrl(this.server.url, this.allowLocalhost);
      await this.request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'aicode', version: '0.1.0' },
      }, this.initializeTimeoutMs);
      await this.notify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
      this.tools = await this.listAllTools();
      this.connected = true;
      this.lastError = undefined;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.connected = false;
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  async callTool(name: string, args: Record<string, unknown>, timeoutMs = this.callTimeoutMs): Promise<McpToolsCallResult> {
    const result = await this.request('tools/call', { name, arguments: args }, positiveTimeout(timeoutMs, this.callTimeoutMs));
    if (!isRecord(result)) return { content: [{ type: 'text', text: String(result) }] };
    return result as McpToolsCallResult;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.connected = false;
    for (const controller of this.controllers) controller.abort(new Error(`MCP server ${this.name} closed`));
    this.controllers.clear();
  }

  private async listAllTools(): Promise<McpToolDescriptor[]> {
    const tools: McpToolDescriptor[] = [];
    let cursor: string | undefined;
    do {
      const result = await this.request('tools/list', cursor ? { cursor } : {}, this.listTimeoutMs);
      if (!isRecord(result) || !Array.isArray(result.tools)) break;
      for (const item of result.tools) {
        if (!isRecord(item) || typeof item.name !== 'string') continue;
        tools.push({
          name: item.name,
          description: typeof item.description === 'string' ? item.description : undefined,
          inputSchema: isRecord(item.inputSchema) ? item.inputSchema : undefined,
          annotations: isRecord(item.annotations)
            ? {
                readOnlyHint: item.annotations.readOnlyHint === true,
                destructiveHint: item.annotations.destructiveHint === true,
                openWorldHint: item.annotations.openWorldHint === true,
              }
            : undefined,
        });
      }
      cursor = typeof result.nextCursor === 'string' && result.nextCursor ? result.nextCursor : undefined;
    } while (cursor);
    return tools;
  }

  private async notify(message: McpJsonRpcNotification): Promise<void> {
    await this.send(message, DEFAULT_TIMEOUT_MS, false);
  }

  private async request(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    const response = await this.send({ jsonrpc: '2.0', id: this.nextId++, method, params }, timeoutMs, true);
    if (response.message.error) throw new Error(response.message.error.message || `MCP error ${response.message.error.code}`);
    return response.message.result;
  }

  private async send(message: McpJsonRpcRequest | McpJsonRpcNotification, timeoutMs: number, expectResponse: boolean): Promise<ParsedResponse> {
    if (this.closed) throw new Error(`MCP server ${this.name} is closed`);
    const url = await validateRemoteUrl(this.server.url, this.allowLocalhost);
    const controller = new AbortController();
    this.controllers.add(controller);
    const timer = setTimeout(() => controller.abort(new Error(`MCP ${this.name} request timed out after ${timeoutMs}ms`)), timeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
          ...this.server.headers,
          ...(this.server.authEnv ? { Authorization: `Bearer ${requiredAuthToken(this.server.authEnv)}` } : {}),
          ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}),
        },
        body: JSON.stringify(message),
      });
      const sessionId = response.headers.get('mcp-session-id') ?? undefined;
      if (sessionId) this.sessionId = sessionId;
      if (response.status >= 300 && response.status < 400) throw new Error(`MCP remote redirect refused: ${response.status}`);
      if (!response.ok) throw new Error(`MCP remote HTTP ${response.status}: ${(await boundedText(response)).slice(0, 500)}`);
      if (!expectResponse || response.status === 202 || response.status === 204) {
        try { await response.body?.cancel(); } catch { /* ignore */ }
        return { message: { jsonrpc: '2.0', id: null, result: undefined }, sessionId };
      }
      return { ...(await parseResponse(response, 'id' in message ? message.id : null)), sessionId };
    } catch (error) {
      if (controller.signal.aborted && controller.signal.reason instanceof Error) throw controller.signal.reason;
      throw error instanceof Error ? error : new Error(String(error));
    } finally {
      clearTimeout(timer);
      this.controllers.delete(controller);
    }
  }
}

export function createMcpHttpClient(options: McpHttpClientOptions) {
  return new McpHttpClient(options);
}

async function parseResponse(response: Response, expectedId: number | string | null): Promise<ParsedResponse> {
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  if (contentType.includes('text/event-stream')) {
    return parseSse(response, expectedId);
  }
  const text = await boundedText(response);
  const parsed = parseJsonRpc(text);
  if (expectedId !== null && parsed.id !== expectedId) throw new Error(`MCP response id mismatch: expected ${String(expectedId)}, got ${String(parsed.id)}`);
  return { message: parsed };
}

async function parseSse(response: Response, expectedId: number | string | null): Promise<ParsedResponse> {
  if (!response.body) throw new Error('MCP SSE response has no body');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let received = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      received += chunk.value.byteLength;
      if (received > MAX_RESPONSE_BYTES) throw new Error(`MCP response exceeds ${MAX_RESPONSE_BYTES} bytes`);
      buffer += decoder.decode(chunk.value, { stream: true });
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop() ?? '';
      for (const event of events) {
        const data = event.split(/\r?\n/)
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart())
          .join('\n');
        if (!data || data === '[DONE]') continue;
        const parsed = parseJsonRpc(data);
        if (expectedId === null || parsed.id === expectedId) return { message: parsed };
      }
    }
    throw new Error('MCP SSE response ended before the matching JSON-RPC response');
  } finally {
    try { await reader.cancel(); } catch { /* ignore */ }
  }
}

function parseJsonRpc(text: string): McpJsonRpcResponse {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch (error) { throw new Error(`invalid MCP JSON response: ${error instanceof Error ? error.message : String(error)}`); }
  if (!isRecord(parsed) || parsed.jsonrpc !== '2.0' || !('id' in parsed)) throw new Error('invalid MCP JSON-RPC response');
  return parsed as McpJsonRpcResponse;
}

async function boundedText(response: Response): Promise<string> {
  if (!response.body) return response.text();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let total = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > MAX_RESPONSE_BYTES) throw new Error(`MCP response exceeds ${MAX_RESPONSE_BYTES} bytes`);
      chunks.push(decoder.decode(chunk.value, { stream: true }));
    }
    chunks.push(decoder.decode());
    return chunks.join('');
  } finally {
    try { await reader.cancel(); } catch { /* ignore */ }
  }
}

function requiredAuthToken(envName: string) {
  const value = process.env[envName];
  if (!value) throw new Error(`MCP auth environment variable ${envName} is not set`);
  return value;
}

async function validateRemoteUrl(raw: string, allowLocalhost: boolean): Promise<string> {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('MCP remote URL is invalid'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('MCP remote URL must use http or https');
  if (url.username || url.password) throw new Error('MCP remote URL must not contain credentials');
  if (!allowLocalhost) {
    const host = url.hostname.toLowerCase();
    if (isPrivateHost(host)) throw new Error('MCP remote URL targets a loopback, private, link-local, or metadata address');
    const addresses = await lookup(host, { all: true, verbatim: true });
    if (addresses.length === 0 || addresses.some((address) => isPrivateAddress(address.address))) {
      throw new Error('MCP remote URL resolves to a loopback, private, link-local, or metadata address');
    }
  }
  return url.toString();
}

function isPrivateHost(host: string) {
  return host === 'localhost' || host.endsWith('.localhost') || host === 'metadata.google.internal' || isPrivateAddress(host);
}

function isPrivateAddress(address: string) {
  const version = isIP(address);
  if (version === 4) {
    const [a, b] = address.split('.').map(Number);
    return a === 10 || a === 127 || (a === 169 && b === 254) || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (version === 6) {
    const normalized = address.toLowerCase();
    if (normalized.startsWith('::ffff:')) return isPrivateAddress(normalized.slice(7));
    return normalized === '::1' || normalized.startsWith('fc') || normalized.startsWith('fd') || normalized.startsWith('fe8') || normalized.startsWith('fe9') || normalized.startsWith('fea') || normalized.startsWith('feb');
  }
  return false;
}

function positiveTimeout(value: number | undefined, fallback: number) {
  if (!Number.isFinite(value) || (value ?? 0) <= 0) return fallback;
  return Math.min(Math.floor(value!), 120_000);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
