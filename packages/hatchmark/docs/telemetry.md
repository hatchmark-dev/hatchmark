# Telemetry

The `hatchmark` command line tool sends one small anonymous event after each command, so we can
see which commands people use, which errors they hit, and how long commands take. It never sends
your specs, data, SQL, file paths or project names. You can turn it off at any time.

## What is sent

One JSON object per command, posted to `https://api.hatchmark.dev/v1/telemetry`:

```json
{
  "id": "3f1c2b9e-8d4a-4f6b-9c2e-1a7d5e3b8f20",
  "command": "build",
  "codes": ["HM2003"],
  "version": "0.4.1",
  "os": "darwin",
  "duration_ms": 1834,
  "agent": true
}
```

| Field         | What it holds                                                                                                                                           |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`          | A random UUID created on this machine the first time telemetry is on. It is not derived from anything about you or the machine.                         |
| `command`     | The command name, such as `build` or `check`; `help` for help; `null` for a command Hatchmark doesn't know. Arguments and option values are never sent. |
| `codes`       | The diagnostic codes of the errors the command reported, such as `HM2003`, at most 20, without their messages. Empty when it succeeded.                 |
| `version`     | The Hatchmark version.                                                                                                                                  |
| `os`          | The platform as Node.js names it: `darwin`, `linux`, `win32` and so on.                                                                                 |
| `duration_ms` | How long the command took, in whole milliseconds.                                                                                                       |
| `agent`       | `true` when an AI coding agent ran the command (detected with `@vercel/detect-agent`, the same check that picks JSON output).                           |

Nothing else is sent, and the collector refuses any event with another field. It does not keep or
pass on your IP address, and it stores events with our analytics provider, PostHog, as anonymous
events with no person profile and no location lookup.

## When it is sent

- The first time a command runs with telemetry on, Hatchmark prints a notice on stderr and sends
  nothing. Events start with the next command.
- After that, each command sends its event when it finishes. A separate background process sends
  it with a 3 second timeout, so a slow or missing network never slows a command down or changes
  its output or exit code.
- `hatchmark telemetry` itself never sends an event.

## Turning it off

Any one of these turns telemetry off. They are checked in this order, and the first that applies wins:

1. `DO_NOT_TRACK=1` in the environment (any value except empty, `0` or `false`).
2. `HATCHMARK_TELEMETRY_DISABLED=1` in the environment (same values).
3. `telemetry: false` in the project's `hatchmark.yaml`, which turns it off for everyone who runs
   Hatchmark in that project, CI included. `hatchmark init` writes `telemetry: true`, which leaves
   the choice to each person.
4. `hatchmark telemetry disable`, which turns it off for every project on this machine and deletes
   the random ID. `hatchmark telemetry enable` turns it back on with a new ID.

`hatchmark telemetry` (or `hatchmark telemetry status`) shows whether events are sent, which switch
turned them off, the random ID, and where the setting is stored. The setting lives in
`telemetry.json` under `$XDG_CONFIG_HOME/hatchmark/`, `%APPDATA%\hatchmark\` on Windows, or
`~/.config/hatchmark/` otherwise. When Hatchmark can't write that file, it sends nothing.

In JSON mode `hatchmark telemetry` prints:

```json
{
  "format_version": "1",
  "action": "status",
  "enabled": false,
  "off": "DO_NOT_TRACK",
  "id": null,
  "file": "/home/me/.config/hatchmark/telemetry.json"
}
```

`off` is `null` when telemetry is on, otherwise one of `DO_NOT_TRACK`,
`HATCHMARK_TELEMETRY_DISABLED`, `hatchmark.yaml` or `hatchmark telemetry disable`.
