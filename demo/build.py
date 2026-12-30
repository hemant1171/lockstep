"""Assemble the narration and mux it onto the recorded screen capture.

The video is built so that each scene occupies exactly its line's measured
duration plus a fixed gap, so the audio needs no retiming: it is the same lines
in the same order with the same gaps between them. The only thing measured
afterwards is the recorder's own lead-in, which Playwright adds before the page
has loaded, and which is subtracted so speech starts on the first held frame.

    python3 build.py        # after record.py has produced demo/raw/*.webm
"""
import json
import pathlib
import subprocess
import sys

BASE = pathlib.Path(__file__).parent
WORK = BASE / ".build"
OUT = BASE / "lockstep-demo.mp4"
GAP, LEAD = 0.8, 1.0


def run(cmd):
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode:
        sys.exit(f"FAILED: {' '.join(str(c) for c in cmd[:7])}\n{r.stderr[-900:]}")
    return r


def dur(path):
    return float(run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                      "-of", "csv=p=0", str(path)]).stdout.strip())


WORK.mkdir(exist_ok=True)
durs = json.loads((BASE / "durations.json").read_text())

run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono",
     "-t", str(LEAD), str(WORK / "lead.wav")])
run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono",
     "-t", str(GAP), str(WORK / "gap.wav")])

parts = [WORK / "lead.wav"]
for d in durs:
    src = BASE / "voice" / f"{d['id']}.mp3"
    if not src.exists():
        sys.exit(f"missing narration: {src}")
    wav = WORK / f"{d['id']}.wav"
    run(["ffmpeg", "-v", "error", "-y", "-i", str(src), "-ar", "44100", "-ac", "1", str(wav)])
    measured = dur(wav)
    if abs(measured - d["dur"]) > 0.15:
        sys.exit(f"{d['id']}: durations.json says {d['dur']}s but the file is {measured:.2f}s. "
                 "Re-record the video after changing a line, or the scenes will drift.")
    parts += [wav, WORK / "gap.wav"]

(WORK / "list.txt").write_text("".join(f"file '{p}'\n" for p in parts))
run(["ffmpeg", "-v", "error", "-y", "-f", "concat", "-safe", "0",
     "-i", str(WORK / "list.txt"), "-c:a", "pcm_s16le", str(WORK / "voice.wav")])

webms = sorted((BASE / "raw").glob("*.webm"))
if len(webms) != 1:
    sys.exit(f"expected exactly one recording in demo/raw, found {len(webms)}")
video, audio = webms[0], WORK / "voice.wav"
vd, ad = dur(video), dur(audio)
# Playwright starts recording at new_page(), so the page load sits at the front.
offset = round(vd - ad, 3)
if offset < 0:
    sys.exit(f"recording ({vd:.2f}s) is shorter than the narration ({ad:.2f}s) — re-record.")
print(f"video {vd:.2f}s  narration {ad:.2f}s  lead-in trimmed to {offset:.2f}s")

run(["ffmpeg", "-v", "error", "-y", "-i", str(video), "-itsoffset", str(offset), "-i", str(audio),
     "-map", "0:v", "-map", "1:a", "-c:v", "libx264", "-preset", "medium", "-crf", "20",
     "-pix_fmt", "yuv420p", "-r", "30", "-c:a", "aac", "-b:a", "160k", "-shortest", str(OUT)])

final = dur(OUT)
print(f"wrote {OUT.name}  {final:.1f}s  {OUT.stat().st_size / 1e6:.1f} MB")
if final > 180:
    print(f"!! {final:.1f}s is over the three-minute limit", file=sys.stderr)
