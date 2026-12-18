# Editing video from raw footage

Seira has no automatic video editor. No tool takes raw footage and gives back a
finished cut. This page lists what a bot can do around such a job today, where
each fact comes from, and what is not there. Use it to plan the work and to set
the right expectation with the person who asks.

Each row names its evidence: a tool, a command, a doc, or a file on `main`.
**Unverified** means that no one checked it end to end in Seira. It may work,
but do not promise it.

## Summary

| Step | Available in Seira | Evidence |
|---|---|---|
| Send raw footage to a bot | Yes, with limits | `server/attachments.ts`, `packages/phone-protocol/src/upload-limits.ts` |
| Let the bot see the footage | Only 4 still frames, no sound | `server/turn-video.ts` |
| Cut, trim, join, reframe | No Seira tool. A bot can run `ffmpeg` itself. **Unverified** | `server/system-prompt.ts` |
| Subtitles (`.srt`, `.vtt`, burned-in) | No | No subtitle code on `main` |
| Transcript of the footage's speech | No tool for a video file | `server/routes/tts.ts`, `docs/meeting-notes.md` |
| Thumbnails | Yes, as new or edited images | `generate_image`, `edit_image` (`docs/image-generation.md`) |
| Motion graphics, promo clips | Yes, drawn from code, not from footage | `skills/motion-video/` |
| Check the machine before a render | Yes | `machine_budget` with task `video` |
| Send the finished file | Yes, up to 100 MB | `attach_file` |

## Send raw footage to a bot

- A person can attach `mp4`, `webm` or `mov` files to a message
  (`FILE_MIMES` in `server/attachments.ts`).
- One file can be at most 100 MB (`FILE_MAX_BYTES` in
  `packages/phone-protocol/src/upload-limits.ts`). Only files up to 25 MB play
  inline in the chat (`PREVIEW_MAX_BYTES`). Larger files still save and
  download.
- All attachments together can use 512 MB by default, or 8 GB on a Cloud. A team
  server can change this with `SEIRA_ATTACHMENTS_MAX_BYTES`
  (`server/attachments.ts`).
- Raw footage is often larger than 100 MB. Put such files in the bot's working
  folder instead, where a bot with shell access can read them. **Unverified**
  for large video files.

## What the bot sees of a video

A model does not watch the video. The server takes up to 4 still frames,
evenly spaced through the clip, and gives them to the model as pictures
(`VIDEO_SAMPLE_FRAME_COUNT` in `server/turn-video.ts`).

- This works only when `ffmpeg` and `ffprobe` are on the server's `PATH`. If
  they are missing, the turn goes on without frames and says nothing.
- This works only on an engine that takes images directly
  (`nativeImageInput` in `server/index.ts`).
- One turn takes at most 10 pictures, frames included (`TURN_IMAGE_MAX_COUNT`
  in `server/turn-images.ts`).
- The model does not hear the sound.

So a bot cannot pick the best moments of a long clip from these frames alone.

## Cut, trim, join, reframe

Seira has no tool that edits video. A bot that may run shell commands can run
`ffmpeg` on the computer it works on, like any other command.

- Seira does not install `ffmpeg` for this. The person installs it, or the bot
  asks before it installs it. **Unverified** on each computer type.
- The bot's prompt tells it to set a longer `timeout` for `ffmpeg`, `ffprobe`
  or `whisper` on long media, because a shell call stops after 2 minutes by
  default (`server/system-prompt.ts`).
- Commands follow the bot's approval level, like any other command
  (`docs/approval-levels.md`).
- The quality of a cut that a bot plans from 4 frames and a transcript is
  **unverified**. Expect a rough cut that a person reviews.

## Subtitles

Seira has no subtitle tool. Nothing on `main` writes `.srt` or `.vtt` files or
burns text into a video.

Speech-to-text exists in two places, and neither takes a video file:

- Dictation sends a short `audio/wav` clip to `POST /api/tts/transcribe` and
  gets plain text back, with no timestamps. The limit is 12 MB, or 8 MB with
  DeepSeek voice (`server/routes/tts.ts`).
- Meeting notes transcribe a live online meeting from a cloud computer
  (`docs/meeting-notes.md`).

A bot with shell access could pull the audio out with `ffmpeg`, run a speech
model such as Whisper, write an `.srt` file, and burn it in with `ffmpeg`.
Each of these steps is **unverified** in Seira, and each needs its own install
or key.

## Thumbnails

- `generate_image` makes a new image from a prompt. `edit_image` changes an
  image the bot already has. Both need an image provider and its key under
  **Settings → AI → Images**, and both count toward the images per reply
  (default 4) and the 50 images a day (`docs/image-generation.md`).
- A still frame from the footage can be the base of a thumbnail. The bot takes
  it with `ffmpeg` through the shell. **Unverified**.
- The social posts skill previews a video post with its poster image for
  TikTok, Reels and Shorts (`skills/social-posts/SKILL.md`).

## Graphics and motion

- The motion video skill renders a new H.264 MP4 from code: scenes drawn as
  SVG, with an optional music file (`skills/motion-video/SKILL.md`,
  `skills/motion-video/film.mjs`). Its options are only the scenes file,
  `--out`, `--audio` and `--fps`. It does not take footage as input, so it makes
  intros, end cards and promo clips, not an edit of raw footage.
- The skill runs `npm install @resvg/resvg-js@2.6.2 @ffmpeg-installer/ffmpeg@1.1.0`
  first, so it needs network access to the npm registry.
- The skill says a 15-second film takes one to several minutes to render.
- Grok's own CLI lists `image_to_video` and `reference_to_video` tools
  (`server/drivers/acp/grok.ts`). Seira has no doc or test for their output.
  **Unverified**.

## Machine needs

- Before heavy work such as video, the bot's prompt tells it to call
  `machine_budget` with its task (`server/heavy-work-prompt.ts`).
- For task `video`, `machine_budget` asks for at least 2 GB of memory for the
  bot, 4 GB to be comfortable, and 5 GB of free disk. Its lighter way is
  "Render a short part at a lower resolution first, one job at a time"
  (`server/machine-capacity.ts`).
- If the answer is `too_small`, the bot tells the person and waits before it
  starts.
- Nothing on `main` picks a GPU encoder. The motion video skill encodes with
  `libx264` on the processor (`skills/motion-video/film.mjs`). A bot that runs
  `ffmpeg` itself could choose a hardware encoder if that computer's build has
  one. **Unverified**.

## Send the finished file

The bot calls `attach_file` with the file's path. Video can be `mp4`, `webm` or
`mov`, up to 100 MB (`server/drivers/agents-catalog.ts`). A longer film must be
cut into parts, made smaller, or shared another way.

## Not available

- An automatic editor that turns raw footage into a finished video.
- A model that watches the whole video or hears its sound.
- A subtitle tool, or a speech-to-text tool for video files.
- A timeline editor in the app.
- Uploads over 100 MB in the chat.
