// Step Sequencer: logic that does not touch the DOM, so tests can exercise it against
// Luna.MockEngine.
//
// How it plays: the pattern is written to each target track as a MIDI clip, and LUNA plays the
// clip, so timing, swing, tempo changes, loops and bounces are exact. The Add On owns one clip
// per target track and rewrites that clip's notes whenever the grid changes. Preview (hearing a
// lane while you program it) is live MIDI, sent straight to the track.

const STEPS_PER_BEAT = 4; // each step is a sixteenth note
const MAX_STEPS = 32;
const LANES = 8;
const MAX_REPEATS = 64;

/** General MIDI drum notes (channel 10 kit map) for the default lanes. */
const GM_DRUMS = [
  { name: 'Kick', pitch: 36 },
  { name: 'Snare', pitch: 38 },
  { name: 'Clap', pitch: 39 },
  { name: 'Closed Hat', pitch: 42 },
  { name: 'Open Hat', pitch: 46 },
  { name: 'Low Tom', pitch: 45 },
  { name: 'High Tom', pitch: 50 },
  { name: 'Crash', pitch: 49 },
];

/** Every General MIDI drum note, for the lane note picker. */
const GM_DRUM_NAMES = {
  35: 'Acoustic Kick', 36: 'Kick', 37: 'Side Stick', 38: 'Snare', 39: 'Clap', 40: 'Electric Snare',
  41: 'Low Floor Tom', 42: 'Closed Hat', 43: 'High Floor Tom', 44: 'Pedal Hat', 45: 'Low Tom',
  46: 'Open Hat', 47: 'Low-Mid Tom', 48: 'Hi-Mid Tom', 49: 'Crash', 50: 'High Tom', 51: 'Ride',
  52: 'China', 53: 'Ride Bell', 54: 'Tambourine', 55: 'Splash', 56: 'Cowbell', 57: 'Crash 2',
  58: 'Vibraslap', 59: 'Ride 2', 60: 'Hi Bongo', 61: 'Low Bongo', 62: 'Mute Hi Conga',
  63: 'Open Hi Conga', 64: 'Low Conga', 65: 'High Timbale', 66: 'Low Timbale', 67: 'High Agogo',
  68: 'Low Agogo', 69: 'Cabasa', 70: 'Maracas', 71: 'Short Whistle', 72: 'Long Whistle',
  73: 'Short Guiro', 74: 'Long Guiro', 75: 'Claves', 76: 'Hi Wood Block', 77: 'Low Wood Block',
  78: 'Mute Cuica', 79: 'Open Cuica', 80: 'Mute Triangle', 81: 'Open Triangle',
};

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const int = (v, fallback) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : fallback);

const AddOnLogic = {
  STEPS_PER_BEAT,
  MAX_STEPS,
  LANES,
  MAX_REPEATS,
  GM_DRUMS,
  GM_DRUM_NAMES,

  /** Ticks in one step (a sixteenth note). */
  stepTicks() {
    return Luna.TICKS_PER_BEAT / STEPS_PER_BEAT;
  },

  /** "C1 · Kick" for a lane's note picker. LUNA's octave numbering: 60 is C3. */
  noteLabel(pitch) {
    const name = `${NOTE_NAMES[pitch % 12]}${Math.floor(pitch / 12) - 2}`;
    return GM_DRUM_NAMES[pitch] ? `${name} · ${GM_DRUM_NAMES[pitch]}` : name;
  },

  /** A new pattern: 16 steps, the GM drum lanes, no target tracks yet. */
  defaultPattern(trackUid = null, startBar = 1) {
    return {
      version: 1,
      length: 16,
      swing: 50,
      mode: 'loop', // 'loop': one pattern, looped by LUNA's loop; 'repeat': written `repeats` times
      repeats: 4,
      startBar,
      lanes: GM_DRUMS.map((d) => ({
        name: d.name,
        pitch: d.pitch,
        trackUid,
        steps: Array.from({ length: MAX_STEPS }, () => 0), // 0 is off, else velocity 1-127
      })),
    };
  },

  /** Repair a pattern read back from storage, so a bad or old value never breaks the page. */
  normalize(p) {
    const base = AddOnLogic.defaultPattern();
    if (!p || typeof p !== 'object') return base;
    const lanes = Array.from({ length: LANES }, (_, i) => {
      const l = (Array.isArray(p.lanes) && p.lanes[i]) || {};
      const d = base.lanes[i];
      return {
        name: typeof l.name === 'string' && l.name ? l.name.slice(0, 40) : d.name,
        pitch: clamp(int(l.pitch, d.pitch), 0, 127),
        trackUid: typeof l.trackUid === 'string' && l.trackUid ? l.trackUid : null,
        steps: Array.from({ length: MAX_STEPS }, (_, s) => clamp(int(l.steps?.[s], 0), 0, 127)),
      };
    });
    return {
      version: 1,
      length: clamp(int(p.length, base.length), 1, MAX_STEPS),
      swing: clamp(int(p.swing, base.swing), 50, 75),
      mode: p.mode === 'repeat' ? 'repeat' : 'loop',
      repeats: clamp(int(p.repeats, base.repeats), 1, MAX_REPEATS),
      startBar: Math.max(1, int(p.startBar, 1)),
      lanes,
    };
  },

  /** How many times the pattern is written into the clip. */
  repeatsOf(p) {
    return p.mode === 'repeat' ? p.repeats : 1;
  },

  /** One pass of the pattern, ticks. */
  patternTicks(p) {
    return p.length * AddOnLogic.stepTicks();
  },

  /** Where the pattern starts and stops on the timeline, ticks. */
  range(session, p) {
    const start = session.musical.timeline.tickAtBar(p.startBar);
    return { start, stop: start + AddOnLogic.patternTicks(p) * AddOnLogic.repeatsOf(p) };
  },

  /**
   * How late an off-beat sixteenth plays, ticks. Swing is the percentage of an eighth note the
   * first sixteenth of each pair takes: 50 is straight, 66 a triplet feel, 75 the most.
   */
  swingOffset(p) {
    return Math.round(((p.swing * 2) / 100 - 1) * AddOnLogic.stepTicks());
  },

  /**
   * The notes each target track should hold, relative to the pattern's start, with swing and
   * repeats applied: a Map of track uid to [{ pitch, tick, lengthTicks, velocity }], in time order.
   * Lanes with no track are skipped. A track used by a lane with no steps on still appears,
   * with no notes, so its clip is cleared.
   */
  notesByTrack(p) {
    const step = AddOnLogic.stepTicks();
    const swing = AddOnLogic.swingOffset(p);
    const lengthTicks = Math.round(step / 2);
    const out = new Map();
    for (const lane of p.lanes) {
      if (!lane.trackUid) continue;
      if (!out.has(lane.trackUid)) out.set(lane.trackUid, []);
      const notes = out.get(lane.trackUid);
      for (let r = 0; r < AddOnLogic.repeatsOf(p); r++) {
        for (let s = 0; s < p.length; s++) {
          const velocity = lane.steps[s];
          if (!velocity) continue;
          const tick = r * AddOnLogic.patternTicks(p) + s * step + (s % 2 === 1 ? swing : 0);
          notes.push({ pitch: lane.pitch, tick, lengthTicks, velocity });
        }
      }
    }
    for (const notes of out.values()) notes.sort((a, b) => a.tick - b.tick || a.pitch - b.pitch);
    return out;
  },

  /** Tracks a lane can play: instrument and MIDI tracks, in LUNA's order. */
  targetTracks(session) {
    return session.visibleTracks.filter((t) => {
      const type = t.trackType.value;
      return type === undefined || type === 'instrument' || type === 'midi_matrix';
    });
  },

  /** The track's active playlist (lane), its clips loaded. */
  async lane(session, trackUid) {
    const track = session.tracks.byId(trackUid);
    if (!track) return undefined;
    if (!session.playlists.items.length) await session.playlists.load();
    const playlist = session.playlists.byId(track.playlistUid.value);
    if (!playlist) return undefined;
    await playlist.clips.load();
    return playlist;
  },

  /** Clips on the lane that are not ours and overlap [start, stop). */
  foreignClips(playlist, ownedUid, start, stop) {
    return playlist.clips.items.filter(
      (c) => c.id !== ownedUid && (c.start.value ?? 0) < stop && (c.stop.value ?? 0) > start,
    );
  },

  /**
   * Make LUNA's track clips match the pattern. `owned` maps track uid to the uid of the clip the
   * Add On wrote there; the result is the new map, to store for next time. Each track's change
   * is one undo step where LUNA allows it. Returns { owned, problems }: a problem is a track
   * left as it was, with the reason, such as the user's own clips in the way.
   */
  async write(session, pattern, owned = {}) {
    const p = AddOnLogic.normalize(pattern);
    const { start, stop } = AddOnLogic.range(session, p);
    const want = AddOnLogic.notesByTrack(p);
    const next = {};
    const problems = [];

    // Tracks no lane plays any more: remove the clip the Add On left there.
    for (const [trackUid, clipUid] of Object.entries(owned)) {
      if (want.has(trackUid)) continue;
      const playlist = await AddOnLogic.lane(session, trackUid);
      const clip = playlist?.clips.byId(clipUid);
      if (clip) await clip.delete();
    }

    for (const [trackUid, notes] of want) {
      const track = session.tracks.byId(trackUid);
      const playlist = await AddOnLogic.lane(session, trackUid);
      if (!track || !playlist) {
        problems.push({ trackUid, reason: 'track not found' });
        continue;
      }
      const name = track.name.value ?? trackUid;
      let clip = owned[trackUid] ? playlist.clips.byId(owned[trackUid]) : undefined;

      // A clip whose place no longer matches the pattern (moved start, new length or repeats,
      // or the user moved it) is replaced rather than edited.
      if (clip && (clip.start.value !== start || clip.stop.value !== stop)) {
        await clip.delete();
        clip = undefined;
      }

      if (!notes.length) {
        if (clip) await clip.delete();
        continue;
      }

      if (!clip) {
        const inTheWay = AddOnLogic.foreignClips(playlist, undefined, start, stop);
        if (inTheWay.length) {
          problems.push({ trackUid, reason: `${name} already has a clip where the pattern goes` });
          continue;
        }
        // LUNA makes the clip around the notes, whole bars wide; trim it to the pattern's span
        // so LUNA's loop and the clip agree.
        const made = await playlist.createNotes(
          notes.map((n) => ({ pitch: n.pitch, startTick: start + n.tick, stopTick: start + n.tick + n.lengthTicks, velocity: n.velocity })),
        );
        clip = made.clip;
        if (clip.start.value !== start || clip.stop.value !== stop) {
          try {
            await clip.trim(start, stop);
          } catch {
            // Left whole bars wide: still plays right, the clip is just longer than the pattern.
          }
        }
        try {
          await clip.name.set(`Pattern ${name}`.slice(0, 60));
        } catch {
          /* the name is cosmetic */
        }
        next[trackUid] = clip.id;
        continue;
      }

      // The clip is ours and in place: swap its notes for the pattern's, as one undo step.
      await clip.midi.ready();
      const have = clip.midi.notes.items;
      if (AddOnLogic.sameNotes(have, notes)) {
        next[trackUid] = clip.id;
        continue;
      }
      await session.transaction(`Step Sequencer: ${name}`, async () => {
        if (have.length) await clip.midi.deleteNotes(have);
        await clip.addNotes(notes);
      });
      next[trackUid] = clip.id;
    }
    return { owned: next, problems };
  },

  /** Whether a clip's notes already are the pattern's (clip-relative ticks). */
  sameNotes(have, want) {
    if (have.length !== want.length) return false;
    const key = (pitch, tick, velocity) => `${pitch}@${tick}:${velocity}`;
    const a = have.map((n) => key(n.pitch, n.startTick, n.velocity)).sort();
    const b = want.map((n) => key(n.pitch, n.tick, n.velocity)).sort();
    return a.every((k, i) => k === b[i]);
  },

  /** Set LUNA's loop to one pass of the pattern and turn looping on. */
  async loopPattern(session, pattern) {
    const p = AddOnLogic.normalize(pattern);
    const start = session.musical.timeline.tickAtBar(p.startBar);
    await session.transport.setLoop(start, start + AddOnLogic.patternTicks(p));
    await session.transport.looping.set(true);
  },

  /** The bar the playhead is in. */
  playheadBar(session) {
    return session.musical.timeline.barBeat(session.transport.tick).bar;
  },

  /**
   * Play one lane's note live on its track, to hear it while programming. Nothing is written
   * to the session. `midi` is a Luna.SendMidi.
   */
  async preview(midi, session, lane, velocity = 100, lengthMs = 180) {
    if (!lane.trackUid) return false;
    await midi.sendMidi(session.uid, lane.trackUid, 0x90, lane.pitch, clamp(velocity, 1, 127));
    setTimeout(() => {
      midi.sendMidi(session.uid, lane.trackUid, 0x80, lane.pitch, 0).catch(() => {});
    }, lengthMs);
    return true;
  },
};

globalThis.AddOnLogic = AddOnLogic;
