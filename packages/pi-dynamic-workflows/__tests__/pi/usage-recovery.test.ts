import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager
} from '@earendil-works/pi-coding-agent';
import { test, vi } from 'vitest';
import { WorkflowHost } from '../../src/durable/host.js';
import * as mcpConfig from '../../src/durable/mcp/config.js';
import * as store from '../../src/durable/store.js';
import extension from '../../src/dynamic-workflows.js';
import * as profilesConfig from '../../src/profiles/config.js';

vi.mock('../../src/durable/mcp/config.js', { spy: true });
vi.mock('../../src/profiles/config.js', { spy: true });
vi.mock('../../src/durable/store.js', { spy: true });

const SCRIPT = `export const meta = { name: 'recovery', description: 'Usage recovery' }
return await agent('child work', { label: 'child' })`;

test('model usage of a persisted result that was never settled is recorded when the session starts again', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'workflow-usage-recovery-'));
  const runsRoot = join(directory, 'runs');
  vi.mocked(mcpConfig.loadWorkflowMcpAllowlist).mockReturnValue({ servers: {} });
  vi.mocked(profilesConfig.loadWorkflowProfiles).mockReturnValue([]);
  vi.mocked(store.workflowRunsRoot).mockReturnValue(runsRoot);
  const faux = fauxProvider({ models: [{ id: 'faux-1' }] });
  faux.setResponses(
    Array.from({ length: 10 }, () => async (context) => {
      const last = context.messages.at(-1)?.content;
      const content =
        typeof last === 'string'
          ? last
          : (last ?? []).map((block) => (block.type === 'text' ? block.text : '')).join('');
      if (content === 'Run it') {
        return fauxAssistantMessage(
          fauxToolCall('workflow', { script: SCRIPT }, { id: 'call-1' }),
          { stopReason: 'toolUse' }
        );
      }
      return fauxAssistantMessage(content === 'child work' ? 'child result' : 'Done');
    })
  );
  const sessions = join(directory, 'sessions');
  const open = async (sessionManager: SessionManager) => {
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
      extensionFactories: [extension]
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
      noTools: 'builtin'
    });
    const errors: string[] = [];
    await session.bindExtensions({ mode: 'rpc', onError: (error) => errors.push(error.error) });
    return { session, errors };
  };
  const quit = async (session: Awaited<ReturnType<typeof open>>['session']) => {
    await session.extensionRunner?.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
  };
  const usageEntries = (sm: SessionManager) =>
    sm.getEntries().flatMap((entry) => (entry.type === 'usage' ? [entry] : []));

  // The process dies after Pi persisted the tool result and before turn_end settled it.
  const settle = vi.spyOn(WorkflowHost.prototype, 'settleDeliveries').mockResolvedValue();
  const first = SessionManager.create(directory, sessions);
  const started = await open(first);
  try {
    await started.session.prompt('Run it');
    assert.deepEqual(started.errors, []);
    const file = first.getSessionFile();
    assert.ok(file);
    const results = first
      .getEntries()
      .flatMap((entry) =>
        entry.type === 'message' && entry.message.role === 'toolResult' ? [entry.message] : []
      );
    assert.equal(results.length, 1);
    assert.equal(
      (results[0].details as { usageReceipt?: { models?: number } }).usageReceipt?.models,
      1
    );
    assert.equal(usageEntries(first).length, 0, 'the model spend is stranded in the completed run');
    await quit(started.session);
    settle.mockRestore();
    const runId = store.listRuns(runsRoot)[0].runId;
    await vi.waitFor(() => assert.equal(store.runLockOwner(runsRoot, runId), undefined));

    // The session starts again. Nobody re-collects the run, yet its model spend is recorded.
    const second = SessionManager.open(file, sessions);
    const restarted = await open(second);
    assert.deepEqual(restarted.errors, []);
    const entries = usageEntries(second);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].kind, 'workflow');
    assert.equal(entries[0].provider, faux.getModel().provider);
    assert.equal(entries[0].model, faux.getModel().id);
    assert.ok(entries[0].usage.totalTokens > 0);
    await quit(restarted.session);
    await vi.waitFor(() => assert.equal(store.runLockOwner(runsRoot, runId), undefined));

    // Recovery is idempotent: a later start finds nothing left to record.
    const third = SessionManager.open(file, sessions);
    const again = await open(third);
    assert.deepEqual(again.errors, []);
    assert.equal(usageEntries(third).length, 1);
    await quit(again.session);
  } finally {
    started.session.dispose();
    settle.mockRestore();
    await rm(directory, { recursive: true, force: true });
  }
});

test('recovery skips a pruned run and an invalid run id without opening or reporting them', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'workflow-usage-pruned-'));
  const host = new WorkflowHost({ runsRoot: join(directory, 'runs') });
  const report = vi.mocked(store.appendRunReport);
  report.mockClear();
  const appended: unknown[] = [];
  try {
    await host.recoverDeliveries(
      join(directory, 'session.jsonl'),
      [
        { id: 'r1', runId: '20261012-185628-pruned-3f9a', models: 1 },
        { id: 'r2', runId: '../escape', models: 1 }
      ],
      (record) => appended.push(record)
    );
    assert.equal(report.mock.calls.length, 0);
    assert.deepEqual(appended, []);
  } finally {
    await host.closeAll();
    await rm(directory, { recursive: true, force: true });
  }
});
