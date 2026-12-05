import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Api, Model } from '@earendil-works/pi-ai';
import { test } from 'vitest';
import {
  loadWorkflowProfileConfig,
  loadWorkflowProfiles,
  saveWorkflowProfileConfig
} from '../../src/profiles/config.js';
import type { WorkflowProfileResolverContext } from '../../src/profiles/contracts.js';
import { createWorkflowProfileResolver } from '../../src/profiles/routing.js';

function model(
  provider: string,
  id: string,
  reasoning = true,
  thinkingLevelMap?: Record<string, string | null>
): Model<Api> {
  return {
    provider,
    id,
    name: id,
    api: 'test',
    baseUrl: 'https://example.test',
    reasoning,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1,
    maxTokens: 1,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {})
  } as Model<Api>;
}

function temporaryConfig(content?: string): string {
  const directory = mkdtempSync(join(tmpdir(), 'pi-dynamic-workflows-'));
  if (content !== undefined) {
    const configDirectory = join(directory, 'pi-dynamic-workflows');
    mkdirSync(configDirectory);
    writeFileSync(join(configDirectory, 'profiles.json'), content);
  }
  return directory;
}

function context(
  active = model('active', 'current'),
  targets = [model('active', 'fast')],
  available = targets
): WorkflowProfileResolverContext {
  return {
    model: active,
    modelRegistry: {
      find(provider, id) {
        return targets.find((target) => target.provider === provider && target.id === id);
      },
      getAvailable() {
        return available;
      }
    },
    scopedModels: []
  } as WorkflowProfileResolverContext;
}

test('loadWorkflowProfiles accepts a valid user-owned config and ignores a missing file', () => {
  const missing = temporaryConfig();
  const configured = temporaryConfig(
    JSON.stringify({
      profiles: [
        {
          name: 'fast',
          description: 'Quick repository triage',
          provider: 'active',
          model: 'fast-model',
          thinkingLevel: 'low'
        }
      ]
    })
  );
  try {
    assert.deepEqual(loadWorkflowProfiles(missing), []);
    assert.deepEqual(loadWorkflowProfiles(configured), [
      {
        name: 'fast',
        description: 'Quick repository triage',
        provider: 'active',
        model: 'fast-model',
        thinkingLevel: 'low'
      }
    ]);
  } finally {
    rmSync(missing, { recursive: true });
    rmSync(configured, { recursive: true });
  }
});

test('a disabled configuration approves no profiles but keeps them for the manager', () => {
  const profile = {
    name: 'fast',
    description: 'Quick repository triage',
    provider: 'active',
    model: 'fast-model',
    thinkingLevel: 'low'
  };
  const disabled = temporaryConfig(JSON.stringify({ enabled: false, profiles: [profile] }));
  const implicit = temporaryConfig(JSON.stringify({ profiles: [profile] }));
  const missing = temporaryConfig();
  try {
    assert.deepEqual(loadWorkflowProfiles(disabled), []);
    assert.deepEqual(loadWorkflowProfileConfig(disabled), {
      enabled: false,
      profiles: [profile]
    });
    assert.equal(loadWorkflowProfileConfig(implicit).enabled, true);
    assert.deepEqual(loadWorkflowProfiles(implicit), [profile]);
    assert.deepEqual(loadWorkflowProfileConfig(missing), { enabled: true, profiles: [] });
  } finally {
    rmSync(disabled, { recursive: true });
    rmSync(implicit, { recursive: true });
    rmSync(missing, { recursive: true });
  }
});

test('a disabled profile is not approved but stays in the stored configuration', () => {
  const profile = {
    name: 'fast',
    description: 'Quick repository triage',
    provider: 'active',
    model: 'fast-model',
    thinkingLevel: 'low'
  };
  const deep = { ...profile, name: 'deep' };
  const directory = temporaryConfig(
    JSON.stringify({
      profiles: [
        { ...profile, enabled: false },
        { ...deep, enabled: true }
      ]
    })
  );
  try {
    assert.deepEqual(loadWorkflowProfiles(directory), [{ ...deep, enabled: true }]);
    assert.deepEqual(loadWorkflowProfileConfig(directory).profiles[0], {
      ...profile,
      enabled: false
    });
  } finally {
    rmSync(directory, { recursive: true });
  }
});

test('loadWorkflowProfiles rejects malformed and invalid profile configurations', () => {
  const cases = [
    ['{', /Invalid dynamic workflow profile configuration/],
    ['[]', /expected an object/],
    ['{"unknown": true, "profiles": []}', /unknown key/],
    ['{"profiles": {}}', /profiles must be an array/],
    ['{"enabled": "no", "profiles": []}', /enabled must be a boolean/],
    ['{"enabled": false}', /profiles must be an array/],
    [
      '{"profiles": [{"name":"fast", "description":"desc", "model":"model", "thinkingLevel":"low", "enabled":"no"}]}',
      /profiles\[0\]\.enabled must be a boolean/
    ],
    [
      '{"profiles": [{"name":"", "description":"desc", "model":"model", "thinkingLevel":"low"}]}',
      /non-empty string/
    ],
    [
      '{"profiles": [{"name":"fast", "description":"", "model":"model", "thinkingLevel":"low"}]}',
      /non-empty string/
    ],
    [
      '{"profiles": [{"name":"fast", "description":"desc", "model":"", "thinkingLevel":"low"}]}',
      /non-empty string/
    ],
    [
      '{"profiles": [{"name":"fast", "description":"desc", "provider":"", "model":"model", "thinkingLevel":"low"}]}',
      /non-empty string/
    ],
    [
      '{"profiles": [{"name":"fast", "description":"desc", "model":"model", "thinkingLevel":"invalid"}]}',
      /supported Pi thinking level/
    ],
    [
      '{"profiles": [{"name":"fast", "description":"desc", "model":"one", "thinkingLevel":"low"}, {"name":"fast", "description":"desc", "model":"two", "thinkingLevel":"low"}]}',
      /duplicates/
    ],
    [
      JSON.stringify({
        profiles: [
          {
            name: 'fast\u001b]8;;https://example.test\u0007',
            description: 'desc',
            model: 'model',
            thinkingLevel: 'low'
          }
        ]
      }),
      /terminal control characters/
    ],
    [
      JSON.stringify({
        profiles: [
          {
            name: 'fast',
            description: 'desc\u009d0;title\u009c',
            provider: 'provider',
            model: 'model',
            thinkingLevel: 'low'
          }
        ]
      }),
      /terminal control characters/
    ],
    [
      JSON.stringify({
        profiles: [
          {
            name: 'fast',
            description: 'desc',
            provider: 'provider\u0000',
            model: 'model',
            thinkingLevel: 'low'
          }
        ]
      }),
      /terminal control characters/
    ],
    [
      JSON.stringify({
        profiles: [
          {
            name: 'fast',
            description: 'desc',
            provider: 'provider',
            model: 'model\u007f',
            thinkingLevel: 'low'
          }
        ]
      }),
      /terminal control characters/
    ]
  ] as const;

  for (const [content, expected] of cases) {
    const directory = temporaryConfig(content);
    try {
      assert.throws(() => loadWorkflowProfiles(directory), expected);
    } finally {
      rmSync(directory, { recursive: true });
    }
  }
});

test('profile configuration errors sanitize and bound unknown keys', () => {
  const unknownKey = `unknown\u001b]8;;https://example.test\u0007${'x'.repeat(500)}`;
  const directory = temporaryConfig(JSON.stringify({ profiles: [], [unknownKey]: true }));

  try {
    assert.throws(
      () => loadWorkflowProfiles(directory),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.doesNotMatch(error.message, /\p{Cc}/u);
        assert.match(error.message, /unknown key "unknownx+…"/);
        assert.ok([...error.message].length < 500);
        return true;
      }
    );
  } finally {
    rmSync(directory, { recursive: true });
  }
});

test('saveWorkflowProfileConfig creates its missing directory and validates before replacing configuration', () => {
  const directory = temporaryConfig();
  const profile = {
    name: 'fast',
    description: 'Quick repository triage',
    model: 'fast-model',
    thinkingLevel: 'low' as const
  };
  const parsedProfile = { ...profile, provider: undefined };

  try {
    assert.deepEqual(
      saveWorkflowProfileConfig({ enabled: false, profiles: [profile] }, directory),
      {
        enabled: false,
        profiles: [parsedProfile]
      }
    );
    assert.equal(
      readFileSync(join(directory, 'pi-dynamic-workflows', 'profiles.json'), 'utf8'),
      `${JSON.stringify({ enabled: false, profiles: [profile] }, null, 2)}\n`
    );
    assert.deepEqual(loadWorkflowProfileConfig(directory), {
      enabled: false,
      profiles: [parsedProfile]
    });

    assert.throws(
      () =>
        saveWorkflowProfileConfig(
          { enabled: true, profiles: [{ ...profile, name: '' }] },
          directory
        ),
      /non-empty string/
    );
    assert.deepEqual(loadWorkflowProfileConfig(directory), {
      enabled: false,
      profiles: [parsedProfile]
    });
  } finally {
    rmSync(directory, { recursive: true });
  }
});

test('profile resolver uses an available model on only the active provider', () => {
  const target = model('active', 'fast');
  const resolver = createWorkflowProfileResolver(
    [{ name: 'fast', description: 'Quick', model: 'fast', thinkingLevel: 'low' }],
    context(undefined, [target, model('other', 'fast')])
  );

  assert.deepEqual(resolver('fast'), { model: target, thinkingLevel: 'low' });
});

test('profile resolver uses an explicitly configured provider', () => {
  const target = model('other', 'fast');
  const resolver = createWorkflowProfileResolver(
    [
      {
        name: 'fast',
        description: 'Quick',
        provider: 'other',
        model: 'fast',
        thinkingLevel: 'low'
      }
    ],
    context(undefined, [target])
  );

  assert.deepEqual(resolver('fast'), { model: target, thinkingLevel: 'low' });
});

test('profile resolver preserves unrestricted routing without a session model scope', () => {
  const target = model('other', 'fast');
  const profile = {
    name: 'fast',
    description: 'Quick',
    provider: 'other',
    model: 'fast',
    thinkingLevel: 'low' as const
  };

  assert.deepEqual(createWorkflowProfileResolver([profile], context(undefined, [target]))('fast'), {
    model: target,
    thinkingLevel: 'low'
  });
});

test('profile resolver rejects persisted profiles outside a session model scope', () => {
  const scoped = model('active', 'allowed');
  const outsideScope = model('other', 'fast');
  const profile = {
    name: 'fast',
    description: 'Quick',
    provider: 'other',
    model: 'fast',
    thinkingLevel: 'low' as const
  };

  assert.throws(
    () =>
      createWorkflowProfileResolver([profile], {
        ...context(undefined, [scoped, outsideScope]),
        scopedModels: [{ model: scoped }]
      })('fast'),
    /outside the session model scope/
  );
});

test('profile resolver enforces a session-scoped thinking level pin', () => {
  const target = model('other', 'fast');
  const profile = {
    name: 'fast',
    description: 'Quick',
    provider: 'other',
    model: 'fast',
    thinkingLevel: 'high' as const
  };
  const resolverContext = {
    ...context(undefined, [target]),
    scopedModels: [{ model: target, thinkingLevel: 'low' as const }]
  };

  assert.throws(
    () => createWorkflowProfileResolver([profile], resolverContext)('fast'),
    /does not match the session-scoped model pin/
  );
  assert.deepEqual(
    createWorkflowProfileResolver([{ ...profile, thinkingLevel: 'low' }], resolverContext)('fast'),
    { model: target, thinkingLevel: 'low' }
  );
});

const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

/** The thinking levels a profile on `target` is approved for, probing every level. */
function approvedLevels(target: Model<Api>): string[] {
  return THINKING_LEVELS.filter((thinkingLevel) => {
    const profile = { name: 'p', description: 'Probe', model: target.id, thinkingLevel };
    try {
      const route = createWorkflowProfileResolver([profile], context(undefined, [target]))('p');
      assert.deepEqual(route, { model: target, thinkingLevel });
      return true;
    } catch (error) {
      if (error instanceof Error && /thinking level is unsupported/.test(error.message)) {
        return false;
      }
      throw error;
    }
  });
}

test('profile resolver approves xhigh and max only for models that map them', () => {
  assert.deepEqual(approvedLevels(model('active', 'plain')), [
    'off',
    'minimal',
    'low',
    'medium',
    'high'
  ]);
  assert.deepEqual(approvedLevels(model('active', 'xhigh-only', true, { xhigh: 'xhigh' })), [
    'off',
    'minimal',
    'low',
    'medium',
    'high',
    'xhigh'
  ]);
  assert.deepEqual(
    approvedLevels(model('active', 'extended', true, { xhigh: 'xhigh', max: 'max' })),
    [...THINKING_LEVELS]
  );
});

test('profile resolver approves only off for a model without reasoning, whatever its map says', () => {
  assert.deepEqual(approvedLevels(model('active', 'chat', false)), ['off']);
  assert.deepEqual(
    approvedLevels(model('active', 'chat-mapped', false, { xhigh: 'xhigh', max: 'max' })),
    ['off']
  );
});

test('profile resolver rejects off and minimal on a model that has neither, like GPT-6.2', () => {
  // The thinkingLevelMap of openai/gpt-6.2-astra in Pi 1.8.0.
  const astra = model('active', 'gpt-6.2-astra', true, {
    off: null,
    minimal: null,
    low: 'low',
    medium: 'medium',
    high: 'high',
    xhigh: 'xhigh',
    max: 'max'
  });
  assert.deepEqual(approvedLevels(astra), ['low', 'medium', 'high', 'xhigh', 'max']);

  const pinnedOff = {
    ...context(undefined, [astra]),
    scopedModels: [{ model: astra, thinkingLevel: 'off' as const }]
  };
  assert.throws(
    () =>
      createWorkflowProfileResolver(
        [{ name: 'p', description: 'Probe', model: astra.id, thinkingLevel: 'off' }],
        pinnedOff
      )('p'),
    /thinking level is unsupported by the selected model/
  );
});

test('a saved profile route survives a parent-provider switch but still needs approval, availability, and scope', () => {
  const target = model('original', 'fast');
  const profile = {
    name: 'fast',
    description: 'Fast',
    model: 'fast',
    thinkingLevel: 'low' as const
  };
  const pinned = { model: target, thinkingLevel: 'low' as const };
  const changed = context(model('new-parent', 'current'), [target]);
  assert.deepEqual(createWorkflowProfileResolver([profile], changed)('fast', pinned), pinned);
  assert.throws(() => createWorkflowProfileResolver([], changed)('fast', pinned), /not approved/);
  assert.throws(
    () => createWorkflowProfileResolver([{ ...profile, enabled: false }], changed)('fast', pinned),
    /disabled/
  );
  assert.throws(
    () =>
      createWorkflowProfileResolver([profile], context(undefined, [target], []))('fast', pinned),
    /unavailable/
  );
  assert.throws(
    () =>
      createWorkflowProfileResolver([profile], {
        ...changed,
        scopedModels: [{ model: model('new-parent', 'current') }]
      })('fast', pinned),
    /outside.*scope/
  );
  assert.throws(
    () =>
      createWorkflowProfileResolver([profile], {
        ...changed,
        scopedModels: [{ model: target, thinkingLevel: 'high' }]
      })('fast', pinned),
    /session-scoped.*pin/
  );
  for (const update of [
    { model: 'different' },
    { provider: 'different' },
    { thinkingLevel: 'high' as const }
  ]) {
    assert.throws(
      () => createWorkflowProfileResolver([{ ...profile, ...update }], changed)('fast', pinned),
      /saved route/
    );
  }
});

test('profile resolver fails loudly for invalid routes', () => {
  const profile = {
    name: 'fast',
    description: 'Quick',
    model: 'fast',
    thinkingLevel: 'high' as const
  };

  assert.throws(
    () => createWorkflowProfileResolver([profile], context())('missing'),
    /profile is not approved/
  );
  assert.throws(
    () => createWorkflowProfileResolver([{ ...profile, enabled: false }], context())('fast'),
    /disabled/
  );
  assert.throws(
    () =>
      createWorkflowProfileResolver(
        [{ ...profile, provider: 'other' }],
        context(undefined, [model('active', 'fast')])
      )('fast'),
    /configured provider does not expose/
  );
  assert.throws(
    () =>
      createWorkflowProfileResolver(
        [profile],
        context(undefined, [model('active', 'fast')], [])
      )('fast'),
    /configured model is unavailable from its configured provider/
  );
  assert.throws(
    () =>
      createWorkflowProfileResolver(
        [profile],
        context(undefined, [model('active', 'fast', false)])
      )('fast'),
    /thinking level is unsupported/
  );
  assert.throws(
    () => createWorkflowProfileResolver([profile], { ...context(), model: undefined })('fast'),
    /no configured provider or active session model/
  );
  assert.deepEqual(
    createWorkflowProfileResolver([{ ...profile, provider: 'other' }], {
      ...context(undefined, [model('other', 'fast')]),
      model: undefined
    })('fast'),
    { model: model('other', 'fast'), thinkingLevel: 'high' }
  );
});
