import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Api, fauxAssistantMessage, fauxProvider, type Model } from '@earendil-works/pi-ai';
import { ModelRegistry, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, test } from 'vitest';
import { WorkflowHost } from '../../src/durable/host.js';
import { createWorkflowRunBinding } from '../../src/pi/workflow-tool.js';

let directory: string;
let hosts: WorkflowHost[];

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'pi-workflow-runtime-binding-'));
  hosts = [];
});

afterEach(async () => {
  await Promise.all(hosts.map((host) => host.closeAll()));
  await rm(directory, { recursive: true, force: true });
});

/** Pi's own classes: an in-memory ModelRuntime (no models.json, no network) behind its registry. */
async function realRegistry() {
  const runtime = await ModelRuntime.create({
    authPath: join(directory, 'auth.json'),
    modelsPath: null,
    refreshOnCreate: false
  });
  return { runtime, registry: new ModelRegistry(runtime) };
}

test('the binding takes the ModelRuntime behind a real Pi ModelRegistry', async () => {
  const { runtime, registry } = await realRegistry();
  const model = registry.getAll()[0] as Model<Api>;
  assert.ok(model, 'the built-in catalog is not empty');

  const binding = createWorkflowRunBinding({
    modelRegistry: registry,
    model,
    thinkingLevel: 'off',
    scopedModels: [],
    cwd: directory
  } as never);

  // The same object, not a copy: subagents use the parent's providers, auth, and transforms.
  assert.equal(binding.models, runtime);
  assert.deepEqual(binding.route, {
    provider: model.provider,
    modelId: model.id,
    thinkingLevel: 'off'
  });
  assert.equal(binding.models.getModel(model.provider, model.id)?.id, model.id);
});

test('a workflow runs its subagents through the ModelRuntime of a real registry', async () => {
  const { runtime, registry } = await realRegistry();
  const faux = fauxProvider();
  faux.setResponses([fauxAssistantMessage('from the parent runtime')]);
  // How a Pi extension adds a provider: the runtime composes it and streams go to the faux one.
  runtime.registerProvider('faux', {
    name: 'Faux',
    baseUrl: 'http://localhost/faux',
    apiKey: 'unused',
    api: 'faux-api' as Api,
    models: [
      {
        id: 'faux-1',
        name: 'Faux 1',
        reasoning: false,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 100_000,
        maxTokens: 4096
      }
    ],
    streamSimple: (model, context, options) => faux.provider.streamSimple(model, context, options)
  });
  const model = registry.find('faux', 'faux-1') as Model<Api>;
  assert.ok(model, 'a provider added to the runtime is visible through the registry');

  const runs = new WorkflowHost({ runsRoot: join(directory, 'runs'), watchIntervalMs: 20 });
  hosts.push(runs);
  const handle = await runs.start(
    {
      script: `export const meta = { name: 'parent-runtime', description: 'Use the parent runtime' }
return await agent('hello')`,
      cwd: directory
    },
    createWorkflowRunBinding({
      modelRegistry: registry,
      model,
      thinkingLevel: 'off',
      scopedModels: [],
      cwd: directory
    } as never)
  );
  const outcome = await handle.wait();
  assert.equal(outcome.status, 'completed');
  if (outcome.status === 'completed') assert.equal(outcome.value, 'from the parent runtime');
  assert.equal(faux.state.callCount, 1);
  await handle.close();
});
