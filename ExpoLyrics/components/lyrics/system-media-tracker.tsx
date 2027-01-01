import { useEffect } from 'react';
import { AppState, Platform, Pressable, Text, View } from 'react-native';
import { requireOptionalNativeModule } from 'expo-modules-core';
import { create } from 'zustand';
import { startPlaybackClock, usePlaybackStore } from '@/store/playback-store';
import { usePlayerTourStore } from '@/store/player-tour-store';
import { refreshLyricsForCurrentTrack } from '@/lib/lyrics-sync';
import { cancelPlaybackCommands, refreshPlaybackCommands, registerPlaybackCommandTransport } from '@/lib/optimistic-playback';
import type { PlaybackCommandState } from '@/lib/playback-command-queue';
import { selectPlayer, systemPacket, type Player, type Snapshot } from '@/lib/system-media';

const media = requireOptionalNativeModule?.<{
  snapshot(): Promise<Snapshot>;
  command(session: string, revision: string, action: string, position: number): Promise<boolean>;
  requestAccess(): Promise<void>;
  stop(): Promise<void>;
  addListener(name: 'onChange', listener: () => void): { remove(): void };
}>('KineSyncSystemMedia');

type Status = {
  status: Snapshot['status']; players: Pick<Player, 'session' | 'name'>[];
  selected?: string; pinned?: string; error?: string;
};
const useStatus = create<Status>(() => ({ status: media ? 'connecting' : 'unavailable', players: [] }));

export function SystemMediaTracker() {
  const generation = usePlaybackStore(s => s.modeGeneration);
  const pinned = useStatus(s => s.pinned);
  useEffect(() => {
    if (!media) return;
    let disposed = false, busy = false, again = false, revision = 0, epoch = 0;
    let active = AppState.currentState === 'active';
    let selected = useStatus.getState().selected;
    let current: Player | undefined;
    let state: PlaybackCommandState = { ready: false };
    function owns() {
      const store = usePlaybackStore.getState();
      const tour = usePlayerTourStore.getState();
      return !disposed && active && store.playbackMode === 'system-media' && generation === store.modeGeneration &&
        !tour.active && !tour.pending && pinned === useStatus.getState().pinned;
    }
    function publish(snapshot: Snapshot) {
      const players = snapshot.status === 'ready' ? snapshot.players : [];
      current = selectPlayer(players, selected, pinned);
      if (current) selected = current.session;
      const choices = players.map(({ session, name }) => ({ session, name }));
      const last = useStatus.getState();
      if (last.status !== snapshot.status || selected !== last.selected || JSON.stringify(choices) !== JSON.stringify(last.players)) {
        useStatus.setState({ status: snapshot.status, players: choices, selected });
      }
      if (!current || (!current.title && !current.artist && !current.id)) {
        if (state.observation || usePlaybackStore.getState().currentTrack) cancelPlaybackCommands('system-media');
        state = { ready: false, observation: null };
        if (usePlaybackStore.getState().currentTrack) usePlaybackStore.setState({
          currentTrack: null, recordingMatch: null, playbackRate: 1, isPlaying: false, playbackPosition: 0, anchorPositionMs: 0,
          lyrics: [], lyricsMetadata: {}, lyricsSource: '', lyricsStatusMessage: '',
          playerKey: '', playerName: '', playbackCapabilities: null, timingQuality: null, playbackSourceKind: null,
        });
        refreshPlaybackCommands();
        return;
      }
      const packet = systemPacket(current);
      if (!state.observation) startPlaybackClock();
      const result = usePlaybackStore.getState().ingestPacket(packet, 'system-media');
      if (!result.accepted) return;
      const caps = packet.capabilities!;
      state = {
        ready: true, fresh: true, targetId: current.session,
        blocked: { resume: !caps.canPlay, pause: !caps.canPause, next: !caps.canNext,
          previous: !caps.canPrevious, seek: !caps.canSeek },
        observation: { revision: ++revision, trackId: packet.trackId, sessionId: current.session,
          playing: current.playing, positionMs: packet.positionMs, durationMs: packet.durationMs, observedAt: performance.now() },
      };
      refreshPlaybackCommands();
      if (result.trackChanged) void refreshLyricsForCurrentTrack('auto');
    }
    async function sample() {
      if (!owns()) return;
      if (busy) { again = true; return; }
      busy = true;
      const start = epoch;
      try {
        const snapshot = await media!.snapshot();
        if (owns() && start === epoch) publish(snapshot);
      } catch {
        if (owns() && start === epoch) publish({ status: 'unavailable', players: [] });
      } finally {
        busy = false;
        if (again) { again = false; void sample(); }
      }
    }
    const unregister = registerPlaybackCommandTransport('system-media', {
      read: () => owns() ? state : { ready: false },
      requestObservation: sample,
      send: async (command, observation) => {
        if (!owns() || !current || observation.sessionId !== current.session ||
            observation.trackId !== state.observation?.trackId) return 'rejected';
        if (command.type === 'resync') { void sample(); return 'sent'; }
        const action = command.type === 'play' ? command.playing ? 'play' : 'pause' : command.type;
        const sent = await media.command(current.session, current.revision, action, command.type === 'seek' ? command.positionMs : 0);
        void sample();
        return sent ? 'sent' : 'rejected';
      },
    });
    const changes = media.addListener('onChange', sample);
    const lifecycle = AppState.addEventListener('change', value => {
      active = value === 'active';
      if (!active) cancelPlaybackCommands('system-media');
      epoch++;
      state = { ready: false };
      refreshPlaybackCommands();
      if (active) void sample();
      else void media.stop().catch(() => {});
    });
    const timer = setInterval(sample, 750);
    void sample();
    return () => {
      disposed = true;
      clearInterval(timer);
      unregister();
      changes.remove();
      lifecycle.remove();
      void media.stop().catch(() => {});
    };
  }, [generation, pinned]);
  useEffect(() => () => useStatus.setState({ players: [], selected: undefined, pinned: undefined }), []);
  return null;
}

export const localSetup = Platform.OS === 'ios'
  ? "Works with the Apple Music app only, including songs synced from your computer. Allow Media & Apple Music access, then play a song in Music. Other music apps aren't supported."
  : "Use songs playing on this device. Allow notification access so KineSync can find active music players. Track info, artwork, timing and controls depend on the player. Android grants broad notification access. KineSync uses it only for media sessions and does not retain other notifications.";

export function SystemMediaSetup() {
  const { players, selected, status, pinned, error } = useStatus();
  const caps = usePlaybackStore(s => s.playbackCapabilities);
  const quality = usePlaybackStore(s => s.timingQuality);
  const action = { color: '#8FF0C4', paddingVertical: 10, fontSize: 16 };
  return <View style={{ gap: 8 }}>
    <Text style={{ color: '#F8F8FE', lineHeight: 20 }}>{localSetup}</Text>
    <Text style={{ color: '#D0D0DC' }}>{status === 'unavailable' ? 'Requires an updated native app.' :
      status === 'connecting' ? 'Waiting for media access…' : status === 'denied' ? 'Access required' :
      players.find(p => p.session === selected)?.name ?? 'Waiting for playback'}</Text>
    {(status === 'denied' || status === 'connecting') && <Pressable accessibilityRole="button" onPress={() => {
      useStatus.setState({ error: undefined });
      void media?.requestAccess().catch(() => useStatus.setState({ error: 'Open system settings to allow access.' }));
    }}><Text style={action}>{Platform.OS === 'ios' ? 'Allow Media & Apple Music access' : 'Open notification access settings'}</Text></Pressable>}
    {error && <Text style={{ color: '#FFBDBD' }}>{error}</Text>}
    {(players.length > 1 || pinned || (players.length && !players.some(p => p.session === selected))) ? <>
      <Pressable onPress={() => useStatus.setState({ pinned: undefined })}><Text style={action}>Follow the playing player</Text></Pressable>
      {players.map(p => <Pressable key={p.session} onPress={() => useStatus.setState({ pinned: p.session })}>
        <Text style={action}>{p.session === selected ? '✓ ' : ''}{p.name}</Text>
      </Pressable>)}
    </> : null}
    {caps && <Text style={{ color: '#D0D0DC' }}>Timing {quality}. Disabled controls are unavailable from this player. Seeking also requires a known duration.</Text>}
  </View>;
}
