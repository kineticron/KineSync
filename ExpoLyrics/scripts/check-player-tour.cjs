const assert = require('node:assert/strict');
const { mountPlayer } = require('./test-support/behavior/player.cjs');
const { nodes } = require('./test-support/behavior/component.cjs');

let time = 1000;
let liveCommands = 0;
const liveCommand = () => { liveCommands++; };
const player = mountPlayer({
  now: () => time,
  playback: { playbackMode: 'desktop', connectionStatus: 'connected', lyrics: [],
    currentTrack: { id: 'live', durationMs: 25000 }, isPlaying: true, setAutoHidePlaybackControls: liveCommand },
  commands: { playbackCommands: { getSnapshot: () => ({}) }, nativePlaybackBlocked: () => false, submitPlaybackCommand: liveCommand },
  bridge: { togglePlayPause: liveCommand, resyncPlayback: liveCommand, skipPrevious: liveCommand, skipNext: liveCommand },
  translate: liveCommand,
});
const { usePlayerTourStore: store, getTourPosition } = player.tour;
store.getState().requestStart();
assert.equal(store.getState().active, false, 'sample waits for the main player to receive focus');
assert.equal(store.getState().pending, true);
store.getState().start();
assert.equal(store.getState().pending, false);
store.getState().advance('translate');
assert.equal(store.getState().step, 'welcome', 'out-of-order actions cannot skip lessons');
store.getState().advance('welcome');
assert.equal(store.getState().step, 'artwork');

const action = (prop, condition = () => true) => (...args) =>
  player.find(node => typeof node.props[prop] === 'function' && condition(node)).props[prop](...args);
const actions = {
  handleShowFullscreenAlbum: action('onTrackPress'),
  handleShowLyrics: () => nodes(player.find(node => node.props.fullscreenActions).props.fullscreenActions)
    .find(node => node.props.accessibilityLabel === 'Show lyrics').props.onPress(),
  handleLyricLinePress: action('onLinePress'),
  handlePlaybackPlayPause: action('onPlayPause'),
  handleTranslate: action('onRequestTranslate'),
  handleToggleAutoHidePlaybackControls: action('onToggleAutoHidePlaybackControls'),
  handleResumeAutoFollow: action('onResumeAutoFollow'),
  handleSeek: action('onCreditsTimestampPress'),
  handlePlaybackPrevious: action('onPrevious'),
  handlePlaybackNext: action('onNext'),
  handlePlaybackResync: action('onPlayPauseResync'),
};
actions.handleShowFullscreenAlbum(); assert.equal(store.getState().step, 'lyrics');
actions.handleShowLyrics(); assert.equal(store.getState().step, 'seek');
actions.handleLyricLinePress({ lineStartTime: 5000 });
assert.equal(store.getState().step, 'playback');
assert.equal(store.getState().anchorPositionMs, 5000);
time += 1000;
actions.handlePlaybackPlayPause();
assert.equal(store.getState().step, 'translate');
assert.equal(store.getState().isPlaying, false);
assert.equal(getTourPosition(store.getState()), 6000);
time += 1000;
assert.equal(getTourPosition(store.getState()), 6000, 'pause holds sample position');
actions.handleTranslate();
assert.equal(store.getState().translated, true);
assert.equal(store.getState().step, 'autoScroll');
actions.handleToggleAutoHidePlaybackControls();
assert.equal(store.getState().autoHideControls, false, 'earlier lessons cannot hide the controls');
actions.handleResumeAutoFollow();
assert.equal(store.getState().step, 'autoHide');
store.getState().advance('autoHide');
assert.equal(store.getState().step, 'autoHide', 'try the setting before continuing');
actions.handleToggleAutoHidePlaybackControls();
assert.equal(store.getState().autoHideControls, true, 'tour toggles its own auto-hide preview');
store.getState().advance('autoHide');
assert.equal(store.getState().step, 'done');
assert.equal(store.getState().autoHideControls, false, 'controls return after the demo lesson');
actions.handleSeek(99999); assert.equal(store.getState().anchorPositionMs, 25000);
actions.handlePlaybackPrevious(); actions.handlePlaybackNext(); actions.handlePlaybackResync();
assert.equal(liveCommands, 0, 'tour actions never write live anchors or send transport/translation commands');
store.getState().finish();
actions.handlePlaybackPlayPause(); actions.handleTranslate();
assert.equal(liveCommands, 2, 'live controls work again after finishing');
store.getState().start();
assert.equal(store.getState().step, 'welcome');
assert.equal(store.getState().translated, false);
assert.equal(store.getState().autoHideControls, false, 'replay resets the demo setting');
store.getState().finish();
console.log('Player tour checks passed: actual player handlers, ordered lessons, sample seek/pause/translation, replay, and live playback isolation.');
