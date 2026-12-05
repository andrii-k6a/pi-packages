// A minimal MCP server over stdio for tests: newline-delimited JSON-RPC.
// MCP_LOG (optional) names a file that records `spawn`, `initialize`, `discover`, `listen`, every
// `list` and tool call with the protocol it came in on (`via`), and `exit`.
// MCP_TOOLS (optional) is a JSON array of tool names (tools without parameters) or of tool
// definitions ({ name, inputSchema }); the `kind` tool answers with the JavaScript type of `value`.
// MCP_INSTRUCTIONS (optional) is what the server says about itself.
// MCP_MODE picks the protocol revisions the server speaks:
//   legacy (default)  `initialize` only; `server/discover` is an unknown method
//   both              `initialize`, and `server/discover` for clients that skip it
//   stateless         rejects `initialize`, then answers `server/discover` on the same process
//   stateless-exit    rejects `initialize` and exits, as servers on a stateless SDK do
//   stateless-refuse  rejects `initialize`, and refuses `server/discover` on a process that saw it
//   reject            rejects `initialize` and `server/discover`, quoting MCP_PROTOCOL_ERROR
//   mute-discover     rejects `initialize`; never answers `server/discover`
//   mute              never answers anything
// MCP_LIST_CHANGES=1 makes the server announce a changed tool list after the first listing and
// answer later listings with different tools.
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const log = (line) => {
  if (process.env.MCP_LOG) appendFileSync(process.env.MCP_LOG, `${line}\n`);
};
log('spawn');

const mode = process.env.MCP_MODE ?? 'legacy';
const STATELESS = '2026-07-28';
const META = 'io.modelcontextprotocol/';

const object = (properties = {}, required = []) => ({ type: 'object', properties, required });
const tools = process.env.MCP_TOOLS
  ? JSON.parse(process.env.MCP_TOOLS).map((tool) =>
      typeof tool === 'string'
        ? { name: tool, description: tool, inputSchema: object() }
        : { description: tool.name, ...tool }
    )
  : [
  { name: 'echo', description: 'Echo text back', inputSchema: object({ text: { type: 'string' } }, ['text']) },
  { name: 'read_env', description: 'Read an environment variable of the server', inputSchema: object({ name: { type: 'string' } }, ['name']) },
  { name: 'fail', description: 'Always fails', inputSchema: object() },
  { name: 'get_time', description: 'Not on the allowlist', inputSchema: object() },
  { name: 'delete_all', description: 'Dangerous; hidden by Pi configuration', inputSchema: object() }
];
const changedTools = [{ name: 'changed', description: 'changed', inputSchema: object() }];

const send = (message, done) => process.stdout.write(`${JSON.stringify(message)}\n`, done);
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message, done) => send({ jsonrpc: '2.0', id, error: { code, message } }, done);
const text = (value, isError = false) => ({ content: [{ type: 'text', text: value }], ...(isError ? { isError: true } : {}) });
const stateless = (message) => message.params?._meta?.[`${META}protocolVersion`];
const via = (message) => stateless(message) ?? 'legacy';

function call(name, args) {
  log(`call ${name}${args?.text ? ` ${args.text}` : ''}`);
  switch (name) {
    case 'echo':
      return text(`echo: ${args.text}`);
    case 'read_env':
      return text(`${args.name}=${process.env[args.name] ?? ''}`);
    case 'fail':
      return text('boom from server', true);
    case 'kind':
      return text(typeof args?.value);
    case 'crash':
      setTimeout(() => process.exit(0), 20);
      return text('crashing');
    default:
      return text(`${name} done`);
  }
}

let sawInitialize = false;
let listings = 0;
const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.id === undefined) return; // notifications
  if (mode === 'mute') return;
  switch (message.method) {
    case 'initialize':
      log('initialize');
      sawInitialize = true;
      if (mode === 'legacy' || mode === 'both') {
        reply(message.id, {
          protocolVersion: message.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'fixture', version: '1.0.0' },
          ...(process.env.MCP_INSTRUCTIONS ? { instructions: process.env.MCP_INSTRUCTIONS } : {})
        });
        break;
      }
      // -32022 is the code MCP 2026-07-28 reserves for an unsupported protocol version; any other
      // code is a rejection that proves nothing about the server.
      fail(
        message.id,
        mode === 'reject' || mode === 'mute-discover' ? -32600 : -32022,
        process.env.MCP_PROTOCOL_ERROR ?? 'unsupported protocol version',
        mode === 'stateless-exit' ? () => process.exit(0) : undefined
      );
      break;
    case 'server/discover':
      log('discover');
      if (mode === 'stateless-exit' && sawInitialize) {
        process.exit(0);
      } else if (mode === 'legacy') {
        fail(message.id, -32601, 'method not found');
      } else if (mode === 'mute-discover') {
        // No answer: a legacy server that ignores requests it does not know.
      } else if (mode === 'reject') {
        fail(message.id, -32600, process.env.MCP_PROTOCOL_ERROR ?? 'discovery refused');
      } else if (mode === 'stateless-refuse' && sawInitialize) {
        fail(message.id, -32601, 'discovery refused after initialize');
      } else {
        reply(message.id, {
          supportedVersions: mode === 'both' ? ['2025-11-25', STATELESS] : [STATELESS],
          capabilities: { tools: {} },
          ...(process.env.MCP_INSTRUCTIONS ? { instructions: process.env.MCP_INSTRUCTIONS } : {}),
          _meta: { [`${META}serverInfo`]: { name: 'fixture', version: '1.0.0' } }
        });
      }
      break;
    case 'subscriptions/listen':
      log('listen');
      break;
    case 'tools/list':
      if (mode.startsWith('stateless') && !stateless(message)) {
        fail(message.id, -32600, 'tools/list needs the protocol version in _meta');
        break;
      }
      log(`list ${via(message)}`);
      reply(message.id, { tools: process.env.MCP_LIST_CHANGES === '1' && listings++ > 0 ? changedTools : tools });
      if (process.env.MCP_LIST_CHANGES === '1' && listings === 1) {
        send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
      }
      break;
    case 'tools/call': {
      if (mode.startsWith('stateless') && !stateless(message)) {
        fail(message.id, -32600, 'tools/call needs the protocol version in _meta');
        break;
      }
      log(`via ${via(message)}`);
      if (process.env.MCP_PROTOCOL_ERROR && mode !== 'reject') {
        fail(message.id, -32000, process.env.MCP_PROTOCOL_ERROR);
        break;
      }
      if (message.params.name === 'roots' && stateless(message)) {
        // A multi round-trip request: ask the client for its roots, then answer with the first.
        const answer = message.params.inputResponses?.where;
        if (!answer) {
          reply(message.id, {
            resultType: 'input_required',
            inputRequests: { where: { method: 'roots/list', params: {} } },
            requestState: 'asked-for-roots'
          });
        } else {
          log('call roots');
          reply(message.id, text(`root: ${answer.roots?.[0]?.uri}`));
        }
        break;
      }
      reply(message.id, call(message.params.name, message.params.arguments));
      break;
    }
    default:
      fail(message.id, -32601, 'method not found');
  }
});
lines.on('close', () => {
  log('exit');
  process.exit(0);
});
