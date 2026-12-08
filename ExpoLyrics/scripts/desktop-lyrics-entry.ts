// The app's own lyric timing and line conversion, for the Desktop Bridge's
// lyrics view (bundled by scripts/build-desktop-lyrics-view.mjs).
import { toAmllWebLine, toSpicyWebLine } from '@/components/lyrics/web-lyrics-lines';
import { detectLyricsTimingMode } from '@/lib/lyrics-timing';

(globalThis as unknown as { KineSyncLyricsShared: unknown }).KineSyncLyricsShared = { detectLyricsTimingMode, toSpicyWebLine, toAmllWebLine };
