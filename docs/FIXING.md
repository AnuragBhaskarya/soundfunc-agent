# Fixing a song that stopped

`scores` has one row for each instrument. `notes` is the share of matching pitches, `when` how well the timing matches, `level` the loudness difference in dB. In the `mix` row `distortion` must stay under 0.08 and `alike` above 0.75. `stops` names what failed.

First check the start. The usual cause is a wrong drop or tempo, and running it again fixes everything at once:

| Problem | Run the song command again with `--replace` and |
| --- | --- |
| `recordingBpm` is not the tempo of the song. Often it is half, double, three quarters or four thirds of it | `--bpm` with the tempo of the file. Try this first when several instruments failed |
| It picked the wrong drop | `--at SECONDS` |
| The file is slowed or sped up | `--as-bpm` with the original tempo. This also restores the key |
| The splitter is not installed or fails | `--whole-mix`. Less accurate, so say so |

Then fix single notes in `projects/ID/remake.json` and judge again, without the recording:

```bash
node mcp/studio.mjs song ID
```

| Field | Meaning |
| --- | --- |
| `notes` | `start-end:pitch`, in sixteenth steps and MIDI. `4-5.7:74+17` slides up 17. `@90` sets the velocity |
| `hits` | `step:dB` below the loudest hit |
| `chords` | A note name and the pitches it plays |
| `leaveOut` | `["vocals"]` when the user wants no singing. Also take the `lead` lanes out of `use` |

- Change notes, not tones. The tones are measured.
- Never edit `heard`, `ref`, `passed`, `partialsByNote` or `levels`. They are the measurement.
- Stop after three rounds. Tell the user in plain words what is still wrong and offer another part of the song with `--at`.
