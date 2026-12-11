# Demo recorder

Records the Lumi Coach walkthrough (tasks A → C → B) from a running Lumi IDE: video over the DevTools screencast, sound from a tap on the page's audio, narrator lines played inside the page.

```bash
# 1. Build the demo repository and launch the IDE on it (muted: the tap still records the sound)
demo-workspace/scripts/prepare_demo.sh <folder under /tmp or containing /lumi-demo/>
lumi-ide/.claude/skills/launch/scripts/launch.sh --repo lumi-ide --disable-workspace-trust --skip-prelaunch -- <folder> --mute-audio
node stage.mjs <cdpPort> onboard

# 2. Record. A full run resets the demo state first; naming scenes records only those.
node record_demo.mjs <cdpPort> <outDir> live intro hotfix cache
node record_demo.mjs <cdpPort> <outDir> live whatif routine outro

# 3. Assemble
python3 -I assemble.py <outDir> <video.mp4>
```

- `DEMO` at the top of `record_demo.mjs` is the demo repository's folder: change it to yours.
- `live` uses the model and retakes a scene that fell back to a prepared answer; `offline` uses the prepared answers (a rehearsal).
- `reload.mjs <cdpPort>` reloads the window after a rebuild.
- The narrator's lines are in `narration/` (Deepgram `aura-2-orion-en`).
- `demux_audio.py <mixed.webm> <clean.webm>` rescues a segment's sound when a run was stopped by hand and its audio recorder kept running into the next run (the file then has no WebM header). The recorder now stops such a leftover itself.
- `KEEP_FRAMES=1` makes `assemble.py` keep the frames, so a segment can be cut again with other trimming values.
- "Lumi Coach: Reset Demo State" asks for confirmation. Add `"window.dialogStyle": "custom"` to the launched profile's `User/settings.json` first: the default dialog is a native one the script cannot see or click, so nothing would be reset.
- `node record_demo.mjs <cdpPort> <outDir> offline checks` is not part of the video. It resets the demo state and logs the level of TICKET-401 after each changed condition (budget cut to 16 hours, 1.5 days of slack, two failed runs, a passing run, defer): the numbers on the deck's trade-off slide.

## Stakeholder cut (dashboard + learning rate, under 6 minutes)

`record_full.mjs` records the same three tickets, and also the manager dashboard. The team server must be running (`npm start` in `team-server`) with `TEAM_REPO` pointed at the demo checkout. The lead opens any ticket and sets a learning rate; Lumi keeps the level and teaches one idea at a time, or the whole step.

```bash
DEMO=<demo checkout> node record_full.mjs <cdpPort> <outDir> live
DEMO_TIGHT=1 python3 -I assemble.py <outDir> <video.mp4>
```

Scenes, in order: `org` (the dashboard), `intro`, `hotfix`, `cache`, `teach` (slow), `pace` (the lead turns the rate up), `finish` (Lumi teaches the whole step), `outro`.
