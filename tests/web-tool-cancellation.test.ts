import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { fetchUrlTool, downloadFileTool, httpPostTool } from '../src/tools/web.js';
import { webSearchTool } from '../src/tools/search-web.js';
import type { ToolContext, ToolResult } from '../src/tools/types.js';
import { configureNetworkProxy } from '../src/utils/net.js';

const rows: Array<{ name: string; execute: (context: ToolContext) => Promise<ToolResult> }> = [
  { name: fetchUrlTool.name, execute: (context) => fetchUrlTool.execute({ url: 'https://example.test/page' }, context) },
  { name: webSearchTool.name, execute: (context) => webSearchTool.execute({ query: 'test search', url: 'https://example.test/search', limit: 3 }, context) },
  { name: downloadFileTool.name, execute: (context) => downloadFileTool.execute({ url: 'https://example.test/file', to: 'download.bin', maxBytes: 1024 }, context) },
  { name: httpPostTool.name, execute: (context) => httpPostTool.execute({ url: 'https://example.test/post', body: '{}', contentType: 'application/json' }, context) },
];

async function withNetworkStub(run: () => Promise<void>) {
  const originalFetch = globalThis.fetch;
  const names = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];
  const saved = names.map((name) => [name, process.env[name]] as const);
  for (const name of names) delete process.env[name];
  configureNetworkProxy(null);
  try { await run(); } finally {
    globalThis.fetch = originalFetch;
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
}

for (const { name, execute } of rows) {
  test(`${name} propagates a running task cancellation into its HTTP request`, async () => {
    await withNetworkStub(async () => {
      const root = await mkdtemp(join(tmpdir(), 'yoy-web-cancel-'));
      const controller = new AbortController();
      let requestSignal: AbortSignal | null | undefined;
      let release!: () => void;
      let started!: () => void;
      const entered = new Promise<void>((resolve) => { started = resolve; });
      const pending = new Promise<Response>((resolve, reject) => {
        release = () => resolve(new Response('payload', { headers: { 'content-type': 'text/plain' } }));
        globalThis.fetch = async (_url, options) => {
          requestSignal = options?.signal;
          requestSignal?.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true });
          started();
          return pending;
        };
      });
      try {
        const resultPromise = execute({ workspaceRoot: root, approval: 'auto', signal: controller.signal });
        await entered;
        controller.abort(new Error('User stopped this task'));
        const propagated = requestSignal?.aborted;
        release(); // Ensure a broken implementation cannot hang this test.
        const result = await resultPromise;
        assert.equal(propagated, true, 'the actual request must receive the task stop');
        assert.equal(result.ok, false);
        assert.equal(result.outcome, 'cancelled');
        assert.doesNotMatch(result.output, /timed out/);
      } finally { await rm(root, { recursive: true, force: true }); }
    });
  });

  test(`${name} sends no request when its context was already cancelled`, async () => {
    await withNetworkStub(async () => {
      let calls = 0;
      globalThis.fetch = async () => { calls += 1; return new Response('payload'); };
      const controller = new AbortController();
      controller.abort();
      const root = await mkdtemp(join(tmpdir(), 'yoy-web-pre-cancel-'));
      try {
        const result = await execute({ workspaceRoot: root, approval: 'auto', signal: controller.signal });
        assert.equal(calls, 0);
        assert.equal(result.outcome, 'cancelled');
      } finally { await rm(root, { recursive: true, force: true }); }
    });
  });
}

test('download_file does not overwrite a file when cancelled during checkpoint preparation', async () => {
  await withNetworkStub(async () => {
    const root = await mkdtemp(join(tmpdir(), 'yoy-download-cancel-'));
    const target = join(root, 'existing.txt');
    await writeFile(target, 'keep original');
    const controller = new AbortController();
    globalThis.fetch = async () => new Response('replacement');
    let confirmations = 0;
    const context: ToolContext = {
      workspaceRoot: root, approval: 'auto', signal: controller.signal,
      checkpoints: {
        async beforeWrite() { controller.abort(); return undefined; },
        async confirm() { confirmations += 1; },
      } as unknown as ToolContext['checkpoints'],
    };
    try {
      const result = await downloadFileTool.execute({ url: 'https://example.test/file', to: 'existing.txt', maxBytes: 1024 }, context);
      assert.equal(await readFile(target, 'utf8'), 'keep original');
      assert.equal(confirmations, 0);
      assert.equal(result.outcome, 'cancelled');
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

test('fetch_url cancels a real HTTP response while its body is still streaming', async () => {
  await withNetworkStub(async () => {
    let bodyRead!: () => void;
    const received = new Promise<void>((resolve) => { bodyRead = resolve; });
    const actualFetch = globalThis.fetch;
    globalThis.fetch = async (...args) => {
      const response = await actualFetch(...args);
      const body = response.body;
      if (body) {
        const getReader = body.getReader.bind(body);
        Object.defineProperty(body, 'getReader', { value: () => {
          const reader = getReader();
          const read = reader.read.bind(reader);
          reader.read = async () => {
            const chunk = await read();
            if (!chunk.done) bodyRead(); // Observe the tool reading the actual HTTP body.
            return chunk;
          };
          return reader;
        } });
      }
      return response;
    };
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.write('partial body');
    });
    await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const controller = new AbortController();
    let deadline: NodeJS.Timeout | undefined;
    const bounded = new Promise<never>((_resolve, reject) => {
      deadline = setTimeout(() => reject(new Error('HTTP cancellation did not settle within 3 seconds')), 3000);
    });
    try {
      const pending = fetchUrlTool.execute({ url: `http://127.0.0.1:${address.port}/stream` }, {
        workspaceRoot: '.', approval: 'auto', signal: controller.signal,
      });
      await Promise.race([received, bounded]);
      controller.abort(new Error('Stop streaming'));
      const result = await Promise.race([pending, bounded]);
      assert.equal(result.ok, false);
      assert.equal(result.outcome, 'cancelled');
    } finally {
      clearTimeout(deadline);
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
