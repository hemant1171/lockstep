# The demo video, as a build rather than a take

`lockstep-demo.mp4` is a real screen recording of the deployed Worker at
https://lockstep.boostx-api.workers.dev — not a mock-up, not a reconstruction. Every click in it
goes to the live arbiter, and the ledger scrolling past is the arbiter's own.

```bash
python3 demo/record.py    # drives the live dashboard, records to demo/raw/
python3 demo/build.py     # assembles the narration and muxes it
```

**The scenes are timed from the narration, not the other way round.** Each line is rendered to
audio first and measured, and `record.py` then holds that scene for exactly the line's duration
plus a fixed gap. So the audio needs no retiming: it is the same lines, in the same order, with
the same gaps. The only thing measured afterwards is Playwright's own lead-in, which starts the
recording before the page has loaded and is subtracted in `build.py`.

Two things this got wrong first, both worth keeping in mind:

- `page.click` waits for an element to be *stable*, and the ledger reflows constantly, so a scene
  silently ran 16 seconds past its line. Clicks are dispatched directly now.
- Kill and the stale replay are both no-ops when nothing holds the lease, so a take came out
  saying "this write is allowed" under narration claiming the opposite. `wait_for_holder` now
  puts agents back on the resource rather than filming an empty one.

`lines.json` is the script; `durations.json` is what the renderer actually produced. `build.py`
refuses to run if the two disagree by more than 150ms, because that means the video was recorded
against a different script and the scenes will drift.
