const { withDangerousMod } = require('@expo/config-plugins');
const fs = require('node:fs');
const path = require('node:path');

const eventFile = 'android/src/main/java/com/swmansion/gesturehandler/react/events/RNGestureHandlerButtonEvent.kt';

// Loom's direct Android dispatch bypasses EventEmitter::normalizeEventType.
// RNGH sends onButtonPress, but the generated direct event is topButtonPress.
// Keep the native gesture recognizer, event payloads and JS prop names intact.
function normalizeButtonEvents(source) {
  const names = ['Press', 'PressIn', 'PressOut', 'LongPress', 'HoverIn', 'HoverOut', 'InteractionFinished'];
  for (const name of names) {
    const constant = new RegExp('(private const val ON_[A-Z_]+_EVENT_NAME = ")(?:on|top)Button' + name + '"', 'g');
    if (source.match(constant)?.length !== 1) {
      throw new Error('Review Loom Android button event mapping for Button' + name);
    }
    source = source.replace(constant, '$1topButton' + name + '"');
  }
  return source;
}

module.exports = function withAndroidLoomButtonEvents(config) {
  return withDangerousMod(config, ['android', async mod => {
    const manifest = require.resolve('react-native-gesture-handler/package.json', {
      paths: [mod.modRequest.projectRoot],
    });
    const file = path.join(path.dirname(manifest), eventFile);
    const original = fs.readFileSync(file, 'utf8');
    const updated = normalizeButtonEvents(original);
    if (updated !== original) fs.writeFileSync(file, updated);
    return mod;
  }]);
};

module.exports.normalizeButtonEvents = normalizeButtonEvents;
module.exports.eventFile = eventFile;
