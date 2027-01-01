export type PlaybackMode = 'desktop' | 'mobile' | 'system-media';

export function isPlaybackMode(value: unknown): value is PlaybackMode {
  return value === 'desktop' || value === 'mobile' || value === 'system-media';
}

export function shouldAcceptPlaybackPacket(
  activeMode: PlaybackMode,
  packetSource: PlaybackMode,
) {
  return activeMode === packetSource;
}

export function getPlaybackModeLabel(mode: PlaybackMode): string {
  switch (mode) {
    case 'desktop':
      return 'Desktop Bridge';
    case 'mobile':
      return 'Spotify Mobile';
    case 'system-media':
      return 'Mobile-Only';
  }
}

export function getPlaybackModeHint(mode: PlaybackMode, os: string): string {
  switch (mode) {
    case 'desktop':
      return 'Follow playback from your paired computer.';
    case 'mobile':
      return 'Follow your Spotify Connect session. Sign in to Spotify.';
    case 'system-media':
      return os === 'ios'
        ? 'Apple Music app only, on this device.'
        : 'Music players on this device. Requires notification access.';
  }
}
