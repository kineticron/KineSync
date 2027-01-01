const assert = require('node:assert/strict');
const { mountPlayer } = require('./test-support/behavior/player.cjs');

for (const playbackMode of ['desktop', 'mobile', 'system-media']) {
  const calls = [];
  let previousPending = false;
  let restricted = false;
  const playback = {
    playbackMode, playbackPosition: 0, connectionStatus: 'disconnected',
    lyrics: [], currentTrack: { id: 'fixture', durationMs: 180000 },
  };
  const seek = ms => { calls.push(['seek', ms]); return true; };
  const player = mountPlayer({
    os: playbackMode === 'system-media' ? 'android' : 'web', playback,
    commands: {
      playbackCommands: { getSnapshot: () => ({ previousPending }) },
      playbackControlPosition: position => position,
      nativePlaybackBlocked: () => restricted,
      submitPlaybackCommand: command => command.type === 'previous' ? calls.push(['system-media']) : seek(command.positionMs),
    },
    bridge: { skipPrevious: () => calls.push(['desktop']) },
    browser: { skipPrevious: () => calls.push(['mobile']), seekTo: seek },
  });
  const previous = () => player.find(node => node.props.onPrevious).props.onPrevious();
  for (const position of [0, 2999, 3000, 3001, 120000]) {
    playback.playbackPosition = position;
    for (const pending of [false, true]) {
      previousPending = pending;
      calls.length = 0;
      previous();
      assert.deepEqual(calls, playbackMode !== 'system-media' && position > 3000 && !pending ? [['seek', 0]] : [[playbackMode]],
        'Previous restarts after three seconds unless a skip is pending');
    }
  }
  restricted = true;
  calls.length = 0;
  previous();
  assert.deepEqual(calls, [], 'Restricted Previous cannot restart or skip playback');
}
console.log('Playback previous checks passed through the rendered player controls.');
