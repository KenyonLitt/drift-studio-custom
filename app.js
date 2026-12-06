// Drift Studio - UI controller.
import * as P from './src/protocol.js';
import * as C from './src/convert.js';
import * as S from './src/sources.js';
import * as V from './src/preview.js';
import * as DB from './src/store.js';
import { DriftTable, TIMING } from './src/ble.js';

const $ = sel => document.querySelector(sel);
const $$ = sel => Array.from(document.querySelectorAll(sel));
const fmt = n => n.toLocaleString();
const sleep = ms => new Promise(r => setTimeout(r, ms));

const table = new DriftTable();
let settings = DB.loadSettings();
let records = [];
let selection = new Set();
let selectMode = false;
let progressMax = new Map();

// Current studio draft
let draft = { rows: null, points: null, stats: null, source: 'generator', sourceName: '', busy: false };
let previewMode = settings.previewMode || 'sand';
let uploadAbort = null;
let renderToken = 0;

// ---------------------------------------------------------------- chrome

function toast(msg, bad = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('bad', bad);
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), 2800);
}

function showView(name) {
  $$('.view').forEach(v => v.classList.toggle('active', v.id === `v-${name}`));
  $$('nav button').forEach(b => b.classList.toggle('on', b.dataset.view === name));
  window.scrollTo(0, 0);
  if (name === 'patterns') renderGrid();
  if (name === 'lists') renderLists();
}
$$('nav button').forEach(b => b.addEventListener('click', () => showView(b.dataset.view)));

function openSheet(title, build) {
  $('#sheetTitle').textContent = title;
  const body = $('#sheetBody');
  body.innerHTML = '';
  build(body);
  $('#sheet').classList.add('open');
}
const closeSheet = () => $('#sheet').classList.remove('open');
$$('#sheet [data-close]').forEach(el => el.addEventListener('click', closeSheet));

function setSwitch(el, on) { el.classList.toggle('on', !!on); }
function bindSwitch(el, initial, onChange) {
  setSwitch(el, initial);
  el.addEventListener('click', () => {
    const next = !el.classList.contains('on');
    setSwitch(el, next);
    onChange(next);
  });
}

function persist(patch) {
  settings = { ...settings, ...patch };
  DB.saveSettings(settings);
}

// ---------------------------------------------------------------- connection

function setLink(phase, text) {
  const btn = $('#linkBtn');
  btn.classList.toggle('on', phase === 'ready');
  btn.classList.toggle('busy', phase === 'connecting' || phase === 'subscribed');
  $('#linkTxt').textContent = text;
}

function setControlsEnabled(on) {
  ['#btnPlay', '#btnNext', '#btnPrevSlot', '#spd', '#bri', '#btnColorRgb', '#btnRawSend']
    .forEach(s => { const el = $(s); if (el) el.disabled = !on; });
  $$('#swatches .swatch').forEach(el => el.disabled = !on);
  refreshUploadButtons();
}

async function connect() {
  if (!DriftTable.available) {
    toast('This browser has no Web Bluetooth', true);
    openSheet('Bluetooth unavailable', body => {
      body.innerHTML = `<div class="note">
        This page talks to the table directly over Bluetooth, which needs a browser that
        supports Web Bluetooth.
        <div class="warn" style="margin-top:12px">
          <b>Android:</b> open this page in Chrome.<br>
          <b>iPhone:</b> Safari does not support it; a Web Bluetooth browser such as Bluefy works.<br>
          <b>In an app frame:</b> open this page in its own browser tab.
        </div>
        Everything else in here (generating patterns, previews, your library) works without
        Bluetooth &mdash; only sending to the table needs it.</div>`;
    });
    return;
  }
  try {
    setLink('connecting', 'Pairing…');
    const info = await table.connect({ namePrefix: settings.namePrefix || '' });
    setLink('ready', info.name);
    setControlsEnabled(true);
    toast(info.initComplete ? `Connected to ${info.name}` : `${info.name} connected (no init frame)`);
    await table.setSpeedPercent(settings.lastSpeed ?? 100);
    $('#spd').value = settings.lastSpeed ?? 100;
    $('#spdVal').textContent = `${settings.lastSpeed ?? 100}%`;
    await table.refreshPatterns();
    await table.refreshState();
    renderGrid();
  } catch (e) {
    setLink('idle', 'Connect');
    const msg = e?.message || 'Could not connect';
    if (/cancell?ed|User cancelled|chooser/i.test(msg)) return;
    // Discovery failures carry a device report; a toast would cut it off.
    if (msg.length > 70 || msg.includes('\n')) showConnectReport(msg);
    else toast(msg, true);
  }
}

// Long connection errors get a readable panel with a copy button, so the device
// report can be sent on without retyping it.
function showConnectReport(msg) {
  openSheet('Connection problem', body => {
    const pre = document.createElement('div');
    pre.className = 'log';
    pre.style.maxHeight = '300px';
    pre.textContent = msg;
    body.appendChild(pre);

    const gap = document.createElement('div');
    gap.className = 'gap';
    body.appendChild(gap);

    const copy = document.createElement('button');
    copy.className = 'btn full';
    copy.textContent = 'Copy report';
    copy.style.marginBottom = '8px';
    copy.addEventListener('click', async () => {
      const full = msg + '\n\n--- log ---\n' +
        table.log.slice(-60).map(e => `${e.kind} ${e.message}`).join('\n');
      try { await navigator.clipboard.writeText(full); toast('Report copied'); }
      catch { toast('Could not copy', true); }
    });
    body.appendChild(copy);

    const again = document.createElement('button');
    again.className = 'btn primary full';
    again.textContent = 'Try again';
    again.addEventListener('click', () => { closeSheet(); connect(); });
    body.appendChild(again);
  });
}

$('#linkBtn').addEventListener('click', () => table.connected ? showView('settings') : connect());
$('#btnReconnect').addEventListener('click', connect);
$('#btnDisconnect').addEventListener('click', () => table.disconnect());

table.addEventListener('status', e => {
  const { phase, name } = e.detail;
  if (phase === 'disconnected') {
    setLink('idle', 'Connect');
    setControlsEnabled(false);
    $('#npTitle').textContent = 'Not connected';
    $('#npSub').textContent = 'Tap Connect to pair with your table';
    $('#npState').textContent = '—';
    toast('Table disconnected', true);
  } else if (phase === 'connecting') setLink('connecting', 'Pairing…');
  else if (phase === 'ready') setLink('ready', name);
});

table.addEventListener('trace', () => {
  $('#diagCounts').textContent = `${table.rxCounter} / ${table.txCounter}`;
  if (table.writeChar && table.notifyChar) {
    $('#diagChan').textContent =
      `${table.writeChar.uuid.slice(4, 8)} → / ← ${table.notifyChar.uuid.slice(4, 8)}`;
  }
  if (table.inventory?.length) $('#diagInv').textContent = table.inventory.join('\n');
  if ($('#v-settings').classList.contains('active')) renderLog();
});

function renderLog() {
  const box = $('#logBox');
  const lines = table.log.slice(-120).map(e => {
    const t = new Date(e.t).toLocaleTimeString([], { hour12: false });
    return `${t} ${e.kind.padEnd(9)} ${e.message}`;
  });
  box.textContent = lines.join('\n') || 'Nothing yet.';
  box.scrollTop = box.scrollHeight;
}
$('#btnCopyLog').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(table.log.map(e => `${e.kind} ${e.message}`).join('\n'));
    toast('Log copied');
  } catch { toast('Could not copy', true); }
});

// ---------------------------------------------------------------- now playing

table.addEventListener('state', e => {
  const s = e.detail;
  const rec = records.find(r => r.slot === s.currentId);
  // The table keeps no pattern names, so the slot number is the only reliable
  // identity. Anything in the state frame's name field is a table-side label.
  $('#npTitle').textContent = rec?.name || `Slot ${s.currentId}`;
  const bits = [`Slot ${s.currentId}`];
  if (s.isPlaylist) bits.push(s.name ? `playlist “${s.name}”` : 'playlist');
  else if (s.name) bits.push(s.name);
  if (rec?.sourceName && rec.sourceName !== rec.name) bits.push(rec.sourceName);
  $('#npSub').textContent = bits.join(' · ');
  $('#npState').textContent = s.runState;

  $('#playIcon').innerHTML = s.playState === 1
    ? '<path d="M6 5h4v14H6zm8 0h4v14h-4z"/>'
    : '<path d="M8 5v14l11-7z"/>';

  const prev = progressMax.get(s.currentId) || 0;
  const max = Math.max(prev, s.progress);
  progressMax.set(s.currentId, max);
  const pct = max > 0 ? Math.min(1, s.progress / max) : 0;
  $('#npProg').style.width = `${pct * 100}%`;
  $('#npProgTxt').textContent = s.progress ? `${s.progress}` : '';

  drawNowPlaying(s.currentId, pct);
  if ($('#v-patterns').classList.contains('active')) highlightPlaying(s.currentId);
});

async function drawNowPlaying(slot, pct) {
  const canvas = $('#npCanvas');
  const rec = records.find(r => r.slot === slot);
  if (!rec?.geometry) {
    canvas.classList.add('hidden');
    $('#npEmpty').classList.remove('hidden');
    return;
  }
  canvas.classList.remove('hidden');
  $('#npEmpty').classList.add('hidden');
  const pts = DB.unpackGeometry(rec.geometry);
  V.renderPath(canvas, pts, { lineWidth: 1.1, stroke: 'rgba(40,34,26,.9)', background: '#d9cdb5', progress: 1 });
  if (pct > 0.001 && pct < 0.999) {
    V.renderPath(canvas, pts, { lineWidth: 1.6, stroke: '#2a2318', background: '#d9cdb5', progress: pct, tray: false });
  }
}

$('#btnPlay').addEventListener('click', async () => {
  try { await table.togglePlayPause(); await sleep(350); await table.refreshState(); }
  catch (e) { toast(e.message, true); }
});
$('#btnNext').addEventListener('click', async () => {
  try { await table.next(); await sleep(500); await table.refreshState(); }
  catch (e) { toast(e.message, true); }
});
$('#btnPrevSlot').addEventListener('click', async () => {
  const ids = table.patternIds;
  if (!ids.length) return;
  const cur = table.state?.currentId;
  const i = ids.indexOf(cur);
  const target = i > 0 ? ids[i - 1] : ids[ids.length - 1];
  await playSlot(target);
});

// ---------------------------------------------------------------- sliders

function bindSlider(id, valId, format, onCommit) {
  const el = $(id), out = $(valId);
  const show = () => { out.textContent = format(Number(el.value)); };
  el.addEventListener('input', show);
  let timer = null;
  el.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => onCommit(Number(el.value)), 180);
  });
  show();
}

bindSlider('#spd', '#spdVal', v => `${v}%`, async v => {
  persist({ lastSpeed: v });
  if (table.connected) { try { await table.setSpeedPercent(v); } catch (e) { toast(e.message, true); } }
});
bindSlider('#bri', '#briVal', v => `${v}%`, async v => {
  persist({ lastBrightness: v });
  if (table.connected) { try { await table.setBrightness(v); } catch (e) { toast(e.message, true); } }
});

// ---------------------------------------------------------------- colour

const COLOR_TOKENS = [
  ['red', '#d8503c'], ['gree', '#5fb356'], ['blue', '#4a7fd4'],
  ['yell', '#e0c04a'], ['cyan', '#4fb8c4'], ['mage', '#c45bb0'],
  ['whit', '#f0e8da'], ['oran', '#e0893c'],
];
const swWrap = $('#swatches');
for (const [token, css] of COLOR_TOKENS) {
  const b = document.createElement('button');
  b.className = 'swatch';
  b.style.background = css;
  b.title = token;
  b.disabled = true;
  b.addEventListener('click', async () => {
    $$('#swatches .swatch').forEach(s => s.classList.remove('on'));
    b.classList.add('on');
    try { await table.setColorToken(token); } catch (e) { toast(e.message, true); }
  });
  swWrap.appendChild(b);
}
$('#btnColorRgb').addEventListener('click', async () => {
  const hex = $('#colorPick').value;
  const r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
  $$('#swatches .swatch').forEach(s => s.classList.remove('on'));
  try { await table.setColorRgb(r, g, b); toast('Colour sent'); } catch (e) { toast(e.message, true); }
});

bindSwitch($('#swShuffle'), false, async on => {
  try { await table.setShuffle(on); } catch (e) { toast(e.message, true); setSwitch($('#swShuffle'), !on); }
});
bindSwitch($('#swPause'), false, async on => {
  try { await table.setPauseBetween(on); } catch (e) { toast(e.message, true); setSwitch($('#swPause'), !on); }
});

// ---------------------------------------------------------------- pattern grid

table.addEventListener('patterns', () => { renderGrid(); refreshUploadButtons(); });

async function loadRecords() {
  try { records = await DB.allPatterns(); }
  catch { records = []; }
}

function highlightPlaying(slot) {
  $$('#patGrid .tile').forEach(t => t.classList.toggle('playing', Number(t.dataset.slot) === slot));
}

function renderGrid() {
  const grid = $('#patGrid');
  const ids = table.patternIds.slice();
  // Include local-only slots so patterns you made are visible before enumeration.
  for (const r of records) if (!ids.includes(r.slot)) ids.push(r.slot);
  ids.sort((a, b) => a - b);

  $('#patEmpty').classList.toggle('hidden', ids.length > 0);
  grid.innerHTML = '';

  for (const slot of ids) {
    const rec = records.find(r => r.slot === slot);
    const tile = document.createElement('button');
    tile.className = 'tile' + (selectMode ? ' selectable' : '') + (selection.has(slot) ? ' selected' : '');
    tile.dataset.slot = slot;

    if (rec?.geometry) {
      const cv = document.createElement('canvas');
      cv.width = 220; cv.height = 220;
      tile.appendChild(cv);
      requestAnimationFrame(() => {
        try { V.renderThumb(cv, DB.unpackGeometry(rec.geometry)); } catch {}
      });
    } else {
      const ph = document.createElement('div');
      ph.className = 'ph';
      ph.textContent = slot;
      tile.appendChild(ph);
    }

    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.innerHTML = `<div class="nm"></div><div class="id">Slot ${slot}${table.patternIds.includes(slot) ? '' : ' · local'}</div>`;
    meta.querySelector('.nm').textContent = rec?.name || `Pattern ${slot}`;
    tile.appendChild(meta);

    const sel = document.createElement('div');
    sel.className = 'sel';
    sel.innerHTML = '<svg viewBox="0 0 24 24"><path d="M9 16.2l-3.5-3.5-1.4 1.4L9 19 20 8l-1.4-1.4z"/></svg>';
    tile.appendChild(sel);

    tile.addEventListener('click', () => {
      if (selectMode) {
        if (selection.has(slot)) selection.delete(slot); else selection.add(slot);
        renderGrid(); updateSelectionUi();
      } else slotSheet(slot);
    });
    grid.appendChild(tile);
  }
  if (table.state) highlightPlaying(table.state.currentId);
}

function slotSheet(slot) {
  const rec = records.find(r => r.slot === slot);
  const onTable = table.patternIds.includes(slot);
  openSheet(rec?.name || `Slot ${slot}`, body => {
    const mk = (label, cls, fn) => {
      const b = document.createElement('button');
      b.className = `btn ${cls} full`;
      b.textContent = label;
      b.style.marginBottom = '8px';
      b.addEventListener('click', fn);
      body.appendChild(b);
      return b;
    };
    const info = document.createElement('div');
    info.className = 'note';
    info.style.marginBottom = '14px';
    info.textContent = [
      `Slot ${slot}`,
      onTable ? 'on the table' : 'not seen on the table',
      rec?.pointCount ? `${fmt(rec.pointCount)} points` : null,
      rec?.sourceName || null,
    ].filter(Boolean).join(' · ');
    body.appendChild(info);

    mk('Play this', 'primary', async () => { closeSheet(); await playSlot(slot); })
      .disabled = !table.connected;

    mk('Rename', 'ghost', () => {
      openSheet('Rename', b2 => {
        b2.innerHTML = `<label class="fld"><span>Name</span><input type="text" id="rnInput"></label>`;
        const input = b2.querySelector('#rnInput');
        input.value = rec?.name || `Pattern ${slot}`;
        const save = document.createElement('button');
        save.className = 'btn primary full';
        save.textContent = 'Save';
        save.addEventListener('click', async () => {
          await DB.renamePattern(slot, input.value.trim() || `Pattern ${slot}`);
          await loadRecords(); renderGrid(); closeSheet(); toast('Renamed');
        });
        b2.appendChild(save);
        setTimeout(() => input.focus(), 50);
      });
    });

    if (rec?.geometry) {
      mk('Open in Studio', 'ghost', () => {
        const pts = DB.unpackGeometry(rec.geometry);
        draft = {
          rows: null, points: pts,
          stats: { outputPoints: pts.length, packetCount: Math.ceil(pts.length / 40), branchSwitches: 0, visualErrMaxIn: 0 },
          source: 'library', sourceName: rec.name, busy: false, readonly: true,
        };
        $('#slot').value = slot;
        $('#pname').value = rec.name;
        closeSheet(); showView('studio');
        paintPreview(); showStats();
        toast('Loaded into Studio');
      });
    }

    mk('Delete from table', 'danger', async () => {
      closeSheet();
      try {
        await table.deletePattern(slot);
        toast(`Asked the table to clear slot ${slot}`);
        await sleep(600);
        await table.refreshPatterns();
      } catch (e) { toast(e.message, true); }
    }).disabled = !table.connected;

    mk('Forget locally', 'ghost', async () => {
      await DB.deletePatternRecord(slot);
      await loadRecords(); renderGrid(); closeSheet(); toast('Removed from this phone');
    }).disabled = !rec;
  });
}

async function playSlot(slot) {
  try {
    toast(`Starting slot ${slot}…`);
    const ok = await table.startPattern(slot);
    if (!ok) toast('Table did not confirm the start', true);
  } catch (e) { toast(e.message, true); }
}

$('#btnRefresh').addEventListener('click', async () => {
  if (!table.connected) { toast('Not connected', true); return; }
  toast('Asking the table…');
  await table.refreshPatterns();
  renderGrid();
  toast(`${table.patternIds.length} slots in use`);
});

$('#chipSelect').addEventListener('click', () => {
  selectMode = !selectMode;
  $('#chipSelect').classList.toggle('on', selectMode);
  if (!selectMode) selection.clear();
  renderGrid(); updateSelectionUi();
});
$('#chipClearSel').addEventListener('click', () => { selection.clear(); renderGrid(); updateSelectionUi(); });
$('#chipMakeList').addEventListener('click', () => showView('lists'));

function updateSelectionUi() {
  const n = selection.size;
  $('#chipMakeList').classList.toggle('hidden', n === 0);
  $('#chipClearSel').classList.toggle('hidden', n === 0);
  $('#chipMakeList').textContent = `Make playlist (${n})`;
  const has = n > 0;
  $('#newListBox').classList.toggle('hidden', !has);
  $('#selNote').textContent = has
    ? `${n} slot${n === 1 ? '' : 's'} selected: ${[...selection].sort((a, b) => a - b).join(', ')}`
    : 'Nothing selected. Go to Patterns, tap Select, choose some slots, then come back.';
}

// ---------------------------------------------------------------- playlists

table.addEventListener('playlists', () => renderLists());

function renderLists() {
  const wrap = $('#listList');
  const names = table.playlistNames;
  $('#listEmpty').classList.toggle('hidden', names.length > 0);
  wrap.innerHTML = '';
  for (const name of names) {
    const row = document.createElement('div');
    row.className = 'item';
    row.innerHTML = `<div class="grow"><b></b><div class="tiny">On the table</div></div>
      <div class="act">
        <button class="iconbtn" title="Play"><svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg></button>
        <button class="iconbtn danger" title="Delete"><svg viewBox="0 0 24 24"><path d="M6 7h12l-1 13H7zM9 4h6l1 2H8z"/></svg></button>
      </div>`;
    row.querySelector('b').textContent = name;
    const [playBtn, delBtn] = row.querySelectorAll('.iconbtn');
    playBtn.addEventListener('click', async () => {
      try { await table.startPlaylist(name); toast(`Started “${name}”`); } catch (e) { toast(e.message, true); }
    });
    delBtn.addEventListener('click', async () => {
      openSheet('Delete playlist', b => {
        b.innerHTML = `<div class="note" style="margin-bottom:14px">Delete “${name}” from the table?
          The patterns themselves stay put.</div>`;
        const go = document.createElement('button');
        go.className = 'btn danger full';
        go.textContent = 'Delete';
        go.addEventListener('click', async () => {
          closeSheet();
          try {
            await table.deletePlaylist(name);
            toast('Deleted');
            await sleep(700);
            table.playlistNames = table.playlistNames.filter(n => n !== name);
            renderLists();
          } catch (e) { toast(e.message, true); }
        });
        b.appendChild(go);
      });
    });
    wrap.appendChild(row);
  }
  updateSelectionUi();
}

$('#btnRefreshLists').addEventListener('click', async () => {
  if (!table.connected) { toast('Not connected', true); return; }
  toast('Asking the table…');
  await table.refreshState({ waitSeconds: 2.4 });
  renderLists();
});

$('#btnCreateList').addEventListener('click', async () => {
  const name = $('#listName').value.trim();
  if (!name) { toast('Give it a name', true); return; }
  if (!/^[\x20-\x7e]+$/.test(name)) { toast('ASCII characters only', true); return; }
  const ids = [...selection].sort((a, b) => a - b);
  if (!ids.length) { toast('Select some patterns first', true); return; }
  try {
    await table.createPlaylist(name, ids);
    toast(`Created “${name}” with ${ids.length} patterns`);
    selection.clear(); selectMode = false;
    $('#chipSelect').classList.remove('on');
    $('#listName').value = '';
    renderGrid(); updateSelectionUi();
    await sleep(800);
    await table.refreshState({ waitSeconds: 2.4 });
    renderLists();
  } catch (e) { toast(e.message, true); }
});

// ---------------------------------------------------------------- studio: sources

const genSel = $('#genSel');
for (const [key, gen] of Object.entries(S.GENERATORS)) {
  const o = document.createElement('option');
  o.value = key; o.textContent = gen.label;
  genSel.appendChild(o);
}
genSel.value = 'rose';

function renderGenParams() {
  const key = genSel.value;
  const gen = S.GENERATORS[key];
  $('#genDesc').textContent = gen.desc;
  const wrap = $('#genParams');
  wrap.innerHTML = '';
  for (const [pk, def] of Object.entries(gen.params || {})) {
    const box = document.createElement('div');
    box.className = 'sl';
    box.innerHTML = `<div class="top"><b></b><span></span></div>
      <input type="range" min="${def.min}" max="${def.max}" step="${def.step}" value="${def.value}">`;
    box.querySelector('b').textContent = def.label;
    const out = box.querySelector('span'), input = box.querySelector('input');
    out.textContent = def.value;
    input.dataset.param = pk;
    input.addEventListener('input', () => { out.textContent = input.value; scheduleBuild(); });
    wrap.appendChild(box);
  }
  scheduleBuild();
}
genSel.addEventListener('change', renderGenParams);

function genParamValues() {
  const out = {};
  $$('#genParams input[data-param]').forEach(i => { out[i.dataset.param] = Number(i.value); });
  return out;
}

$$('#srcSeg button').forEach(b => b.addEventListener('click', () => {
  $$('#srcSeg button').forEach(x => x.classList.toggle('on', x === b));
  draft.source = b.dataset.src;
  draft.readonly = false;
  const isGen = draft.source === 'generator';
  $('#panelGenerator').classList.toggle('hidden', !isGen);
  $('#panelFile').classList.toggle('hidden', isGen);
  $('#imageOpts').classList.toggle('hidden', draft.source !== 'image');

  const cfg = {
    file: ['Pattern file', 'Tap to choose a file', '.thr, .txt or theta/rho text', '.thr,.txt,.csv,text/plain'],
    svg: ['SVG artwork', 'Tap to choose an SVG', 'Line art works best; fills are traced as outlines', '.svg,image/svg+xml'],
    image: ['Photo', 'Tap to choose a photo', 'Rendered as a halftone spiral', 'image/*'],
  }[draft.source];
  if (cfg) {
    $('#fileTitle').textContent = cfg[0];
    $('#dropLabel').textContent = cfg[1];
    $('#dropHint').textContent = cfg[2];
    $('#fileInput').setAttribute('accept', cfg[3]);
  }
  if (isGen) renderGenParams();
  else { draft.rows = null; draft.points = null; $('#fileInfo').textContent = ''; paintPreview(); showStats(); }
}));

const fileInput = $('#fileInput');
$('#dropZone').addEventListener('click', () => fileInput.click());
['dragover', 'dragenter'].forEach(ev => $('#dropZone').addEventListener(ev, e => {
  e.preventDefault(); $('#dropZone').classList.add('over');
}));
['dragleave', 'drop'].forEach(ev => $('#dropZone').addEventListener(ev, e => {
  e.preventDefault(); $('#dropZone').classList.remove('over');
}));
$('#dropZone').addEventListener('drop', e => {
  const f = e.dataTransfer?.files?.[0];
  if (f) handleFile(f);
});
fileInput.addEventListener('change', () => { if (fileInput.files[0]) handleFile(fileInput.files[0]); });

async function handleFile(file) {
  try {
    draft.sourceName = file.name;
    if (draft.source === 'image') {
      $('#fileInfo').textContent = `${file.name} — tracing…`;
      draft.rows = await S.imageToRows(file, imageOptions());
      $('#fileInfo').textContent = `${file.name} — ${fmt(draft.rows.length)} samples`;
    } else if (draft.source === 'svg') {
      const text = await file.text();
      $('#fileInfo').textContent = `${file.name} — tracing…`;
      draft.rows = S.svgToRows(text, { sampleStep: 1.2, dropDecorative: true });
      $('#fileInfo').textContent = `${file.name} — ${fmt(draft.rows.length)} points traced`;
    } else {
      const text = await file.text();
      const sniff = C.sniffFormat(text);
      if (sniff.kind === 'empty') throw new Error('no coordinates found in that file');
      draft.rows = sniff.rows;
      draft.sniff = sniff;
      $('#fileInfo').textContent =
        `${file.name} — ${fmt(sniff.rows.length)} rows, read as ${sniff.kind === 'drift-upload'
          ? 'an already-converted Drift file' : `theta/rho in ${sniff.thetaUnit}`}`;
    }
    if (!$('#pname').value.trim()) {
      $('#pname').value = file.name.replace(/\.[^.]+$/, '').slice(0, 40);
    }
    scheduleBuild();
  } catch (e) {
    draft.rows = null;
    $('#fileInfo').textContent = '';
    toast(e.message || 'Could not read that file', true);
    paintPreview();
  }
}

function imageOptions() {
  return {
    turns: Number($('#imgTurns').value),
    amplitude: Number($('#imgAmp').value) / 100,
    invert: $('#swInvert').classList.contains('on'),
  };
}
$('#imgTurns').addEventListener('input', () => { $('#imgTurnsVal').textContent = $('#imgTurns').value; });
$('#imgAmp').addEventListener('input', () => { $('#imgAmpVal').textContent = (Number($('#imgAmp').value) / 100).toFixed(2); });
let imgRetrace = null;
const retraceImage = () => {
  clearTimeout(imgRetrace);
  imgRetrace = setTimeout(() => { if (fileInput.files[0] && draft.source === 'image') handleFile(fileInput.files[0]); }, 400);
};
$('#imgTurns').addEventListener('change', retraceImage);
$('#imgAmp').addEventListener('change', retraceImage);
bindSwitch($('#swInvert'), false, retraceImage);

// ---------------------------------------------------------------- studio: calibration

bindSlider('#rot', '#rotVal', v => `${v}°`, v => { persist({ rotationDeg: v }); scheduleBuild(); });
bindSlider('#mp', '#mpVal', v => fmt(v), v => { persist({ maxPoints: v }); scheduleBuild(); });
bindSwitch($('#swMirror'), settings.reverseWinding, v => { persist({ reverseWinding: v }); scheduleBuild(); });

$('#rot').value = settings.rotationDeg;
$('#rotVal').textContent = `${settings.rotationDeg}°`;
$('#mp').value = settings.maxPoints;
$('#mpVal').textContent = fmt(settings.maxPoints);

// ---------------------------------------------------------------- studio: build

let buildTimer = null;
function scheduleBuild() {
  clearTimeout(buildTimer);
  buildTimer = setTimeout(build, 170);
}

function build() {
  if (draft.readonly) { paintPreview(); showStats(); return; }
  try {
    let rows = draft.rows;
    if (draft.source === 'generator') {
      rows = S.buildGenerator(genSel.value, genParamValues());
      draft.sourceName = S.GENERATORS[genSel.value].label;
      if (!$('#pname').value.trim()) $('#pname').value = draft.sourceName;
    }
    if (!rows || !rows.length) { draft.points = null; paintPreview(); showStats(); return; }

    const sniff = draft.sniff;
    const opts = {
      thetaUnit: draft.source === 'file' && sniff ? sniff.thetaUnit : 'radians',
      rhoMode: draft.source === 'file' && sniff ? sniff.rhoMode : 'normalized',
      rhoMaxOut: C.RHO_MAX_OUT,
      thetaOffsetDeg: Number($('#rot').value),
      reverseWinding: $('#swMirror').classList.contains('on'),
      maxPoints: Number($('#mp').value),
      perimeterSmoothing: true,
      mode: 'visual-sync',
    };
    if (opts.rhoMode === 'absolute' && sniff?.maxR) {
      // Scale an absolute-radius source onto the table's full working circle.
      opts.rhoScale = C.RHO_MAX_OUT / sniff.maxR;
    }

    const { points, stats } = C.convertRows(rows, opts);
    draft.points = points;
    draft.stats = stats;
    paintPreview();
    showStats();
    refreshUploadButtons();
  } catch (e) {
    toast(e.message || 'Could not build that pattern', true);
    draft.points = null;
    paintPreview(); showStats();
  }
}

function showStats() {
  const s = draft.stats;
  if (!draft.points || !s) {
    ['#stPoints', '#stPackets', '#stTime', '#stSeams'].forEach(i => { $(i).textContent = '—'; $(i).className = 'v'; });
    return;
  }
  $('#stPoints').textContent = fmt(s.outputPoints);
  $('#stPackets').textContent = fmt(s.packetCount);

  const cadence = s.packetCount >= TIMING.largePatternThresholdPackets
    ? TIMING.largePatternCadence : TIMING.uploadCadence;
  const secs = s.packetCount * cadence + 4;
  $('#stTime').textContent = secs < 90 ? `~${Math.round(secs)}s` : `~${Math.round(secs / 60)} min`;

  const seams = s.branchSwitches ?? 0;
  const el = $('#stSeams');
  el.textContent = String(seams);
  el.className = 'v' + (seams > 160 ? ' bad' : seams > 40 ? ' warn' : '');
  el.title = 'Points where the angle lane has to jump. High counts can leave visible sweep marks.';
}

function paintPreview() {
  const token = ++renderToken;
  const canvas = $('#pvCanvas');
  const overlay = $('#pvOverlay');
  if (!draft.points || !draft.points.length) {
    canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
    overlay.textContent = draft.source === 'generator'
      ? 'Adjust the generator to see a preview'
      : 'Choose a file to see a preview';
    overlay.classList.remove('hidden');
    return;
  }
  if (previewMode === 'path') {
    overlay.classList.add('hidden');
    V.renderPath(canvas, draft.points, { lineWidth: 1.1, stroke: 'rgba(38,32,24,.92)', background: '#dccfb6' });
    return;
  }
  overlay.textContent = 'Raking the sand…';
  overlay.classList.remove('hidden');
  // Let the overlay paint before the (synchronous) height-field pass.
  setTimeout(() => {
    if (token !== renderToken) return;
    try {
      const small = Math.min(window.innerWidth, window.innerHeight) < 420;
      V.renderSand(canvas, draft.points, { grid: small ? 360 : 460 });
      overlay.classList.add('hidden');
    } catch (e) {
      overlay.textContent = 'Preview failed: ' + e.message;
    }
  }, 30);
}

$$('.pv .mode button').forEach(b => b.addEventListener('click', () => {
  $$('.pv .mode button').forEach(x => x.classList.toggle('on', x === b));
  previewMode = b.dataset.mode;
  persist({ previewMode });
  paintPreview();
}));
if (previewMode === 'path') {
  $$('.pv .mode button').forEach(x => x.classList.toggle('on', x.dataset.mode === 'path'));
}

// ---------------------------------------------------------------- studio: upload

function refreshUploadButtons() {
  const ok = table.connected && !!draft.points?.length && !draft.busy;
  $('#btnUpload').disabled = !ok;
  $('#btnUploadStart').disabled = !ok;
}

function suggestSlot() {
  const next = DB.nextFreeSlot(table.patternIds, records);
  if (next) $('#slot').value = next;
}

async function doUpload(thenPlay) {
  if (!draft.points?.length) return;
  const slot = Number($('#slot').value);
  if (!Number.isInteger(slot) || slot < 1 || slot > 600) { toast('Slot must be 1–600', true); return; }

  const occupied = table.patternIds.includes(slot);
  if (occupied) {
    const go = await confirmSheet('Overwrite slot?',
      `Slot ${slot} already has a pattern on the table. Uploading replaces it.`, 'Overwrite');
    if (!go) return;
  }

  const name = $('#pname').value.trim() || `Pattern ${slot}`;
  draft.busy = true;
  refreshUploadButtons();
  uploadAbort = new AbortController();
  $('#upBox').classList.remove('hidden');

  try {
    const result = await table.upload(slot, draft.points, {
      signal: uploadAbort.signal,
      onProgress: p => {
        $('#upBar').style.width = `${(p.pct * 100).toFixed(1)}%`;
        const phase = { begin: 'Opening slot', data: 'Sending', finalise: 'Finalising', verify: 'Verifying', done: 'Done' }[p.phase] || p.phase;
        $('#upPhase').textContent = `${phase} · ${fmt(p.done)}/${fmt(p.total)} packets`;
        $('#upEta').textContent = p.eta && p.phase === 'data'
          ? `${Math.max(1, Math.round(p.eta))}s left` : `${Math.round(p.elapsed)}s`;
      },
    });

    // Save geometry locally so the slot gets a name and a thumbnail.
    const thumbCanvas = document.createElement('canvas');
    thumbCanvas.width = 220; thumbCanvas.height = 220;
    let thumb = null;
    try { V.renderThumb(thumbCanvas, draft.points); thumb = thumbCanvas.toDataURL('image/webp', 0.7); } catch {}

    await DB.putPattern({
      slot, name, thumb,
      pointCount: draft.points.length,
      packetCount: result.packetCount,
      source: draft.source,
      sourceName: draft.sourceName,
      geometry: DB.packGeometry(draft.points),
      settings: {
        rotationDeg: Number($('#rot').value),
        reverseWinding: $('#swMirror').classList.contains('on'),
      },
      verified: result.verified,
    });
    await loadRecords();
    renderGrid();

    if (result.verified) toast(`Slot ${slot} uploaded in ${Math.round(result.seconds)}s`);
    else toast('Upload finished but the table did not confirm it', true);

    if (thenPlay) { await sleep(400); await playSlot(slot); }
    suggestSlot();
  } catch (e) {
    toast(e.message || 'Upload failed', true);
  } finally {
    draft.busy = false;
    uploadAbort = null;
    refreshUploadButtons();
    setTimeout(() => $('#upBox').classList.add('hidden'), 2500);
  }
}

$('#btnUpload').addEventListener('click', () => doUpload(false));
$('#btnUploadStart').addEventListener('click', () => doUpload(true));
$('#btnCancelUp').addEventListener('click', () => {
  uploadAbort?.abort();
  toast('Cancelling…');
});

function confirmSheet(title, message, confirmLabel) {
  return new Promise(resolve => {
    openSheet(title, body => {
      const note = document.createElement('div');
      note.className = 'note';
      note.style.marginBottom = '14px';
      note.textContent = message;
      body.appendChild(note);
      const go = document.createElement('button');
      go.className = 'btn primary full';
      go.textContent = confirmLabel;
      go.style.marginBottom = '8px';
      go.addEventListener('click', () => { closeSheet(); resolve(true); });
      const no = document.createElement('button');
      no.className = 'btn ghost full';
      no.textContent = 'Cancel';
      no.addEventListener('click', () => { closeSheet(); resolve(false); });
      body.append(go, no);
    });
  });
}

// ---------------------------------------------------------------- settings

$('#namePrefix').value = settings.namePrefix || '';
$('#namePrefix').addEventListener('change', () => persist({ namePrefix: $('#namePrefix').value.trim() }));

$('#btnExport').addEventListener('click', async () => {
  try {
    const data = await DB.exportLibrary();
    const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `drift-library-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    toast(`Exported ${data.patterns.length} patterns`);
  } catch (e) { toast(e.message, true); }
});

$('#btnImport').addEventListener('click', () => $('#importInput').click());
$('#importInput').addEventListener('change', async () => {
  const f = $('#importInput').files[0];
  if (!f) return;
  try {
    const n = await DB.importLibrary(JSON.parse(await f.text()));
    settings = DB.loadSettings();
    await loadRecords();
    renderGrid();
    toast(`Imported ${n} patterns`);
  } catch (e) { toast(e.message, true); }
});

function buildRaw() {
  const cmdTxt = $('#rawCmd').value.trim().replace(/^0x/i, '');
  const payload = $('#rawPayload').value.trim().replace(/\s+/g, '').toUpperCase();
  if (!/^[0-9a-fA-F]{1,2}$/.test(cmdTxt)) throw new Error('command must be one hex byte, e.g. 14');
  if (payload && !/^[0-9A-F]+$/.test(payload)) throw new Error('payload must be hex');
  if (payload.length % 2) throw new Error('payload needs an even number of hex digits');
  return P.wrapCommand(parseInt(cmdTxt, 16), payload);
}
$('#btnRawPreview').addEventListener('click', () => {
  try {
    const f = buildRaw();
    $('#rawOut').textContent = `${P.toHex(f)}   (${P.commandName(f)}, ${f.length} bytes)`;
  } catch (e) { $('#rawOut').textContent = e.message; }
});
$('#btnRawSend').addEventListener('click', async () => {
  try {
    const f = buildRaw();
    await table.send(f, { label: 'manual' });
    $('#rawOut').textContent = `sent ${P.toHex(f)}`;
    toast('Sent');
  } catch (e) { toast(e.message, true); }
});

// ---------------------------------------------------------------- boot

window.addEventListener('beforeunload', e => {
  if (draft.busy) { e.preventDefault(); e.returnValue = ''; }
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden && draft.busy) {
    table.trace('UPLOAD', 'page hidden during upload - transfer may stall');
  }
});

(async function boot() {
  await loadRecords();
  renderGenParams();
  renderGrid();
  updateSelectionUi();
  setControlsEnabled(false);
  $('#bri').value = settings.lastBrightness ?? 60;
  $('#briVal').textContent = `${settings.lastBrightness ?? 60}%`;
  suggestSlot();

  if (!DriftTable.available) {
    setLink('idle', 'No Bluetooth');
    $('#npSub').textContent = 'This browser cannot reach Bluetooth — Studio still works';
  }
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();
