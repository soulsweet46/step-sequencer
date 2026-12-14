// Step Sequencer: DOM wiring. Connects to LUNA, follows the focused session, keeps the pattern
// in the session's storage, and writes it to the target tracks through logic.js a moment after
// each edit. Every listener is kept so it can be released when the session changes.

const STORE = 'com.example.step_sequencer';
const WRITE_DELAY_MS = 250;
const $ = (id) => document.getElementById(id);

let luna;
let midi;
let session;
let pattern = AddOnLogic.defaultPattern();
let owned = {};
let releases = [];
let trackReleases = [];
let lastVelocity = 100;
let cells = []; // cells[lane][step]
let columns = []; // columns[step]: every cell in that column, ruler included
let nowStep = -1;

const releaseAll = (list) => {
  for (const u of list) u();
  list.length = 0;
};

function setStatus(text, problem = false) {
  $('status').textContent = text;
  $('status').title = text;
  $('status').classList.toggle('problem', problem);
}

// ---------------------------------------------------------------- storage

function store() {
  return session.storage.context(STORE);
}

async function loadState() {
  await session.storage.load();
  const s = store();
  await s.load();
  const saved = s.value('pattern', 'state').value;
  owned = s.value('pattern', 'owned').value ?? {};
  if (saved) return AddOnLogic.normalize(saved);
  // First open in this session: every lane on the focused instrument track, at the playhead.
  const targets = AddOnLogic.targetTracks(session);
  const focused = session.focusedTrack.value;
  const track = targets.includes(focused) ? focused : targets[0];
  return AddOnLogic.defaultPattern(track?.id ?? null, AddOnLogic.playheadBar(session));
}

async function saveField(field, value) {
  const s = store();
  if (s.value('pattern', field).value === undefined) await s.add('pattern', field, value);
  else await s.set('pattern', field, value);
}

// ---------------------------------------------------------------- writing

let writeTimer;
let writing = false;
let writeAgain = false;

function scheduleWrite() {
  clearTimeout(writeTimer);
  writeTimer = setTimeout(flush, WRITE_DELAY_MS);
}

async function flush() {
  if (writing) {
    writeAgain = true;
    return;
  }
  writing = true;
  const s = session;
  try {
    do {
      writeAgain = false;
      setStatus('writing...');
      const snapshot = structuredClone(pattern);
      const result = await AddOnLogic.write(s, snapshot, owned);
      if (s !== session) return;
      owned = result.owned;
      await saveField('state', snapshot);
      await saveField('owned', owned);
      showResult(result, snapshot);
    } while (writeAgain);
  } catch (e) {
    setStatus(`Could not write the pattern: ${e.message ?? e}`, true);
  } finally {
    writing = false;
  }
}

function showResult({ problems }, p) {
  if (problems.length) return setStatus(problems.map((x) => x.reason).join('; '), true);
  const names = Object.keys(owned).map((uid) => session.tracks.byId(uid)?.name.value ?? uid);
  if (!names.length) {
    const anyTrack = p.lanes.some((l) => l.trackUid);
    return setStatus(anyTrack ? 'Pattern is empty' : 'Pick a track for a lane to start');
  }
  const { start, stop } = AddOnLogic.range(session, p);
  const tl = session.musical.timeline;
  setStatus(`Written to ${names.join(', ')} · ${tl.formatBarBeat(start)} – ${tl.formatBarBeat(stop)}`);
}

// ---------------------------------------------------------------- toolbar

function renderToolbar() {
  $('length').value = pattern.length;
  $('swing').value = pattern.swing;
  $('swingValue').textContent = `${pattern.swing}%`;
  $('modeLoop').classList.toggle('on', pattern.mode === 'loop');
  $('modeRepeat').classList.toggle('on', pattern.mode === 'repeat');
  $('repeats').value = pattern.repeats;
  $('repeats').disabled = pattern.mode !== 'repeat';
  $('startBar').value = pattern.startBar;
}

function edit(change, { rebuild = false } = {}) {
  change();
  pattern = AddOnLogic.normalize(pattern);
  renderToolbar();
  if (rebuild) buildGrid();
  scheduleWrite();
}

function wireToolbar() {
  const num = (id, key) =>
    ($(id).onchange = () => edit(() => (pattern[key] = Number($(id).value)), { rebuild: key === 'length' }));
  num('length', 'length');
  num('repeats', 'repeats');
  num('startBar', 'startBar');
  $('swing').oninput = () => ($('swingValue').textContent = `${$('swing').value}%`);
  $('swing').onchange = () => edit(() => (pattern.swing = Number($('swing').value)));
  $('modeLoop').onclick = () => edit(() => (pattern.mode = 'loop'));
  $('modeRepeat').onclick = () => edit(() => (pattern.mode = 'repeat'));
  $('toPlayhead').onclick = () => session && edit(() => (pattern.startBar = AddOnLogic.playheadBar(session)));
  $('setLoop').onclick = async () => {
    if (!session) return;
    try {
      await AddOnLogic.loopPattern(session, pattern);
    } catch (e) {
      setStatus(`Could not set the loop: ${e.message ?? e}`, true);
    }
  };
  // Clear asks once: the grid is not in LUNA's undo history.
  let armed;
  $('clear').onclick = () => {
    if (!armed) {
      $('clear').textContent = 'Sure?';
      armed = setTimeout(() => {
        armed = undefined;
        $('clear').textContent = 'Clear';
      }, 2500);
      return;
    }
    clearTimeout(armed);
    armed = undefined;
    $('clear').textContent = 'Clear';
    edit(() => pattern.lanes.forEach((l) => l.steps.fill(0)));
    paintAll();
  };
}

function setControlsEnabled(on) {
  for (const el of document.querySelectorAll('header input, header button')) el.disabled = !on;
  if (on) $('repeats').disabled = pattern.mode !== 'repeat';
}

// ---------------------------------------------------------------- grid

function paintCell(l, s) {
  const v = pattern.lanes[l].steps[s];
  const cell = cells[l][s];
  cell.classList.toggle('on', v > 0);
  cell.firstChild.style.transform = `scaleY(${v > 0 ? 0.2 + (0.8 * v) / 127 : 0})`;
  cell.title = v > 0 ? `Step ${s + 1} · velocity ${v}` : `Step ${s + 1}`;
}

function paintAll() {
  for (let l = 0; l < cells.length; l++) for (let s = 0; s < cells[l].length; s++) paintCell(l, s);
}

function stepCell(s, extra = '') {
  const cell = document.createElement('div');
  cell.className = `cell${s % 4 === 0 ? ' beat' : ''}${s > 0 && s % 4 === 0 ? ' gap' : ''}${extra}`;
  return cell;
}

function trackOptions(select, lane) {
  const targets = session ? AddOnLogic.targetTracks(session) : [];
  select.innerHTML = '';
  select.add(new Option('No track', ''));
  for (const t of targets) select.add(new Option(t.name.value ?? t.id, t.id));
  if (lane.trackUid && !targets.some((t) => t.id === lane.trackUid)) {
    const gone = new Option('Track missing', lane.trackUid);
    gone.className = 'missing';
    select.add(gone);
  }
  select.value = lane.trackUid ?? '';
  select.classList.toggle('missing', select.value !== '' && !targets.some((t) => t.id === select.value));
}

function wireStep(cell, l, s) {
  cell.onpointerdown = (e) => {
    if (e.button !== 0) return;
    cell.setPointerCapture(e.pointerId);
    const lane = pattern.lanes[l];
    const was = lane.steps[s];
    const base = was || lastVelocity;
    const startY = e.clientY;
    let moved = false;
    if (!was) {
      lane.steps[s] = base;
      paintCell(l, s);
      if (session) AddOnLogic.preview(midi, session, lane, base).catch(() => {});
    }
    cell.onpointermove = (m) => {
      const dy = startY - m.clientY;
      if (!moved && Math.abs(dy) < 3) return;
      moved = true;
      lane.steps[s] = Math.max(1, Math.min(127, Math.round(base + dy * 1.5)));
      paintCell(l, s);
    };
    cell.onpointerup = cell.onpointercancel = () => {
      cell.onpointermove = cell.onpointerup = cell.onpointercancel = null;
      if (!moved && was) lane.steps[s] = 0;
      else lastVelocity = lane.steps[s];
      paintCell(l, s);
      scheduleWrite();
    };
  };
}

function buildGrid() {
  const grid = $('grid');
  grid.innerHTML = '';
  cells = [];
  columns = Array.from({ length: pattern.length }, () => []);
  nowStep = -1;

  // Ruler: beat numbers over the first step of each beat.
  const ruler = document.createElement('div');
  ruler.className = 'row ruler';
  ruler.innerHTML = '<div class="lane-head"></div>';
  const rulerSteps = document.createElement('div');
  rulerSteps.className = 'steps';
  for (let s = 0; s < pattern.length; s++) {
    const c = stepCell(s);
    c.textContent = s % 4 === 0 ? String(s / 4 + 1) : '·';
    columns[s].push(c);
    rulerSteps.appendChild(c);
  }
  ruler.appendChild(rulerSteps);
  grid.appendChild(ruler);

  pattern.lanes.forEach((lane, l) => {
    const row = document.createElement('div');
    row.className = 'row';
    const head = document.createElement('div');
    head.className = 'lane-head';

    const play = document.createElement('button');
    play.className = 'play';
    play.textContent = '▶';
    play.title = "Play this lane's note on its track";
    play.onclick = () => {
      if (!session) return;
      if (!lane.trackUid) return setStatus('Pick a track for this lane first', true);
      AddOnLogic.preview(midi, session, lane, lastVelocity).catch((e) => setStatus(e.message, true));
    };

    const name = document.createElement('input');
    name.className = 'name';
    name.value = lane.name;
    name.maxLength = 40;
    name.onchange = () => {
      lane.name = name.value.trim() || AddOnLogic.GM_DRUMS[l].name;
      name.value = lane.name;
      scheduleWrite();
    };

    const note = document.createElement('select');
    note.className = 'note';
    for (let n = 0; n < 128; n++) note.add(new Option(AddOnLogic.noteLabel(n), String(n)));
    note.value = String(lane.pitch);
    note.onchange = () => {
      const before = AddOnLogic.GM_DRUM_NAMES[lane.pitch];
      lane.pitch = Number(note.value);
      // A lane still named after its old drum takes the new drum's name.
      if (lane.name === before && AddOnLogic.GM_DRUM_NAMES[lane.pitch]) {
        lane.name = AddOnLogic.GM_DRUM_NAMES[lane.pitch];
        name.value = lane.name;
      }
      if (session && lane.trackUid) AddOnLogic.preview(midi, session, lane, lastVelocity).catch(() => {});
      scheduleWrite();
    };

    const track = document.createElement('select');
    track.className = 'track';
    track.dataset.lane = String(l);
    trackOptions(track, lane);
    track.onchange = () => {
      lane.trackUid = track.value || null;
      trackOptions(track, lane);
      scheduleWrite();
    };

    head.append(play, name, note, track);
    row.appendChild(head);

    const steps = document.createElement('div');
    steps.className = 'steps';
    cells[l] = [];
    for (let s = 0; s < pattern.length; s++) {
      const cell = stepCell(s);
      cell.appendChild(document.createElement('div')).className = 'fill';
      wireStep(cell, l, s);
      cells[l][s] = cell;
      columns[s].push(cell);
      steps.appendChild(cell);
    }
    row.appendChild(steps);
    grid.appendChild(row);
  });
  paintAll();
}

function refreshTrackMenus() {
  for (const select of document.querySelectorAll('select.track')) trackOptions(select, pattern.lanes[Number(select.dataset.lane)]);
}

// ---------------------------------------------------------------- playhead

function markStep(step) {
  if (step === nowStep) return;
  if (nowStep >= 0) for (const c of columns[nowStep] ?? []) c.classList.remove('now');
  nowStep = step;
  if (step >= 0) for (const c of columns[step] ?? []) c.classList.add('now');
}

function followPlayhead() {
  const t = session.transport;
  if (t.playing.value !== true) return markStep(-1);
  const tick = t.location.value?.tick;
  if (tick === undefined) return;
  const { start, stop } = AddOnLogic.range(session, pattern);
  if (tick < start || tick >= stop) return markStep(-1);
  const within = (tick - start) % AddOnLogic.patternTicks(pattern);
  markStep(Math.floor(within / AddOnLogic.stepTicks()));
}

// ---------------------------------------------------------------- session

function watchTracks() {
  releaseAll(trackReleases);
  for (const t of session.tracks.items) trackReleases.push(t.name.onChange(refreshTrackMenus));
  refreshTrackMenus();
}

async function bindSession() {
  clearTimeout(writeTimer);
  releaseAll(releases);
  releaseAll(trackReleases);
  session = luna.sessions.current();
  if (!session) {
    setStatus('No session open');
    setControlsEnabled(false);
    $('grid').innerHTML = '';
    return;
  }
  const s = session;
  setStatus('loading...');
  await s.ready();
  await s.musical.ready();
  const loaded = await loadState();
  if (s !== session) return;
  pattern = loaded;
  setControlsEnabled(true);
  renderToolbar();
  buildGrid();
  watchTracks();
  releases.push(s.tracks.onChange(watchTracks));
  releases.push(s.transport.location.onChange(followPlayhead));
  releases.push(s.transport.playing.onChange(followPlayhead));
  releases.push(s.musical.timeline.onChange(() => showResult({ problems: [] }, pattern)));
  // Write once on open, so the tracks match the grid even if the clip was edited meanwhile.
  await flush();
}

async function connect() {
  wireToolbar();
  setControlsEnabled(false);
  for (;;) {
    try {
      // Inside LUNA the page URL carries ?port=; in a browser this falls back to LUNA on localhost.
      luna = await Luna.connect();
      break;
    } catch (e) {
      setStatus(e instanceof Luna.NotRunning ? 'waiting for LUNA...' : e.message);
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  midi = new Luna.SendMidi(luna);
  // LUNA's standard undo, redo, play and record keys for any key this page does not handle.
  Luna.bindShortcuts(luna);
  await luna.sessions.ready();
  luna.sessions.focused.onChange(bindSession);
  luna.sessions.items.onChange(bindSession);
  luna.status.onChange(() => {
    if (luna.status.value === 'disconnected') setStatus('reconnecting...');
  });
  await bindSession();
}

connect();
