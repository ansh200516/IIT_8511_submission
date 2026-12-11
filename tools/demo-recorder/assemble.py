"""Turns record_demo.mjs segments into one MP4.

    python3 -I assemble.py <recordingDir> <output.mp4>

Per segment: waits on the model are cut down to a couple of seconds, the screencast frames become a
constant 30 fps video, and Lumi's captured speech is cut at the same points so it stays in sync.
"""
import json
import os
import re
import subprocess
import sys
from pathlib import Path

ORDER = ["org", "intro", "hotfix", "cache", "teach", "pace", "finish", "routine", "whatif", "team", "outro"]
# DEMO_TIGHT=1 keeps the stakeholder cut under six minutes: shorter thinking pauses, shorter dead air.
TIGHT = os.environ.get("DEMO_TIGHT") == "1"
KEEP_BEFORE_WAIT = 0.55 if TIGHT else 1.2  # seconds of a model wait that stay in (the "thinking" moment)
KEEP_AFTER_WAIT = 0.25 if TIGHT else 0.6
SILENCE_MIN = 0.7 if TIGHT else 1.3  # dead air at least this long is shortened...
KEEP_BEFORE_SILENCE = 0.22 if TIGHT else 0.5  # ...to about 0.9 s
KEEP_AFTER_SILENCE = 0.18 if TIGHT else 0.4


def run(*args):
    result = subprocess.run(args, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
    if result.returncode:
        raise SystemExit(f"ffmpeg failed:\n{result.stderr[-2000:]}")


def silences(directory, seg):
    """Stretches where neither Lumi nor the narrator says anything, in wall-clock seconds."""
    report = subprocess.run(["ffmpeg", "-hide_banner", "-i", str(directory / "audio.webm"), "-af", f"silencedetect=noise=-42dB:d={SILENCE_MIN}", "-f", "null", "-"],
                            capture_output=True, text=True).stderr
    found, begun = [], None
    for line in report.splitlines():
        if (m := re.search(r"silence_start: (-?[\d.]+)", line)):
            begun = seg["startedAt"] + max(0.0, float(m.group(1)))
        elif (m := re.search(r"silence_end: ([\d.]+)", line)) and begun is not None:
            found.append((begun, seg["startedAt"] + float(m.group(1))))
            begun = None
    if begun is not None:
        found.append((begun, seg["endedAt"]))
    return found


def keep_intervals(seg, quiet):
    start, end = seg["startedAt"], seg["endedAt"]
    cuts = [(a + KEEP_BEFORE_WAIT, b - KEEP_AFTER_WAIT) for a, b in seg["cuts"]]
    cuts += [(a + KEEP_BEFORE_SILENCE, b - KEEP_AFTER_SILENCE) for a, b in quiet]
    keep, cursor = [], start
    for a, b in sorted(c for c in cuts if c[1] - c[0] > 0.5):
        if a > cursor:
            keep.append((cursor, a))
        cursor = max(cursor, b)
    keep.append((cursor, end))
    return [(a, b) for a, b in keep if b - a > 0.05]


def frame_list(seg, keep, path):
    frames = seg["frames"]
    times = [f["t"] for f in frames]
    # Frame files are listed relative to the recorder folder; the segment folder has them by name
    lines = []
    for k0, k1 in keep:
        index = max(0, max((i for i, t in enumerate(times) if t <= k0), default=0))
        t = k0
        while t < k1:
            following = times[index + 1] if index + 1 < len(times) else float("inf")
            stop = min(following, k1)
            if stop - t > 0.0005:
                lines.append(f"file '{path.parent / Path(frames[index]['file']).name}'\nduration {stop - t:.4f}")
            if following >= k1:
                break
            index += 1
            t = following
    # The concat demuxer needs the last file once more, without a duration
    lines.append(f"file '{path.parent / Path(frames[index]['file']).name}'")
    path.write_text("\n".join(lines) + "\n")


def build_segment(directory, out):
    seg = json.loads((directory / "segment.json").read_text())
    if not seg["frames"]:
        raise SystemExit(f"{directory.name}: no frames")
    keep = keep_intervals(seg, silences(directory, seg))
    frame_list(seg, keep, directory / "frames.txt")
    video = directory / "video.mp4"
    run("ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", str(directory / "frames.txt"), "-fps_mode", "cfr", "-r", "30",
        "-vf", "scale=1920:-2:flags=lanczos,format=yuv420p", "-c:v", "libx264", "-preset", "fast", "-crf", "19", str(video))
    start = seg["startedAt"]
    parts = [f"[0:a]atrim=start={a - start:.3f}:end={b - start:.3f},asetpts=PTS-STARTPTS[a{i}]" for i, (a, b) in enumerate(keep)]
    joined = "".join(f"[a{i}]" for i in range(len(keep)))
    audio = directory / "audio.m4a"
    run("ffmpeg", "-y", "-i", str(directory / "audio.webm"), "-filter_complex",
        ";".join(parts) + f";{joined}concat=n={len(keep)}:v=0:a=1,loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000[a]", "-map", "[a]", "-c:a", "aac", "-b:a", "192k", str(audio))
    run("ffmpeg", "-y", "-i", str(video), "-i", str(audio), "-filter_complex", "[1:a]apad[a]", "-map", "0:v", "-map", "[a]",
        "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-shortest", str(out))
    # The disk is tight: frames go as soon as their segment is encoded
    if os.environ.get("KEEP_FRAMES") != "1":
        for frame in seg["frames"]:
            (directory / Path(frame["file"]).name).unlink(missing_ok=True)
    kept = sum(b - a for a, b in keep)
    print(f"{directory.name}: {seg['endedAt'] - seg['startedAt']:.1f} s recorded, {kept:.1f} s kept")


def main():
    # The concat demuxer reads relative paths against the list file's folder: keep everything absolute
    root, output = Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve()
    pieces = []
    for name in ORDER:
        directory = root / name
        if (directory / "segment.json").exists():
            piece = directory / "segment.mp4"
            # Frames are deleted once encoded, so a segment that is already built is reused
            if not piece.exists() or piece.stat().st_mtime < (directory / "segment.json").stat().st_mtime:
                build_segment(directory, piece)
            pieces.append(piece)
    listing = root / "segments.txt"
    listing.write_text("".join(f"file '{p}'\n" for p in pieces))
    output.parent.mkdir(parents=True, exist_ok=True)
    run("ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", str(listing), "-c", "copy", "-movflags", "+faststart", str(output))
    duration = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(output)], capture_output=True, text=True).stdout.strip()
    print(f"wrote {output} ({float(duration):.1f} s)")


main()
