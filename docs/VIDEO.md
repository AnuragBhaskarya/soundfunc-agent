# Video options

| Option | What it does |
| --- | --- |
| `--hooks line,tan,heart` | Choose the opening graphs: `line`, `wave`, `chirp`, `tan`, `stairs`, `heart`, or any part of `projects/hooks`, such as `black-hole` |
| `--meme FILE` | A short clip or picture right before the drop |
| `--passes N`, `--repeats 1,1,2` | How often every part, or each part, repeats |
| `--phrase` | The parts are halves of one phrase and take turns |
| `ID/part-1` | Use only that part |
| `--no-tease` | Leave out the melody alone |
| `--dark` | Dark theme |
| `--handle NAME` | A name on the graph |

`node mcp/studio.mjs paper ID OUT.mp4` draws a 3D paper world. It needs Google Chrome. Elsewhere than usual, set `CHROME=/path/to/chrome`.

- Every hook lasts at least 3 seconds. The graph shakes only in the drop. Leave both as they are.
- The MP4 loops without a gap. Do not trim it.
