# pi-subagent

`pi-subagent` lets the model hand work to subagents. It adds an `agent` tool that runs one child pi session with its own context and returns its final answer. The tool is available only inside `codemode` scripts, so the model can start many agents in parallel, collect their results in the script, and read only a summary. A large job, such as auditing every file in a repository, then never fills your session's context.

## Setup

pi-subagent is included when you [install the pi-packages bundle](../../README.md#install-all). To try just this extension from a checkout, run `pi -e ./packages/pi-subagent` from the repository root.

The tool needs `codemode`. Turn it on with `"defaultTools": ["+codemode"]` in your settings, or start pi with `pi --tools +codemode`. The model sees `agent` in the `codemode` tool description, together with its rules and your current limits.

## Usage

Describe a task that is wide or needs an independent check, for example "Audit every route handler under `src/routes` for missing auth checks, and verify each finding." The model then writes a script that starts agents for the items, collects what they report, and checks the findings. You get one report instead of the agents' transcripts.

While agents run, a widget above the editor lists each running agent with its elapsed time and current tool call, and counts the queued ones. Esc aborts the script's running agents and stops the commands they started.

The model can change any of these defaults for a call, and can ask an agent for a structured result with a JSON schema. The full list of parameters is in `src/subagent.ts`.

| Setting | Default |
| --- | --- |
| Tools | `read`, `grep`, `find`, `ls`, so agents are read-only. `bash`, `edit` and `write` are also available. |
| Model | The session model, so a large fan-out runs at its price. |
| Thinking | `low` |
| Time limit | 600 seconds, up to 3600. Waiting for a free slot does not count. |
| Working directory | The session directory |

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `PI_SUBAGENT_MAX_AGENTS` | `8` | Agents running at once. Further calls wait for a free slot. Raise it only after a run with no rate limit errors. |
| `PI_SUBAGENT_MAX_COST` | `8` | USD that the agents of one script may spend. See [Cost limit](#cost-limit). |

## Cost limit

The agents of one script share a budget, set in USD with `PI_SUBAGENT_MAX_COST`. The tool adds up what each agent costs, including agents that time out or fail. Once the script has spent its limit, agents that have not started reject with `agent budget exhausted`, and agents that are already running finish. Each script has its own budget, so the session total can be higher.

An agent's cost is known only when it ends, so a script can overshoot the limit by what the running agents cost at that moment. A single agent has no cost limit of its own, only its time limit. A model without price data counts as free, so the limit does not stop it.

Every agent's usage is added to the session total, also when the agent fails.

## Provider failures

When an agent's provider fails, for example a model that is listed but not deployed, or one that is out of quota, the error names the model and lists the models that worked in this pi session. The model can then rerun the failed items on one of them and tell you. Other failures, such as a timeout, an abort, or an agent that never submits its result, are reported to the model as errors.

## Logs

Each agent appends one JSON line per event to a log while it runs: its prompt, every tool call, every assistant message with its cost, retries, and the final result or error. Logs are in `$TMPDIR/pi-subagent/<time>-<run>/<n>-<label>.jsonl`. The path is in the agent's result and in the error of any agent that started. Follow a running agent with `tail -f`. After a crash, the last line shows where an agent stopped, and the logs of finished agents still hold their results. Tool output is cut to 500 characters per call.

Logs contain prompts and parts of the files agents read. Only your user can read them. Nothing deletes them, so remove old runs yourself or leave them to the system's temp cleaning.

## Security

Agents use your credentials and skip your extensions, so permission hooks never see their tool calls. The default tools are read-only, but `read` can open any file you can, including `.env` files and `auth.json`. The model can give an agent `bash`, `edit` or `write`, and that agent runs unguarded. Such an agent should work in its own checkout.

Agents read files you may not have written, so treat their results as untrusted.

## Limitations

- A script blocks the main session's turn until it finishes. To keep working, run the task in a separate `pi -p` process, for example in another pane.
- A rerun starts every agent again. The results of finished agents are only in their [logs](#logs).
- Agents that change files need their own checkout, such as one from `git worktree add`, to avoid colliding.
- An agent has no UI, so it cannot ask you questions.
- An agent skips extensions, skills, prompt templates and context files such as `AGENTS.md`. It also ignores project-local pi files in its working directory: `.pi` settings, extensions and `SYSTEM.md`.
- Agents share your credentials and providers through a private field of pi's model registry. If a future pi version stops exposing it, each agent loads your extensions instead. That still works, but every agent then repeats their startup work and side effects.

## Development

The text the model and the agents read is in `src/prompts/`. Edit those files directly. The tool parameter descriptions stay in `src/subagent.ts`, next to the schema.

```bash
npm run test -- packages/pi-subagent
```
