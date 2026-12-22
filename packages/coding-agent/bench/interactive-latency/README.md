# Interactive latency benchmark

Compare two trusted NeoPi source trees on one Linux host. The runner starts the real CLI in a pseudoterminal, waits for the model status and a typed draft to appear, opens and dismisses a menu, then submits one or two synthetic turns. The response comes from an OpenAI-compatible loopback fixture, not an external model. The goal is to measure the harness, not inference quality.

## Run

Use two prepared checkouts with the same Bun version, installed dependencies, matching native addons and generated assets. Follow the repository's build instructions in each checkout. The benchmark doesn't install dependencies, patch the checkouts, provision a host or require provider credentials. Run it on the host where the checkouts live. Use Python 3.11 or newer, Bun, `ip`, `taskset`, `unshare` and a shell. Linux must permit unprivileged user, PID, mount and network namespaces. A namespace isolates the fixture's networking; it is **not** a sandbox for untrusted application code.

From the checkout containing the benchmark:

```sh
python3 packages/coding-agent/bench/interactive-latency/run.py \
  --control "$CONTROL_ROOT" --candidate "$CANDIDATE_ROOT" \
  --out "$RESULTS_DIR" --workers 1 --pairs 4 --case settings-1
```

Set the two root variables to absolute checkout paths and choose a new output directory outside both repositories. Try the same revision on both sides first. Omit `--case` to exercise all 20 cases. Increase `--workers` up to 16 on a suitable host; use `--cpus` to choose eligible logical CPUs. SMT siblings share hardware. Keep CPU selection and load comparable, leave headroom for the host, and repeat a close result with less contention. A worker runs both sides of a pair on the same logical CPU. An available slot may take another pair immediately.

Use an even number of pairs so that both sides run first equally often within each case. Shuffling the jobs alone does not remove a second-run advantage. For the full suite, the number of CLI launches before retries is `20 × pairs × reps × 2`.

## Read the numbers

- Startup ends when the first draft is visible after the initialized model status, not at the splash screen. Menu time and time to first visible reply are separate. This exercises the row renderer, not the native Tern client.
- Lower is better for timings and candidate/control ratios. A ratio of 1 is parity. Compare medians of matched pairs. Small samples have uninformative p95 and p99 values; the maximum can represent just one scheduling delay.
- Check correctness and request counts before interpreting speed. Keep errors separate from scores. Investigate alternate output, retries and unexplained spikes rather than treating them as speedups or automatically trimming them. Machine counters and debug-socket delays are diagnostic clues, not attribution of a stall.
- Keep generated measurements and console output local. Do not attach provider traffic, actual user conversations, local profiles, screenshots, raw terminal bytes, process listings or traces to a benchmark contribution. Only fixed synthetic cases and aggregate historical scores are included here.

`menu_max_step` is the slowest single menu action, including typing the command, opening, moving, searching, filtering, cancelling search and closing. Reopens count; resizing does not. Open, search cancellation and close include one focus-confirmation round trip after the matching screen. Other steps end at the first matching screen. The first response measure ends at the first visible reply marker, not at the last token.

`observations.jsonl` stores matched timings and numeric telemetry. `errors.jsonl` stores failed attempts as codes and job metadata. `results.jsonl` groups pairs by case and repetition. In `summary.json`, `valid` includes only pairs where both trajectories passed, while `all` retains every completed pair for diagnosis. A retry is recorded separately from each side's grade. Check `pairs_retried` before trusting comparisons.

Exit status: `0` for complete, valid comparisons, `1` for an incomplete or invalid run, `2` for invalid inputs or setup, `3` for an internal or recording failure, and `130` for interruption.

## Historical scores

`historical-scores.csv` is a compact record from the original optimization study, not an acceptance threshold or an output of this standalone command. The original gate used 12 training cases and 8 held-out cases, and required an improvement on both with no material guardrail regression. The columns `train` and `held_out` are gate summaries across cases; the half-interval columns describe uncertainty around those summaries, not around the paired change. `correct` and `exactly_once` are held-out proportions.

The serial study measured seconds from launch to usable input. It started at `aee4475115` and retained the provider-scoped context-window change in #1100. In that decision the paired held-out improvement was 114 ± 86 ms. The parallel study started **from that winner** and used the median of three same-CPU candidate/control ratios per case. Five subsequent changes were within noise. The two regimes are not interchangeable. The public cases are now known, so use new held-out cases for a new optimization campaign.
