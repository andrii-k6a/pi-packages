import { describe, expect, it } from 'vitest';
import {
  fill,
  guidelines,
  rulesFrom,
  subagentSystemPrompt,
  toolDescription
} from '../src/prompts.js';

describe('fill', () => {
  it('replaces every placeholder', () => {
    expect(fill('{{a}} and {{b}} and {{a}}', { a: 1, b: 'two' })).toBe('1 and two and 1');
  });

  it('throws on a placeholder with no value, which is a typo in a prompt file', () => {
    expect(() => fill('limit {{agentLimt}}', { agentLimit: 8 })).toThrow('{{agentLimt}}');
  });
});

describe('rulesFrom', () => {
  const file = (yaml: string) => `---\n${yaml}\n---\n`;

  it('reads the rules list, folding a wrapped rule into one line', () => {
    const text = file('# a note\nrules:\n  - >-\n    first rule that\n    wraps\n  - second rule');
    expect(rulesFrom(text)).toEqual(['first rule that wraps', 'second rule']);
  });

  it('throws when the front matter has no rules, so a broken edit is not silent', () => {
    expect(() => rulesFrom('no front matter')).toThrow('rules');
    expect(() => rulesFrom(file('rules: []'))).toThrow('rules');
    expect(() => rulesFrom(file('rules:\n  - 1\n  - two'))).toThrow('rules');
  });
});

describe('guidelines', () => {
  it('shows the limits in force and where the logs are', () => {
    const text = guidelines(6, 2.5, '/tmp/logs').join('\n');
    expect(text).toContain('At most 6 `agent` calls run at once');
    expect(text).toContain('One script may spend $2.5.');
    expect(text).toContain('under /tmp/logs');
  });

  it('leaves no placeholder unfilled', () => {
    expect(guidelines(8, 8, '/tmp/logs').join('\n')).not.toContain('{{');
  });

  it('names the tool in every rule, because pi appends the rules without a tool name', () => {
    const rules = guidelines(8, 8, '/tmp/logs');
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) expect(rule).toMatch(/`(tools\.)?agent`/);
  });

  it('lists how a rejection starts, so the model can tell the causes apart', () => {
    const text = guidelines(8, 8, '/tmp/logs').join('\n');
    for (const prefix of [
      'provider error (provider/id)',
      'agent timed out',
      'agent was aborted',
      'agent finished without calling submit_result',
      'agent budget exhausted'
    ]) {
      expect(text).toContain(prefix);
    }
  });
});

describe('toolDescription', () => {
  it('is one line with no placeholder left', () => {
    const text = toolDescription();
    expect(text).not.toContain('\n');
    expect(text).not.toContain('{{');
    expect(text).toContain('Promise.allSettled');
  });
});

describe('subagentSystemPrompt', () => {
  it('tells the child it works alone', () => {
    expect(subagentSystemPrompt()).toContain('do not ask questions');
    expect(subagentSystemPrompt()).not.toContain('{{');
  });

  it('adds the submit tool by name when a result is expected', () => {
    expect(subagentSystemPrompt()).not.toContain('submit_result');
    expect(subagentSystemPrompt('submit_result')).toContain('call the submit_result tool once');
  });
});
