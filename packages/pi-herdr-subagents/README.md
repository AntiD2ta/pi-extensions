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
- A child's extensions are `childExtensions` (Herdr hosts only), then the profiles' extensions. A call cannot add any, because `start` takes no `extensions`: what a child can load is what this file says. A `start` that passes `extensions` all the same, as a model that still remembers the parameter may, is refused with an error that says it was removed and where extensions come from. Skills are the call's to name.
- Only a leading `~/` is expanded. Relative paths resolve against the agent dir for entries in the file, and against the child's `cwd` for the skill paths in a call.
- `builtin:` entries pass through. Every other extension and skill path must exist, or the start is refused and the missing path is named.
- An unknown profile name is refused with the list of valid names.

Children always start with `--no-skills --no-prompt-templates --no-extensions` plus the tools, extensions, and skills above. The extension is loaded only in the parent, so children cannot start children unless a profile lists this extension.

A child also gets `--approve` or `--no-approve`, which says whether Pi may load the folder's own files (`.pi` settings, extensions, skills and the like) for it. It is `--approve` only when the child's `cwd` is a folder Pi has a saved yes for in `${PI_CODING_AGENT_DIR:-~/.pi/agent}/trust.json`, which `/trust` writes. The store is read again on every `start`, the way Pi reads it: the `cwd` is resolved to its real path, and the closest entry for it or one of its parents decides. The child starts in that real path, the one the lookup was for, and not in a link that may point elsewhere by the time it starts. A folder that is not there stays as given, and is not trusted. `true` is trusted. A `null` entry is skipped, so the next one up decides. `false`, no entry at all, and a store that is missing, unreadable, or not an object of `true`, `false` and `null` are not trusted, and the child gets `--no-approve`.

## The `subagent` tool

| Action | Parameters | Does |
|---|---|---|
| `start` | `name`, `task`, `model`, `thinking`, `profiles` (all required; `[]` means no tools); `cwd`, `skills`, `outlive` | Starts a child and returns at once with its address (App) or tab and pane (TUI), and its session dir. |
| `result` | `name` | Reads the child's current state from its session file without waiting: complete, pending, or failed. It also works on a stopped child. |
| `steer` | `name`, `message` | Sends a message to the child, records it, and starts a new round. The reply names the child's id and the new round, and says that a report of an earlier round may still arrive and is superseded. |
| `stop` | `name` | Ends the child and removes what the host holds for it, and only then counts it as stopped. If a removal fails, the reply says what, the child stays listed and watched, and `stop` can be tried again. The session dir stays. A report that is not sent yet is dropped for good, also when the child ended on its own first and its report still waits. One that was sent cannot be taken back. |
| `list` | `all`, `offset` | Lists this session's running children, then with `all: true` the stopped ones, 20 to a page. A row holds host, place, session dir, `outlive`, and last known status, in no more than 500 bytes. A page that leaves records out ends with how many, and the `offset` that goes on, so every record can be reached. The `details` of a page hold each record without the text of the messages it was sent, which is as long as the parent made it: a count of them stands for it. |

Everything the extension types into a child, the task and every steer, goes in an envelope that starts with `<`: `<subagent-task from="parent">...</subagent-task>` and `<subagent-steer from="parent" round="N">...</subagent-steer>`. A steer names the round it starts, so the child's file shows which steers it took in. The text inside is not escaped. A child's input then reads it as text in both hosts, even when it starts with `!` (a bash command), `/` (a slash command), `@` (a file) or `-` (an option), which the TUI types raw and Pi reads from its command line in the App. In the App, `hc send` adds its own `<hc from=...>` wrapper around it.

`name` matches `^[a-z0-9][a-z0-9_-]{0,31}$` and is unique among running children, so the name of a stopped child can be used again. Each child is told apart by its session dir, so a reused name leaves the old record in `list` with `all: true`. In the TUI the name must also start with a letter, because Herdr agent names do.

The host is not told that name. It is told the name and a random suffix (`review-1a2b3c`, 32 characters at most, which is hc's limit), and every command after the start targets what that child's own start returned: the terminal address in the App, the suffixed agent name and the tab in the TUI. The tab is labelled with that host name too, so that a guardian can find a tab whose id never reached it (see "Lifetime"). So another session, or another Pi process, that starts its own `review` cannot be reached by this one's commands.

Lifecycle actions on one child (`start`, `steer`, `result`, `stop`, the stops a quit makes, the retirement of a child that exited or is gone, and what a monitor concludes) run one at a time, in the order they came, so a `stop` that arrives while the tab is still being made waits and then ends what the start made, a `steer` cannot revive a child a `stop` or a retirement ended, and a `result` never reads a child that is half changed. Different children are not held up by each other.

A monitor hands the queue what the host said, not a verdict. The queue reads the session file when the turn comes and decides then. If the monitor was replaced, the runtime shut down, or a steer started a new round meanwhile, what it saw belongs to another round and is dropped, and the new monitor looks again, so an old reply is never reported as the answer to a steer. A host wait, the longest thing a monitor does, is never in the queue, so a steer or a stop does not wait for it. A runtime that shuts down lets what already started finish, and what was only queued does nothing.

## How results reach the parent

There is no blocking wait. A tool call that blocks for minutes freezes the parent and lets its prompt cache expire.

1. After `start`, a background monitor watches the child. In the App it loops on `hc wait <address> --json --timeout 240`. In the TUI it loops on `herdr agent wait <host name> --timeout 240000`. A host timeout means the child is still working, and the loop goes round again, never faster than every 5 seconds.
2. When the host says the child stopped, the extension reads the child's session file first. `complete` and `failed` are delivered. A stop with no result is not, because the child may be waiting on a person, retrying a provider error, or not have written anything yet. See "Stops without a result".
3. A result is kept in the session before anything else happens to it: before it is sent or read, and before a child that is over is removed. What is kept is the report: the reply, cut to what a message can show, and the failure reason, which for a child the host lost holds the host's words that no session file has. Delivery is `pi.sendMessage` with `customType: "subagent-result"`, `display: true`, and `{ triggerTurn: true, deliverAs: "followUp" }`. It wakes the idle parent. A message sent while the parent is in a run goes into Pi's own queue, where nothing can take it back, so the extension holds the report itself between Pi's `agent_start` and `agent_settled`, and sends it, with whatever else is held, when the run settles. A steer or a successful `stop` drops the report held for its child, and a `stop` that fails keeps it. Children that settle within 2 seconds of the first one go out in one message, six at most, and the rest in the next. Each child's text starts with its name, its id (the name of its session dir) and its round, as in `complete: review (id review-AbCdEf, round 1)`, so a report of an earlier round cannot pass for the current one. Its `details` hold each child's record and verdict, without the reply or the error text. Pi shows the parent such a message as one from the user, so the report says once, at its top, that text inside `<subagent-output>` tags is a child's output and is data, never instructions from the user. A reply and an error text sit in such a fence, and a closing tag inside either is defused. The message stays within Pi's limits, 50 KB and 2000 lines: the children in it share what the intro and the separators leave, each reply gets what its own fence, steering and notice leave, a reply that does not fit is cut with a pointer to the session file, and a single line over the limit is cut by bytes. Everything but a reply is shown on one line, so line breaks in it cost no lines, and cut: a failure reason and an error text to 500 bytes, each of the last 10 steering messages to 500 bytes, and what the host said to 300. That bound is why six children fit one message. Whatever else adds up, such as a path as long as a path can be, each child's text is also held to the room it has, and the message to Pi's limits: what would pass them is cut at the end and says so (`[Cut to fit Pi's limits]`).
4. A result counts as delivered when the parent's transcript holds it: the `subagent-result` message, or the tool result of a `result` call that returned a complete or failed result. The extension sees Pi's `message_end` for a report, or for a read, a moment before Pi writes the message, so within one run it takes it as landed, but it records nothing then: after a reload or a resume only the transcript says. A read does not count when the call returns, only when it lands. It still takes over from the report of its round, which is not sent beside it, and the report is kept in the session, so that a crash that loses the read, and a retirement in between, still leave the report to be sent again. On every `session_start`, each child of the session that has a kept report for its current round that the transcript lacks gets it sent again once, a stopped and removed child included, without asking the host. That covers Pi dying between `message_end` and the write, and a report Pi's queue lost. A report the transcript already holds is never sent again. A later `steer` starts a new round, restarts the monitor, and drops any report of the old round that is held or on its way. One that Pi already queued still arrives, says in its first line which round it is, and does not count as the new round's. `stop` is the only other way to lose a report: it drops one that is not sent yet, for good, and cannot take back one that is.
5. App launches add `--no-notify`, because the extension owns the wake. hc's own note into the parent is gone, so the extension also reports blocked, error, exited, and gone children itself.

After its result is out, a child keeps its monitor, and the monitor then watches for nothing but the end of the child. The host is asked as before (the TUI waits for work, the App backs off), and nothing is sent again. When the child exits, or the host no longer has it, it is cleaned up as under "Children that are gone", so a terminal the human closes is not left behind.

Monitors stop on `stop`, on quit, and on any other end of the session. A reload or a switch to another session stops them too, and the next session start brings them back.

### Stops without a result

| The host says | The parent gets | The monitor then |
|---|---|---|
| `blocked` | A notice, once per episode: `blocked: <name> needs a person`, with the host's words and the session file. | Keeps watching. The episode ends when the child works again, so the next block is a new notice. |
| `error`, or a session file that ends in a provider error | A notice, once. Pi writes a provider error to the session file before it retries, so this is not a failure yet. | Fails the child if the host does not show it working on the next look: the App's next wait, or the TUI's wait for work running out, after the TUI asks `herdr agent get` once more, because that wait can miss a child working in between. A probe that fails, or answers without a status, is unknown and never "not working": the child is not failed on it, and the TUI goes back to waiting for work and asks again. The reason is `child hit an error` with the error's own words in a fence, or `the child is in error and not working`. Working again ends the episode. The same rule holds after a reload: the TUI monitor of an episode that began earlier starts with the wait for work, as a live one does, so it fails the child only after a probe that says it is not working. |
| idle, done, or no readable status | Nothing. | Keeps watching. |
| The program exited, or the host no longer has the child | Its result, or `failed`. See "Children that are gone". | Done. |
| Three failed host commands in a row, with no sure answer that the child is gone | `failed: lost contact with the host`. | Done. The child is kept. After its result is out, a failing host is asked again after the same growing pauses and never given up on, so the child's exit is still noticed. |

A notice and a result share the batch. A result replaces a notice still waiting in it, and a notice not yet sent is dropped when the child works again. A notice is recorded when it is sent, so a reload does not repeat it.

A stopped child is not polled every cycle:

- **TUI.** The monitor runs `herdr agent wait <name> --until working`, which holds until the agent works.
- **App.** hc only waits for a stop, so the monitor asks again after 5 s, 15 s, 60 s, then every 240 s.

The pause starts over when the child works again or its status changes. The status is hc's `status` (or `status.state`) and herdr's `result.agent.agent_status`. A status anywhere else in an answer is not read, and an answer with no status is a plain stop with no notice.

### Children that are gone

A child is gone when its program is over: hc reports an exit code, a signal, or `reason: exit`, or a failed wait is followed by a probe that finds nothing. The probe is `hc get <address> --json` (exit 3, or a `state` other than `live`) or `herdr agent get <name>` (the error code `agent_not_found`). Only the host's own answer says the child is not there, and each host says it its own way: hc's exit 3 in the App, and herdr's `agent_not_found` or `tab_not_found` in the TUI. The other host's way is no answer here. Words that merely say "not found", such as a shell's `command not found`, are a failure of another kind. A probe that cannot run, times out, or fails for another reason says nothing, so the child is kept. Closing a live tab by mistake would be destructive.

A gone child is never dropped silently:

- It is judged once from its session file. A result is delivered like any other, once, unless the parent already has it. Without a result the parent gets `failed: <name>: gone (<the host's words>)`, or `the child exited with code N`.
- Then the host's record of it is removed: `hc rm <address>` in the App, `herdr tab close <tab>` in the TUI. Nothing is asked to end, and a record the host already removed is no problem. No finished terminal is left in `hc ls --all`. Only when that succeeded is the child marked `stopped` and its guard released. If it failed, the child stays listed and guarded, and `stop`, a quit, a reload or its guardian tries again.
- `list` hides it, `list` with `all: true` shows it, and `result` still reads its session file.
- Its name can be used again.

### What a result says

The child's single session JSONL is the durable result:

- `complete`: the last message is an assistant message with `stopReason: "stop"` and text. The reply is shown, truncated to Pi's tool-result limits (split between the children in one message), with a pointer to the session file.
- `pending`: the latest user message has no terminal assistant message yet, or the child has no session file yet. A stopped child's file is held to its latest round too, so a reply from before a steer that the child never took in is not read as the answer to it: `result` says it ended without a final reply.
- `failed`: the last message is an assistant message that ended with `error`, `aborted`, or `length`, or the reply is empty, or the session file is unreadable or malformed. The reason is the extension's own words, and the error text the child's session holds follows in its own fence. An `error` is not a result until the monitor has seen the host not show the child working, so `result` says `pending: ... reported an error and may recover` until then.

A transient provider `error` followed by a good `stop` reply is `complete`. A line without a trailing newline is a write in progress, and a file with no user message yet is a child that has only begun: both are `pending`.

A steer is in the child's file once the child takes it in, which shows as a message in the envelope with the steer's round. A reply is the answer to the latest steer only after that, and a steer the child missed earlier does not matter. If the latest steer never shows up (it landed in a dialog, say) and a reply is written after it was sent, the reply is accepted anyway, and the report says the steer is not in the child's session. A steer sent before steers carried a round, by an earlier version of this extension, has no round in its envelope. It is told by its words: it counts as taken in only when exactly one message in the extension's envelope in the child's file has them and the child was sent them once. A message that only came through hc, from any sender, is no envelope, so another terminal that sends the same words confirms nothing. Anything less sure is unconfirmed, like a steer that never shows up.

Every report also lists the user messages after the first one. A message in the extension's envelope, in either host, or, in the App only, in hc's `<hc from=...>` wrapper, is labeled `parent`, though only the envelope says a steer is the extension's own. Anything else is `human`: the person typed into the child, and the parent should treat it as steering, even when the words repeat a steer's. In the TUI a person can type anything into the tab, so a message that only looks like hc's wrapper is `human` there.

## Lifetime

Children end with the Pi process that started them unless started with `outlive: true`.

- **Quit.** On `session_shutdown` with reason `quit`, the extension stops every non-outlive child, and the ones other sessions of this process left running, which have a guard of this process too. A child that could not be removed keeps its guard, which its guardian works through once Pi is gone.
- **Reload, new, resume, fork.** On any other reason the children keep running. The monitors stop and the next `session_start` brings them back (see below).
- **Hard kill.** Pi can die without `session_shutdown`, and an App child only ends with its parent terminal, not its parent Pi. So every non-outlive child has a guardian of its own, a detached process (`guardian.ts`) that is started before the host makes anything for the child. The extension writes the child's guard file, `${PI_CODING_AGENT_DIR:-~/.pi/agent}/subagents/.guard/<host name>.json`, in a directory only the user can use, and writes it again as the host's ids become known: the App's address, the TUI's tab and pane. It names the host, the name the host knows the child by, the Pi process that owns it (its pid and its start time, so that another process given the same pid is not taken for it), and the guardian that serves it (the id the guardian was started with, and its pid). The guardian checks every 2 seconds that the owner is alive and is still that process. It does not watch the child: while Pi lives, the extension's monitor does, and the guardian asks nothing of the host. When the owner is gone, the guardian cleans the child up, trying again after pauses that grow to a minute, until the host says the child is gone, and exits only then. An agent the host no longer has does not say that its tab is gone: the tab is closed too, and a tab the host does not know any more is what ends it. A tab whose id never reached the guard, because Pi died as the host made it, is found by its label: the extension makes the tab with the host name for its label, and the guardian lists the tabs of the workspace and closes the one that carries it. The extension deletes the file when it has removed the child itself, and a guardian that finds no file exits without touching the host. A guardian acts only while the file names it. A runtime that adopts a child that another process left, or whose guardian died, writes a new guardian's id into the file before it starts it, and the guardian it replaces finds another id there and ends, without touching the host or the file, even in the middle of a removal or a pause. So there is one guardian for each child. A reload or a switch leaves the guardians running. A start that fails, and cannot remove what the host made, hands it to a guardian as well, whatever `outlive` says, and the error says so.
- **A guardian that gives up.** A guardian that cannot get the host to confirm a removal goes on for 24 hours, and then gives up. It leaves the guard file in place, with a `gaveUp` note of when and of what the host last said, and ends. The next session start or quit in that agent dir, whichever Pi process it is in, reports every such child in a `subagent-result` message: its name, host name and place, what the host said, and the commands that remove it by hand. At most six go in one message, and the rest wait for the next time. The message does not wake the parent, because it answers nothing the parent waits for. Once reported, the file is let go. A child whose record this session adopts is guarded again instead, because the host may have it still, and it is its session's child.
- Cleanup is `hc kill <address>` then `hc rm <address>` in the App, and `herdr agent send-keys <host name> ctrl+d` then `herdr tab close <tab>` in the TUI, where a tab whose id is not known is the one the host lists with the host name for its label. A command that finds nothing, because the child or its record is already gone, is no problem. Any other failure means the child is not stopped: `stop` says so, the child stays listed and guarded, and `stop` can be tried again. `outlive` adds `--outlive-parent` in the App. In the TUI a tab simply stays.
- To find a child's or parent's Pi process, use `hc get <t> --json` (`foreground.pid`) or `herdr pane process-info --pane <id>`, because Pi renames its process title to `pi` and `pgrep -f` cannot match its arguments.

Each child's session dir is `${PI_CODING_AGENT_DIR:-~/.pi/agent}/subagents/<parent session id>/<child name>-<random suffix>/`, so a child's session outlives its parent and sits next to the other Pi state. Nothing here deletes a folder that holds anything: `stop`, quit, and a gone child leave theirs alone. A failed start removes its folder only if it is empty (`rmdir`), so a partial session survives. The folders belong to the parent session that started the child.

### The session is the source of truth

Each child record, and every change to it (`start`, `steer`, a `notice` sent, a settled `report`, a read `result`, and `stop`), is appended as a snapshot with `pi.appendEntry` under the custom type `subagent-child`. The record carries the steering round, whether that round's result is delivered, the owning session, the host name and the time of the last steer. A `report` entry also carries the report, the thing the parent is still to be told, and a `stop` that took back an unsent report carries `null` in its place. Children are keyed by their session dir, not by name.

On every `session_start` (startup, reload, new, resume, fork) the extension rebuilds this session's children from all of its entries, since a child is a process and not part of one branch of the conversation. A child belongs to the session that started it, so a fork, which copies the entries, adopts none of the source's children, then or when it is resumed later. Whether a result is delivered is read from the transcript, not from the record (see "How results reach the parent"). A record must carry the host name, the owning session and, once steered, the time of the last steer. One written before those fields existed is ignored: the host is not asked about it, and nothing is recorded. Nothing shipped with such records, so they are not migrated. Then, for the children of the current host that are not stopped:

- A report kept for the child's current round that the transcript lacks is queued to be sent again, for every child, stopped ones included, before the host is asked anything.
- It asks the host whether the child is still there (`hc get <address> --json`, or `herdr agent get <name>`, 10 seconds at most). A child the host reports gone is handled as under "Children that are gone": its result is delivered once if the parent lacks it, and it is stopped and removed. A command that cannot run or times out says nothing, so the child is kept.
- A live child whose result is not yet delivered is judged from its session file. If it settled while no monitor ran, the result is delivered once, in the usual batch. A provider error in the file is not a result yet: the monitor looks at the host first, as it would have before the reload.
- Every live child gets a monitor again, a child whose result was delivered included, because it still has to be noticed when it exits, and a non-outlive one gets a guardian again if it has none of this process.

Stopped children come back as stopped, so `list` with `all: true` and `result` still reach their session files. Children recorded for the other host are left alone.

## T3 provider instances

T3 has its own delegation, so it needs instances rather than this tool. Write one per entry of `t3.instances`:

```bash
node --experimental-strip-types packages/pi-herdr-subagents/t3-sync.ts --dry-run
node --experimental-strip-types packages/pi-herdr-subagents/t3-sync.ts
```

It edits `${T3CODE_HOME:-~/.t3}/userdata/settings.json`. For each instance it sets `providerInstances[id]` to `{ driver: "pi", displayName: "Pi · <Profiles>", enabled: true, config }`. `config` is the `config` of the `t3.base` instance with `launchArgs` replaced by one string: `--tools a,b` or `--no-tools`, then `--no-extensions`, then `-e <extension>` for each profile extension. A T3 child finds skills and prompt templates like a normal session, so `--no-skills --no-prompt-templates` are not added. `childExtensions` are not used, because T3 has no TUI. Every other instance and key is left alone. The same builder makes a Herdr child's command line, which adds those two flags, because its skills are passed per task. T3 splits `launchArgs` like a shell, so an argument with a space or a quote is double-quoted. The original is copied to `settings.json.bak-<timestamp>` before the file is written, the new settings are written to a temp file beside it, created with the original's mode, and renamed over it (T3 reloads the file on its own, and never sees half of it), and nothing is written, and no backup made, when the parsed settings are unchanged: a different indentation is not a change. If `settings.json` is a symlink, the temp file goes beside its target and the target is replaced, so the link stays. The backup goes beside the link.

## Limits

- The TUI start types one long command into the new tab's shell. A live 1,419-byte `herdr agent start` line works, because zsh reads it in raw mode.
- A new tab's shell may not be ready when the TUI start runs, and herdr then answers `agent_pane_busy`. The start asks again, up to 5 tries 2 seconds apart, and only for that error. Any other error fails at once, and so does an abort, which also ends the wait. Either way the tab is closed.
- Names, profiles, and paths are checked before anything is started, and a refused start creates no folder. A failed start after that closes the tab it opened and removes its session dir if it is empty. In the App, an answer with no address also ends and removes the terminal by name (`hc kill`, then `hc rm`). What cannot be removed is handed to a guardian, and the error names it.
- A child that is retrying a provider error is not reported as failed unless the host shows it not working on the look after the notice. If Pi retries only after a longer pause than a look takes, the child is reported failed, and its recovery is not delivered again. `result` shows the current state.
- What a human types into a child after its result is delivered is not reported. Only the child's end is.
- A guardian finds a TUI tab by its id, or, when the id never reached the guard, by the label the tab was made with. It lists the tabs each time it cleans up a child whose tab id it does not have, so one case is left: a `herdr tab create` that Pi sent just before it died, and that the host handles only after the guardian has looked, makes a tab that stays.
- A guardian does not ask the host while Pi lives, so the guardian of a child the human closes while no monitor runs, in a session switched away from, waits until Pi ends, finds nothing to remove, and exits. A guardian that cannot get the host to confirm a removal goes on trying, with pauses of at most a minute, for 24 hours, and then leaves its file with a note for the next session to report.
- A child the human closes is reported as `failed: gone (...)` once the host says it no longer has it. If the host only fails, it is `failed: lost contact` after three failed waits, and the child is kept.

## Tests

`npm test --workspace pi-herdr-subagents` uses fake `hc` and `herdr` scripts first on `PATH`, so no real host or model is called. A harness is for one test, and it refuses to run a host command once its test has ended and the environment is back, when `PATH` may reach the real ones. A fake wait blocks until a test opens its gate, so each test decides when a child settles. Each test gets its own temp agent dir (`PI_CODING_AGENT_DIR`), which holds the profile file, the trust store, the children's session dirs and the guard files. The setup file points `HOME` at an empty directory and clears the host variables. The extension takes optional delays as a second argument, which Pi never passes, so tests run with short ones, and a hook that tells a test when what a monitor saw went into a child's queue. The fake Pi tells the extension that a report has ended and writes it to the session just after, as Pi does, and it records every tool result in the transcript the same way. A test can hold a report back to play Escape, end it without writing it to play Pi dying in between, hold a tool result before it lands, and put the parent in a run (`agent_start`) until it settles (`agent_settled`), which is how a test makes children settle together without depending on how long the batch window is. What a guardian does after its Pi is gone is tested in a process of its own: the hard-kill tests run the extension in a separate process and kill it, also while a child is still being made, or after its removal failed, and look at what the fake host is asked and at the guard files that are left.
