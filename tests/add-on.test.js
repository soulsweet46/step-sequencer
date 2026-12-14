// Runs against Luna.MockEngine: no LUNA needed. `npm test`.
import { describe, expect, it } from 'vitest';
import { Luna } from '@uaudio/luna-builder-sdk';

globalThis.Luna = Luna; // logic.js is a classic script that reads the Luna global
await import('../logic.js');
const logic = globalThis.AddOnLogic;
const STEP = Luna.TICKS_PER_BEAT / 4;

async function connected() {
  const engine = new Luna.MockEngine();
  engine.addSession('abc', { name: 'Demo', tracks: [] });
  engine.addTrack('abc', 'drums', { name: 'Drums', trackType: 'instrument' });
  engine.addTrack('abc', 'perc', { name: 'Perc', trackType: 'instrument' });
  engine.addTrack('abc', 'vox', { name: 'Vox', trackType: 'audio' });
  await engine.settled();
  const luna = await Luna.connect({ port_: engine.port() });
  const session = await luna.session();
  await session.musical.ready();
  return { engine, luna, session };
}

/** Kick on 1 and 3, snare on 2 and 4, all lanes on `trackUid`. */
function basicBeat(trackUid = 'drums') {
  const p = logic.defaultPattern(trackUid);
  p.lanes[0].steps[0] = 120;
  p.lanes[0].steps[8] = 100;
  p.lanes[1].steps[4] = 110;
  p.lanes[1].steps[12] = 90;
  return p;
}

async function clipNotes(session, clipUid, trackUid = 'drums') {
  const pl = await logic.lane(session, trackUid);
  await pl.clips.reload();
  const clip = pl.clips.byId(clipUid);
  await clip.midi.ready();
  return { clip, notes: clip.midi.notes.items.map((n) => ({ pitch: n.pitch, tick: n.startTick, velocity: n.velocity })) };
}

describe('pattern maths', () => {
  it('defaults to 16 steps of General MIDI drums', () => {
    const p = logic.defaultPattern();
    expect(p.length).toBe(16);
    expect(p.lanes).toHaveLength(8);
    expect(p.lanes.map((l) => l.pitch)).toEqual([36, 38, 39, 42, 46, 45, 50, 49]);
    expect(p.lanes[0].steps).toHaveLength(32);
  });

  it('repairs a bad stored pattern', () => {
    const p = logic.normalize({ length: 99, swing: 10, mode: 'x', repeats: -3, lanes: [{ pitch: 300, steps: [500, -1, 'a'] }] });
    expect(p).toMatchObject({ length: 32, swing: 50, mode: 'loop', repeats: 1 });
    expect(p.lanes[0].pitch).toBe(127);
    expect(p.lanes[0].steps.slice(0, 3)).toEqual([127, 0, 0]);
    expect(logic.normalize(null)).toEqual(logic.defaultPattern());
  });

  it('places steps as sixteenths with velocity, and skips lanes with no track', () => {
    const p = basicBeat();
    p.lanes[2].trackUid = null;
    p.lanes[2].steps[1] = 100;
    const notes = logic.notesByTrack(p).get('drums');
    expect(notes.map((n) => [n.pitch, n.tick / STEP, n.velocity])).toEqual([
      [36, 0, 120], [38, 4, 110], [36, 8, 100], [38, 12, 90],
    ]);
    expect([...logic.notesByTrack(p).keys()]).toEqual(['drums']);
  });

  it('swings the off-beat sixteenths only', () => {
    const p = logic.defaultPattern('drums');
    p.lanes[3].steps[0] = 100;
    p.lanes[3].steps[1] = 100;
    p.swing = 75;
    const ticks = logic.notesByTrack(p).get('drums').map((n) => n.tick);
    expect(ticks).toEqual([0, STEP * 1.5]);
    p.swing = 50;
    expect(logic.notesByTrack(p).get('drums').map((n) => n.tick)).toEqual([0, STEP]);
  });

  it('repeats the pattern in repeat mode, at its own length', () => {
    const p = logic.defaultPattern('drums');
    p.length = 12;
    p.lanes[0].steps[0] = 100;
    p.mode = 'repeat';
    p.repeats = 3;
    expect(logic.notesByTrack(p).get('drums').map((n) => n.tick / STEP)).toEqual([0, 12, 24]);
    p.mode = 'loop';
    expect(logic.notesByTrack(p).get('drums').map((n) => n.tick / STEP)).toEqual([0]);
  });

  it('labels notes the way LUNA numbers octaves', () => {
    expect(logic.noteLabel(36)).toBe('C1 · Kick');
    expect(logic.noteLabel(60)).toBe('C3 · Hi Bongo');
    expect(logic.noteLabel(90)).toBe('F#5');
  });
});

describe('writing to LUNA', () => {
  it('offers instrument tracks as targets, not audio tracks', async () => {
    const { session } = await connected();
    expect(logic.targetTracks(session).map((t) => t.id)).toEqual(['drums', 'perc']);
  });

  it('writes the pattern as one clip on the target track, at the start bar', async () => {
    const { engine, session } = await connected();
    const p = basicBeat();
    p.startBar = 3;
    const { owned, problems } = await logic.write(session, p);
    await engine.settled();
    expect(problems).toEqual([]);
    expect(Object.keys(owned)).toEqual(['drums']);
    const { clip, notes } = await clipNotes(session, owned.drums);
    const start = session.musical.timeline.tickAtBar(3);
    expect(clip.start.value).toBe(start);
    expect(clip.stop.value).toBe(start + 16 * STEP);
    expect(notes.map((n) => [n.pitch, n.tick / STEP, n.velocity])).toEqual([
      [36, 0, 120], [38, 4, 110], [36, 8, 100], [38, 12, 90],
    ]);
  });

  it('trims the clip to a pattern shorter than a bar', async () => {
    const { engine, session } = await connected();
    const p = basicBeat();
    p.length = 12;
    const { owned } = await logic.write(session, p);
    await engine.settled();
    const { clip, notes } = await clipNotes(session, owned.drums);
    expect(clip.stop.value - clip.start.value).toBe(12 * STEP);
    expect(notes.map((n) => n.tick / STEP)).toEqual([0, 4, 8]);
  });

  it('updates the same clip when steps change, as one undo step', async () => {
    const { engine, session } = await connected();
    const p = basicBeat();
    const first = await logic.write(session, p);
    await engine.settled();
    p.lanes[3].steps[2] = 70;
    p.lanes[0].steps[8] = 0;
    const before = engine.transactions.length;
    const second = await logic.write(session, p, first.owned);
    await engine.settled();
    expect(second.owned.drums).toBe(first.owned.drums);
    expect(engine.transactions.slice(before)).toEqual(['begin', 'commit']);
    const { notes } = await clipNotes(session, second.owned.drums);
    expect(notes.map((n) => [n.pitch, n.tick / STEP, n.velocity])).toEqual([
      [36, 0, 120], [42, 2, 70], [38, 4, 110], [38, 12, 90],
    ]);
  });

  it('changes nothing when the clip already matches', async () => {
    const { engine, session } = await connected();
    const p = basicBeat();
    const first = await logic.write(session, p);
    await engine.settled();
    const before = engine.requests.length;
    const again = await logic.write(session, p, first.owned);
    await engine.settled();
    expect(again.owned).toEqual(first.owned);
    const writes = engine.requests.slice(before).filter((r) => r.verb !== 'get' && r.verb !== 'subscribe' && r.verb !== 'unsubscribe');
    expect(writes.map((r) => `${r.verb} ${r.path}`)).toEqual([]);
  });

  it('replaces the clip when the length or repeats change', async () => {
    const { engine, session } = await connected();
    const p = basicBeat();
    const first = await logic.write(session, p);
    await engine.settled();
    p.mode = 'repeat';
    p.repeats = 2;
    const second = await logic.write(session, p, first.owned);
    await engine.settled();
    const pl = await logic.lane(session, 'drums');
    await pl.clips.reload();
    expect(pl.clips.items.map((c) => c.id)).toEqual([second.owned.drums]);
    const { clip, notes } = await clipNotes(session, second.owned.drums);
    expect(clip.stop.value - clip.start.value).toBe(32 * STEP);
    expect(notes).toHaveLength(8);
  });

  it('splits lanes across tracks and removes a clip no lane uses any more', async () => {
    const { engine, session } = await connected();
    const p = basicBeat();
    p.lanes[1].trackUid = 'perc';
    const first = await logic.write(session, p);
    await engine.settled();
    expect(Object.keys(first.owned).sort()).toEqual(['drums', 'perc']);
    expect((await clipNotes(session, first.owned.perc, 'perc')).notes.map((n) => n.pitch)).toEqual([38, 38]);

    p.lanes[1].trackUid = 'drums';
    const second = await logic.write(session, p, first.owned);
    await engine.settled();
    expect(Object.keys(second.owned)).toEqual(['drums']);
    const perc = await logic.lane(session, 'perc');
    await perc.clips.reload();
    expect(perc.clips.items).toHaveLength(0);
  });

  it('removes the clip when every step on its track is cleared', async () => {
    const { engine, session } = await connected();
    const p = basicBeat();
    const first = await logic.write(session, p);
    await engine.settled();
    for (const lane of p.lanes) lane.steps.fill(0);
    const second = await logic.write(session, p, first.owned);
    await engine.settled();
    expect(second.owned).toEqual({});
    const pl = await logic.lane(session, 'drums');
    await pl.clips.reload();
    expect(pl.clips.items).toHaveLength(0);
  });

  it("never writes into the user's own clip", async () => {
    const { engine, session } = await connected();
    engine.addMidiClip('abc', 'drums', { startTick: 0, stopTick: Luna.WHOLE_NOTE });
    await engine.settled();
    const { owned, problems } = await logic.write(session, basicBeat());
    await engine.settled();
    expect(owned).toEqual({});
    expect(problems).toEqual([{ trackUid: 'drums', reason: 'Drums already has a clip where the pattern goes' }]);
    const pl = await logic.lane(session, 'drums');
    await pl.clips.reload();
    expect(pl.clips.items).toHaveLength(1);
  });

  it("sets LUNA's loop to one pass of the pattern", async () => {
    const { engine, session } = await connected();
    const p = basicBeat();
    p.length = 12;
    p.startBar = 2;
    await logic.loopPattern(session, p);
    await engine.settled();
    const start = session.musical.timeline.tickAtBar(2);
    expect(session.transport.loopStart.value).toBe(start);
    expect(session.transport.loopStop.value).toBe(start + 12 * STEP);
    expect(session.transport.looping.value).toBe(true);
  });

  it('previews a lane live on its track without writing to the session', async () => {
    const { engine, luna, session } = await connected();
    const midi = new Luna.SendMidi(luna);
    const lane = logic.defaultPattern('drums').lanes[1];
    expect(await logic.preview(midi, session, lane, 100, 5)).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    await engine.settled();
    const sent = engine.requests.filter((r) => r.path.endsWith('/send_midi')).map((r) => [r.data.track_uid, r.data.byte_0, r.data.byte_1, r.data.byte_2]);
    expect(sent).toEqual([['drums', 0x90, 38, 100], ['drums', 0x80, 38, 0]]);
    expect(await logic.preview(midi, session, { ...lane, trackUid: null })).toBe(false);
  });
});
