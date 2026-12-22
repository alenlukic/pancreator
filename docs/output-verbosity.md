# Execution output and Cursor SDK logging

`OUTPUT-001` owns the deterministic execution-output contract: what `bin/run-quiet`
suppresses or replays, and what the Cursor SDK invocation logger emits. `COMMS-001`
owns the operator-facing rules an agent obeys when it reports progress, a finding,
or a failure in chat.

## npm scripts

Verification-oriented scripts run through `bin/run-quiet`. The wrapper
captures stdout and stderr, emits nothing on stdout when the command succeeds,
and replays the captured output when it fails. npm lifecycle banners are
disabled by the repository `.npmrc`. The aggregate `npm run check` command
applies the same contract across build, lint, and validation. Test execution
belongs to `npm test` and `npm run test:coverage`, so a passing check never
runs the suite.

When stderr is an interactive terminal, the wrapper prints one `.` to stderr
for each five-second interval in which the wrapped command produced new
output, then a closing newline. The dots track real progress, not wall
clock: a flowing stream means the command is still emitting output, and a
stopped stream means it has gone silent, which usually signals a hang.
By default ticks stay off whenever stderr is not a terminal, so captured or
redirected output stays byte-identical to the quiet contract. `PAN_PROGRESS=1`
forces ticks on even when stderr is captured, in which case the dots land in
the capture; a caller that compares captured bytes clears the opt-in.
`PAN_PROGRESS=0` forces them off, and `PAN_PROGRESS_INTERVAL_SECONDS`
overrides the interval.

Nested wrappers share one tick sink. The outermost wrapper that enables ticks
opens a private copy of its stderr and exports it as `PAN_PROGRESS_FD`; every
wrapper below it writes dots there and treats the variable as its enable
condition. `npm run check` therefore ticks from the step that is producing
output, even though the outer wrapper observes no bytes until a step fails.

Test scripts run `node --test` with the failures-only reporter at
`tests/reporters/failures-only.ts`. The reporter prints one block per failed
test, with its name, location, and error, and then the run summary. It prints
nothing for a passing test, so a failing run replays only the failures.
Long runs emit progress heartbeats. When consecutive heartbeats show no
reported progress, the reporter names the oldest dispatched file whose report
is outstanding. Node can buffer completed files behind an earlier file, so
that entry is not a claim that the process is still running.
`npm run test:coverage` bounds each test file to five minutes with Node's
`--test-timeout`; an unfinished file fails rather than blocking the remaining
reports indefinitely. Existing shorter per-test timeouts remain in force.
`./bin/pan tests impacted` (`npm run test:impacted`) runs the same reporter over
only the lane tests the changed files reach; `--list` prints the selection
without a run.

Set `PAN_VERBOSE=1` to stream command output while diagnosing a problem:

```sh
PAN_VERBOSE=1 npm test
```

Commands such as `npm run pan`, `npm run validate`, migrations, and Markdown
validation still emit their requested result payloads. Their prerequisite build
step remains quiet.

Deterministic coverage:

- `tests/integration/quiet-command.test.ts`

The former `tests/unit/npm-verbosity.test.ts` and `tests/unit/bin-layout.test.ts` were deleted as
config-shape tests; `runtime/inbox/test-audit-20260829-verdicts.md` records both verdicts.

## Cursor SDK invocations

`src/lib/cursor-sdk-logging.ts` wraps a Cursor SDK run without depending on
unstable tool argument or result schemas. It consumes the stable stream-event
envelope and renders a low-chrome operator transcript:

- concise assistant plan and progress summaries
- grouped tool-call logs such as `Explored 3 files` or `Ran 2 commands`
- explicit findings and issues
- a current-task update after 120 seconds without another visible emission

The wrapper accepts an optional `recordEvent` sink so callers can persist raw SDK
events separately from the summarized operator stream.

```ts
const result = await withCursorSdkInvocationLogging({
  task: 'investigating the missed automation',
  invoke: () => agent.send(prompt),
  write: (chunk) => process.stderr.write(chunk),
  recordEvent: (event) => appendSdkEvent(event),
})
```

The repository currently delegates workflow stages through Cursor project
subagents rather than invoking the SDK itself. Under `OUTPUT-001`, new SDK
execution paths use this wrapper at their invocation boundary. The wrapper
renders what the SDK emits; `COMMS-001` governs what an agent writes for the
operator to read.

Deterministic coverage:

- `tests/unit/cursor-sdk-logging.test.ts`

## Agent shell commands

In Cursor and VS Code, `bin/pan-run` records commands that need the wrapper. Claude Code and Codex run commands directly. Run allowlisted local reads directly. For example, use `git cat-file -t <full-object-id>` to identify the type of a named local Git object.

```sh
./bin/pan-run -- ./bin/pan governance card --mode unbound
./bin/pan-run --request runtime/commands/<request>.json
```

Pass short commands directly. Use a prepared JSON request for long or multiline commands. Output flags such as `--stream` work before or after `--request` and override the request's default.

Each invocation writes to `runtime/logs/shell/<timestamp>-<label>-<hex>/`. `runtime/logs/shell/latest` links to the newest of these directories, refreshed at every start:

- `record.json` — redacted command, working directory, command and wrapper pids, start and end times, exit code, signal, log path. Written at start and at end.
- `output.log` — redacted output of both streams, appended as the command runs.
- `heartbeat.json` — written at start and on each beat: elapsed seconds, log bytes, the bytes at the previous beat (`last_beat_bytes`), the time of that beat (`beat_at`), the time of the last output, and the last five output lines.
- `stdout.log`, `stderr.log` — in quiet mode only, one per stream. Removed after a successful quiet run; kept for the failure replay.

Before any external helper runs, the wrapper prints `[pan-run] started wrapper_pid=<pid>` to the progress sink (stderr when streaming, or `PAN_PROGRESS_FD` / terminal stderr in quiet mode). The first heartbeat beat waits at most five seconds even when the cadence is longer; later beats use the full cadence. In quiet mode, each complete captured line that starts with `# heartbeat ` is copied as it arrives to the progress sink, or to the wrapper's stderr when no sink exists, while other output stays captured. A `-c` string whose UTF-8 byte length reaches 900 is refused with `ARGV_ELEMENT_TOO_LARGE` before a record directory is created. SIGINT or SIGTERM walks every descendant of the command from one `ps` snapshot, sends SIGTERM to each, then signals the command. `bin/pan-unstick` releases a stalled Cursor launcher by terminating its blocking `cat` child when the parent command line carries `snap=$(command cat <&3)`. Long test runs print `# heartbeat …` lines from the failures-only reporter; `pan tests impacted` forwards those lines to its progress stream with a `[tests impacted]` prefix.

Streaming mode keeps stdout and stderr on their own streams. The command reads the wrapper's stdin. After the record exists, the wrapper prints one progress line naming the command, its pid, and the `pan watch` command that observes it. The record directory in that command is also where `output.log` lives:

```
[pan-run] <label> started pid=<pid>; watch with ./bin/pan watch --shell runtime/logs/shell/<timestamp>-<label>-<hex>
```

Use the printed watch command if the host returns while the command is still running. `pan watch --shell` reads the pid and label from the record's `record.json` and watches its `output.log` and exit record. When the start helper failed twice and wrote no `record.json`, the line names the explicit form instead: `./bin/pan watch --process <pid> --label <label> --output <log> --exit-record <record.json>`.

Redaction applies to values from the process environment, from the harness root `.env`, and from the `.env` at the command's Git top level, whose names match `TOKEN`, `SECRET`, `PASSWORD`, `PASSWD`, `API_KEY`, `ACCESS_KEY`, `PRIVATE_KEY`, `CREDENTIAL`, `AUTH`, or `SESSION` (case-insensitive) and are at least 8 characters long. One secret set serves the output, the heartbeat tail, and the recorded command.

The heartbeat cadence defaults to 30 seconds; `--heartbeat-seconds` or `PAN_RUN_HEARTBEAT_SECONDS` can lower it. Any value above 60 is clamped to 60. Heartbeat lines go to stderr when streaming. In quiet mode they go only to `PAN_PROGRESS_FD` or a terminal stderr, and the wrapper exports that sink so nested quiet wrappers beat to it. A beat that found new output prints a header naming the byte growth (`+<n>B`) followed by the last `PAN_RUN_TAIL_LINES` lines (default 5), each indented two spaces; a beat that found none prints `no new output for <n>s` instead, so a silent command still shows as silent rather than repeating stale output. `heartbeat.json`'s own `recent_lines` always keeps the last five lines regardless of `PAN_RUN_TAIL_LINES`. A fresh `heartbeat.json` (younger than two cadences) is the liveness signal for a wrapped command; `recent_lines` is the tail an agent or supervisor reads before it interrupts anything, and `DELEGATE-001` states how that reading and that interruption are governed.

SIGINT or SIGTERM to the wrapper stops the command and every descendant, records the signal in `record.json`, and exits with 128 plus the signal number. The command receives SIGTERM in both cases, because a background job in a non-interactive shell ignores SIGINT.

The shell hook allowlist includes `ps` for read-only process sweeps such as `ps -axo pid,ppid,etime,command | rg cat`. Forms that print process environments stay denied: any `ps` argument that includes `e` or `E`, with or without a dash and next to digits, as in `ps eU501` or `ps axep1`. The one exception is the value of an option that takes one on both macOS and Linux (`G`, `O`, `o`, `p`, `t`, `U`), such as the `etime` in `ps -o etime`.

### Compaction

`bin/pan-run` compacts `runtime/logs/shell` at exit. A finished record survives at least ten minutes past its end (the grace window); past that, `PAN_RUN_KEEP_HOURS` (default 24) and `PAN_RUN_KEEP_RECORDS` (default 1000) bound it by age and by count, and either set to `0` disables compaction. A record whose wrapper is still alive, or whose `record.json` is not yet written but whose `.pan-run.cjs` marker still sits in the directory, is never removed. This is a per-run best-effort bound, not a replacement for the `shell-logs` class `./bin/pan cleanup` applies: that class gzips remaining logs older than 7 days, deletes any record (including compacted ones) older than 30 days, and skips the `latest` symlink.

`bin/run-quiet` is a thin shim that delegates to `pan-run`. `PAN_VERBOSE=1` streams by exec-ing `pan-run` without `--quiet`; otherwise it execs `pan-run --quiet`, which prints nothing on success and, on failure, replays the captured stdout on stdout and then the captured stderr on stderr, each truncated to its last 16 MiB.

`bin/pan-hook-shell-monitor` enforces the wrapper and the read-only allowlist. It accepts wrapped argument lists, request files, and short `-c` strings.

Deterministic coverage:

- `tests/integration/pan-run.test.ts`
- `tests/integration/quiet-command.test.ts`
- `tests/integration/shell-monitor-hook.test.ts`
- `tests/unit/shell-monitor-validator.test.ts`
