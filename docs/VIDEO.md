# Video options

| Option | What it does |
| --- | --- |
| `--hooks line,tan,heart` | Choose the opening graphs of a hook video: `line`, `wave`, `chirp`, `tan`, `stairs`, `heart`, or any part of `projects/hooks`, such as `black-hole` |
| `--meme FILE` | A short clip or picture right before the drop |
| `--names LEAD,DRUMS` | Rename the boxes of a stems video, in playing order. It does not choose the instruments |
| `--passes N`, `--repeats 1,1,2` | How often every part, or each part, repeats |
| `--phrase` | The parts are halves of one phrase and take turns |
| `ID/part-1` | Use only that part |
| `--no-tease` | A hook video without the melody alone |
| `--dark` | Dark theme |
| `--handle NAME` | A name on the graph |

`node mcp/studio.mjs paper ID OUT.mp4` draws a 3D paper world. It needs Google Chrome. Elsewhere than usual, set `CHROME=/path/to/chrome`.

- Every hook lasts at least 3 seconds. The graph shakes only in the drop. Leave both as they are.
- A stems video plays at most four instruments alone and needs at least two.
- The MP4 loops without a gap. Do not trim it.
