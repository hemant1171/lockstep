"""Drive the live Lockstep dashboard and record it, one scene per voice line.

Each scene holds for exactly its line's measured duration plus a gap, so the
finished video lines up with the narration without any retiming afterwards.
Nothing here is staged: every click goes to the deployed Worker, and what the
camera sees is what the arbiter actually did.
"""
import json
import pathlib
import sys
import time

from playwright.sync_api import sync_playwright

BASE = pathlib.Path(__file__).parent
URL = "https://lockstep.boostx-api.workers.dev/"
GAP = 0.8
LEAD = 1.0
VIEW = {"width": 1280, "height": 1024}

durs = {d["id"]: d["dur"] for d in json.loads((BASE / "durations.json").read_text())}
outdir = BASE / "raw"
outdir.mkdir(exist_ok=True)
for f in outdir.glob("*.webm"):
    f.unlink()

marks = []
T0 = 0.0


def tap(page, sel):
    """Click without Playwright's stability wait: the ledger reflows constantly,
    which made the wait stretch a scene past its narration."""
    page.eval_on_selector(sel, "el => el.click()")


def scroll(page, y):
    page.evaluate(f"window.scrollTo({{top: {y}, behavior: 'smooth'}})")


def scene(page, sid, actions):
    """Run `actions`, then hold until this scene has filled its line's time."""
    start = time.monotonic()
    budget = durs[sid] + GAP
    actions(page, budget)
    left = budget - (time.monotonic() - start)
    if left < -0.05:
        print(f"  !! {sid} overran by {-left:.2f}s", file=sys.stderr)
    page.wait_for_timeout(max(0, left) * 1000)
    marks.append({"id": sid, "at": round(time.monotonic() - T0, 2), "budget": round(budget, 2)})
    print(f"  {sid:12s} held {time.monotonic() - start:5.2f}s (budget {budget:5.2f}s)")


# Each scene: do the thing early, then sit on the result while the line plays.
def s_intro(p, b):
    p.wait_for_timeout(b * 1000 * 0.55)
    scroll(p, 170)


def s_contend(p, b):
    tap(p, "#b-bots")


def s_vip(p, b):
    p.wait_for_timeout(1500)
    tap(p, "#b-vip")


HAS_HOLDER = "() => document.getElementById('m-holder').textContent.trim() !== '\u2014'"


def wait_for_holder(page, timeout_ms=6000, spawn=True):
    """Kill and the stale replay are both no-ops when nothing holds the lease,
    which quietly cost two takes. If the previous scene drained the resource,
    put agents back on it rather than waiting out the timeout."""
    try:
        page.wait_for_function(HAS_HOLDER, timeout=timeout_ms)
        return
    except Exception:
        if not spawn:
            raise
    tap(page, "#b-bots")
    page.wait_for_function(HAS_HOLDER, timeout=timeout_ms)


def s_crash(p, b):
    wait_for_holder(p)
    p.wait_for_timeout(900)
    tap(p, "#b-kill")


def s_fence(p, b):
    # Put a live holder back on the resource first. Replaying the dead token
    # against an empty resource is refused too, but for the less interesting
    # reason, and the screen then says "moved on to" the same fence number.
    tap(p, "#b-bots")
    wait_for_holder(p)
    # Wait for the lease to change hands at least once. Replaying a token while
    # its own holder is still live is a *valid* write, and the screen then says
    # "this write is allowed" under narration claiming the opposite.
    first = p.eval_on_selector("#m-holder", "el => el.textContent")
    p.wait_for_function(
        "f => document.getElementById('m-holder').textContent !== f",
        arg=first, timeout=25000,
    )
    wait_for_holder(p)
    p.wait_for_timeout(600)
    tap(p, "#b-stale")


def s_quota(p, b):
    scroll(p, 150)
    p.wait_for_timeout(1500)
    tap(p, "#q-spend")
    # Sit on "three through, two paced" for most of the line before the 429.
    p.wait_for_timeout(b * 1000 * 0.62)
    tap(p, "#q-thr")


def s_close(p, b):
    p.wait_for_timeout(1000)
    scroll(p, 420)


SCENES = [
    ("01-intro", s_intro),
    ("02-contend", s_contend),
    ("03-vip", s_vip),
    ("04-crash", s_crash),
    ("05-fence", s_fence),
    ("06-quota", s_quota),
    ("07-close", s_close),
]

with sync_playwright() as pw:
    browser = pw.chromium.launch(headless=True)
    ctx = browser.new_context(
        viewport=VIEW,
        record_video_dir=str(outdir),
        record_video_size=VIEW,
        device_scale_factor=1,
    )
    page = ctx.new_page()
    page.goto(URL, wait_until="networkidle")
    page.wait_for_selector("#b-bots")
    # Start from a clean gate, or the camera shows a back-off left over from
    # the last take and the narration no longer matches the screen.
    tap(page, "#q-qreset")
    page.wait_for_timeout(800)
    page.evaluate("document.getElementById('say').textContent = "
                  "'Press Start 3 agents. Three real clients will contend for this one resource.'")
    T0 = time.monotonic()
    page.wait_for_timeout(LEAD * 1000)
    for sid, fn in SCENES:
        scene(page, sid, fn)
    page.screenshot(path=str(BASE / "final-frame.png"))
    vid = page.video.path()
    ctx.close()
    browser.close()

(BASE / "marks.json").write_text(json.dumps({"lead": LEAD, "gap": GAP, "marks": marks}, indent=2))
print("video:", vid)
