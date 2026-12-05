import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import {
  type CreateAgentSessionOptions,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionFactory,
  ModelRuntime,
  SessionManager,
  SettingsManager
} from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, test, vi } from 'vitest';
import * as mcpConfig from '../../src/durable/mcp/config.js';
import * as store from '../../src/durable/store.js';
import extension from '../../src/dynamic-workflows.js';
import * as profilesConfig from '../../src/profiles/config.js';

vi.mock('../../src/durable/mcp/config.js', { spy: true });
vi.mock('../../src/profiles/config.js', { spy: true });
vi.mock('../../src/durable/store.js', { spy: true });

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'workflow-tool-activation-'));
  vi.mocked(mcpConfig.loadWorkflowMcpAllowlist).mockReturnValue({ servers: {} });
  vi.mocked(profilesConfig.loadWorkflowProfiles).mockReturnValue([]);
  vi.mocked(store.workflowRunsRoot).mockReturnValue(join(directory, 'runs'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

/**
 * A real Pi session on a persisted session file, with or without the workflow extension.
 *
 * It leaves `noTools` and `tools` unset unless `restrictions` say otherwise, as `pi` does without
 * `--tools`: Pi restores the tool loadout from the transcript only then (`usesDefaultTools`).
 */
type Restrictions = Pick<CreateAgentSessionOptions, 'noTools' | 'tools' | 'excludeTools'>;

async function openSession(
  sessionManager: SessionManager,
  extensions: ExtensionFactory[],
  restrictions: Restrictions = {}
) {
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] });
  faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage('ok')));
  const runtime = await ModelRuntime.create({
    authPath: join(directory, 'auth.json'),
    modelsPath: null,
    modelsStorePath: join(directory, 'models-cache'),
    refreshOnCreate: false
  });
  runtime.registerNativeProvider(faux.provider);
  const settings = SettingsManager.inMemory({ cacheWarming: 'off' });
  const loader = new DefaultResourceLoader({
    cwd: directory,
    agentDir: directory,
    settingsManager: settings,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: extensions
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd: directory,
    agentDir: directory,
    modelRuntime: runtime,
    model: faux.getModel(),
    thinkingLevel: 'off',
    resourceLoader: loader,
    settingsManager: settings,
    sessionManager,
    ...restrictions
  });
  await session.bindExtensions({ mode: 'rpc' });
  return session;
}

/** The tool names each system message on the branch added and removed, in order. */
function recordedLoadouts(file: string) {
  return SessionManager.open(file)
    .getBranch()
    .flatMap((entry) =>
      entry.type === 'message' && entry.message.role === 'system'
        ? [
            {
              added: entry.message.toolsAdded?.map((tool) => tool.name) ?? [],
              removed: entry.message.toolsRemoved?.map((tool) => tool.name) ?? []
            }
          ]
        : []
    );
}

test('a new session activates the workflow tool', async () => {
  const session = await openSession(SessionManager.create(directory, join(directory, 'sessions')), [
    extension
  ]);
  try {
    assert.ok(session.getActiveToolNames().includes('workflow'));
  } finally {
    session.dispose();
  }
});

test('a session started before the extension was installed gets the workflow tool on resume', async () => {
  const first = await openSession(
    SessionManager.create(directory, join(directory, 'sessions')),
    []
  );
  const file = first.sessionManager.getSessionFile();
  await first.prompt('before install');
  first.dispose();
  assert.ok(file);
  // Pi restores the loadout only from a transcript that recorded one, and never mentioned the tool.
  const loadouts = recordedLoadouts(file);
  assert.ok(loadouts.length > 0);
  assert.ok(
    loadouts.every((loadout) => ![...loadout.added, ...loadout.removed].includes('workflow'))
  );

  const resumed = await openSession(SessionManager.open(file, join(directory, 'sessions')), [
    extension
  ]);
  try {
    assert.ok(resumed.getActiveToolNames().includes('workflow'));
  } finally {
    resumed.dispose();
  }
});

test('a branch that turned the workflow tool off keeps it off on resume', async () => {
  const first = await openSession(SessionManager.create(directory, join(directory, 'sessions')), [
    extension
  ]);
  const file = first.sessionManager.getSessionFile();
  // Pi records the loadout with each request: the first adds the tool, the second removes it.
  await first.prompt('with workflows');
  first.setActiveToolsByName(first.getActiveToolNames().filter((name) => name !== 'workflow'));
  await first.prompt('without workflows');
  first.dispose();
  assert.ok(file);
  const loadouts = recordedLoadouts(file);
  assert.ok(loadouts[0]?.added.includes('workflow'));
  assert.deepEqual(loadouts.at(-1)?.removed, ['workflow']);

  const resumed = await openSession(SessionManager.open(file, join(directory, 'sessions')), [
    extension
  ]);
  try {
    assert.ok(!resumed.getActiveToolNames().includes('workflow'));
  } finally {
    resumed.dispose();
  }
});

// Pi's tool restrictions decide what is registered, so they apply to new and resumed sessions.
const restrictionCases: Array<[string, Restrictions]> = [
  ['--tools without it', { tools: ['read'] }],
  ['--exclude-tools workflow', { excludeTools: ['workflow'] }],
  ['--no-tools', { noTools: 'all' }]
];

test.each(restrictionCases)(
  '%s keeps the workflow tool off, new or resumed',
  async (_name, restrictions) => {
    const first = await openSession(
      SessionManager.create(directory, join(directory, 'sessions')),
      [extension],
      restrictions
    );
    const file = first.sessionManager.getSessionFile();
    try {
      assert.ok(!first.getActiveToolNames().includes('workflow'));
      await first.prompt('hello');
    } finally {
      first.dispose();
    }
    assert.ok(file);

    const resumed = await openSession(
      SessionManager.open(file, join(directory, 'sessions')),
      [extension],
      restrictions
    );
    try {
      assert.ok(!resumed.getActiveToolNames().includes('workflow'));
    } finally {
      resumed.dispose();
    }
  }
);

test('--no-builtin-tools keeps the workflow tool, like other extension tools', async () => {
  const session = await openSession(
    SessionManager.create(directory, join(directory, 'sessions')),
    [extension],
    { noTools: 'builtin' }
  );
  try {
    assert.deepEqual(session.getActiveToolNames(), ['workflow']);
  } finally {
    session.dispose();
  }
});
