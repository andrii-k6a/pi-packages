import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { type ExtensionAPI, getAgentDir, SettingsManager } from '@earendil-works/pi-coding-agent';

const PLACEHOLDER = '[Review feedback]';
const CUSTOM_PENDING = 'review-feedback-pending';
const CUSTOM_RESOLVED = 'review-feedback-resolved';

type PendingReview = {
  reviewId: string;
  reviewDir: string;
  diff: string;
  createdAt: string;
};

type TextBlock = {
  type: 'text';
  text: string;
};

type Component = {
  render(width: number): string[];
  invalidate(): void;
};

type TUI = {
  stop(): void;
  start(): void;
  requestRender(full?: boolean): void;
};

type ReviewContext = {
  mode: string;
  cwd: string;
  ui: {
    custom<T>(
      factory: (
        tui: TUI,
        theme: unknown,
        keybindings: unknown,
        done: (result: T) => void
      ) => Component
    ): Promise<T>;
    notify(message: string, level: 'info' | 'warning' | 'error'): void;
    setEditorText(text: string): void;
  };
  sessionManager: {
    getSessionDir(): string;
    getSessionId(): string;
    getSessionFile(): string | undefined;
  };
};

type ExternalEditorResult = { ok: true; content: string } | { ok: false; reason: string };

class ExternalEditorLauncher implements Component {
  #started = false;

  readonly #initialText: string;
  readonly #editorCommand: string | undefined;
  readonly #onDone: (result: ExternalEditorResult) => void;
  readonly #tui: TUI;

  constructor(
    tui: TUI,
    initialText: string,
    editorCommand: string | undefined,
    onDone: (result: ExternalEditorResult) => void
  ) {
    this.#tui = tui;
    this.#initialText = initialText;
    this.#editorCommand = editorCommand;
    this.#onDone = onDone;
  }

  render(_width: number): string[] {
    if (!this.#started) {
      this.#started = true;
      setImmediate(() => this.#open());
    }

    return ['Review feedback: opening external editor...'];
  }

  invalidate(): void {}

  #open(): void {
    let result: ExternalEditorResult;
    try {
      result = openExternalMarkdownEditor(this.#tui, this.#initialText, this.#editorCommand);
    } catch (error: unknown) {
      // This runs from setImmediate, so a throw here would leave /feedback waiting forever.
      result = { ok: false, reason: errorMessage(error) };
    }
    this.#onDone(result);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isTextBlock(block: unknown): block is TextBlock {
  return (
    typeof block === 'object' &&
    block !== null &&
    'type' in block &&
    block.type === 'text' &&
    'text' in block &&
    typeof block.text === 'string'
  );
}

function assistantMessageToMarkdown(message: unknown): string | undefined {
  if (
    typeof message !== 'object' ||
    message === null ||
    !('role' in message) ||
    message.role !== 'assistant'
  ) {
    return undefined;
  }

  if (!('content' in message) || !Array.isArray(message.content)) {
    return undefined;
  }

  const markdown = message.content
    .filter(isTextBlock)
    .map((block) => block.text)
    .join('\n\n')
    .trimEnd();

  return markdown.length > 0 ? markdown : undefined;
}

function findLastAssistantMarkdown(
  entries: Array<{ type?: unknown; message?: unknown }>
): string | undefined {
  for (const entry of [...entries].reverse()) {
    if (entry.type !== 'message') {
      continue;
    }

    const markdown = assistantMessageToMarkdown(entry.message);
    if (markdown) {
      return markdown;
    }
  }

  return undefined;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * The editor command for the review: `externalEditor` from the global settings, then `VISUAL`, then
 * `EDITOR`. Project settings are ignored because the command runs through a shell and a project
 * must not choose it. Pi's `nano`/Notepad fallback is left out so a review never silently opens an
 * editor the user did not choose.
 */
export function resolveEditorCommand(cwd: string): string | undefined {
  const configured = SettingsManager.create(cwd, getAgentDir(), {
    projectTrusted: false
  }).getGlobalSettings().externalEditor;
  if (typeof configured === 'string' && configured.trim() !== '') return configured;
  return process.env.VISUAL || process.env.EDITOR || undefined;
}

/** A review file left behind must not turn a finished edit into an error. */
function removeReviewFile(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {}
}

function openExternalMarkdownEditor(
  tui: TUI,
  initialText: string,
  editorCommand: string | undefined
): ExternalEditorResult {
  if (!editorCommand) {
    return {
      ok: false,
      reason:
        'No external editor is configured. Set externalEditor in Pi settings, or VISUAL or EDITOR.'
    };
  }

  const tempFile = join(tmpdir(), `pi-review-feedback-${Date.now()}-${randomUUID()}.md`);
  try {
    writeFileSync(tempFile, initialText, { encoding: 'utf8', mode: 0o600 });
  } catch (error: unknown) {
    removeReviewFile(tempFile);
    return { ok: false, reason: errorMessage(error) };
  }

  try {
    tui.stop();

    const shell = process.env.SHELL || '/bin/sh';
    const command = `${editorCommand} ${shellQuote(tempFile)}`;
    const result = spawnSync(shell, ['-lc', command], { stdio: 'inherit' });

    if (result.status !== 0) {
      return { ok: false, reason: `Editor exited with status ${result.status ?? 'unknown'}.` };
    }

    return { ok: true, content: readFileSync(tempFile, 'utf8') };
  } catch (error: unknown) {
    return { ok: false, reason: errorMessage(error) };
  } finally {
    removeReviewFile(tempFile);
    tui.start();
    tui.requestRender(true);
  }
}

function createUnifiedDiff(originalPath: string, editedPath: string): string {
  const result = spawnSync(
    'git',
    ['diff', '--no-index', '--no-color', '--', originalPath, editedPath],
    {
      encoding: 'utf8'
    }
  );

  if (result.error) {
    return createFallbackDiff(originalPath, editedPath);
  }

  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trimEnd();
  return output.length > 0
    ? shortenDiffPaths(output, originalPath, editedPath)
    : createFallbackDiff(originalPath, editedPath);
}

function shortenDiffPaths(diff: string, originalPath: string, editedPath: string): string {
  return diff
    .replaceAll(originalPath, 'original.md')
    .replaceAll(editedPath, 'edited.md')
    .replace(/^diff --git original\.md edited\.md$/m, 'diff --git a/original.md b/edited.md')
    .replace(/^--- original\.md$/m, '--- a/original.md')
    .replace(/^\+\+\+ edited\.md$/m, '+++ b/edited.md');
}

function createFallbackDiff(originalPath: string, editedPath: string): string {
  const original = readFileSync(originalPath, 'utf8');
  const edited = readFileSync(editedPath, 'utf8');

  return [
    `--- a/${basename(originalPath)}`,
    `+++ b/${basename(editedPath)}`,
    '@@ full file comparison @@',
    '--- original.md',
    original,
    '+++ edited.md',
    edited
  ].join('\n');
}

function hasPlaceholderToken(text: string): boolean {
  return text.split('\n').some((line) => line.trim() === PLACEHOLDER);
}

function removePlaceholderToken(text: string): string {
  return text
    .split('\n')
    .filter((line) => line.trim() !== PLACEHOLDER)
    .join('\n');
}

function buildReviewPrompt(pending: PendingReview, userText: string): string {
  const additionalFeedback = removePlaceholderToken(userText).trim();

  let prompt = `I reviewed your previous message in my editor and made changes.\n\n`;
  prompt += `Use the unified diff below as feedback on that previous message. Infer my intent from additions, removals, rewrites, and comments. Do not mechanically copy my edited text unless that is clearly the right next step.\n\n`;
  prompt += `The review artifact folder is \`${pending.reviewDir}\`. It contains \`original.md\`, \`edited.md\`, \`diff.patch\`, and \`metadata.json\`.\n\n`;
  prompt += `Unified diff:\n\n`;
  prompt += '```diff\n';
  prompt += pending.diff;
  prompt += '\n```';

  if (additionalFeedback.length > 0) {
    prompt += `\n\n${additionalFeedback}`;
  }

  return prompt;
}

function isPendingReview(value: unknown): value is PendingReview {
  return (
    typeof value === 'object' &&
    value !== null &&
    'reviewId' in value &&
    typeof value.reviewId === 'string' &&
    'reviewDir' in value &&
    typeof value.reviewDir === 'string' &&
    'diff' in value &&
    typeof value.diff === 'string' &&
    'createdAt' in value &&
    typeof value.createdAt === 'string'
  );
}

function isResolvedReview(value: unknown): value is { reviewId: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'reviewId' in value &&
    typeof value.reviewId === 'string'
  );
}

function readPendingReviewFromBranch(
  entries: Array<{ type?: unknown; customType?: unknown; data?: unknown }>
): PendingReview | undefined {
  const pendingById = new Map<string, PendingReview>();

  for (const entry of entries) {
    if (entry.type !== 'custom') {
      continue;
    }

    if (entry.customType === CUSTOM_PENDING && isPendingReview(entry.data)) {
      pendingById.set(entry.data.reviewId, entry.data);
    }

    if (entry.customType === CUSTOM_RESOLVED && isResolvedReview(entry.data)) {
      pendingById.delete(entry.data.reviewId);
    }
  }

  return Array.from(pendingById.values()).at(-1);
}

export default function reviewFeedbackExtension(pi: ExtensionAPI) {
  let pendingReview: PendingReview | undefined;

  async function stageReview(ctx: ReviewContext, markdown: string): Promise<void> {
    if (ctx.mode !== 'tui') {
      ctx.ui.notify('/feedback requires interactive mode', 'error');
      return;
    }

    if (pendingReview) {
      ctx.ui.notify(
        'Review feedback is already pending. Submit or discard it before starting another review.',
        'warning'
      );
      return;
    }

    const editorCommand = resolveEditorCommand(ctx.cwd);
    const editorResult = await ctx.ui.custom<ExternalEditorResult>(
      (tui, _theme, _keybindings, done) => {
        return new ExternalEditorLauncher(tui, markdown, editorCommand, done);
      }
    );

    if (!editorResult.ok) {
      ctx.ui.notify(`Review feedback skipped: ${editorResult.reason}`, 'warning');
      return;
    }

    const original = markdown.trimEnd();
    const edited = editorResult.content.trimEnd();
    if (edited.trim().length === 0 || edited === original) {
      return;
    }

    const sessionDir = ctx.sessionManager.getSessionDir();
    const sessionId = ctx.sessionManager.getSessionId();
    const reviewId = `review_${new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-')}_${randomUUID()}`;
    const reviewDir = join(sessionDir, 'feedback', sessionId, reviewId);
    mkdirSync(reviewDir, { recursive: true });

    const originalPath = join(reviewDir, 'original.md');
    const editedPath = join(reviewDir, 'edited.md');
    const diffPath = join(reviewDir, 'diff.patch');

    writeFileSync(originalPath, `${original}\n`, 'utf8');
    writeFileSync(editedPath, `${edited}\n`, 'utf8');

    const diff = createUnifiedDiff(originalPath, editedPath);
    writeFileSync(diffPath, `${diff}\n`, 'utf8');
    writeFileSync(
      join(reviewDir, 'metadata.json'),
      `${JSON.stringify(
        {
          version: 1,
          sessionId,
          sessionFile: ctx.sessionManager.getSessionFile(),
          createdAt: new Date().toISOString(),
          placeholder: PLACEHOLDER,
          reviewDir
        },
        null,
        2
      )}\n`,
      'utf8'
    );

    pendingReview = {
      reviewId,
      reviewDir,
      diff,
      createdAt: new Date().toISOString()
    };

    pi.appendEntry(CUSTOM_PENDING, pendingReview);
    ctx.ui.setEditorText(`${PLACEHOLDER}\n\n`);
    ctx.ui.notify(
      'Review feedback staged. Add optional notes and submit, or delete the placeholder to discard.',
      'info'
    );
  }

  pi.on('session_start', (_event, ctx) => {
    pendingReview = readPendingReviewFromBranch(ctx.sessionManager.getBranch());
  });

  pi.registerCommand('feedback', {
    description: 'Review the latest assistant message in $EDITOR and stage the diff as feedback',
    handler: async (_args, ctx) => {
      await ctx.waitForIdle();

      const markdown = findLastAssistantMarkdown(ctx.sessionManager.getBranch());
      if (!markdown) {
        ctx.ui.notify('No assistant message found to review.', 'warning');
        return;
      }

      await stageReview(ctx, markdown);
    }
  });

  pi.on('input', (event) => {
    if (!pendingReview || event.source === 'extension') {
      return { action: 'continue' };
    }

    if (!hasPlaceholderToken(event.text)) {
      pi.appendEntry(CUSTOM_RESOLVED, {
        reviewId: pendingReview.reviewId,
        resolution: 'discarded',
        resolvedAt: new Date().toISOString()
      });
      pendingReview = undefined;
      return { action: 'continue' };
    }

    const prompt = buildReviewPrompt(pendingReview, event.text);
    pi.appendEntry(CUSTOM_RESOLVED, {
      reviewId: pendingReview.reviewId,
      resolution: 'submitted',
      resolvedAt: new Date().toISOString()
    });
    pendingReview = undefined;

    return {
      action: 'transform',
      text: prompt
    };
  });
}
