# Share lyrics

The share button sits with the player's bottom buttons (next to auto-scroll
and translate, and in the full-screen album view next to settings). It opens
the share screen on the line playing now.

- **Pick lines** (the first step): tap the first and the last line you want
  (four lines are picked to start), then **Next**.
- **Design** (the second step): the preview fills the screen above an
  options panel. Swipe the panel down to see the picture full size (and
  place lyrics on a photo there), and swipe it up again for the options.
- **Picture**: a 1080-wide PNG with the blurred cover, the cover, title and
  artist at the top, the picked lines right under them, and the KineSync
  logo at the bottom left. The card is only as tall as its lyrics (up to
  9:16), so there is no empty space. Long picks shrink to fit.
- **Video** (Android and iOS): a silent 720-wide, 30 fps MP4 with the same
  layout. Every picked line stays on screen the whole time. With "Animated
  words" on (the default), each word moves like the player's Spicy lyrics:
  it lifts, grows and glows as it is sung, and held words wave letter by
  letter. Off, words fill with a plain highlight. Finished lines stay half
  lit, so the highlight moves down the card (line-synced lyrics light a whole
  line at once). Up to 60 seconds.

Both go out through the system share sheet. On Android a **Save** button
next to it saves the file to a folder you pick instead.

## How it looks

- **Background**:
  - **Card**: the blurred-cover card described above.
  - **Photo**: the lyrics alone, with no card behind them, laid over a photo
    you choose (the system photo picker, so no photo permission is needed).
    Drag the lyrics on the preview to move them and pinch to resize them.
    They always stay inside the photo. The picture or video takes the photo's
    shape (up to 1080 × 1920 for pictures, 720 × 1280 for videos).
  - **Clear**: the lyrics alone on a transparent background, as a PNG to
    place on anything. Videos cannot be transparent, so a video uses the
    card instead.

  Without a card, a soft shadow under the text keeps it readable on any
  picture.
- **Align**: the lyrics, the header and the logo to the left, centre or
  right. With no card behind them the side margins are thin, so right-aligned
  lyrics can sit against the right edge of a photo.
- **Text** (Photo and Clear): the colour of the lyrics, title, artist and app
  name. White, grey, black, red, orange, yellow, green, teal, blue, purple,
  pink and brown, plus the album art's most vivid colour (the swatch with a
  note on it). The first swatch (the palette) opens a colour picker for any
  colour: drag in the square for how vivid and how bright, along the bar for
  the hue, or type a hex code like #FF8800. When the colour in use is none of
  the swatches, the palette swatch shows it. The cover and the logo keep their own colours. Light text gets
  a dark shadow and dark text a light glow, so either reads on a busy photo.
- **Behind** (Photo and Clear): a colour panel with rounded corners behind
  the lyrics, or none (the crossed swatch). The album art's colours mixed
  together (the swatch with a palette on it), its most vivid colour, or one
  of the basic colours, or any colour from the palette swatch (the same
  colour picker as Text). **Solid** then sets how see-through the panel is,
  from 0% (none) to 100% (solid). On Clear, the panel's corners stay
  transparent, so it works as a sticker.
- **Text size** (Photo and Clear): the lyrics from 60% to 160% of their usual
  size. Bigger lyrics wrap sooner and make the lyrics taller (pinching on a
  photo still makes the whole thing bigger or smaller). If every line no
  longer fits, the lyrics are still shrunk to fit, as always.
- **Translation**: each line's translation under it, on or off. It starts
  as the player shows translations and only appears when the picked lines
  have one.
- **Cover art and title**: the header at the top, on or off.
- **Lines** (video): **Stay** keeps every line in place and lights them in
  turn, as before. A sung line stays fully lit for 0.3 s after it ends, then
  eases down over 0.9 s, so the highlight never drops off suddenly.
  **Scroll** moves each line to the top as it starts, and
  sung lines leave, as in the player. It shows the current line and the
  whole lines after it that fit in four rows (a line is never cut off to
  fill them), so the next line almost always shows, and the card is only as
  tall as that.
  - **Show** (with Stay): **All lines**, or **Next lines**: only the current
    line and the next one or two (as many as fit in about three rows). As a
    line ends the lines move up, the sung one fades out and the next fades
    in, so the lyrics cover little of a photo.

## Where things are

The drawing knows nothing about the screen's controls, so they can be
restyled or replaced without touching it:

- `lib/share/sticker-placement.ts`: where the lyrics sit on a photo, as
  fractions of the picture (`moveSticker`, `resizeSticker` and
  `clampPlacement` for any control: drag, pinch, buttons, presets).
- `components/share/share-scene.ts`: the look (`ShareLook`: background,
  details, flow, next lines only, alignment, text colour, the colour
  behind (`backingColor`, `backingOpacity`, drawn by `drawBacking`), the colour
  presets, `albumColor` and `albumMix`, and `textScale`) and `shareFrame`, which gives the card or the card over a
  photo.
- `components/share/color-picker.tsx` and `lib/share/colors.ts`: the colour
  picker and its colour maths (tested in `scripts/check-share-colors.mjs`).
- `components/share/share-card.ts`: the card itself (`clear`, `details`,
  `flow`, `nextOnly`, `align` and `textColor` options) and `ShareFrame`, the one shape the preview and both
  exports draw.
- `components/share/use-sticker-gesture.ts`: drag and pinch for placing
  the lyrics, as one gesture to attach to any view of the picture.
- `components/share/share-preview.tsx`: a frame drawn on screen at any size
  (`fitPreview` keeps its shape), with an optional gesture.
- `lib/share/pick-photo.ts`: choosing the photo.
- `lib/share/share-job.ts`: the video being made in the background
  (`startShareJob`, `cancelShareJob`, `useShareJob`), with no UI.
- `components/share/share-job-pill.tsx`: the progress pill, mounted once in
  `app/_layout.tsx`. Any other design can read `useShareJob()` instead.
- `components/share/share-lyrics-screen.tsx`: the controls.
- `scripts/check-share-looks.cjs` draws each look with Skia's real CPU
  backend and checks the pixels.

## How the video is made

Every frame is drawn on its own at its exact song time
(`lib/share/share-timeline.ts` makes the motion a pure function of time) by
the same Skia code that draws the preview and the picture
(`components/share/share-card.ts`). Frames are read back as RGBA and passed
to `modules/kinesync-video-encoder`: on Android it converts them to YUV and
encodes H.264 with MediaCodec into an MP4 (MediaMuxer). On iOS it hands BGRA
frames to AVAssetWriter. Animated words use the player's own Spicy word
springs (`reference-word-motion.ts`) and glyph drawing
(`native-glyph-picture.tsx`), stepped by exactly 1/30 s per frame. Nothing is
recorded from the screen, so a slow phone takes longer but never drops or
stutters a frame.

A video is made in the background: the share screen can be left at once and
the rest of the app keeps working (drawing steps aside every 16 ms so taps,
scrolling and animations keep up). A small pill at the top of every screen
shows the progress with a Cancel button, then **Share** or **Save** (whichever
was tapped) when the video is ready. One video is made at a time.

It keeps going with KineSync in the background. On Android a foreground
service (`VideoJobService` in `modules/kinesync-video-encoder`) keeps the app
running and shows the progress as a notification with **Cancel**, then a
"Lyrics video ready" notification that opens KineSync to share or save it.
The first video asks for the notification permission on Android 13 and later.
Without it the video is still made and the pill still shows, only the
notifications are hidden. React Native pauses timers in the background, so
there the drawing steps aside with a native call (`nextStep`) instead. If
KineSync is swiped away from the recent apps, Android ends it and the video
with it. iOS has no such service: it gets the short extra time iOS allows,
and the video is cancelled if that runs out.
