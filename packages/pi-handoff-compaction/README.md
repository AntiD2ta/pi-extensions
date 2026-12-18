# pi-handoff-compaction

`pi-handoff-compaction` owns handoff compaction when it is loaded. It works without `pi-powerline-footer`. Only TUI sessions run handoff compaction. RPC, JSON, and print sessions leave compaction to Pi.

## What happens

With an active `write` tool, a manual `/compact` request or an automatic trigger starts a handoff compaction:

1. The extension cancels the first compaction request.
2. It asks the current agent to write a handoff document to one generated path under the operating system temporary directory.
3. It verifies that the active `write` tool wrote a non-empty regular Markdown file with every required section in order. Extra headings are allowed; headings inside fenced code do not count as sections. A required heading may carry an annotation set off by punctuation, such as `## Current state (verified 2026-12-02)`. A heading that continues with another word or digit, such as `## Current statement`, is a different heading.
4. Pi compacts the session and starts with `Read and follow <handoff-path>`.

The handoff ends when the continuation run starts. Until then the extension rejects ordinary input and cancels every other compaction request. From then on the continuation is an ordinary run, so [Pi's threshold during a run](#pis-threshold-during-a-run) applies to it, and nothing of the handoff is left for the user's next prompt.

The operating system owns temporary-file cleanup. The extension does not delete a handoff document because the continuing agent may still need it.

If the continuation stops after the context was replaced, because the user aborted it, it ended in an error, or its prompt could not be sent, the notice says that compaction succeeded and names the handoff document. Ask the agent to read and follow that file to resume. A continuation that a new handoff cuts is not reported as stopped.

Pi starts the handoff prompt and the continuation prompt in the background and only logs a rejection, such as a model without credentials. The extension therefore waits 60 seconds for each run to start. A prompt whose run has not started by then counts as rejected: the handoff fails, or the continuation stops, as if Pi had refused the prompt at once. The wait outlasts the slow `input` hooks of other extensions, such as the MCP adapter's 30 second wait for its servers. Input stays rejected until it ends.

A reload, quit, new session, resume, or fork ends a handoff in progress, and the extension reports why. Pi's interactive `/reload` clears and redraws the chat after that report, so the extension shows the notice again once the reloaded session starts. The other cases show it once.

A handoff compaction needs an active `write` tool. Without one, the extension steps aside and Pi's built-in compaction handles manual, threshold, and overflow compaction. Read-only sessions, such as a subagent started with `--tools read,grep,find,ls`, work this way. The extension reports no failure and does not start its own automatic trigger. Pi's compaction settings decide the rest: its native threshold sets when to compact, and with `compaction.enabled` off nothing compacts automatically, including on overflow, so only manual compaction (`/compact` or an RPC `compact` request) compacts.

If `write` becomes inactive after the extension cancels the first request, or during the handoff turn before the document is written, Pi's built-in compaction takes the request over once the current run settles. When Pi's threshold is crossed during a run and `write` is gone before the extension cuts it, [the run is left alone](#pis-threshold-during-a-run) and Pi compacts at its next check. The fallback keeps the `/compact <text>` focus. Powerline releases its held input after Pi's compaction finishes, and blocks it if that compaction fails. A user abort or a failed provider request still ends the handoff with a failure, except that Pi before 1.1.0 does not report an aborted original run (see below), so Pi's compaction still runs after one. If `write` becomes inactive after the document is written, the handoff completes, because verification, replacement, and the continuation prompt do not use `write`. An invalid document still fails. So does a handoff turn in which any `write` call failed or targeted another path, even when a later call wrote the document.

When the fallback starts during the handoff turn, the request to write the handoff document and the agent's reply stay in the context Pi keeps verbatim, about 20,000 tokens by default (`compaction.keepRecentTokens`). The next turn sees them as the latest exchange. In the terminal UI, a failed fallback shows two errors, one from Pi and one from the extension.

Pi's built-in compaction starts on the next macrotask. Until Pi stops sharing one abort controller between overlapping compactions (Plane item PI-73), a `session_compact_failed` handler from another extension that awaits I/O can outlast that tick. Pi's compaction then fails with `Cannot read properties of undefined (reading 'signal')`, the extension reports the failure, and the context stays as it was.

With an active `write` tool, context overflow also starts a handoff attempt, after the current run settles. If the provider rejects the handoff before a successful write, the extension reports the failure without replacing context. An overflow after a successful write still proceeds to file verification and compaction.

On Pi 1.1.0 and later, aborting the original run before handoff generation starts cancels the handoff, and so does aborting the handoff turn after the agent finished writing the file. Older Pi versions do not report aborted settlement, so the handoff still starts, and a handoff turn aborted after a clean response is still verified.

The extension checks for automatic handoff at 90 percent of the active model context window. Pi can independently request compaction at its native threshold. On Pi builds that support `compaction.thresholdFraction`, set it to `0.9` to align both thresholds. Manual requests and overflow do not wait for 90 percent.

## When Pi compacts instead

In these cases the extension returns nothing from `session_before_compact`, so Pi compacts with its own summary. The extension starts no hold, aborts no run, and writes no handoff document.

1. **No active `write` tool.** A read-only session, such as a subagent started with `--tools read,grep,find,ls`, works this way. A handoff that loses `write` after it started is a different case: the extension has held input and cancelled a request by then, and [Pi's compaction takes over from there](#what-happens).
2. **RPC, JSON, and print mode.** A print or JSON run ends when its prompt returns, and an RPC client stops waiting at the first `agent_settled`, which would be the interrupted run's. A handoff that cut the run at the threshold would end the task there. Pi compacts as it would without the extension for every trigger, including an RPC `compact` request, and the extension's own 90 percent trigger stays off.
3. **Queued user input at Pi's threshold.** [Pi's threshold during a run](#pis-threshold-during-a-run) explains the check and its limits.
4. **After a failed automatic handoff, until a handoff succeeds.** Automatic compaction is left to Pi: its threshold, overflow recovery, and the extension's own 90 percent trigger no longer start a handoff. Pi's compaction settings decide what Pi does then, and with `compaction.enabled` off nothing compacts automatically. The failure notice says that automatic compaction is left to Pi until a handoff succeeds.
   - Any failure before the context is replaced counts, except a user abort: pressing Esc does not switch automatic handoffs off. A failure after the replacement, such as a stopped continuation, does not count either.
   - A manual `/compact` still tries a handoff. One that replaces the context turns automatic handoffs back on.
   - A new, resumed, or forked session and `/reload` start with automatic handoffs on.

## Pi's threshold during a run

Pi checks its compaction threshold before each response of a run. When that check fires and the extension cancels it, the extension aborts the run and starts the handoff before the run's next request. Without the abort, every later check would be cancelled while the handoff waits for the run to settle, and a long run would grow to the context window.

The abort is the extension's own, so the original run's settlement is not reported as a user abort. The task does not resume where it stopped: the continuation prompt tells the agent to read the handoff document and carry on. The aborted request leaves one aborted assistant message in the transcript, before the handoff. If the handoff fails, the run stays aborted and the context is not compacted, so send a new prompt to continue. [After a failed automatic handoff](#when-pi-compacts-instead), the next run is not cut again.

- A threshold that Pi reaches before it sends a prompt takes effect when the run starts, before the run's first request.
- If the `write` tool is gone when the extension would cut the run, for example because a `before_agent_start` hook removed it, the extension leaves the run alone and Pi compacts later. If `write` goes after the cut, Pi's built-in compaction takes over once the run settles, and the run is not resumed.
- A run that is already aborted when Pi cancels the threshold is left alone. The handoff waits for it to settle, like an overflow.
- Aborting a run leaves Pi's queued steering and follow-up messages in the queue, where they would run inside the handoff before the context is replaced. When any are queued at the threshold, the extension steps aside: Pi compacts with its own summary instead of a handoff document, and delivers the queued messages once afterwards.
- The continuation run is an ordinary run, so all of this applies to it. A continuation that refills the context to Pi's threshold is cut and handed off again during its run, not on the user's next prompt. The extension sets no limit on the handoffs in one run.
- The extension's own 90 percent trigger aborts the run before its compaction starts. It does not fire while messages are queued, and it closes the input gate at once. Input typed before the compaction starts is rejected, like input during a handoff. The extension checks the queue again when the compaction starts, and steps aside if an extension has queued a message since. The run is already aborted by then, so it does not resume, and the queued message waits for the next prompt.
- The queue check covers the steering and follow-up messages Pi tracks for the session (`ctx.hasPendingMessages()`). It does not see messages an extension queued directly on the agent, or input the terminal UI holds while Pi compacts.

## Manual focus and Powerline

Without Powerline, `/compact <text>` adds `<text>` as handoff focus when `write` is active, and focuses Pi's built-in summary when it is not. With Powerline configured to queue compact prompts, Powerline keeps that text as a queued post-compaction instruction instead.

Powerline remains the queue owner. When both packages are loaded, it acknowledges the handoff, holds submitted input until the continuation run starts, then delivers the queued prompts in FIFO order once that run ends. After a fallback to Pi's compaction there is no continuation, so it holds until that compaction finishes instead. If the continuation hands off again, they wait for the last continuation. Input typed during a continuation run is not held, because Pi queues it like input during any run. The hold ends when the continuation starts, so Powerline delivers the queued prompts after a continuation the user aborted too. Handoff compaction still works when Powerline is not loaded.

## Edit the handoff instruction

[`handoff-instruction.md`](handoff-instruction.md) is the editable fixed instruction sent to the agent. It contains the required Markdown headings and no runtime placeholders.

At runtime, the extension appends the generated handoff path, the initial prompt, and optional `/compact` focus in a separate `<handoff-runtime>` section. Edit the Markdown file for instruction changes. Do not add runtime values to it or change TypeScript interpolation for ordinary prompt edits.

## Load it without Powerline

Package filters select resources from this monorepo independently:

```json
{
  "packages": [
    {
      "source": "git:github.com/AntiD2ta/pi-extensions@v0.1.0",
      "extensions": ["packages/pi-handoff-compaction/index.ts"]
    }
  ]
}
```

Add `packages/pi-powerline-footer/index.ts` to load both. Use an empty `extensions` array to load neither.

## Supported Pi versions

The peer range is `>=0.87.0 <1.10.0`. The workspace tests run on Pi 1.9.1, which the root devDependencies pin. The package suite and typecheck also pass on every published release from 0.87.0 through 1.9.0, except that Pi 1.0.1 through 1.1.0 pass only when Pi's internal `@earendil-works/*` packages are pinned to the same release. Those Pi releases declare them with caret ranges, so a plain install pulls newer internal releases and Pi fails to load.

Releases 0.84.3 through 0.86.1 fail the suite. The failure that remains through 0.86.1 is in Pi's own overflow recovery, which keeps the overflowed attempt in the session context until 0.87.0.

## Terminology

For handoff compaction, this package is the **compaction owner**. The temporary Markdown file is the **handoff document**, and the first message after handoff compaction is the **continuation prompt**. ADR-0006, Plane item PI-54, assigns compaction ownership separately from Powerline queue ownership. [`GLOSSARY.md`](../../GLOSSARY.md) defines these terms.
