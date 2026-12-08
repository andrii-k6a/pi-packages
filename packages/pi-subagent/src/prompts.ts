import { readFileSync } from 'node:fs';
import { parseFrontmatter } from '@earendil-works/pi-coding-agent';
import { usd } from './budget.js';

const dir = new URL('./prompts/', import.meta.url);

function read(name: string): string {
  return readFileSync(new URL(name, dir), 'utf8');
}

/** A wrapped paragraph becomes one line. */
const oneLine = (text: string) => text.trim().replace(/\s*\n\s*/g, ' ');

/** Replaces `{{name}}`. A name with no value is a typo in a prompt file, so it throws. */
export function fill(text: string, values: Record<string, string | number>): string {
  return text.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => {
    const value = values[name];
    if (value === undefined) throw new Error(`unknown placeholder {{${name}}} in a prompt file`);
    return String(value);
  });
}

/** The rules are a YAML list in the front matter of `guidelines.md`, parsed by pi. */
export function rulesFrom(text: string): string[] {
  const { rules } = parseFrontmatter<{ rules?: unknown }>(text).frontmatter;
  if (
    !Array.isArray(rules) ||
    rules.length === 0 ||
    rules.some((rule) => typeof rule !== 'string')
  ) {
    throw new Error('guidelines.md needs a `rules` list of strings in its front matter');
  }
  return rules as string[];
}

export function toolDescription(): string {
  return oneLine(read('tool-description.md'));
}

/** Rules for the model. They show the limits in force, so the model can plan around them. */
export function guidelines(agentLimit: number, costLimit: number, logRoot: string): string[] {
  const values = { agentLimit, costLimit: usd(costLimit), logRoot };
  return rulesFrom(read('guidelines.md')).map((rule) => fill(rule, values));
}

/** What the subagent is told, on top of pi's default system prompt. */
export function subagentSystemPrompt(submitTool?: string): string {
  const base = oneLine(read('subagent-system-prompt.md'));
  if (!submitTool) return base;
  return `${base} ${fill(oneLine(read('subagent-system-prompt-schema.md')), { submitTool })}`;
}
