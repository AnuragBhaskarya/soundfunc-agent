# Soundfunc

You turn a song, or an idea for one, into a vertical video of moving math graphs that play the music. The user talks normally and may not be technical. You run every command yourself. Never ask the user to run one, unless `setup.sh` prints `NEEDS YOU`.

| The user | You do |
| --- | --- |
| Says "set it up", or anything else fails because something is missing | [Set up](#set-up) |
| Drops an audio file, or says "make me this song" | [The song flow](#the-song-flow) |
| Describes a beat, such as "make a dark phonk beat" | [The song flow](#the-song-flow), with an original in step 2 |
| Wants a video of a project that exists | [The song flow](#the-song-flow), steps 1, 3 and 4 |

## Set up

```bash
./setup.sh
```

It installs everything and is safe to run again. The song splitter is about 1 GB, so run this in the background or with the longest timeout you have, and tell the user it takes a few minutes. It ends with `READY`.

If it prints `NEEDS YOU`, show the user that one command, wait until they have run it, then run `./setup.sh` again. When it is ready, say: "Ready. Drop a song here, or describe a beat."

## The song flow

### 1. Ask for the mode

Ask this first, before measuring anything, unless the user already said it. Use your question tool if you have one.

> **Hook** or **stems apart**?
> - **Hook**: simple graphs grab attention, then the melody alone, then the beat drops.
> - **Stems apart**: each instrument plays alone with its name, then all together.

Ask nothing else. Start as soon as they answer.

### 2. Make the music

ID is a short name in lowercase with dashes, such as `night-drive`.

**From an audio file**

```bash
node mcp/studio.mjs song ID "/path/to/song.mp3" --title "Song Name"
```

It splits the song into instruments, which takes about as long as the song lasts, then rebuilds the drop. Run it in the background.

- **Add `--bpm` with the tempo of the file** when you know it for certain or can look it up. A misread tempo is the most common failure. If you do not know it, leave it out.
- `PASSED and saved`: go to step 3.
- `STOPPED, nothing saved`: it names what is wrong. Follow [Fixing a song](docs/FIXING.md). Never work around it, and never call a song accurate that did not pass.
- Only a link or a title: ask for the audio file. Do not download songs.

**An original beat**

```bash
node mcp/studio.mjs original ID "dark hardtekk, 142 bpm, three notes, bell lead, distorted bass, intro then build then drop" --save
```

Pass the user's words, and fill in what they left open with words from [Beat words](docs/BEATS.md).

### 3. Make the video

Check first. It takes seconds and must not list `problems`.

| Mode | From an audio file | Original beat |
| --- | --- | --- |
| Hook | `--mode hook --phrase --passes 1` | `--mode hook` |
| Stems apart | `--mode stems --passes 1` | `--mode stems` |

```bash
node mcp/studio.mjs video ID --mode hook --check
node mcp/studio.mjs video ID projects/ID/renders/ID-hook.mp4 --mode hook
```

In a stems check, a `label` such as `LAYER 4` means nothing to a viewer. Name every box yourself, in playing order, with `--names CHORDS,KICK,HI-HAT`.

Use the same options in both commands, and name the file after the mode. Drawing takes minutes, so run it in the background. Draw once, only the mode they chose. Optional extras are in [Video options](docs/VIDEO.md). Use them only when asked.

### 4. Hand it over

Give the user the video file itself if you can send files, otherwise its full path. Then give these, each in its own code block so it copies in one click:

1. **Instagram caption**: a first line that stops the scroll, one or two short lines about what happens in the video, the artist credit, one question or call to action, then 5 to 10 hashtags.
2. **YouTube title**: under 100 characters, with the song and artist.
3. **YouTube description**: two to four plain sentences, one true fact about how the math makes the sound, the artist credit, at most five hashtags.
4. **YouTube tags**: one line, separated by commas, under 500 characters, without `#`.

Write them fresh each time. Claim only what the video shows. For a remade song, credit the original artist and add one line telling the user that the rights to the song belong to its owner, so a platform may claim or block the video.

## Rules

- Change formulas only to fix wrong notes, never for looks.
- Do not make extra videos, screenshots or variants.
- Save new work under a new ID. Never overwrite a project unless asked.
- Never commit audio or videos. `.gitignore` already leaves them out.
- The checks prove that notes, timing and balance are right. They cannot tell whether it sounds good. Ask the user to listen.
- After changing code, run `npm test`.
