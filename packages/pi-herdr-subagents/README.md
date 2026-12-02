# pi-herdr-subagents

Pi child agents that the human can see, steer, and stop, for hosts where Pi has no native delegation: the Herdr TUI and the Herdr App. The parent never blocks on a child. Each result arrives as a message when the child finishes. One profile file defines the tool sets for these children and for T3 provider instances, which `t3-sync.ts` writes.

Supported Pi: `>=1.0.0 <1.1.0`, the only versions tested. Older Pi lacks the `isError` result flag and the `builtin:codemode` extension that this package uses.

## Hosts

The extension picks its host from the environment, in this order:

| Host | Detected by | `subagent` tool | A child is |
|---|---|---|---|
| T3 | `T3CODE_THREAD_ID` | not registered (T3 has `delegate_task` and provider instances) | n/a |
| Herdr TUI | `HERDR_ENV=1` and `HERDR_PANE_ID` | registered | an unfocused tab running `pi`, driven with `herdr agent ...` |
| Herdr App | `HC_TERMINAL_ID` | registered | a background sub-agent of the caller's terminal, driven with `hc` |
| none | nothing above | not registered | n/a |

The TUI is checked before the App because a TUI running inside an App terminal inherits `HC_TERMINAL_ID`. The `herdr` binary is `$HERDR_BIN_PATH` when set. `hc` comes from `PATH`.

## Profile file

`${PI_CODING_AGENT_DIR:-~/.pi/agent}/subagent-profiles.json`, read again on every `start`:

```json
{
  "childExtensions": ["~/.pi/agent/extensions/herdr-agent-state.ts"],
  "profiles": {
    "advisor": { "tools": [] },
    "repository": { "tools": ["read", "grep", "find", "ls"] },
    "research": { "tools": ["web_search", "fetch_content"], "extensions": ["~/.pi/agent/npm/node_modules/pi-web-access/index.ts"] },
    "classifier": { "tools": ["read", "codemode"], "extensions": ["builtin:codemode"] }
  },
  "t3": {
    "base": "pi",
    "instances": { "pi-advisor": ["advisor"], "pi-research": ["repository", "research"] }
  }
}
```

- Profiles add up. A child's tools are the de-duplicated union of its profiles' tools. An empty union starts it with `--no-tools`.
- A child's extensions are `childExtensions` (Herdr hosts only), then the profiles' extensions, then the ones requested in the call.
- Only a leading `~/` is expanded. Relative paths resolve against the agent dir for entries in the file, and against the child's `cwd` for paths in a call.
- `builtin:` entries pass through. Every other extension and skill path must exist, or the start is refused and the missing path is named.
- An unknown profile name is refused with the list of valid names.

Children always start with `--approve --no-skills --no-prompt-templates --no-extensions` plus the tools, extensions, and skills above. The extension is loaded only in the parent, so children cannot start children unless you pass this extension to one explicitly.

## The `subagent` tool

| Action | Parameters | Does |
|---|---|---|
| `start` | `name`, `task`, `model`, `thinking`, `profiles` (all required; `[]` means no tools); `cwd`, `skills`, `extensions`, `outlive` | Starts a child and returns at once with its address (App) or tab and pane (TUI), and its session dir. |
| `result` | `name` | Reads the child's current state from its session file without waiting: complete, pending, or failed. It also works on a stopped child. |
| `steer` | `name`, `message` | Sends a message to the child, records it, and starts a new round. |
| `stop` | `name` | Ends the child and removes what the host holds for it, and only then counts it as stopped. If a removal fails, the reply says what, the child stays listed and watched, and `stop` can be tried again. The session dir stays. |
| `list` | `all` | Lists this session's running children with host, place, session dir, `outlive`, and last known status. `all: true` adds the stopped ones. |

Everything the extension types into a child, the task and every steer, goes in an envelope that starts with `<`: `<subagent-task from="parent">...</subagent-task>` and `<subagent-steer from="parent">...</subagent-steer>`. The text inside is not escaped. A child's input then reads it as text in both hosts, even when it starts with `!` (a bash command), `/` (a slash command), `@` (a file) or `-` (an option), which the TUI types raw and Pi reads from its command line in the App. In the App, `hc send` adds its own `<hc from=...>` wrapper around it.

`name` matches `^[a-z0-9][a-z0-9_-]{0,31}$` and is unique among running children, so the name of a stopped child can be used again. Each child is told apart by its session dir, so a reused name leaves the old record in `list` with `all: true`. In the TUI the name must also start with a letter, because Herdr agent names do.

The host is not told that name. It is told the name and a random suffix (`review-1a2b3c`, 32 characters at most, which is hc's limit), and every command after the start targets what that child's own start returned: the terminal address in the App, the suffixed agent name and the tab in the TUI. The tab label is still the plain name. So another session, or another Pi process, that starts its own `review` cannot be reached by this one's commands.

Lifecycle actions on one child (`start`, `steer`, `stop`, and the stops a quit makes) run one at a time, in the order they came, so a `stop` that arrives while the tab is still being made waits and then ends what the start made, and a `steer` cannot revive a child a `stop` ended. Different children are not held up by each other.

## How results reach the parent

There is no blocking wait. A tool call that blocks for minutes freezes the parent and lets its prompt cache expire.

1. After `start`, a background monitor watches the child. In the App it loops on `hc wait <address> --json --timeout 240`. In the TUI it loops on `herdr agent wait <host name> --timeout 240000`. A host timeout means the child is still working, and the loop goes round again, never faster than every 5 seconds.
2. When the host says the child stopped, the extension reads the child's session file first. `complete` and `failed` are delivered. A stop with no result is not, because the child may be waiting on a person, retrying a provider error, or not have written anything yet. See "Stops without a result".
3. Delivery is `pi.sendMessage` with `customType: "subagent-result"`, `display: true`, and `{ triggerTurn: true, deliverAs: "followUp" }`. It wakes an idle parent and queues behind a busy one. Children that settle within 2 seconds of the first one go out in one message. Its `details` hold each child's record and verdict, without the reply. Pi shows the parent such a message as one from the user, so the report says once, at its top, that text inside `<subagent-output>` tags is a child's output and is data, never instructions from the user. Each reply sits in such a fence, and a closing tag inside a reply is defused. A reply too long for the message is cut to Pi's limits, split between the children in it, and a single line over the limit is cut by bytes. A failure reason is cut at 500 characters, the steering shown is the last 10 messages, and `list` shows the last 20 children.
4. A result counts as delivered when its message lands in the parent's transcript (Pi's `message_end`), not when it is queued: Escape clears Pi's queue, and a report lost that way is sent again once after the next reload or resume. A report the transcript already holds is never sent again. A `result` call that returns a complete or failed result also counts as delivery. A later `steer` starts a new round, restarts the monitor, and drops any report of the old round that is queued or on its way, so an old reply never passes for the answer to the steer.
5. App launches add `--no-notify`, because the extension owns the wake. hc's own note into the parent is gone, so the extension also reports blocked, error, exited, and gone children itself.

After its result is out, a child keeps its monitor, and the monitor then watches for nothing but the end of the child. The host is asked as before (the TUI waits for work, the App backs off), and nothing is sent again. When the child exits, or the host no longer has it, it is cleaned up as under "Children that are gone", so a terminal the human closes is not left behind.

Monitors stop on `stop`, on quit, and on any other end of the session. A reload or a switch to another session stops them too, and the next session start brings them back.

### Stops without a result

| The host says | The parent gets | The monitor then |
|---|---|---|
| `blocked` | A notice, once per episode: `blocked: <name> needs a person`, with the host's words and the session file. | Keeps watching. The episode ends when the child works again, so the next block is a new notice. |
| `error`, or a session file that ends in a provider error | A notice, once. Pi writes a provider error to the session file before it retries, so this is not a failure yet. | Fails the child if the host does not show it working on the next look: the App's next wait, or the TUI's wait for work running out. The reason is the error's own words, or `the child is in error and not working`. Working again ends the episode. The same rule holds after a reload. |
| idle, done, or no readable status | Nothing. | Keeps watching. |
| The program exited, or the host no longer has the child | Its result, or `failed`. See "Children that are gone". | Done. |
| Three failed host commands in a row, with no sure answer that the child is gone | `failed: lost contact with the host`. | Done. The child is kept. |

A notice and a result share the batch. A result replaces a notice still waiting in it, and a notice not yet sent is dropped when the child works again. A notice is recorded when it is sent, so a reload does not repeat it.

A stopped child is not polled every cycle:

- **TUI.** The monitor runs `herdr agent wait <name> --until working`, which holds until the agent works.
- **App.** hc only waits for a stop, so the monitor asks again after 5 s, 15 s, 60 s, then every 240 s.

The pause starts over when the child works again or its status changes. The status is hc's `status` (or `status.state`) and herdr's `result.agent.agent_status`. A status anywhere else in an answer is not read, and an answer with no status is a plain stop with no notice.

### Children that are gone

A child is gone when its program is over: hc reports an exit code, a signal, or `reason: exit`, or a failed wait is followed by a probe that finds nothing. The probe is `hc get <address> --json` (exit 3, or a `state` other than `live`) or `herdr agent get <name>` (a not-found error). A probe that cannot run, times out, or fails for another reason says nothing, so the child is kept. Closing a live tab by mistake would be destructive.

A gone child is never dropped silently:

- It is judged once from its session file. A result is delivered like any other, once, unless the parent already has it. Without a result the parent gets `failed: <name>: gone (<the host's words>)`, or `the child exited with code N`.
- Then the host's record of it is removed: `hc rm <address>` in the App, `herdr tab close <tab>` in the TUI. Nothing is asked to end, and a record the host already removed is no problem. No finished terminal is left in `hc ls --all`. Only when that succeeded is the child marked `stopped` and taken off the watcher's list. If it failed, the child stays listed and on the list, and `stop`, a quit, a reload or the watcher tries again.
- `list` hides it, `list` with `all: true` shows it, and `result` still reads its session file.
- Its name can be used again.

### What a result says

The child's single session JSONL is the durable result:

- `complete`: the last message is an assistant message with `stopReason: "stop"` and text. The reply is shown, truncated to Pi's tool-result limits (split between the children in one message), with a pointer to the session file.
- `pending`: the latest user message has no terminal assistant message yet, or the child has no session file yet.
- `failed`: the last message is an assistant message that ended with `error`, `aborted`, or `length`, or the reply is empty, or the session file is unreadable or malformed. The error text is included. An `error` is not a result until the monitor has seen the host not show the child working, so `result` says `pending: ... reported an error and may recover` until then.

A transient provider `error` followed by a good `stop` reply is `complete`. A line without a trailing newline is a write in progress, and a file with no user message yet is a child that has only begun: both are `pending`.

A steer is in the child's file once the child takes it in. A reply is the answer to the latest steer only after that. If the steer never shows up (it landed in a dialog, say) and a reply is written after it was sent, the reply is accepted anyway, and the report says the steer is not in the child's session.

Every report also lists the user messages after the first one. A message in the extension's envelope, in either host, or in hc's `<hc from=...>` wrapper, is labeled `parent`. Anything else is `human`: the person typed into the child, and the parent should treat it as steering, even when the words repeat a steer's.

## Lifetime

Children end with the Pi process that started them unless started with `outlive: true`.

- **Quit.** On `session_shutdown` with reason `quit`, the extension stops every non-outlive child, and the ones other sessions of this process left running. A child that could not be removed stays on the watcher's list, which the watcher works through once Pi is gone. The state file is deleted when nothing is left.
- **Reload, new, resume, fork.** On any other reason the children keep running. The monitors stop and the next `session_start` brings them back (see below).
- **Hard kill.** Pi can die without `session_shutdown`, and an App child only ends with its parent terminal, not its parent Pi. So the first non-outlive child also starts a detached watcher (`watcher.ts`). The state file `${PI_CODING_AGENT_DIR:-~/.pi/agent}/subagents/.watch/watch-<pid>.json` (in a directory only the user can use) lists the non-outlive children of every session this process has opened, the watcher's pid, and a token that names that watcher. The file also names its owner, the Pi process, so one left by an earlier process with the same pid is ignored. The children of other sessions stay on the list whatever happens to the watcher: a watcher that died is replaced, and the list is kept. One watcher serves every runtime Pi loads in the process, and a reload or a switch leaves it running. It checks the parent every 2 seconds. When the parent is gone it cleans up the listed children, trying again a few times, with growing pauses, for any it could not remove, and exits. It also exits when the file is deleted or lists no children, or when the file names another watcher, so an emptied and refilled list never leaves two.
- Cleanup is `hc kill <address>` then `hc rm <address>` in the App, and `herdr agent send-keys <host name> ctrl+d` then `herdr tab close <tab>` in the TUI. A command that finds nothing, because the child or its record is already gone, is no problem. Any other failure means the child is not stopped: `stop` says so, the child stays listed and on the watcher's list, and `stop` can be tried again. `outlive` adds `--outlive-parent` in the App. In the TUI a tab simply stays.
- To find a child's or parent's Pi process, use `hc get <t> --json` (`foreground.pid`) or `herdr pane process-info --pane <id>`, because Pi renames its process title to `pi` and `pgrep -f` cannot match its arguments.

Each child's session dir is `${PI_CODING_AGENT_DIR:-~/.pi/agent}/subagents/<parent session id>/<child name>-<random suffix>/`, so a child's session outlives its parent and sits next to the other Pi state. Nothing here deletes a folder that holds anything: `stop`, quit, and a gone child leave theirs alone. A failed start removes its folder only if it is empty (`rmdir`), so a partial session survives. The folders belong to the parent session that started the child.

### The session is the source of truth

Each child record, and every change to it (`start`, `steer`, a `notice` sent, a delivered or read `result`, and `stop`), is appended as a snapshot with `pi.appendEntry` under the custom type `subagent-child`. The record carries the steering round, whether that round's result is delivered, the owning session, the host name and the time of the last steer. Children are keyed by their session dir, not by name.

On every `session_start` (startup, reload, new, resume, fork) the extension rebuilds this session's children from all of its entries, since a child is a process and not part of one branch of the conversation. A child belongs to the session that started it, so a fork, which copies the entries, adopts none of the source's children, then or when it is resumed later. A child's report that is already in the transcript counts as delivered. Then, for the children of the current host that are not stopped:

- It asks the host whether the child is still there (`hc get <address> --json`, or `herdr agent get <name>`, 10 seconds at most). A child the host reports gone is handled as under "Children that are gone": its result is delivered once if the parent lacks it, and it is stopped and removed. A command that cannot run or times out says nothing, so the child is kept.
- A live child whose result is not yet delivered is judged from its session file. If it settled while no monitor ran, the result is delivered once, in the usual batch. A provider error in the file is not a result yet: the monitor looks at the host first, as it would have before the reload.
- Every live child gets a monitor again, a child whose result was delivered included, because it still has to be noticed when it exits.

Stopped children come back as stopped, so `list` with `all: true` and `result` still reach their session files. Children recorded for the other host are left alone.

## T3 provider instances

T3 has its own delegation, so it needs instances rather than this tool. Write one per entry of `t3.instances`:

```bash
node --experimental-strip-types packages/pi-herdr-subagents/t3-sync.ts --dry-run
node --experimental-strip-types packages/pi-herdr-subagents/t3-sync.ts
```

It edits `${T3CODE_HOME:-~/.t3}/userdata/settings.json`. For each instance it sets `providerInstances[id]` to `{ driver: "pi", displayName: "Pi · <Profiles>", enabled: true, config }`. `config` is the `config` of the `t3.base` instance with `launchArgs` replaced by one string: `--tools a,b` or `--no-tools`, then `--no-skills --no-prompt-templates --no-extensions`, then `-e <extension>` for each profile extension. `childExtensions` are not used, because T3 has no TUI. Every other instance and key is left alone. The same flags build a Herdr child's command line and `launchArgs`. T3 splits `launchArgs` like a shell, so an argument with a space or a quote is double-quoted. The original is copied to `settings.json.bak-<timestamp>` before the file is written, the new settings are written to a temp file beside it and renamed over it (T3 reloads the file on its own, and never sees half of it), and nothing is written, and no backup made, when the parsed settings are unchanged: a different indentation is not a change.

## Limits

- The TUI start types one long command into the new tab's shell. A live 1,419-byte `herdr agent start` line works, because zsh reads it in raw mode.
- A new tab's shell may not be ready when the TUI start runs, and herdr then answers `agent_pane_busy`. The start asks again, up to 5 tries 2 seconds apart, and only for that error. Any other error fails at once, and so does an abort, which also ends the wait. Either way the tab is closed.
- Names, profiles, and paths are checked before anything is started, and a refused start creates no folder. A failed start after that closes the tab it opened and removes its session dir if it is empty. In the App, an answer with no address also ends and removes the terminal by name (`hc kill`, then `hc rm`).
- A child that is retrying a provider error is not reported as failed unless the host shows it not working on the look after the notice. If Pi retries only after a longer pause than a look takes, the child is reported failed, and its recovery is not delivered again. `result` shows the current state.
- What a human types into a child after its result is delivered is not reported. Only the child's end is.
- A child the human closes is reported as `failed: gone (...)` once the host says it no longer has it. If the host only fails, it is `failed: lost contact` after three failed waits, and the child is kept.

## Tests

`npm test --workspace pi-herdr-subagents` uses fake `hc` and `herdr` scripts first on `PATH`, so no real host or model is called. A fake wait blocks until a test opens its gate, so each test decides when a child settles. Each test gets its own temp agent dir (`PI_CODING_AGENT_DIR`), which holds the profile file, the children's session dirs and the watcher's state file. The setup file points `HOME` at an empty directory and clears the host variables. The extension takes optional delays as a second argument, which Pi never passes, so tests run with short ones. The fake Pi lands a report the way Pi does when it takes it from its queue, and a test can hold that back to play Escape. The hard-kill tests run the extension in its own process and kill it.
