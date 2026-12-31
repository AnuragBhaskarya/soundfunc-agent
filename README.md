# Soundfunc

Drop a song into Claude. Get back a vertical video where moving math graphs play the music, with captions for Instagram and YouTube.

Every sound is a formula. The line you see is the sound you hear.

## Start

Open [Claude Code](https://claude.com/claude-code) and say:

```text
Clone https://github.com/AnuragBhaskarya/soundfunc-agent and set it up for me
```

Then drop in an audio file and say **"make me this song"**, or describe a beat: **"make a dark phonk beat with a cowbell"**. Claude asks one question:

- **Hook**: simple graphs grab attention, then the melody alone, then the beat drops.
- **Stems apart**: each instrument plays alone with its name, then all together.

You get the video, an Instagram caption, and a YouTube title, description and tags. Other coding agents can follow the same [instructions](AGENTS.md).

## What it needs

- An Apple Silicon Mac with macOS 15 or newer, or Linux. On Windows use WSL.
- About 3 GB of free space. The song splitter is the biggest part.

`./setup.sh` installs the rest: Node, FFmpeg, Python and the splitter. It may ask you to run one command yourself when your password is needed. `./setup.sh --light` leaves out the splitter, which is all an Intel Mac can use.

Everything runs on your computer. Your songs are not uploaded.

## Good to know

- It rebuilds the main part of a song, not the whole track, and it says so when the result is not close enough.
- Remaking a song does not give you rights to it. Credit the artist. A platform may still claim or block the video.
- Third-party parts are listed in [THIRD_PARTY_LICENSES.txt](THIRD_PARTY_LICENSES.txt).
