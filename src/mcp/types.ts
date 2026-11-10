export type McpStdioServerConfig = {
  name: string;
  transport?: 'stdio';
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
  enabled: boolean;
};

export type McpStreamableHttpServerConfig = {
  name: string;
  transport: 'streamable-http';
  url: string;
  /** Non-secret headers such as tenant or organization identifiers. */
  headers: Record<string, string>;
  /** Environment variable containing a bearer token; the token never enters the manifest. */
  authEnv?: string;
  enabled: boolean;
};

export type McpServerConfig = McpStdioServerConfig | McpStreamableHttpServerConfig;

export type McpConfig = {
  servers: McpServerConfig[];
};

export type McpToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  openWorldHint?: boolean;
};

export type McpToolDescriptor = {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: McpToolAnnotations;
};

export type McpJsonRpcRequest = {
  jsonrpc: '2.0';
  id: number | string;
  method: string;
  params?: unknown;
};

export type McpJsonRpcNotification = {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
};

export type McpJsonRpcResponse = {
  jsonrpc: '2.0';
  id: number | string | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

export type McpServerStatus = {
  name: string;
  enabled: boolean;
  connected: boolean;
  toolCount: number;
  error?: string;
  /** Non-fatal load problems, e.g. tool names skipped because they collided. */
  warning?: string;
  transport?: 'stdio' | 'streamable-http';
  command: string;
};

export type McpConnection = {
  readonly name: string;
  getTools(): McpToolDescriptor[];
  getLastError?(): string | undefined;
  isConnected?(): boolean;
  connect(): Promise<void>;
  callTool(name: string, args: Record<string, unknown>, timeoutMs?: number): Promise<McpToolsCallResult>;
  close(): Promise<void>;
};

export type McpContentBlock = {
  type: string;
  text?: string;
};

export type McpToolsCallResult = {
  content?: McpContentBlock[];
  isError?: boolean;
  structuredContent?: unknown;
};
