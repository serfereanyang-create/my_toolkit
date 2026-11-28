import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Agent } from 'undici';
import type { McpConnection, McpJsonRpcNotification, McpJsonRpcRequest, McpJsonRpcResponse, McpStreamableHttpServerConfig, McpToolDescriptor, McpToolsCallResult } from './types.js';

const PROTOCOL_VERSION = '2024-11-05';
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_CALL_TIMEOUT_MS = 60_000;
/** A server that keeps handing back cursors must not keep us here forever. */
const MAX_LIST_PAGES = 100;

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
type PinnedAddress = { address: string; family: 4 | 6 };
type ValidatedTarget = { url: string; pinned?: PinnedAddress };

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
    // A reconnect must not inherit the previous session: per the spec the
    // server treats an unknown Mcp-Session-Id as 404, and reusing a dead one
    // made every retry fail the same way.
    this.sessionId = undefined;
    try {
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
    this.sessionId = undefined;
    for (const controller of this.controllers) controller.abort(new Error(`MCP server ${this.name} closed`));
    this.controllers.clear();
  }

  private async listAllTools(): Promise<McpToolDescriptor[]> {
    const tools: McpToolDescriptor[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    do {
      if (++pages > MAX_LIST_PAGES) throw new Error(`MCP tools/list exceeded ${MAX_LIST_PAGES} pages`);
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
      const next = typeof result.nextCursor === 'string' && result.nextCursor ? result.nextCursor : undefined;
      if (next && seen.has(next)) throw new Error('MCP tools/list repeated a cursor');
      if (next) seen.add(next);
      cursor = next;
    } while (cursor);
    return tools;
  }

  private async notify(message: McpJsonRpcNotification): Promise<void> {
    await this.send(message, DEFAULT_TIMEOUT_MS, false);
  }

  private async request(method: string, params: unknown, timeoutMs: number, allowSessionRetry = true): Promise<unknown> {
    const message: McpJsonRpcRequest = { jsonrpc: '2.0', id: this.nextId++, method, params };
    let response: ParsedResponse;
    try {
      response = await this.send(message, timeoutMs, true);
    } catch (error) {
      // The server dropped our session (404). Per the spec the client starts a
      // fresh one instead of replaying every future call against a dead id.
      if (allowSessionRetry && error instanceof McpSessionExpiredError && method !== 'initialize') {
        this.sessionId = undefined;
        await this.request('initialize', {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'aicode', version: '0.1.0' },
        }, this.initializeTimeoutMs, false);
        await this.notify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
        return this.request(method, params, timeoutMs, false);
      }
      throw error;
    }
    if (response.message.error) throw new Error(response.message.error.message || `MCP error ${response.message.error.code}`);
    return response.message.result;
  }

  private async send(message: McpJsonRpcRequest | McpJsonRpcNotification, timeoutMs: number, expectResponse: boolean): Promise<ParsedResponse> {
    if (this.closed) throw new Error(`MCP server ${this.name} is closed`);
    const controller = new AbortController();
    this.controllers.add(controller);
    const timer = setTimeout(() => controller.abort(new Error(`MCP ${this.name} request timed out after ${timeoutMs}ms`)), timeoutMs);
    let dispatcher: Agent | undefined;
    try {
      // The DNS lookup happens inside the timeout window and its result is
      // pinned for the connection: validating a name and then letting fetch
      // resolve it again is a rebinding window.
      const target = await withAbort(validateRemoteUrl(this.server.url, this.allowLocalhost), controller.signal);
      dispatcher = target.pinned ? agentFor(target.pinned) : undefined;
      const response = await this.fetchImpl(target.url, {
        method: 'POST',
        redirect: 'manual',
        signal: controller.signal,
        ...(dispatcher ? { dispatcher } : {}),
        headers: {
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
          ...this.server.headers,
          ...(this.server.authEnv ? { Authorization: `Bearer ${requiredAuthToken(this.server.authEnv)}` } : {}),
          ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}),
        },
        body: JSON.stringify(message),
      } as RequestInit);
      // Only a successful response may assign a session. Error and redirect
      // responses carry attacker-controlled headers too; adopting them let a
      // 302 poison every later request.
      const sessionId = response.ok ? response.headers.get('mcp-session-id') ?? undefined : undefined;
      if (sessionId) this.sessionId = sessionId;
      if (response.status >= 300 && response.status < 400) {
        try { await response.body?.cancel(); } catch { /* ignore */ }
        throw new Error(`MCP remote redirect refused: ${response.status}`);
      }
      if (!response.ok) {
        const detail = (await boundedText(response)).slice(0, 500);
        if (response.status === 404 && this.sessionId) throw new McpSessionExpiredError(`MCP remote HTTP 404: ${detail}`);
        throw new Error(`MCP remote HTTP ${response.status}: ${detail}`);
      }
      if (!expectResponse) {
        try { await response.body?.cancel(); } catch { /* ignore */ }
        return { message: { jsonrpc: '2.0', id: null, result: undefined }, sessionId };
      }
      if (response.status === 202 || response.status === 204) {
        try { await response.body?.cancel(); } catch { /* ignore */ }
        throw new Error(`MCP remote answered ${response.status} to a request that requires a result`);
      }
      return { ...(await parseResponse(response, 'id' in message ? message.id : null)), sessionId };
    } catch (error) {
      if (controller.signal.aborted && controller.signal.reason instanceof Error) throw controller.signal.reason;
      throw error instanceof Error ? error : new Error(String(error));
    } finally {
      clearTimeout(timer);
      this.controllers.delete(controller);
      if (dispatcher) await dispatcher.close().catch(() => undefined);
    }
  }
}

class McpSessionExpiredError extends Error {}

export function createMcpHttpClient(options: McpHttpClientOptions) {
  return new McpHttpClient(options);
}

async function parseResponse(response: Response, expectedId: number | string | null): Promise<ParsedResponse> {
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  if (contentType.includes('text/event-stream')) {
    return parseSse(response, expectedId);
  }
  const text = await boundedText(response);
  const parsed = parseJsonRpcMessage(text);
  if (!isJsonRpcResponse(parsed)) throw new Error('invalid MCP JSON-RPC response: missing id');
  if (expectedId !== null && parsed.id !== expectedId) throw new Error(`MCP response id mismatch: expected ${String(expectedId)}, got ${String(parsed.id)}`);
  return { message: parsed };
}

async function parseSse(response: Response, expectedId: number | string | null): Promise<ParsedResponse> {
  if (!response.body) throw new Error('MCP SSE response has no body');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let received = 0;
  const handle = (event: string): ParsedResponse | undefined => {
    const data = event.split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n');
    if (!data || data === '[DONE]') return undefined;
    const parsed = parseJsonRpcMessage(data);
    // Servers may interleave notifications (progress, list_changed) before the
    // response. They carry no id and are not an error.
    if (!isJsonRpcResponse(parsed)) return undefined;
    if (expectedId === null || parsed.id === expectedId) return { message: parsed };
    return undefined;
  };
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
        const matched = handle(event);
        if (matched) return matched;
      }
    }
    // A server that closes without the terminating blank line still sent the
    // event; dropping it made otherwise compliant streams unusable.
    const tail = decoder.decode();
    if (tail) buffer += tail;
    const matched = handle(buffer);
    if (matched) return matched;
    throw new Error('MCP SSE response ended before the matching JSON-RPC response');
  } finally {
    try { await reader.cancel(); } catch { /* ignore */ }
  }
}

function parseJsonRpcMessage(text: string): Record<string, unknown> {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch (error) { throw new Error(`invalid MCP JSON response: ${error instanceof Error ? error.message : String(error)}`); }
  if (!isRecord(parsed) || parsed.jsonrpc !== '2.0') throw new Error('invalid MCP JSON-RPC response');
  return parsed;
}

function isJsonRpcResponse(message: Record<string, unknown>): message is Record<string, unknown> & McpJsonRpcResponse {
  return 'id' in message && (message.id === null || typeof message.id === 'number' || typeof message.id === 'string');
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

function agentFor(pinned: PinnedAddress): Agent {
  return new Agent({
    connect: {
      // Pin the address that was validated. Without this, fetch resolves the
      // name a second time and a short-TTL record can point somewhere else.
      lookup: (_hostname, _options, callback) => callback(null, pinned.address, pinned.family),
    },
  });
}

function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

async function validateRemoteUrl(raw: string, allowLocalhost: boolean): Promise<ValidatedTarget> {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('MCP remote URL is invalid'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('MCP remote URL must use http or https');
  if (url.username || url.password) throw new Error('MCP remote URL must not contain credentials');
  // WHATWG keeps the brackets on an IPv6 literal host.
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (allowLocalhost) return { url: url.toString(), ...(isIP(host) ? { pinned: pinnedFromLiteral(host) } : {}) };
  if (isPrivateHost(host)) throw new Error('MCP remote URL targets a loopback, private, link-local, or metadata address');
  const addresses = await lookup(host, { all: true, verbatim: true });
  if (addresses.length === 0 || addresses.some((entry) => isPrivateAddress(entry.address))) {
    throw new Error('MCP remote URL resolves to a loopback, private, link-local, or metadata address');
  }
  const first = addresses[0]!;
  const family: 4 | 6 = first.family === 6 ? 6 : 4;
  return { url: url.toString(), pinned: { address: first.address, family } };
}

function pinnedFromLiteral(host: string): PinnedAddress {
  return { address: host, family: isIP(host) === 6 ? 6 : 4 };
}

function isPrivateHost(host: string) {
  return host === 'localhost' || host.endsWith('.localhost') || host === 'metadata.google.internal' || isPrivateAddress(host);
}

/**
 * Block everything that is not global unicast. A blacklist of "known private"
 * ranges missed CGNAT, benchmarking, multicast, reserved, NAT64 and 6to4 —
 * every one of which can reach a host or a relay.
 */
export function isPrivateAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return isBlockedIpv4(address);
  if (version === 6) return isBlockedIpv6(address);
  return false;
}

const IPV4_BLOCKED: Array<[string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

function ipv4ToInt(value: string): number {
  const parts = value.split('.').map(Number);
  return (((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0);
}

function isBlockedIpv4(value: string): boolean {
  const ip = ipv4ToInt(value);
  return IPV4_BLOCKED.some(([network, bits]) => {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (ip & mask) >>> 0 === (ipv4ToInt(network) & mask) >>> 0;
  });
}

function expandIpv6(value: string): number[] | undefined {
  let text = value.toLowerCase();
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  const [headText, tailText] = text.split('::');
  const toParts = (segment: string | undefined): string[] => (segment ? segment.split(':').filter((part) => part !== '') : []);
  let head = toParts(headText);
  let tail = toParts(tailText);
  const expandTail = (parts: string[]): string[] => {
    const last = parts[parts.length - 1];
    if (last && last.includes('.')) {
      const v4 = last.split('.').map(Number);
      if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return parts;
      return [...parts.slice(0, -1), ((v4[0]! << 8) | v4[1]!).toString(16), ((v4[2]! << 8) | v4[3]!).toString(16)];
    }
    return parts;
  };
  head = expandTail(head);
  tail = expandTail(tail);
  if (text.includes('::')) {
    const missing = 8 - head.length - tail.length;
    if (missing < 0) return undefined;
    head = [...head, ...Array<string>(missing).fill('0'), ...tail];
    tail = [];
  }
  const parts = [...head, ...tail];
  if (parts.length !== 8) return undefined;
  const numbers = parts.map((part) => parseInt(part, 16));
  return numbers.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff) ? undefined : numbers;
}

function isBlockedIpv6(value: string): boolean {
  const hextets = expandIpv6(value);
  if (!hextets) return true;
  const first = hextets[0]!;
  const embeddedV4 = (high: number, low: number) => `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
  const last32 = () => embeddedV4(hextets[6]!, hextets[7]!);
  // Unspecified, loopback.
  if (hextets.every((h) => h === 0)) return true;
  if (hextets.slice(0, 7).every((h) => h === 0) && hextets[7] === 1) return true;
  // NAT64 64:ff9b::/96 and IPv4-mapped ::ffff:0:0/96 carry an IPv4 target.
  if (first === 0x64 && hextets[1] === 0xff9b && hextets.slice(2, 6).every((h) => h === 0)) return isBlockedIpv4(last32());
  if (first === 0 && hextets.slice(1, 5).every((h) => h === 0) && hextets[5] === 0xffff) return isBlockedIpv4(last32());
  // 6to4 2002::/16 embeds the IPv4 address in hextets 1-2.
  if (first === 0x2002) return isBlockedIpv4(embeddedV4(hextets[1]!, hextets[2]!));
  // Teredo 2001::/32 tunnels IPv4 and is not routable as global unicast here.
  if (first === 0x2001 && hextets[1] === 0) return true;
  // Documentation 2001:db8::/32.
  if (first === 0x2001 && hextets[1] === 0xdb8) return true;
  // Discard-only 100::/64.
  if (first === 0x100 && hextets.slice(1, 4).every((h) => h === 0)) return true;
  // Unique-local fc00::/7, link-local fe80::/10, deprecated site-local fec0::/10.
  if ((first & 0xfe00) === 0xfc00) return true;
  if ((first & 0xffc0) === 0xfe80) return true;
  if ((first & 0xffc0) === 0xfec0) return true;
  // Multicast ff00::/8.
  if ((first & 0xff00) === 0xff00) return true;
  return false;
}

function positiveTimeout(value: number | undefined, fallback: number) {
  if (!Number.isFinite(value) || (value ?? 0) <= 0) return fallback;
  return Math.min(Math.floor(value!), 120_000);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
