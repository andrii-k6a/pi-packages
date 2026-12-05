# Sidefork

`/sidefork` forks the current Pi conversation into a new tmux or Rex pane, leaving the original session open. Use `/tree` to move within a session instead.

## Setup

Sidefork is included when you [install the pi-packages bundle](../../README.md#install-all). To try just this extension from a checkout, run `pi -e ./packages/pi-sidefork` from the repository root.

Run Pi interactively in tmux or Rex, with the matching command (`tmux` or `rex`) on `PATH`. If tmux is nested inside Rex, Sidefork splits the tmux pane. If `TMUX` is set but `TMUX_PANE` is unset or empty, Sidefork reports an error rather than splitting in Rex.

## Usage

Run `/sidefork [right|left|down|up]`. The default is `right`; press Tab to complete a direction.

Sidefork copies the saved conversation through the active leaf and opens the new pane in the same working directory. If Pi hasn't written its session file yet, the new pane starts a fresh session. With `--no-session`, it starts another ephemeral session. Sidefork forwards explicit `-e`, `--extension`, and `--extension=…` flags in order.

The slash command waits for Pi to finish its current work. Shortcuts only work while Pi is idle. The original session stays active and does not emit `session_before_fork`, `session_shutdown`, or `session_start` for this operation.

### Shortcuts

| Key | Direction |
| --- | --- |
| `Ctrl+Alt+Shift+L` | Right |
| `Ctrl+Alt+Shift+H` | Left |
| `Ctrl+Alt+Shift+J` | Down |
| `Ctrl+Alt+Shift+K` | Up |

If your terminal doesn't pass these key combinations through to Pi, use `/sidefork` instead.

## Startup and recovery

A successful split confirms pane creation, not Pi startup. The new pane needs `pi` on its `PATH`. Rex uses a login shell, whose `PATH` may differ from the original pane's.

A failed or timed-out split can still leave a pane open in tmux or Rex. Sidefork keeps any saved fork and reports the backend, the error, and the fork path if available. Check for a new pane first. If the saved fork isn't already open, resume it with `pi --session "<fork-path>"`.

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
