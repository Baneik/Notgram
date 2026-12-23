# Native Tauri smoke checks

Browser E2E tests prove deterministic UI behavior, but they cannot prove TDLib
loading, authorization restoration, real network recovery, filesystem access, or
Windows account storage. Run both native profiles before accepting the `0.2`
baseline.

Never put Telegram codes, phone numbers, API credentials, proxy secrets, message
text, account identifiers, or local file paths in the checklist. Use Saved
Messages or a dedicated test chat, and upload only disposable non-sensitive data.

## 1. Clean profile

The clean profile uses the separate Tauri identifier
`dev.notgram.desktop.smoke`; it cannot read or delete the normal
`dev.notgram.desktop` account directories.

```powershell
npm run test:native-smoke -- -Profile Clean -ResetCleanProfile -Launch
```

Complete the generated checklist while the native app is open, then close the
app. The command prints the ignored run directory containing `checklist.md` and
`run.json`.

## 2. Existing account profile

This pass uses the normal development identifier and verifies restoration and
account switching without erasing existing state.

```powershell
npm run test:native-smoke -- -Profile Existing -Launch
```

Do not use `-ResetCleanProfile` with this profile; the script rejects it.

## 3. Verify evidence

Mark every `REQUIRED` checklist item as `[x]`, record only pass/fail and short
redacted observations, and verify the run:

```powershell
npm run test:native-smoke -- -Mode Verify -RunDirectory .native-smoke\<run-name>
```

Verification requires all required boxes, a successful native process exit, a
`runtime_started` event in the log segment produced by this run, and no obvious
unredacted sensitive fields. The generated evidence is intentionally ignored by
Git; summarize the two verified run names and commit hash in the release record,
not the private runtime artifacts themselves.

## Failure handling

For each real failure:

1. Record the failed checklist label and a redacted symptom.
2. Preserve the generated run directory locally.
3. Add the smallest reproducible Vitest, Rust, or browser regression when the
   native boundary can be simulated.
4. Fix and rerun the affected profile before continuing the roadmap.

## E2 Windows long run

E2 measures a single Windows desktop process with an isolated, previously
authorized `dev.notgram.desktop.smoke` profile. Keep the normal Clean and
Existing checklists for their own release checks. E2 does not send messages,
upload files, switch accounts or reset profiles. Opening conversations can
mark them read.

1. Use a clean checkout with the locked dependencies, the pinned TDLib DLLs,
   and the local native configuration above. If needed, launch Clean without
   `-ResetCleanProfile`, sign in locally and exit that instance via its tray.
2. Use exactly one folder named `test` (case insensitive), containing two
   non-forum chats with messages. Include an ordinary video at least 10 seconds
   long in recent history. Keep these chats and their contents stable.
   The runner uses the last qualifying video in the second chat, falling back
   to the first chat. It retains the chosen pair and video in memory, checks
   the original message and file identity even if newer media arrive, and
   clears the test video's resume position before each playback.
3. Enable performance monitoring. Keep the main window visible on the same
   display, leave system sleep off for the run and allow the test windows to
   open and close. Avoid interacting with this instance until it exits.

```powershell
npm run verify:tdlib -- -RequirePinnedHashes
node --test scripts/verify-native-soak.test.mjs
npm run test:native-soak
```

The runner builds one unsigned release-mode executable with the Windows
`native-soak` feature, an extra entry script and muted WebView2. Only the
Smoke main window can call the test command. The executable and logs contain
local runtime material. Keep the whole ignored `.native-smoke/e2-*` directory
private. Use the run name and aggregate results for handoff.

After one unscored preflight, two consecutive 60-minute rounds run in the
same process. Each starts a cycle at minutes 0, 10, 20, 30, 40 and 50.

| Step | Required observation per cycle |
| --- | --- |
| Switch | Five round trips through the sidebar. All ten main-window entry traces finish with the selected row active and no missing required stage, cancellation or timeout. |
| Wake | The native window minimizes for about three seconds, then restores with the document visible and the same chat selected. |
| Recover | Only this TDLib client changes to `networkTypeNone` then `networkTypeOther`. Cached messages remain. Both runtime and app show recovery from waiting for network to a new ready, idle and online state. The host adapter stays connected. |
| Play | A windowed video advances at least two seconds with one active lease. Closing the viewer removes the window and returns the count to zero. |
| Multi-window | Settings becomes visible, then closes. The main window stays online with the same selection. |

Each round has 121 samples at 30-second intervals including both endpoints.
The last sample has a one-second margin to cover a full hour. The verifier
allows five seconds of timestamp drift and requires the first switch within
30 seconds of each cycle boundary. It requires a native refresh rate at
every observation and rejects changed rates. These are sampling constraints.
E2 sets no new application latency or memory budgets.

- Switch P50 and P95 use nearest ranks over 60 `messagesVisibleDurationMs`
  values, from entry start to unobscured message presentation. They include
  the transition. The summary also separates minimized and non-minimized
  Windows states at the time of observation. A visible WebView2 document
  alone cannot establish foreground focus or prove on-screen presentation.
  Do not compare the timings directly to D4 dispatch times.
- Backlog counts queued and delivered but unacknowledged updates across
  subscribed windows. A publish-time high-water mark captures spikes between
  samples and resets at each round start. The same update delivered to two
  windows counts twice. The final value uses the last sample.
- Working set and private bytes cover the native process only. WebView2
  child processes are excluded. The sample `value` also records the main
  page's estimated JS heap in bytes when available, otherwise zero.
  Playback `value` measures time advanced in ms. Active leases count live
  playback owners, including paused playback, excluding released registrations.

The runner verifies on exit. To repeat verification, use the actual run directory.

```powershell
npm run test:native-smoke -- -Mode VerifySoak -RunDirectory .native-smoke\<run-name>
```

Inspect `run.json`, `logs/e2.jsonl`, the native runtime log and `summary.json`.
Round 0 is preflight. A `failed` record uses `value` for the step number
(1–5 above, 0 or 11–15 for setup, 6 between cycles, 21–24 for account,
folder, chat pair and video identity respectively). Missing samples,
interrupted runs, build mismatches or failed checks leave E2 pending.
Keep each failed directory and rerun both rounds in a fresh directory.
Review per-round TDLib request error counts separately from scenario results.
