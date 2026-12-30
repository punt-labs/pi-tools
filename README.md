# pi-tools

Small, reusable extensions for the
[Pi coding agent](https://github.com/earendil-works/pi/tree/main/packages/coding-agent).
The package provides tools for managing long-running terminal processes and
delegating file implementation to a separately configured Pi coding agent.
Its shell guard gives Pi bash commands a default time limit.

> [!IMPORTANT]
> This project is in early development. It is installed from source, and its
> tool APIs may change before the first tagged release. Pin a Git commit when
> reproducibility matters.

## Requirements

- macOS or Linux
- Node.js 24 or later and Bash through Pi's configured shell path or `PATH`
- A compatible [Pi CLI](https://github.com/earendil-works/pi/tree/main/packages/coding-agent),
  tested with version **1.6.1**
- [tmux](https://github.com/tmux/tmux/wiki)
- POSIX process groups and `ps` when using the shell guard or coder
- A configured Pi provider and model when using `pi_coder`

The coder and smoke runners require `--mode json`, `-p`, `-e`, `--offline`,
`--no-session`, `--no-approve`, `--no-extensions`, `--no-context-files`,
`--no-skills`, `--no-prompt-templates`, and `--no-mcp`. Explicit `-e` files must
still load when extension discovery is disabled. Other CLI releases must
support this behavior; version numbers alone do not prove compatibility.
The guard also requires Pi's public `getSettings` API for shell settings.

Ensure the intended `pi` executable is first on `PATH`. A development SDK can
expose a different CLI: the SDK-provided CLI 0.84.1 rejects `--no-mcp` and is not
compatible with this flag set. The smoke reports an actionable compatibility
error without dropping isolation flags, retrying, or changing Pi's exit code.

The guard supervises command groups through Node.js; no GNU `timeout` or
coreutils installation is required. Linux execution has been checked; macOS
execution has not. See [`docs/CODING.md`](docs/CODING.md) for provider setup
and process-supervision limits.

Pi extensions execute with the same system access as Pi itself. Review an
extension before installing it, especially when Pi can run commands without
confirmation.

## Install

Install the package for the current user:

```bash
pi install git:github.com/punt-labs/pi-tools
```

Try it for one Pi run without changing settings:

```bash
pi -e git:github.com/punt-labs/pi-tools
```

Pin an installation to a tag or commit by adding `@<ref>`:

```bash
pi install git:github.com/punt-labs/pi-tools@<commit-sha>
```

The package loads all extensions by default. Use `pi config` to disable an
extension you do not need, including `pi-coder` and `bash-guard`. Loading the
guard changes the parent session's bash tool too, not only nested coder calls.

Pi Tools no longer opens a Biff mailbox or a tmux session for messaging.
For the replacement, use a matching plugin, CLI and daemon that include
[native Biff for Pi](https://github.com/punt-labs/biff/pull/924). Before
upgrading, use `pi config` to disable the old `biff-bridge.ts` extension
and remove any separate registration of that bridge. Keep the exclusion
if an older Biff installer still reports a conflict. Reload Pi and check
that `/biff:connect` and `/biff:status` are available. A build that only
provides `/biff` does not include the replacement.

For a local source checkout, load only the coder and its shell guard:

```bash
pi --no-extensions -e ./extensions/pi-coder.ts -e ./extensions/bash-guard.ts
```

`--no-extensions` disables discovery; explicit `-e` paths still load. A package
path loads its selected package resources, while a file path loads that
extension. Configure the provider before making a coder call.

Update or remove the package with Pi's package manager:

```bash
pi update --extensions
pi remove git:github.com/punt-labs/pi-tools
```

## Extensions

### `pi-coder`

`pi_coder(task, target_path)` delegates one focused file to a fresh Pi agent.
The parent owns architecture, file boundaries, interfaces, allowed writes, and
acceptance checks. The child writes the file on the shared filesystem, then
compiles, runs, and tests its implementation with tools.

Set both `PI_CODER_PROVIDER` and `PI_CODER_MODEL`; neither has a default.
`PI_CODER_THINKING` optionally selects a Pi thinking level. Provider endpoint
and authentication setup belong in Pi configuration, not the task prompt.
`PI_CODER_API_KEY` is an optional credential for a provider configured to use
it; it is not a provider selector or an automatic authentication mapping.

Valid configuration at extension load enables guidance requiring source-file
delegation. Without it, other editing tools remain usable; calling `pi_coder`
returns a configuration error before starting a child. Relative target paths
and the child's working directory use Pi's active workspace, not the host
process's startup directory.

Each call has no previous conversation or previous-call history. It can still
inspect accessible files and use the same user's network and tools. A requested
source-file scope is an instruction, not a filesystem restriction.

The returned worker report is **pending parent verification**. Before accepting,
the parent must inspect the actual diff, enforce allowed files, and independently
run the specified tests and integration checks. A file preview, worker report,
or token-usage summary is not proof. Never call this writing tool merely to
verify an existing file. See [`docs/CODING.md`](docs/CODING.md) for the full
contract and configuration example.

### `bash-guard`

Replace Pi's bash tool with one that supervises each command in its own detached
POSIX process group, preserving Pi's configured shell executable and command
prefix in the active workspace. `PI_BASH_TIMEOUT_S` accepts a positive finite
number of seconds within Node's timer ceiling; missing or invalid values use
120 seconds.
The deadline sends TERM, followed by KILL after 10 seconds if needed. A shorter
per-call timeout still applies; a longer one cannot extend the guard's ceiling.
Command exit kills background members of the owned group, and cancellation
kills that group without affecting independent command groups.

This is a per-command limit, not a total worker-runtime limit or hard output
volume cap on command output files. Fast commands can still produce substantial
disk output before timeout. Separately, `pi_coder` caps retained nested-Pi
stdout and stderr at 8 MiB combined. Transcript overflow fails the delegation;
cancellation and overflow terminate its process group with TERM, followed by
KILL after one second if needed. That is not the shell guard's 10-second grace
period and does not impose a hard disk-usage cap.
The guard removes `PI_CODER_API_KEY` from bash subprocess environments; parent
and nested Pi processes retain it for provider authentication. It does not
remove every credential or restrict access to credential files, other tools,
the filesystem, or the network.

### `keep`

Manage long-running or interactive processes in tmux without leaving Pi. The
extension owns sessions with a `keep-` prefix and exposes their current output
to the agent.

| Tool | Purpose |
| --- | --- |
| `keep_watch` | Refresh a command and optionally wake the agent with output |
| `keep_run` | Start a long-running or interactive command |
| `keep_after` | Capture a kept session after a delay and wake the agent |
| `keep_capture` | Read the current output from a kept session |
| `keep_send` | Send one line to an interactive session |
| `keep_stop` | Stop a kept session |
| `keep_list` | List active kept sessions |

The `/keep` command provides the same operations for direct human use.

Example uses include watching pull-request checks, running a development
server, or keeping an interactive CLI available across agent turns. Watch
sessions return the latest refreshed snapshot rather than their entire output
history. `keep_watch` supports `change` (the default), `always`, and `never`
wake policies. A wake injects the current pane and triggers another agent turn;
busy turns coalesce to the newest update. A watch whose tmux session exits on
its own stops automatically and delivers a final notice rather than repeating
capture failures.

Session names must use 1-64 characters from `A-Z`, `a-z`, `0-9`, `-`, and `_`.
The name becomes part of the tmux target, so characters such as `:` and `.`
are rejected. `keep_send` delivers exactly one line and rejects control
characters, including embedded newlines. Watch and delayed-wake intervals must
be no larger than the Node timer ceiling (about 24.8 days).

### `/every`

Schedule a bounded repeating LLM instruction:

```text
/every <n>s|<n>m|<n>h <LLM command> <max_times>
```

For example:

```text
/every 120s vox say "What's up?" 5
```

Use `/every status` to inspect the active schedule and `/every stop` to cancel
it. Timer ticks that occur while the agent is busy coalesce into one pending
delivery, and all schedules are cancelled when the Pi session shuts down. The
interval must be no larger than the Node timer ceiling (about 24.8 days). See
[`docs/SCHEDULING.md`](docs/SCHEDULING.md) for delivery semantics and complete
PR and Vox examples.

## Development

Clone the repository and install its Node development dependencies:

```bash
git clone https://github.com/punt-labs/pi-tools.git
cd pi-tools
npm install
make check
```

The repository includes a Nix development shell for macOS and Linux:

```bash
nix develop
npm install
make check
```

`make check` runs TypeScript type checking, ESLint, Prettier verification,
offline helper and extension tests, and Markdown linting. Local process tests
require Node.js 24, Bash, and POSIX process groups; offline means no live
provider or relay is needed, not that every test is a pure function.

See [`docs/TESTING.md`](docs/TESTING.md) for
the full test strategy and [`DESIGN.md`](DESIGN.md) for accepted architectural
decisions.

Coder-specific configuration and independent acceptance checks are documented
in [`docs/CODING.md`](docs/CODING.md). Release-facing changes are recorded in
[`CHANGELOG.md`](CHANGELOG.md).

The coder's deterministic loopback smoke uses real installed parent and nested
Pi processes with fake provider responses and credentials. Run it with
`make smoke-coder`. It exercises tool
invocation and file/shell checks, not real-model coding quality. See the testing
guide for its platform requirements and the separate live acceptance workflow.

## Repository scope

This repository is intended for Pi-native utilities with small implementations
and no independent release lifecycle: extensions, thin CLI adapters, prompt
templates, themes, and reusable skills. Larger tools with their own engines or
release requirements should live in dedicated repositories.

## License

[MIT](LICENSE) © 2026 Punt Labs
