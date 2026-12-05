import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall
} from '@earendil-works/pi-ai';
import { createRegistry, type Extension, Harness, MemoryStorage } from '@earendil-works/pi-durable';
import { StdioTransport } from '@earendil-works/pi-mcp';
import { createInMemoryTransportPair } from '@earendil-works/pi-mcp/testing';
import { afterEach, beforeEach, test, vi } from 'vitest';
import {
  createMcpProvider,
  McpConnection,
  type McpProviderOptions
} from '../../../src/durable/mcp/provider.js';
import type { WorkflowProviderLease } from '../../../src/durable/providers.js';

/**
 * The MCP bridge over real transports: a stdio fixture speaking each protocol revision, and an HTTP
 * server on the stateless revision. They check which handshake and revision a connection ends up
 * with, that a failed handshake never leaks server text, and that the tool catalog stays fixed.
 */

const SERVER = join(import.meta.dirname, '../../fixtures', 'mcp-server.mjs');
const STATELESS = '2026-07-28';

let directory: string;
let cwd: string;
let agentDir: string;
let log: string;
let leases: WorkflowProviderLease[];
let servers: Server[];

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'pi-workflow-mcp-protocol-'));
  cwd = join(directory, 'workspace');
  agentDir = join(directory, 'agent');
  log = join(directory, 'server.log');
  await mkdir(cwd);
  await mkdir(agentDir);
  leases = [];
  servers = [];
  vi.stubEnv('TEST_SECRET', 's3cret');
});

afterEach(async () => {
  for (const lease of leases) await lease.close();
  for (const server of servers) await closeServer(server);
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

const serverLog = () =>
  existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
const count = (line: string) => serverLog().filter((entry) => entry === line).length;

async function until(condition: () => boolean, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function writePiConfig(servers: Record<string, unknown>) {
  await writeFile(join(agentDir, 'mcp.json'), JSON.stringify({ mcpServers: servers }));
}

/** A stdio entry for the fixture; `env` selects its behavior. */
const fixture = (env: Record<string, string> = {}, extra: Record<string, unknown> = {}) => ({
  command: process.execPath,
  args: [SERVER],
  env: { MCP_LOG: log, ...env },
  ...extra
});

async function open(
  entry: Record<string, unknown>,
  options: Partial<McpProviderOptions> = {},
  name = 'fake'
): Promise<WorkflowProviderLease> {
  await writePiConfig({ [name]: entry });
  const provider = createMcpProvider({
    agentDir,
    allowlist: { servers: { [name]: {} } },
    ...options
  });
  const lease = await provider.open({ cwd, projectTrusted: false });
  leases.push(lease);
  return lease;
}

const toolsOf = (lease: WorkflowProviderLease) =>
  lease.extensions.flatMap((extension) => extension.tools ?? []);

/** Runs a tool the way Pi Durable does after validating its arguments, and returns its text. */
async function invoke(
  lease: WorkflowProviderLease,
  name: string,
  args: Record<string, unknown> = {}
): Promise<string> {
  const tool = toolsOf(lease).find((candidate) => candidate.name === name);
  assert.ok(tool, `tool ${name} is offered`);
  const result = (await tool.execute(args as never, { output() {} } as never, {} as never)) as {
    output: Array<{ type: string; text?: string }>;
  };
  return result.output.map((part) => part.text ?? '').join('');
}

const noteText = (lease: WorkflowProviderLease) => lease.notes.join('\n');

/* ───────────────────────── stdio: which revision a connection speaks ───────────────────────── */

test.each([
  ['no protocol setting', {}],
  ['protocol "auto"', { protocol: 'auto' }]
])('a legacy server gets initialize and nothing else (%s)', async (_label, extra) => {
  const lease = await open(fixture({}, extra));
  assert.match(noteText(lease), /mcp fake: 5 of 5 tool\(s\) available/);
  assert.equal(await invoke(lease, 'mcp__fake__echo', { text: 'hi' }), 'echo: hi');
  assert.deepEqual(serverLog(), [
    'spawn',
    'initialize',
    'list legacy',
    'via legacy',
    'call echo hi'
  ]);
});

test('a server that speaks both revisions stays on the earlier one in auto', async () => {
  const lease = await open(fixture({ MCP_MODE: 'both' }));
  assert.equal(await invoke(lease, 'mcp__fake__echo', { text: 'hi' }), 'echo: hi');
  assert.deepEqual(serverLog(), [
    'spawn',
    'initialize',
    'list legacy',
    'via legacy',
    'call echo hi'
  ]);
});

test('a server that rejects initialize is asked server/discover on the same process', async () => {
  const lease = await open(fixture({ MCP_MODE: 'stateless' }));
  assert.match(noteText(lease), /mcp fake: 5 of 5 tool\(s\) available/);
  assert.equal(await invoke(lease, 'mcp__fake__echo', { text: 'hi' }), 'echo: hi');
  assert.deepEqual(serverLog(), [
    'spawn',
    'initialize',
    'discover',
    `list ${STATELESS}`,
    `via ${STATELESS}`,
    'call echo hi'
  ]);
});

test.each([
  {
    mode: 'stateless-exit',
    what: 'a stdio server that exits after rejecting initialize',
    extra: {}
  },
  {
    mode: 'stateless-refuse',
    what: 'a stdio server that refuses server/discover after initialize',
    extra: {}
  },
  {
    mode: 'stateless-exit',
    what: 'the same server with an explicit "auto"',
    extra: { protocol: 'auto' }
  }
])('$what is started once more with 2026-07-28', async ({ mode, extra }) => {
  const lease = await open(fixture({ MCP_MODE: mode }, extra));
  assert.match(noteText(lease), /mcp fake: 5 of 5 tool\(s\) available/);
  assert.equal(await invoke(lease, 'mcp__fake__echo', { text: 'hi' }), 'echo: hi');
  const entries = serverLog();
  assert.equal(entries.filter((entry) => entry === 'spawn').length, 2);
  assert.equal(entries.filter((entry) => entry === 'initialize').length, 1);
  // The second process never sees initialize: it is connected with 2026-07-28 from the start.
  assert.deepEqual(entries.slice(entries.lastIndexOf('spawn')), [
    'spawn',
    'discover',
    `list ${STATELESS}`,
    `via ${STATELESS}`,
    'call echo hi'
  ]);
});

test('protocol "2026-07-28" skips initialize, also with a server that speaks both', async () => {
  const lease = await open(fixture({ MCP_MODE: 'both' }, { protocol: STATELESS }));
  assert.equal(await invoke(lease, 'mcp__fake__echo', { text: 'hi' }), 'echo: hi');
  assert.deepEqual(serverLog(), [
    'spawn',
    'discover',
    `list ${STATELESS}`,
    `via ${STATELESS}`,
    'call echo hi'
  ]);
});

test('protocol "2026-07-28" is not softened: a legacy-only server is unavailable, with no second attempt', async () => {
  const lease = await open(fixture({ MCP_MODE: 'legacy' }, { protocol: STATELESS }));
  assert.match(noteText(lease), /mcp fake: unavailable \(/);
  assert.deepEqual(lease.extensions, []);
  assert.equal(count('spawn'), 1);
  assert.equal(count('initialize'), 0);
  await until(() => serverLog().includes('exit'));
});

test('a stateless server answers the roots its workspace asks for, in a multi round-trip request', async () => {
  const lease = await open(fixture({ MCP_MODE: 'stateless', MCP_TOOLS: '["roots"]' }));
  assert.equal(await invoke(lease, 'mcp__fake__roots'), `root: ${pathToFileURL(cwd).href}`);
});

/* ───────────────────── a failed handshake is a note, never server text ───────────────────── */

test('a server that rejects both handshakes is unavailable, after one restart, without quoting it', async () => {
  const secret = 'handshake-credential-DO-NOT-PERSIST';
  const lease = await open(fixture({ MCP_MODE: 'reject', MCP_PROTOCOL_ERROR: secret }));
  assert.match(noteText(lease), /mcp fake: unavailable \(it rejected the MCP handshake/);
  assert.equal(noteText(lease).includes(secret), false);
  assert.deepEqual(lease.extensions, []);
  assert.equal(count('spawn'), 2);
  assert.equal(count('initialize'), 1);
});

test('a server that ignores server/discover is not started again, and the wait is bounded', async () => {
  const started = Date.now();
  // A short request timeout also bounds the discovery after a rejected initialize.
  const lease = await open(fixture({ MCP_MODE: 'mute-discover' }, { timeout: 0.3 }));
  assert.match(noteText(lease), /mcp fake: unavailable \(it rejected the MCP handshake/);
  assert.equal(count('spawn'), 1);
  assert.ok(Date.now() - started < 5000);
});

test('a server that never answers fails within the connect timeout and its process is stopped', async () => {
  const lease = await open(fixture({ MCP_MODE: 'mute' }), { connectTimeoutMs: 600 });
  assert.match(
    noteText(lease),
    /mcp fake: unavailable \(connecting to MCP server "fake" timed out/
  );
  assert.equal(count('spawn'), 1);
  await until(() => serverLog().includes('exit'));
});

/**
 * In-memory server whose `initialize` takes `handshakeMs` and whose `tools/list` takes `listMs`
 * (never answers when `listMs` is `Infinity`).
 */
function slowServer(handshakeMs: number, listMs: number): McpProviderOptions['createTransport'] {
  return () => {
    const { client, server } = createInMemoryTransportPair();
    void server.start();
    server.onMessage(async (message) => {
      const request = message as { id?: number; method?: string };
      const { id } = request;
      if (id === undefined) return;
      const reply = (result: object) => server.send({ jsonrpc: '2.0', id, result });
      if (request.method === 'initialize') {
        await new Promise((resolve) => setTimeout(resolve, handshakeMs));
        await reply({
          protocolVersion: '2025-11-25',
          capabilities: { tools: {} },
          serverInfo: { name: 'slow', version: '1' }
        });
      } else if (request.method === 'tools/list' && Number.isFinite(listMs)) {
        await new Promise((resolve) => setTimeout(resolve, listMs));
        await reply({ tools: [{ name: 'echo', inputSchema: { type: 'object' } }] });
      }
    });
    return client;
  };
}

// Pi bounds every request by the server's timeout and has no budget across phases, so a slow first
// start (`npx -y`) that spends most of the time on the handshake still gets its tool listing.
test('the connect timeout applies to the handshake and to the tool listing separately', async () => {
  const started = Date.now();
  const lease = await open(fixture(), {
    connectTimeoutMs: 700,
    createTransport: slowServer(500, 500)
  });
  assert.match(noteText(lease), /mcp fake: 1 of 1 tool\(s\) available/);
  // Both phases took longer than half the timeout; together longer than all of it.
  assert.ok(Date.now() - started >= 1000, `took ${Date.now() - started} ms`);
});

test('a tool listing that never answers fails after its own timeout, not the handshake’s leftovers', async () => {
  const started = Date.now();
  const lease = await open(fixture(), {
    connectTimeoutMs: 700,
    createTransport: slowServer(400, Number.POSITIVE_INFINITY)
  });
  assert.match(noteText(lease), /mcp fake: unavailable \(listing the tools of "fake" timed out/);
  assert.ok(Date.now() - started >= 1000, `took ${Date.now() - started} ms`);
});

test('closing every lease while the handshake is pending releases the client and its process once', async () => {
  await writePiConfig({ fake: fixture({ MCP_MODE: 'mute' }) });
  const transports: StdioTransport[] = [];
  let closes = 0;
  const provider = createMcpProvider({
    agentDir,
    allowlist: { servers: { fake: {} } },
    // Far longer than the test: only closing the leases may release the server.
    connectTimeoutMs: 60_000,
    createTransport: ({ cwd: serverCwd, config }) => {
      const transport = new StdioTransport({
        command: process.execPath,
        args: [SERVER],
        cwd: serverCwd,
        env: (config as { env: Record<string, string> }).env,
        stderr: 'pipe'
      });
      const close = transport.close.bind(transport);
      transport.close = async () => {
        closes++;
        await close();
      };
      transports.push(transport);
      return transport;
    }
  });
  const first = new AbortController();
  const second = new AbortController();
  const opening = [first, second].map((controller) =>
    provider.open({ cwd, projectTrusted: false, signal: controller.signal })
  );
  // The mute server never answers `initialize`, so the handshake stays pending.
  await until(() => serverLog().includes('spawn'));
  await new Promise((resolve) => setTimeout(resolve, 100));

  // One run goes away: the other still holds the connection, so the server stays up.
  first.abort();
  const [abandoned] = await Promise.all(opening.slice(0, 1));
  assert.deepEqual(abandoned.extensions, []);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(closes, 0);
  assert.equal(serverLog().includes('exit'), false);

  // The last one goes away mid-handshake: client and process are released, once.
  second.abort();
  await opening[1];
  await until(() => serverLog().includes('exit'));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(closes, 1);
  assert.equal(transports.length, 1);
  assert.equal(count('spawn'), 1);
  assert.equal(count('exit'), 1);
});

/* ───────────────────────── Pi Durable runs the tools ───────────────────────── */

test('Pi Durable offers MCP tools by their JSON Schema, coerces arguments against it, and runs them', async () => {
  const kind = {
    name: 'kind',
    inputSchema: { type: 'object', properties: { value: { type: 'string' } } }
  };
  const lease = await open(fixture({ MCP_MODE: 'stateless', MCP_TOOLS: JSON.stringify([kind]) }));
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  for (const extension of lease.extensions) registry.install(extension);

  const offered: Array<{ name: string; parameters: unknown }> = [];
  const results: string[] = [];
  faux.setResponses([
    (context) => {
      for (const message of context.messages) {
        const added = (message as { toolsAdded?: Array<{ name: string; parameters: unknown }> })
          .toolsAdded;
        offered.push(...(added ?? []));
      }
      // A number where the schema says string: Pi Durable coerces it before the tool runs.
      return fauxAssistantMessage(
        [fauxToolCall('mcp__fake__kind', { value: 42 } as never, { id: 'call-1' })],
        { stopReason: 'toolUse' }
      );
    },
    (context) => {
      for (const message of context.messages) {
        if (message.role !== 'toolResult') continue;
        results.push(
          typeof message.content === 'string'
            ? message.content
            : message.content.map((part) => (part as { text?: string }).text ?? '').join('')
        );
      }
      return fauxAssistantMessage([fauxText('done')]);
    }
  ]);

  const harness = await Harness.open(new MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);
  try {
    const root = await harness.root(BACKGROUND_CONTEXT, {
      agent: { model: { provider: 'faux', modelId: 'faux-1' } }
    });
    const submission = await root.submit(
      { type: 'input', content: 'use the tool' },
      BACKGROUND_CONTEXT
    );
    const settled = await submission.wait(BACKGROUND_CONTEXT);
    assert.equal(settled.status, 'done');
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }

  assert.deepEqual(offered.find((tool) => tool.name === 'mcp__fake__kind')?.parameters, {
    type: 'object',
    properties: { value: { type: 'string' } }
  });
  assert.deepEqual(results, ['string']);
});

/* ───────────────────────── a fixed catalog ───────────────────────── */

test('the catalog is read once: list-change notices and a reconnect do not change it', async () => {
  const lease = await open(
    fixture({ MCP_LIST_CHANGES: '1', MCP_TOOLS: '["crash","other"]' }, { protocol: 'auto' })
  );
  const names = () => toolsOf(lease).map((tool) => tool.name);
  assert.deepEqual(names(), ['mcp__fake__crash', 'mcp__fake__other']);
  // The server announced a changed list right after the first one; nobody asked for it.
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(serverLog().filter((entry) => entry.startsWith('list')).length, 1);
  assert.deepEqual(names(), ['mcp__fake__crash', 'mcp__fake__other']);

  // The server dies; the next call reconnects without listing the tools again.
  assert.equal(await invoke(lease, 'mcp__fake__crash'), 'crashing');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(await invoke(lease, 'mcp__fake__other'), 'other done');
  assert.equal(count('spawn'), 2);
  assert.equal(serverLog().filter((entry) => entry.startsWith('list')).length, 1);
  assert.deepEqual(names(), ['mcp__fake__crash', 'mcp__fake__other']);
});

test('on 2026-07-28 no subscription is opened to follow tool changes, and a reconnect keeps the catalog', async () => {
  const lease = await open(
    fixture({ MCP_MODE: 'stateless', MCP_LIST_CHANGES: '1', MCP_TOOLS: '["crash","other"]' })
  );
  assert.equal(await invoke(lease, 'mcp__fake__crash'), 'crashing');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(await invoke(lease, 'mcp__fake__other'), 'other done');
  assert.equal(count('spawn'), 2);
  assert.equal(count('listen'), 0);
  assert.equal(serverLog().filter((entry) => entry.startsWith('list')).length, 1);
  assert.deepEqual(
    toolsOf(lease).map((tool) => tool.name),
    ['mcp__fake__crash', 'mcp__fake__other']
  );
});

test('an empty catalog is fixed too: a reconnect does not list the tools again', async () => {
  await writePiConfig({});
  const connection = new McpConnection(
    'fake',
    { name: 'fake', config: fixture({ MCP_TOOLS: '[]' }) as never, cwd },
    { agentDir, allowlist: { servers: {} } }
  );
  try {
    const client = await connection.ensure();
    const catalog = connection.tools;
    assert.deepEqual(catalog, []);
    assert.equal(serverLog().filter((entry) => entry.startsWith('list')).length, 1);

    // The connection drops; the next use starts the server again and keeps the catalog it has.
    await client.close();
    const again = await connection.ensure();
    assert.notEqual(again, client);
    assert.equal(count('spawn'), 2);
    assert.equal(serverLog().filter((entry) => entry.startsWith('list')).length, 1);
    assert.equal(connection.tools, catalog);
  } finally {
    await connection.close();
  }
});

/* ───────────────────────── what the extension says about the server ───────────────────────── */

test('the extension names its code mode namespace like Pi; the description is bounded and plain text', async () => {
  const instructions = `Search the docs first.\u001b[31m Then read.\nSecond line.${'x'.repeat(5000)}`;
  const lease = await open(fixture({ MCP_INSTRUCTIONS: instructions }), {}, 'docs-server');
  const namespace = (lease.extensions[0] as Extension).namespace;
  assert.equal(namespace?.name, 'mcp__docs_server');
  // The first line of the server's own instructions, without terminal controls.
  assert.equal(namespace?.description, 'Search the docs first. Then read.');
  assert.ok(namespace?.instructions?.startsWith('Search the docs first. Then read.\nSecond line.'));
  assert.equal(namespace?.instructions?.includes('\u001b'), false);
  assert.ok((namespace?.instructions?.length ?? 0) <= 4000);

  const configured = await open(
    fixture({ MCP_INSTRUCTIONS: 'ignored' }, { description: 'Configured summary' }),
    {},
    'docs-server'
  );
  assert.equal(
    (configured.extensions[0] as Extension).namespace?.description,
    'Configured summary'
  );

  const silent = await open(fixture(), {}, 'docs-server');
  assert.equal(
    (silent.extensions[0] as Extension).namespace?.description,
    'Tools of MCP server docs-server'
  );
  assert.equal((silent.extensions[0] as Extension).namespace?.instructions, undefined);
});

test('long instructions are cut by code point, never through a surrogate pair', async () => {
  const lone = /[\ud800-\udfff]/u; // with the `u` flag, only an unpaired surrogate matches
  const lease = await open(fixture({ MCP_INSTRUCTIONS: '😀'.repeat(4500) }));
  const namespace = (lease.extensions[0] as Extension).namespace;
  const instructions = namespace?.instructions ?? '';
  assert.equal(Array.from(instructions).length, 4000);
  assert.ok(instructions.endsWith('😀…'));
  assert.equal(lone.test(instructions), false);
  // The description is the first line, bounded at 200 code points the same way.
  const description = namespace?.description ?? '';
  assert.equal(Array.from(description).length, 200);
  assert.equal(lone.test(description), false);
});

/* ───────────────────────── unsupported configuration starts nothing ───────────────────────── */

test.each([
  ['an unknown protocol revision', { protocol: '2027-01-01' }],
  ['the legacy SSE transport', { type: 'sse', url: 'https://example.test/sse' }],
  ['a protocol of the wrong type', { protocol: 2026 }]
])('%s is an invalid entry: nothing is started', async (_label, extra) => {
  const lease = await open(fixture({}, extra));
  assert.deepEqual(lease.extensions, []);
  assert.match(noteText(lease), /mcp config: 1 invalid entry/);
  assert.match(noteText(lease), /mcp fake: not defined in Pi's mcp\.json/);
  assert.equal(serverLog().length, 0);
});

test('a command with embedded arguments is refused before anything starts, without quoting it', async () => {
  const secret = 'embedded-credential-DO-NOT-PERSIST';
  const lease = await open({ command: `${process.execPath} ${SERVER} --token=${secret}` });
  assert.match(
    noteText(lease),
    /mcp fake: unavailable \(its "command" holds arguments; put them in "args"/
  );
  assert.equal(noteText(lease).includes(secret), false);
  assert.equal(noteText(lease).includes(SERVER), false);
  assert.deepEqual(lease.extensions, []);
  assert.equal(serverLog().length, 0);
});

test.skipIf(process.platform === 'win32')(
  'a command whose path has spaces, with no args, still starts',
  async () => {
    const folder = join(directory, 'My Servers');
    await mkdir(folder);
    const launcher = join(folder, 'start server');
    await writeFile(launcher, `#!/bin/sh\nexec "${process.execPath}" "${SERVER}"\n`, {
      mode: 0o755
    });
    const lease = await open({ command: launcher, env: { MCP_LOG: log } });
    assert.match(noteText(lease), /mcp fake: 5 of 5 tool\(s\) available/);
    assert.equal(await invoke(lease, 'mcp__fake__echo', { text: 'hi' }), 'echo: hi');
  }
);

test('OAuth and provider-token servers are skipped before any connection, whatever their protocol', async () => {
  for (const extra of [
    { oauth: { clientRegistration: 'cimd' }, protocol: STATELESS },
    { auth: { provider: 'p' }, protocol: 'auto' }
  ]) {
    const lease = await open({ url: 'https://example.test/mcp', ...extra });
    assert.match(noteText(lease), /mcp fake: unavailable \(it uses /);
    assert.deepEqual(lease.extensions, []);
  }
  assert.equal(serverLog().length, 0);
});

/* ───────────────────────── streamable HTTP on the stateless revision ───────────────────────── */

interface HttpRequest {
  method: string;
  headers: IncomingHttpHeaders;
  params: Record<string, unknown> | undefined;
}

/** A stateless-only MCP server over HTTP: it answers 400 to `initialize`, as such servers do. */
async function httpServer(requests: HttpRequest[], failure?: string): Promise<string> {
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', () => {
      const message = JSON.parse(body) as {
        id?: number;
        method: string;
        params?: Record<string, unknown>;
      };
      if (message.id === undefined) {
        response.writeHead(202).end();
        return;
      }
      requests.push({ method: message.method, headers: request.headers, params: message.params });
      const send = (status: number, payload: object) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...payload }));
      };
      const object = (properties: object, required: string[] = []) => ({
        type: 'object',
        properties,
        required
      });
      switch (message.method) {
        case 'initialize':
          send(400, {
            error: { code: -32022, message: failure ?? 'unsupported protocol version' }
          });
          break;
        case 'server/discover':
          if (failure) {
            send(400, { error: { code: -32600, message: failure } });
            break;
          }
          send(200, {
            result: {
              supportedVersions: [STATELESS],
              capabilities: { tools: {} },
              _meta: {
                'io.modelcontextprotocol/serverInfo': { name: 'http-fixture', version: '1' }
              }
            }
          });
          break;
        case 'tools/list':
          send(200, {
            result: {
              tools: [
                {
                  name: 'echo',
                  description: 'Echo text back',
                  inputSchema: object({ text: { type: 'string', 'x-mcp-header': 'Echo-Text' } }, [
                    'text'
                  ])
                },
                {
                  // An invalid annotation: a client on HTTP leaves the tool out.
                  name: 'bad',
                  description: 'Invalid header annotation',
                  inputSchema: object({ text: { type: 'object', 'x-mcp-header': 'Bad-Text' } })
                }
              ]
            }
          });
          break;
        case 'tools/call': {
          const args = (message.params?.arguments ?? {}) as { text?: string };
          send(200, { result: { content: [{ type: 'text', text: `echo: ${args.text}` }] } });
          break;
        }
        default:
          send(404, { error: { code: -32601, message: 'method not found' } });
      }
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

test('an HTTP server on 2026-07-28 works: discovery, Mcp-* headers, resolved headers, and a fixed catalog', async () => {
  const requests: HttpRequest[] = [];
  const url = await httpServer(requests);
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a config placeholder, not a template.
  const lease = await open({ url, headers: { Authorization: 'Bearer ${TEST_SECRET}' } });
  assert.match(noteText(lease), /mcp fake: 1 of 1 tool\(s\) available/);
  assert.deepEqual(
    toolsOf(lease).map((tool) => tool.name),
    ['mcp__fake__echo']
  );
  assert.equal(await invoke(lease, 'mcp__fake__echo', { text: 'hello' }), 'echo: hello');

  // initialize first, as for every server; then discovery on the same URL; no session anywhere.
  assert.deepEqual(
    requests.map((request) => request.method),
    ['initialize', 'server/discover', 'tools/list', 'tools/call']
  );
  const call = requests[3];
  assert.equal(call.headers.authorization, 'Bearer s3cret');
  assert.equal(call.headers['mcp-method'], 'tools/call');
  assert.equal(call.headers['mcp-name'], 'echo');
  assert.equal(call.headers['mcp-param-echo-text'], 'hello');
  assert.equal(call.headers['mcp-protocol-version'], STATELESS);
  assert.equal(call.headers['mcp-session-id'], undefined);
  const meta = call.params?._meta as Record<string, unknown> | undefined;
  assert.equal(meta?.['io.modelcontextprotocol/protocolVersion'], STATELESS);
});

test('protocol "2026-07-28" over HTTP never sends initialize', async () => {
  const requests: HttpRequest[] = [];
  const url = await httpServer(requests);
  const lease = await open({ url, protocol: STATELESS });
  assert.match(noteText(lease), /mcp fake: 1 of 1 tool\(s\) available/);
  assert.deepEqual(
    requests.map((request) => request.method),
    ['server/discover', 'tools/list']
  );
});

test('an HTTP server that rejects both handshakes is unavailable without quoting its error', async () => {
  const secret = 'http-handshake-credential-DO-NOT-PERSIST';
  const requests: HttpRequest[] = [];
  const url = await httpServer(requests, secret);
  const lease = await open({ url });
  assert.match(noteText(lease), /mcp fake: unavailable \(it rejected the MCP handshake/);
  assert.equal(noteText(lease).includes(secret), false);
  assert.equal(noteText(lease).includes(url), false);
  // HTTP needs no second attempt: discovery runs on the same connection.
  assert.deepEqual(
    requests.map((request) => request.method),
    ['initialize', 'server/discover']
  );
});
