"use strict";

const { EventEmitter } = require("node:events");
const { dispatchClientPacket } = require("./bridgeProtocol");

// What the desktop lyrics view may ask for: the same packets the phone sends
// for playback control, picking a lyrics source and translating.
const VIEW_COMMANDS = new Set([
  "lyrics:refresh",
  "lyrics:refetch",
  "playback:playPause",
  "playback:next",
  "playback:previous",
  "playback:seek",
]);

/**
 * The bridge window's own lyrics view, as one more bridge transport next to
 * the WebSocket server and the relay. It receives every playback and lyrics
 * packet the phone gets, and its commands go through the same handlers.
 */
function createLyricsViewTransport({ send }) {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    broadcastPlayback(packet) {
      send("lyrics-view:playback", packet);
    },
    broadcastLyrics(packet) {
      send("lyrics-view:lyrics", packet);
    },
    /** A command from the view. Returns false for anything it may not send. */
    receive(packet) {
      if (!packet || typeof packet !== "object" || !VIEW_COMMANDS.has(packet.type)) return false;
      return dispatchClientPacket(emitter, packet, () => {});
    },
  });
}

module.exports = { createLyricsViewTransport, VIEW_COMMANDS };
