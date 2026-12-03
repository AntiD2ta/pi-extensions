# pi-handoff-compaction

`pi-handoff-compaction` owns handoff compaction when it is loaded. It works without `pi-powerline-footer` in TUI, RPC, JSON, and print modes.

## What happens

With an active `write` tool, a manual `/compact` or RPC `compact` request, or an automatic trigger, starts a handoff compaction:

1. The extension cancels the first compaction request.
2. It asks the current agent to write a handoff document to one generated path under the operating system temporary directory.
3. It verifies that the active `write` tool wrote a non-empty regular Markdown file with every required section in order. Extra headings are allowed; headings inside fenced code do not count as sections. A required heading may carry an annotation set off by punctuation, such as `## Current state (verified 2026-12-02)`. A heading that continues with another word or digit, such as `## Current statement`, is a different heading.
4. Pi compacts the session and starts with `Read and follow <handoff-path>`.

The operating system owns temporary-file cleanup. The extension does not delete a handoff document because the continuing agent may still need it.

A handoff compaction needs an active `write` tool. Without one, the extension steps aside and Pi's built-in compaction handles manual, threshold, and overflow compaction. Read-only sessions, such as a subagent started with `--tools read,grep,find,ls`, work this way. The extension reports no failure and does not start its own automatic trigger. Pi's compaction settings decide the rest: its native threshold sets when to compact, and with `compaction.enabled` off nothing compacts automatically, including on overflow, so only manual compaction (`/compact` or an RPC `compact` request) compacts.

If `write` becomes inactive after the extension cancels the first request, or during the handoff turn before the document is written, Pi's built-in compaction takes the request over once the current run settles. It keeps the `/compact <text>` focus. Powerline releases its held input after Pi's compaction finishes, and blocks it if that compaction fails. A user abort or a failed provider request still ends the handoff with a failure, except that Pi before 1.1.0 does not report an aborted original run (see below), so Pi's compaction still runs after one. If `write` becomes inactive after the document is written, the handoff completes, because verification, replacement, and the continuation prompt do not use `write`. An invalid document still fails. So does a handoff turn in which any `write` call failed or targeted another path, even when a later call wrote the document.

When the fallback starts during the handoff turn, the request to write the handoff document and the agent's reply stay in the context Pi keeps verbatim, about 20,000 tokens by default (`compaction.keepRecentTokens`). The next turn sees them as the latest exchange. In the terminal UI, a failed fallback shows two errors, one from Pi and one from the extension.

Pi's built-in compaction starts on the next macrotask. Until Pi stops sharing one abort controller between overlapping compactions (Plane item PI-73), a `session_compact_failed` handler from another extension that awaits I/O can outlast that tick. Pi's compaction then fails with `Cannot read properties of undefined (reading 'signal')`, the extension reports the failure, and the context stays as it was. Single-shot print and JSON runs shut the session down as soon as the prompt returns. A fallback that has not finished by then is lost, and the extension reports that the session was shut down.

With an active `write` tool, context overflow also starts a handoff attempt, after the current run settles. If the provider rejects the handoff before a successful write, the extension reports the failure without replacing context. An overflow after a successful write still proceeds to file verification and compaction. On Pi 1.1.0 and later, aborting the original run before handoff generation starts cancels the handoff. Older Pi versions do not report aborted settlement, so the handoff still starts. Duplicate automatic triggers do not retry a failed attempt until usage falls below the threshold or becomes unknown; `/compact` can retry manually.

The extension checks for automatic handoff at 90 percent of the active model context window. Pi can independently request compaction at its native threshold. On Pi builds that support `compaction.thresholdFraction`, set it to `0.9` to align both thresholds. Manual requests and overflow do not wait for 90 percent.

## Manual focus and Powerline

Without Powerline, `/compact <text>` adds `<text>` as handoff focus when `write` is active, and focuses Pi's built-in summary when it is not. With Powerline configured to queue compact prompts, Powerline keeps that text as a queued post-compaction instruction instead.

Powerline remains the queue owner. When both packages are loaded, it acknowledges the handoff, holds submitted input during orchestration, waits for the continuation prompt, then releases queued prompts in FIFO order. After a fallback it waits for Pi's compaction to finish instead of the continuation prompt. Handoff compaction still works when Powerline is not loaded.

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

The peer range is `>=0.87.0 <1.8.0`. The workspace tests run on Pi 1.7.0, which the root devDependencies pin. The package suite and typecheck also pass on every published release from 0.87.0 through 1.7.0, except that Pi 1.0.1 through 1.1.0 pass only when Pi's internal `@earendil-works/*` packages are pinned to the same release. Those Pi releases declare them with caret ranges, so a plain install pulls newer internal releases and Pi fails to load.

Releases 0.84.3 through 0.86.1 fail the suite. The failure that remains through 0.86.1 is in Pi's own overflow recovery, which keeps the overflowed attempt in the session context until 0.87.0.

## Terminology

For handoff compaction, this package is the **compaction owner**. The temporary Markdown file is the **handoff document**, and the first message after handoff compaction is the **continuation prompt**. ADR-0006, Plane item PI-54, assigns compaction ownership separately from Powerline queue ownership. [`GLOSSARY.md`](../../GLOSSARY.md) defines these terms.
