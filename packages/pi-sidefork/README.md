# Sidefork

`/sidefork` forks the current Pi conversation into a new tmux or Rex pane, leaving the original session open. Use `/tree` to move within a session instead.

## Setup

Sidefork is included when you [install the pi-packages bundle](../../README.md#install-all). To try just this extension from a checkout, run `pi -e ./packages/pi-sidefork` from the repository root.

Run Pi interactively in tmux or Rex, with the matching command (`tmux` or `rex`) on `PATH`. If tmux is nested inside Rex, Sidefork splits the tmux pane. If `TMUX` is set but `TMUX_PANE` is unset or empty, Sidefork reports an error rather than splitting in Rex.

## Usage

Run `/sidefork [right|left|down|up]`. The default is `right`; press Tab to complete a direction.

Sidefork copies the saved conversation through the active leaf into a new session and opens the new pane in the same working directory. The copy is stored where Pi's `/fork` and `/clone` store sessions: the custom session directory if one is set (`--session-dir`, `PI_CODING_AGENT_SESSION_DIR`, or the `sessionDir` setting), otherwise the default folder for the working directory. If the session runs in a different directory than its header records, for example after choosing "Continue" at the missing-directory prompt, the fork uses the current directory.

If Pi hasn't written its session file yet, the new pane starts a fresh session. With `--no-session`, it starts another ephemeral session.

The slash command waits for Pi to finish its current work. Shortcuts only work while Pi is idle. The original session stays active and does not emit `session_before_fork`, `session_shutdown`, or `session_start` for this operation.

### What the new pane inherits

The new pane is a separate Pi process that doesn't reliably inherit Pi's environment, so Sidefork repeats these settings on its command line:

- `--agent-dir`, when the agent directory isn't `~/.pi/agent`.
- `--session-dir`, when a custom session directory is in use, as an absolute path. Ephemeral sessions have none.
- The restriction and resource flags Pi was started with, as typed: `-t`/`--tools`, `-xt`/`--exclude-tools`, `-nt`, `-nbt`, `-e`/`--extension`, `-ne`, `--no-mcp`, `--skill`, `-ns`, `--prompt-template`, `-np`, `--theme`, `--no-themes`, `-nc`, `--system-prompt`, `--append-system-prompt`, `--models`, and `-na`. This is the set Pi repeats when a terminal resumes a session.

Sidefork doesn't repeat prompts or `@file` arguments, `--api-key`, `--provider`, `--model`, `--thinking`, `--name`, session selection flags (`--session`, `--continue`, `--fork`, …), display flags, `--offline`, flags that extensions register, or other environment variables. `--approve` (`-a`) isn't repeated either: the new pane uses a saved project-trust decision or asks for its own. The forked session keeps its model and thinking level.

Pi resolves relative paths in flags from the directory it started in. If the session runs in another directory, for example after you resumed a session from another project, flags could point elsewhere. Sidefork then reports an error and neither opens the pane nor creates a fork.

### Shortcuts

| Key | Direction |
| --- | --- |
| `Ctrl+Alt+Shift+L` | Right |
| `Ctrl+Alt+Shift+H` | Left |
| `Ctrl+Alt+Shift+J` | Down |
| `Ctrl+Alt+Shift+K` | Up |

If your terminal doesn't pass these key combinations through to Pi, use `/sidefork` instead.

## Startup and recovery

Rex starts Pi through an interactive login shell, which reads startup files such as `~/.zshrc`.

A successful split confirms pane creation, not Pi startup. The new pane needs `pi` on its `PATH`.

A failed or timed-out split can still leave a pane open in tmux or Rex. Sidefork keeps any saved fork and reports the backend, the error, and the fork path if available. Check for a new pane first. If the saved fork isn't already open, resume it with `pi --session "<fork-path>"`, adding the same `--agent-dir` or `--session-dir` if the original Pi used one.

## Configuration

Set shortcuts in `~/.pi/agent/pi-sidefork/settings.json` (under `PI_CODING_AGENT_DIR` if set) or `<project>/.pi/pi-sidefork/settings.json`. The project file replaces the global file; settings aren't merged.

Set `shortcutsEnabled` to `false` to disable all shortcuts without disabling `/sidefork`. Use `shortcuts` to change individual bindings. Omitted directions keep their defaults; set a direction to `false` or `null` to disable its shortcut.

```json
{
  "shortcuts": {
    "right": "alt+l",
    "left": "alt+h",
    "down": false
  }
}
```

## Development

From the repository root:

```sh
npm install
npm test -- packages/pi-sidefork
pi -e ./packages/pi-sidefork
```
