import { Ink, PAGE_W } from './ink.js';
import { fetchPassage, passageFromText } from './bible.js';
import * as db from './db.js';
import { exportPdf, exportNotesPdf } from './pdf.js';
import { Ruler } from './ruler.js';
import { Marks, SPOT_COLORS } from './marks.js';
import { initSheet, emptyOutline } from './sheet.js';
import { initSync, makeSyncCode, timeAgo } from './sync.js';
import { initRefs } from './refs.js';
import { initPreach, addDeck } from './preach.js';
import * as roster from './roster.js';
import { walkVerses } from './verses.js';
import { initWordStudy } from './wordstudy.js';
import * as plan from './plan.js';
import { renderObserve } from './observe.js';
import { initListen, isListen } from './listen.js';

const $ = id => document.getElementById(id);

// ---------- palettes & prefs ----------

const PALETTES = {
  pen: ['#1f1d1a', '#2f5d8a', '#c62828', '#2e7d32', '#6a1b9a', '#e65100', '#00838f', '#8d6e63'],
  highlighter: ['#ffd400', '#7ee36b', '#ff7eb6', '#6ec6ff', '#ffab40', '#c39bff'],
  text: ['#1f1d1a', '#2f5d8a', '#c62828', '#2e7d32', '#6a1b9a', '#e65100'],
};
const SIZES = {
  pen: [0.9, 1.4, 2, 2.8, 3.8, 5.2],
  highlighter: [2.5, 3.5, 4.5, 6],
  text: [16, 20, 28],
};
const SHAPES = {
  line: '<path d="M5 19L19 5"/>',
  arrow: '<path d="M5 19L19 5"/><path d="M10.5 5H19v8.5"/>',
  box: '<rect x="4.5" y="6" width="15" height="12" rx="1.2"/>',
  oval: '<ellipse cx="12" cy="12" rx="8" ry="6"/>',
};
const DEFAULT_LAYOUT = { font: 26, spacing: 2.3, margin: 'right', verses: true, headings: true, markers: true, footnotes: false };
const MARGINS = {
  right: { left: 70, width: 560 },
  both: { left: 210, width: 580 },
  none: { left: 70, width: 860 },
};

const loadJSON = (k, d) => { try { return { ...d, ...JSON.parse(localStorage.getItem(k) || '{}') }; } catch { return { ...d }; } };
const prefs = loadJSON('letspreach.prefs', {
  tool: 'pen', zoom: 1, fingerDraw: false, smoothing: 2, snapShapes: true, scribbleErase: true, shapeKind: 'line',
  color: { pen: PALETTES.pen[0], highlighter: PALETTES.highlighter[0], text: PALETTES.text[1] },
  size: { pen: 2, highlighter: 1, text: 1 }, sizesV: 2,
});
if (prefs.sizesV !== 2) { // there used to be three pen and highlighter sizes
  prefs.size = { ...prefs.size, pen: [1, 2, 4][prefs.size.pen] ?? 2, highlighter: [0, 1, 3][prefs.size.highlighter] ?? 1 };
  prefs.sizesV = 2;
}
const settings = loadJSON('letspreach.settings', { workerUrl: '', syncCode: '', syncOn: true });
const savePrefs = () => localStorage.setItem('letspreach.prefs', JSON.stringify(prefs));
const saveSettings = () => localStorage.setItem('letspreach.settings', JSON.stringify(settings));

// ---------- state ----------

let study = null;
let undoStack = [], redoStack = [];
let saveTimer = null;

const scroller = $('scroller');
const pageBox = $('pageBox');
const page = $('page');
const passageEl = $('passage');
const notesEl = $('notes');

const ink = new Ink({
  scroller, pageBox,
  hlLayer: $('hlLayer'),
  inkLayer: $('inkLayer'),
  overlay: $('overlay'),
  onAction: pushAction,
  onChange: scheduleSave,
  onTextTap: (x, y) => createNote(x, y),
  onWordTap: (x, y) => spotWordAt(x, y),
  onNearBottom: () => { study.extraSpace += 600; relayout(); },
});
window.__ink = ink; // handy for debugging from the console
const ruler = new Ruler(ink, pageBox);
ink.ruler = ruler;
const marks = new Marks({ page, passageEl, layer: $('marks') });
const refs = initRefs({
  getStudy: () => study,
  save: () => scheduleSave(),
  fetchPassage,
  getWorker: () => settings.workerUrl,
  toast,
  openPassage: p => createAndOpen(p),
});
const sheet = initSheet({
  renderRefs: () => refs.renderTab(),
  renderObserve: verses => renderObserve($('observePane'), {
    study, verses,
    save: () => scheduleSave(),
    onSpot: (norm, label) => toggleSpot(norm, label),
    onGoto: key => goToVerse(key),
    onConnectives: () => setSpots(study.spots.slice(), !study.connectives),
  }),
  renderPlan: () => plan.renderPlanPane($('planPane'), {
    study, settings, toast,
    save: () => scheduleSave(),
    saveSettings,
    onChange: () => sheet.render(),
  }),
  getStudy: () => study,
  save: () => scheduleSave(),
  marks,
  fetchPassage,
  getWorker: () => settings.workerUrl,
  toast,
  pushAction: a => pushAction(a),
  setSplitMode: on => setSplitMode(on),
  isSplitMode: () => ink.tool === 'split',
  pen: () => ({ color: prefs.color.pen, size: SIZES.pen[prefs.size.pen] ?? SIZES.pen[2], smoothing: prefs.smoothing }),
  fingerDraw: () => prefs.fingerDraw,
});
const wordStudy = initWordStudy({
  getStudy: () => study,
  save: () => scheduleSave(),
  toast,
  onKeep: () => sheet.render(),
});
const listen = initListen({
  db, fetchPassage, toast, exportNotesPdf,
  getWorker: () => settings.workerUrl,
  getVersion: () => $('versionSelect').value || 'NIV',
  pen: () => ({ color: prefs.color.pen, size: SIZES.pen[prefs.size.pen] ?? SIZES.pen[2], smoothing: prefs.smoothing }),
  fingerDraw: () => prefs.fingerDraw,
  onSaved: () => sync.schedule(),
  showHome: () => { $('library').hidden = false; renderLibrary(); },
});

// Home has two sides: Prepare (your own sermons) and Listen (notes on other people's).
// Home has three places: sermon prep (studies), scripts (PDFs to preach) and
// sermon notes (listening). The icons at the top right switch between them.
const homeMode = () => (['listen', 'scripts'].includes(prefs.homeMode) ? prefs.homeMode : 'prep');
function syncMode() {
  const mode = homeMode();
  document.querySelectorAll('#homeTabs [data-home]').forEach(b => {
    b.classList.toggle('active', b.dataset.home === mode);
    b.setAttribute('aria-current', b.dataset.home === mode ? 'page' : 'false');
  });
  $('prepArea').hidden = mode !== 'prep';
  $('greeting').hidden = mode !== 'prep';
  $('listenArea').hidden = mode !== 'listen';
  $('scriptsArea').hidden = mode !== 'scripts';
}
function setHomeMode(mode) { prefs.homeMode = mode; savePrefs(); renderLibrary(); window.scrollTo(0, 0); }
document.querySelectorAll('#homeTabs [data-home]').forEach(b => b.addEventListener('click', () => { if (homeMode() !== b.dataset.home) setHomeMode(b.dataset.home); }));

const sync = initSync({
  settings, saveSettings,
  getOpenId: () => (study && study.id) || listen.openId,
  onRemoteChange: () => { if (!study) renderLibrary(); },
});

// ---------- history ----------

function pushAction(a) {
  undoStack.push(a);
  if (undoStack.length > 300) undoStack.shift();
  redoStack = [];
  updateUndoButtons();
}
function undo() {
  const a = undoStack.pop();
  if (!a) return;
  ink.clearSelection();
  a.undo(); redoStack.push(a); updateUndoButtons(); scheduleSave();
}
function redo() {
  const a = redoStack.pop();
  if (!a) return;
  ink.clearSelection();
  a.redo(); undoStack.push(a); updateUndoButtons(); scheduleSave();
}
function updateUndoButtons() {
  $('undoBtn').disabled = !undoStack.length;
  $('redoBtn').disabled = !redoStack.length;
}

// ---------- saving ----------

function scheduleSave() {
  if (!study) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 500);
}
function saveNow() {
  clearTimeout(saveTimer);
  if (!study) return Promise.resolve();
  study.strokes = ink.strokes.map(({ bbox, ...s }) => s);
  study.updated = study.modified = Date.now();
  sync.schedule();
  return db.putStudy(study);
}
window.addEventListener('pagehide', () => saveNow());
document.addEventListener('visibilitychange', () => {
  if (document.hidden) saveNow().then(() => sync.syncNow()).catch(() => {});
  else { sync.syncNow().catch(() => {}); refreshRoster(false); }
});

// ---------- library ----------

let libFilter = null; // { type: 'series' | 'tag', value }

async function showLibrary() {
  const leaving = !!study; // the app's first load already syncs below
  await saveNow();
  study = null;
  sheet.close();
  ruler.hide();
  $('rulerBtn').classList.remove('on');
  $('study').hidden = true;
  $('library').hidden = false;
  $('menuPanel').hidden = true;
  setGreeting();
  await renderLibrary();
  if (leaving) sync.syncNow().catch(() => {});
}

const tagsOf = s => (s.tags || []).filter(Boolean);

function matches(s, q) {
  if (libFilter) {
    if (libFilter.type === 'series' && (s.series || '') !== libFilter.value) return false;
    if (libFilter.type === 'tag' && !tagsOf(s).some(t => t.toLowerCase() === libFilter.value.toLowerCase())) return false;
  }
  if (!q) return true;
  const hay = [s.title, s.passage.reference, s.series, ...tagsOf(s), ...(s.notes || []).map(n => n.text),
    s.outline && s.outline.bigIdea, ...(s.outline ? s.outline.points.map(p => p.title) : [])].join(' ').toLowerCase();
  return q.split(/\s+/).every(w => hay.includes(w));
}

// Sermon prep studies only (listening notes live in the Listen tab).
const prepStudies = async () => (await db.allStudies()).filter(s => !isListen(s));

async function renderLibrary() {
  syncMode();
  if (homeMode() === 'listen') { listen.renderHome(); return; }
  if (homeMode() === 'scripts') { renderDecks(); return; }
  renderNextUp();
  const all = (await prepStudies()).sort((a, b) => b.updated - a.updated);
  const q = $('searchInput').value.trim().toLowerCase();
  renderFilters(all);
  const list = all.filter(s => matches(s, q));
  const pinned = list.filter(s => s.pinned), rest = list.filter(s => !s.pinned);
  $('pinnedList').innerHTML = '';
  $('studyList').innerHTML = '';
  $('libTools').hidden = all.length < 2;
  $('pinnedBlock').hidden = pinned.length === 0;
  $('studiesBlock').hidden = rest.length === 0;
  $('noMatches').hidden = !(all.length && !list.length);
  for (const s of list) {
    const ul = s.pinned ? $('pinnedList') : $('studyList');
    const li = document.createElement('li');
    li.className = 'study-item';
    const when = new Date(s.updated).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
    const preached = s.preached ? 'Preached ' + new Date(s.preached + 'T12:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : when;
    const sub = [s.passage.reference !== s.title ? s.passage.reference : '', s.passage.version, preached].filter(Boolean).join(' · ');
    li.innerHTML = `<div class="meta">${s.series ? `<div class="series-tag">${esc(s.series)}</div>` : ''}<div class="title"></div><div class="sub"></div>${tagsOf(s).length ? `<div class="tags">${tagsOf(s).map(t => `<span>${esc(t)}</span>`).join('')}</div>` : ''}</div><button class="pin${s.pinned ? ' on' : ''}" aria-label="${s.pinned ? 'Unpin' : 'Pin to top'}" title="${s.pinned ? 'Unpin' : 'Pin to top'}"><svg viewBox="0 0 24 24"><path d="M9 4h6l-1 6 3 3v2H7v-2l3-3z"/><path d="M12 15v5"/></svg></button><button class="del" aria-label="Delete"><svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 002 2h6a2 2 0 002-2l1-12M9 7V4h6v3"/></svg></button>`;
    li.querySelector('.title').textContent = s.title;
    li.querySelector('.sub').textContent = sub;
    li.addEventListener('click', e => {
      if (e.target.closest('.del, .pin')) return;
      openStudy(s.id);
    });
    li.querySelector('.pin').addEventListener('click', async () => {
      s.pinned = !s.pinned; // pinning leaves the "last edited" date alone
      s.modified = Date.now();
      await db.putStudy(s);
      sync.schedule(5000);
      renderLibrary();
    });
    li.querySelector('.del').addEventListener('click', async () => {
      if (!confirm(`Delete "${s.title}"? This cannot be undone.`)) return;
      dontPrepAgain(s);
      await db.deleteStudy(s.id);
      sync.recordDelete(s.id);
      renderLibrary();
    });
    ul.appendChild(li);
  }
}

function renderFilters(all) {
  const series = [...new Set(all.map(s => s.series).filter(Boolean))].sort();
  const tags = [...new Map(all.flatMap(tagsOf).map(t => [t.toLowerCase(), t])).values()].sort((a, b) => a.localeCompare(b));
  $('seriesList').innerHTML = series.map(x => `<option value="${esc(x)}">`).join('');
  const box = $('filterChips');
  box.innerHTML = '';
  if (libFilter && !(libFilter.type === 'series' ? series.includes(libFilter.value) : tags.some(t => t.toLowerCase() === libFilter.value.toLowerCase()))) libFilter = null;
  const chip = (label, f, cls) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'filter-chip ' + cls + ((f === null ? !libFilter : libFilter && libFilter.type === f.type && libFilter.value === f.value) ? ' on' : '');
    b.textContent = label;
    b.addEventListener('click', () => { libFilter = f && libFilter && libFilter.type === f.type && libFilter.value === f.value ? null : f; renderLibrary(); });
    box.appendChild(b);
  };
  if (!series.length && !tags.length) return;
  chip('All', null, '');
  series.forEach(x => chip(x, { type: 'series', value: x }, 'series'));
  tags.forEach(t => chip('#' + t, { type: 'tag', value: t }, 'tag'));
}

let searchTimer;
$('searchInput').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(renderLibrary, 120); });

function newStudy(passage) {
  const now = Date.now();
  return {
    id: 's' + now.toString(36) + Math.random().toString(36).slice(2, 6),
    title: passage.reference || 'Untitled',
    passage,
    layout: { ...DEFAULT_LAYOUT },
    strokes: [],
    notes: [],
    spots: [],
    outline: emptyOutline(),
    series: '',
    tags: [],
    extraSpace: 1400,
    created: now,
    updated: now,
    modified: now,
  };
}

async function createAndOpen(passage, extra = {}) {
  const s = Object.assign(newStudy(passage), extra);
  await db.putStudy(s);
  openStudy(s.id);
}

$('fetchForm').addEventListener('submit', async e => {
  e.preventDefault();
  const ref = $('refInput').value.trim();
  const version = $('versionSelect').value;
  if (!ref) return;
  const status = $('fetchStatus');
  const btn = $('fetchBtn');
  status.classList.remove('error');
  status.textContent = `Getting ${ref} (${version}) from Bible Gateway…`;
  btn.disabled = true;
  try {
    const passage = await fetchPassage(ref, version, settings.workerUrl, (i, n) => {
      if (i > 0) status.textContent = `Still trying (relay ${i + 1} of ${n})…`;
    });
    status.textContent = '';
    $('refInput').value = '';
    await createAndOpen(passage);
  } catch (err) {
    status.classList.add('error');
    status.textContent = err.message;
  } finally {
    btn.disabled = false;
  }
});

$('pasteBtn').addEventListener('click', () => {
  $('pasteRef').value = $('refInput').value.trim();
  $('pasteText').value = '';
  $('pasteDialog').showModal();
});
$('pasteDialog').addEventListener('close', () => {
  if ($('pasteDialog').returnValue !== 'ok') return;
  const text = $('pasteText').value;
  if (!text.trim()) return;
  createAndOpen(passageFromText($('pasteRef').value.trim(), text));
});
$('blankBtn').addEventListener('click', () => {
  createAndOpen({ reference: 'Blank page', version: '', parts: [], footnotes: [], copyright: '', source: 'blank' });
});

$('settingsBtn').addEventListener('click', () => {
  $('proxyInput').value = settings.workerUrl;
  $('rosterInput').value = settings.rosterUrl || '';
  $('rosterName').value = settings.rosterName || '';
  $('rosterPrep').checked = settings.rosterPrep !== false;
  $('planOn').checked = settings.planOn !== false;
  $('planTemplate')._steps = null;
  plan.renderTemplateEditor($('planTemplate'), { settings });
  rosterStatusText();
  renderStorage();
  $('syncCodeInput').value = settings.syncCode || '';
  $('syncOn').checked = settings.syncOn !== false;
  $('backupList').hidden = true;
  syncStatusText();
  $('settingsDialog').showModal();
});
$('syncCodeInput').addEventListener('input', syncStatusText);
$('settingsDialog').addEventListener('close', () => {
  if ($('settingsDialog').returnValue !== 'ok') return;
  settings.workerUrl = $('proxyInput').value.trim();
  const rosterChanged = (settings.rosterUrl || '') !== $('rosterInput').value.trim() || (settings.rosterName || '') !== $('rosterName').value.trim();
  settings.rosterUrl = $('rosterInput').value.trim();
  settings.rosterName = $('rosterName').value.trim();
  settings.rosterPrep = $('rosterPrep').checked;
  settings.planOn = $('planOn').checked;
  settings.planSteps = plan.readTemplateEditor($('planTemplate'));
  saveSettings();
  localStorage.removeItem('letspreach.prepTried'); // settings changed: retry any passage that failed
  renderPlanCard();
  if (rosterChanged && settings.rosterUrl) refreshRoster(true);
  else { renderNextUp(); prepAhead(); }
  settings.syncCode = $('syncCodeInput').value.trim();
  settings.syncOn = $('syncOn').checked;
  saveSettings();
  if (sync.enabled()) {
    toast('Saved. Syncing…');
    sync.syncNow().then(r => toast(r.pulled ? `Synced. ${r.pulled} change${r.pulled === 1 ? '' : 's'} from your other devices` : 'Synced'))
      .catch(e => toast(e.message));
  } else {
    toast(settings.workerUrl ? 'Fetcher saved' : 'Using public relays');
  }
});

function syncStatusText() {
  const el = $('syncStatus');
  if (!settings.workerUrl) { el.textContent = 'Sync needs your Worker URL above.'; el.classList.remove('error'); return; }
  if (!$('syncCodeInput').value.trim()) { el.textContent = 'Make a code here, then type the same code on your other device.'; el.classList.remove('error'); return; }
  el.textContent = sync.state.status || (settings.lastSync ? 'Last synced ' + timeAgo(settings.lastSync) : 'Not synced yet.');
  if (settings.lastBackupDay) el.textContent += ` Last cloud backup ${settings.lastBackupDay}.`;
  el.classList.toggle('error', sync.state.error);
}
$('newCodeBtn').addEventListener('click', () => {
  if ($('syncCodeInput').value.trim() && !confirm('Make a new code? Your other devices will need the new code too.')) return;
  $('syncCodeInput').value = makeSyncCode();
  syncStatusText();
});
$('copyCodeBtn').addEventListener('click', async () => {
  const v = $('syncCodeInput').value.trim();
  if (!v) return;
  try { await navigator.clipboard.writeText(v); toast('Code copied'); } catch { $('syncCodeInput').select(); }
});
$('syncNowBtn').addEventListener('click', async () => {
  const before = { ...settings };
  settings.workerUrl = $('proxyInput').value.trim();
  settings.syncCode = $('syncCodeInput').value.trim();
  settings.syncOn = true;
  $('syncOn').checked = true;
  $('syncStatus').textContent = 'Syncing…';
  try {
    const r = await sync.syncNow();
    await sync.backupNow();
    saveSettings();
    $('syncStatus').classList.remove('error');
    syncStatusText();
    toast(`Synced and backed up${r.pulled ? `. ${r.pulled} change${r.pulled === 1 ? '' : 's'} came in` : ''}`);
  } catch (e) {
    Object.assign(settings, before);
    $('syncStatus').textContent = e.message;
    $('syncStatus').classList.add('error');
  }
});
$('cloudBackupsBtn').addEventListener('click', async () => {
  const ul = $('backupList');
  if (!ul.hidden) { ul.hidden = true; return; }
  const code = $('syncCodeInput').value.trim();
  if (!settings.workerUrl || !code) { toast('Add your Worker URL and sync code first'); return; }
  const before = settings.syncCode;
  settings.syncCode = code;
  ul.hidden = false;
  ul.innerHTML = '<li>Loading…</li>';
  try {
    const days = await sync.listBackups();
    ul.innerHTML = days.length ? '' : '<li>No cloud backups yet. One is saved each day you use the app.</li>';
    for (const d of days) {
      const li = document.createElement('li');
      const label = new Date(d.day + 'T12:00').toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
      li.innerHTML = `<span>${esc(label)}${d.count != null ? ` · ${d.count} stud${d.count === 1 ? 'y' : 'ies'}` : ''}</span><button type="button" class="chip-btn">Restore</button>`;
      li.querySelector('button').addEventListener('click', async () => {
        if (!confirm(`Restore the studies from ${label}? Any study in that backup replaces the copy on this device. Studies made since are kept.`)) return;
        try {
          const n = await sync.restoreBackup(d.day);
          toast(`Restored ${n} ${n === 1 ? 'study' : 'studies'}`);
          $('settingsDialog').close();
          renderLibrary();
        } catch (e) { toast(e.message); }
      });
      ul.appendChild(li);
    }
  } catch (e) {
    ul.innerHTML = `<li>${esc(e.message)}</li>`;
  } finally {
    settings.syncCode = before;
  }
});

// Backup / restore
// One file with every study, every set of sermon notes, and every script: the PDF
// itself (as base64) with what you wrote on it.
const blobToBase64 = blob => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1] || ''); r.onerror = () => rej(r.error); r.readAsDataURL(blob); });
const base64ToBlob = (b64, type = 'application/pdf') => fetch(`data:${type};base64,${b64}`).then(r => r.blob());

async function scriptsForBackup() {
  let decks = [];
  try { decks = await db.allDecks(); } catch { return []; }
  const out = [];
  for (const d of decks) {
    const file = await db.getDeckFile(d.id).catch(() => null);
    if (file) out.push({ ...d, pdf: await blobToBase64(file) });
  }
  return out;
}

$('exportBtn').addEventListener('click', async () => {
  $('busyText').textContent = 'Packing up your studies, notes and scripts…';
  $('busy').hidden = false;
  let all, scripts;
  try { all = await db.allStudies(); scripts = await scriptsForBackup(); }
  finally { $('busy').hidden = true; $('busyText').textContent = 'Making your PDF…'; }
  const blob = new Blob([JSON.stringify({ app: 'letspreach', version: 2, studies: all, scripts })], { type: 'application/json' });
  const name = `lets-preach-backup-${new Date().toISOString().slice(0, 10)}.json`;
  const file = new File([blob], name, { type: 'application/json' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
});
$('importBtn').addEventListener('click', () => $('importFile').click());
$('importFile').addEventListener('change', async e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    if (data.app !== 'letspreach' && !data.studies) throw new Error('not ours');
    const list = data.studies || [];
    for (const s of list) if (s && s.id && s.passage) { s.modified = Date.now(); await db.putStudy(s); }
    let scripts = 0;
    for (const d of data.scripts || []) {
      if (!d || !d.id || !d.pdf) continue;
      const { pdf, ...deck } = d;
      await db.putDeckFile(deck.id, await base64ToBlob(pdf));
      await db.putDeck(deck);
      scripts++;
    }
    const notes = list.filter(isListen).length, studies = list.length - notes;
    const parts = [[studies, 'study', 'studies'], [notes, 'set of sermon notes', 'sets of sermon notes'], [scripts, 'script', 'scripts']]
      .filter(([n]) => n).map(([n, one, many]) => `${n} ${n === 1 ? one : many}`);
    toast(parts.length ? `Restored ${parts.join(', ')}` : 'Nothing to restore in that file');
    sync.schedule(3000);
    renderLibrary();
  } catch {
    toast('That file is not a Let\'s Preach backup');
  }
});

// ---------- storage ----------
// How much room studies, sermon notes and scripts take, how close the daily cloud
// backup is to Cloudflare's 25 MB limit for one saved item, and a way to clear out
// the oldest things.

const CLOUD_LIMIT = 25 * 1024 * 1024;
const sizeOf = x => new Blob([JSON.stringify(x)]).size;
const mb = n => !n ? '0 KB' : n < 1024 * 1024 ? Math.max(1, Math.round(n / 1024)) + ' KB' : n < 1024 ** 3 ? (n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0) + ' MB' : (n / 1024 ** 3).toFixed(1) + ' GB';

async function storageItems() {
  const items = [];
  for (const s of await db.allStudies()) {
    const listen = isListen(s);
    items.push({
      kind: listen ? 'listen' : 'study', id: s.id, size: sizeOf(s), when: Math.max(s.updated || 0, s.created || 0),
      title: listen ? (s.title || (s.passage && s.passage.reference) || 'Sermon notes') : s.title,
      sub: listen ? [s.preacher, s.date].filter(Boolean).join(' · ') : [s.passage && s.passage.reference !== s.title ? s.passage.reference : '', s.preached ? 'preached ' + s.preached : ''].filter(Boolean).join(' · '),
      pinned: !!s.pinned,
    });
  }
  let decks = [];
  try { decks = await db.allDecks(); } catch {}
  for (const d of decks) {
    const f = await db.getDeckFile(d.id).catch(() => null);
    items.push({ kind: 'script', id: d.id, size: (f ? f.size : 0) + sizeOf(d), when: Math.max(d.opened || 0, d.created || 0), title: d.name, sub: `${d.pages} page${d.pages === 1 ? '' : 's'}` });
  }
  return items.sort((a, b) => a.when - b.when);
}

async function renderStorage() {
  const box = $('storageLine');
  const items = await storageItems();
  const sum = k => items.filter(i => i.kind === k).reduce((n, i) => n + i.size, 0);
  const count = k => items.filter(i => i.kind === k).length;
  const cloud = sum('study') + sum('listen');
  const pct = Math.min(100, Math.round(cloud / CLOUD_LIMIT * 100));
  let device = '';
  try {
    const est = navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate() : null;
    if (est && est.usage) device = `This iPad: ${mb(est.usage)} used by Let’s Preach${est.quota ? `, of about ${mb(est.quota)} it may use` : ''}.`;
  } catch {}
  const syncing = settings.workerUrl && $('syncCodeInput').value.trim();
  box.innerHTML = `<div class="storage-rows">
      <span><b>Studies</b> ${count('study')} · ${mb(sum('study'))}</span>
      <span><b>Sermon notes</b> ${count('listen')} · ${mb(sum('listen'))}</span>
      <span><b>Scripts</b> ${count('script') ? `${count('script')} · ${mb(sum('script'))}` : 'none'}</span>
    </div>
    ${syncing ? `<div class="storage-cloud${pct >= 80 ? ' warn' : ''}"><div class="storage-bar"><i style="width:${pct}%"></i></div>
      <p class="hint">Daily cloud backup: ${mb(cloud)} of the 25 MB Cloudflare allows in one backup (${pct}%).${pct >= 80 ? ' Getting close. Clear out old studies or notes, or ask for the Worker to be updated to handle more.' : ''} Scripts are not in the cloud backup.</p></div>` : ''}
    ${device ? `<p class="hint">${device}</p>` : ''}`;
}

let clearState = { items: [], picked: new Set(), type: 'all' };
$('clearOldBtn').addEventListener('click', async () => {
  clearState = { items: await storageItems(), picked: new Set(), type: 'all' };
  renderClear();
  $('clearDialog').showModal();
});

function renderClear() {
  const { items, picked, type } = clearState;
  document.querySelectorAll('#clearType button').forEach(b => b.classList.toggle('active', b.dataset.type === type));
  const shown = items.filter(i => type === 'all' || i.kind === type);
  const label = { study: 'Study', listen: 'Notes', script: 'Script' };
  const ul = $('clearList');
  ul.innerHTML = shown.length ? '' : '<li class="hint">Nothing here.</li>';
  for (const i of shown) {
    const li = document.createElement('li');
    li.innerHTML = `<label><input type="checkbox"><span class="clear-kind ${i.kind}">${label[i.kind]}</span>
      <span class="clear-main"><b></b><em></em></span><span class="clear-when"></span><span class="clear-size">${mb(i.size)}</span></label>`;
    li.querySelector('b').textContent = i.title + (i.pinned ? ' (pinned)' : '');
    li.querySelector('em').textContent = i.sub;
    li.querySelector('.clear-when').textContent = i.when ? new Date(i.when).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '';
    const cb = li.querySelector('input');
    cb.checked = picked.has(i.kind + ':' + i.id);
    cb.addEventListener('change', () => { cb.checked ? picked.add(i.kind + ':' + i.id) : picked.delete(i.kind + ':' + i.id); clearSummary(); });
    ul.appendChild(li);
  }
  clearSummary();
}

function clearSummary() {
  const sel = clearState.items.filter(i => clearState.picked.has(i.kind + ':' + i.id));
  $('clearSummary').textContent = sel.length ? `${sel.length} ticked · ${mb(sel.reduce((n, i) => n + i.size, 0))} would be freed.` : 'Tick what you no longer need.';
  $('clearDelete').disabled = !sel.length;
  $('clearDelete').querySelector('span').textContent = sel.length ? `Delete ${sel.length}` : 'Delete';
}

document.querySelectorAll('#clearType button').forEach(b => b.addEventListener('click', () => { clearState.type = b.dataset.type; renderClear(); }));
document.querySelectorAll('#clearDialog [data-age]').forEach(b => b.addEventListener('click', () => {
  const cutoff = Date.now() - +b.dataset.age * 864e5;
  let n = 0;
  for (const i of clearState.items) {
    if ((clearState.type === 'all' || i.kind === clearState.type) && i.when < cutoff && !i.pinned) { clearState.picked.add(i.kind + ':' + i.id); n++; }
  }
  renderClear();
  if (!n) toast('Nothing that old' + (clearState.type === 'all' ? '' : ' here'));
}));
$('clearNone').addEventListener('click', () => { clearState.picked.clear(); renderClear(); });
$('clearBackup').addEventListener('click', () => $('exportBtn').click());
$('clearDelete').addEventListener('click', async () => {
  const sel = clearState.items.filter(i => clearState.picked.has(i.kind + ':' + i.id));
  if (!sel.length || !confirm(`Delete ${sel.length} item${sel.length === 1 ? '' : 's'} (${mb(sel.reduce((n, i) => n + i.size, 0))})? This cannot be undone unless you have a backup.`)) return;
  for (const i of sel) {
    if (i.kind === 'script') await db.deleteDeck(i.id).catch(() => {});
    else { await db.deleteStudy(i.id); sync.recordDelete(i.id); }
  }
  sync.schedule(2000);
  toast(`Deleted ${sel.length} item${sel.length === 1 ? '' : 's'}`);
  clearState = { items: await storageItems(), picked: new Set(), type: clearState.type };
  renderClear();
  renderStorage();
  renderLibrary();
});

// ---------- study view ----------

async function openStudy(id) {
  const s = await db.getStudy(id);
  if (!s) return;
  study = s;
  // Studies from before the letters option: keep their text exactly where it was.
  if (study.layout && study.layout.markers === undefined) study.layout.markers = !!study.layout.footnotes;
  study.layout = { ...DEFAULT_LAYOUT, ...study.layout };
  study.notes = study.notes || [];
  study.spots = study.spots || [];
  study.outline = { ...emptyOutline(), ...(study.outline || {}) };
  study.tags = study.tags || [];
  undoStack = []; redoStack = [];
  updateUndoButtons();

  $('library').hidden = true;
  $('study').hidden = false;
  $('studyTitle').value = study.title;
  $('studyTitle').readOnly = true;
  renderPassage();
  renderNotes();
  ink.setStrokes(study.strokes || []);
  scroller.scrollTop = 0;
  relayout();
  marks.setStudy(study);
  // After word study has been used once, keep the book's Greek or Hebrew ready offline.
  if (prefs.wordStudyUsed) { const ref = study.passage.reference; setTimeout(() => wordStudy.warm(ref), 5000); }
  setTool(prefs.tool);
  sheet.render();
}

function renderPassage() {
  const p = study.passage;
  const L = study.layout;
  let html = '';
  if (p.source !== 'blank') {
    html += `<div class="ref-version">${esc(p.version || 'Passage')}</div><div class="ref-heading">${esc(p.reference)}</div><span class="ref-dash"></span>`;
    p.parts.forEach((part, i) => {
      if (p.parts.length > 1 && part.ref) html += `<h4 class="part-ref">${esc(part.ref)}</h4>`;
      html += part.html;
    });
    if (p.footnotes && p.footnotes.length) {
      html += `<div class="footnotes"><strong>Footnotes</strong><ol>${p.footnotes.map(f => `<li>${esc(typeof f === 'string' ? f : f.text)}</li>`).join('')}</ol></div>`;
    }
    if (p.copyright) html += `<div class="copyright">${esc(p.copyright)}</div>`;
  }
  passageEl.innerHTML = html;
  const m = MARGINS[L.margin] || MARGINS.right;
  passageEl.style.fontSize = L.font + 'px';
  passageEl.style.lineHeight = L.spacing;
  passageEl.style.marginLeft = m.left + 'px';
  passageEl.style.width = m.width + 'px';
  passageEl.classList.toggle('no-verses', !L.verses);
  passageEl.classList.toggle('no-headings', !L.headings);
  passageEl.classList.toggle('no-footnotes', !L.footnotes);
  passageEl.classList.toggle('no-markers', !L.markers);
  marks.invalidate();
}

function relayout() {
  if (!study) return;
  const fit = scroller.clientWidth / PAGE_W;
  const scale = fit * prefs.zoom;
  const notesBottom = study.notes.reduce((m, n) => Math.max(m, n.y + 200), 0);
  const pageH = Math.ceil(Math.max(
    passageEl.offsetHeight + study.extraSpace,
    ink.maxInkY() + 500,
    notesBottom + 300,
    scroller.clientHeight / scale,
  ));
  page.style.transform = `scale(${scale})`;
  page.style.height = pageH + 'px';
  pageBox.style.width = PAGE_W * scale + 'px';
  pageBox.style.height = pageH * scale + 'px';
  ink.layout(scale, pageH);
}

new ResizeObserver(() => relayout()).observe(scroller);
new ResizeObserver(() => { relayout(); if (study) { marks.invalidate(); marks.render(); } }).observe(passageEl);
document.fonts && document.fonts.ready.then(() => { relayout(); if (study) { marks.invalidate(); marks.render(); } });

$('backBtn').addEventListener('click', showLibrary);
$('studyTitle').addEventListener('input', () => { study.title = $('studyTitle').value.trim() || 'Untitled'; scheduleSave(); });
$('studyTitle').addEventListener('keydown', e => { if (e.key === 'Enter') e.target.blur(); });

// The title only becomes editable when tapped. While it is read-only, iPadOS Scribble
// cannot write into it, so a Pencil tap on a nearby colour or tool never lands as a
// dot or dash in the title.
(() => {
  const t = $('studyTitle');
  const edit = () => {
    if (!t.readOnly) return;
    t.readOnly = false;
    t.focus();
    const n = t.value.length;
    try { t.setSelectionRange(n, n); } catch {}
  };
  t.addEventListener('click', edit);
  t.addEventListener('blur', () => { t.readOnly = true; });
})();

// Pencil taps in the toolbars go straight to the button under the tip. Stopping the
// touch also stops Scribble from treating the tap as handwriting.
let penClickAt = -1e9, penClickEl = null;
for (const bar of [$('toolbar'), $('spotBar')]) {
  bar.addEventListener('touchstart', e => {
    if (e.target.closest('input:not([readonly]), select, textarea')) return;
    if ([...e.changedTouches].some(t => t.touchType === 'stylus')) e.preventDefault();
  }, { passive: false });
  bar.addEventListener('pointerup', e => {
    if (e.pointerType !== 'pen') return;
    const el = e.target.closest('button, input[readonly]');
    if (!el || el.disabled) return;
    penClickAt = performance.now();
    penClickEl = el;
    el.click();
  });
  // If the browser also sends its own click for that tap, ignore the duplicate.
  bar.addEventListener('click', e => {
    if (e.isTrusted && penClickEl && e.target.closest('button, input') === penClickEl && performance.now() - penClickAt < 400) {
      e.stopPropagation(); e.preventDefault();
    }
    penClickEl = null;
  }, true);
}
$('undoBtn').addEventListener('click', undo);
$('redoBtn').addEventListener('click', redo);

// ---------- tools ----------

// Split mode: tap a verse on the page to split the passage there (or join it again).
function setSplitMode(on) {
  if (on) {
    ink.clearSelection();
    ink.tool = 'split';
    document.querySelectorAll('.tool').forEach(b => b.classList.remove('active'));
    $('spotBar').hidden = true;
    $('colorGroup').hidden = $('sizeGroup').hidden = true;
    scroller.classList.add('allow-pan');
    $('study').classList.add('split-mode');
    toast('Tap the verse on the page where a point ends. Tap again to join.');
  } else if (ink.tool === 'split') {
    $('study').classList.remove('split-mode');
    setTool(prefs.tool);
  }
  sheet.syncSplitButton();
}

function setTool(tool) {
  if (!document.querySelector(`.tool[data-tool="${tool}"]`)) tool = 'pen';
  $('study').classList.remove('split-mode');
  prefs.tool = tool;
  savePrefs();
  document.querySelectorAll('.tool').forEach(b => b.classList.toggle('active', b.dataset.tool === tool));
  $('study').classList.toggle('text-mode', tool === 'text');
  scroller.classList.toggle('allow-pan', tool === 'hand' || tool === 'text' || tool === 'spot');
  if (tool !== 'lasso') ink.clearSelection();
  $('spotBar').hidden = tool !== 'spot';
  if (tool === 'spot') renderSpotBar();
  $('menuPanel').hidden = true;
  if (tool !== 'text' && document.activeElement && document.activeElement.classList.contains('note')) document.activeElement.blur();
  ink.tool = tool;
  closePenPop();
  sheet.syncSplitButton();
  renderColors();
  renderSizes();
  applyToolStyle();
}

// Shapes share the pen's colour and thickness; the lasso shows the pen colours to recolour a selection.
const paletteKey = t => (t === 'shape' || t === 'lasso' ? 'pen' : t);

function applyToolStyle() {
  const t = paletteKey(prefs.tool);
  if (PALETTES[t]) ink.color = prefs.color[t];
  if (SIZES[t]) ink.size = SIZES[t][prefs.size[t]] ?? SIZES[t][1];
  ink.shapeKind = prefs.shapeKind;
  ink.penStyle = prefs.penStyle || 'fountain';
  renderQuick();
  document.querySelector('.tool[data-tool="highlighter"]').style.setProperty('--tool-color', prefs.color.highlighter);
}

function renderColors() {
  const g = $('colorGroup');
  g.innerHTML = '';
  const lasso = prefs.tool === 'lasso';
  const t = paletteKey(prefs.tool);
  const pal = PALETTES[t];
  g.hidden = !pal;
  if (!pal) return;
  pal.forEach(c => {
    const b = document.createElement('button');
    b.className = 'swatch' + (!lasso && prefs.color[t] === c ? ' active' : '');
    b.style.background = c;
    b.setAttribute('aria-label', (lasso ? 'Recolour selection ' : 'Colour ') + c);
    b.addEventListener('click', () => {
      if (lasso) { if (!ink.recolorSelection(c)) toast('Draw a loop around some ink first, then pick a colour'); return; }
      pickColor(t, c); renderColors();
      const n = document.activeElement;
      if (t === 'text' && n && n.classList.contains('note')) updateNoteStyle(n.closest('.note-wrap').dataset.id, { color: c });
    });
    g.appendChild(b);
  });
}

// The three colours you used last for this tool, kept to hand in the toolbar (as
// GoodNotes does); the full palette, thickness and pen type sit behind the pen button.
function pickColor(t, c) {
  prefs.color[t] = c;
  prefs.recent = prefs.recent || {};
  prefs.recent[t] = [c, ...(prefs.recent[t] || []).filter(x => x !== c)].slice(0, 3);
  savePrefs(); applyToolStyle();
}

function renderQuick() {
  const box = $('quickColors');
  const lasso = prefs.tool === 'lasso';
  const t = paletteKey(prefs.tool);
  const pal = PALETTES[t];
  $('quickGroup').hidden = !pal && !SIZES[t];
  box.innerHTML = '';
  if (pal && !lasso) {
    const recent = [...(prefs.recent && prefs.recent[t] || []), prefs.color[t], ...pal].filter((c, i, a) => a.indexOf(c) === i).slice(0, 3);
    for (const c of recent) {
      const b = document.createElement('button');
      b.className = 'swatch' + (prefs.color[t] === c ? ' active' : '');
      b.style.background = c;
      b.setAttribute('aria-label', 'Colour ' + c);
      b.addEventListener('click', () => {
        pickColor(t, c);
        const n = document.activeElement;
        if (t === 'text' && n && n.classList.contains('note')) updateNoteStyle(n.closest('.note-wrap').dataset.id, { color: c });
        if (!$('penPop').hidden) renderColors();
      });
      box.appendChild(b);
    }
  }
  const dot = $('penDot');
  dot.style.background = lasso ? 'conic-gradient(#c62828, #ffd400, #2e7d32, #2f5d8a, #6a1b9a, #c62828)' : (prefs.color[t] || 'var(--ink)');
  const i = prefs.size[t] ?? 1;
  dot.style.setProperty('--d', (lasso || !SIZES[t] ? 18 : 10 + i * 3) + 'px');
}

function openPenPop() {
  const pop = $('penPop'), btn = $('penBtn');
  renderColors(); renderSizes();
  const t = paletteKey(prefs.tool);
  $('colorLabel').textContent = prefs.tool === 'lasso' ? 'Recolour the selection' : 'Colour';
  $('sizeLabel').hidden = $('sizeGroup').hidden;
  $('sizeLabel').textContent = prefs.tool === 'shape' ? 'Shape and thickness' : t === 'text' ? 'Size' : 'Thickness';
  $('penStyleRow').hidden = prefs.tool !== 'pen';
  document.querySelectorAll('#penStyle button').forEach(b => b.classList.toggle('active', b.dataset.style === (prefs.penStyle || 'fountain')));
  pop.hidden = false;
  btn.setAttribute('aria-expanded', 'true');
  const r = btn.getBoundingClientRect(), w = pop.offsetWidth;
  pop.style.left = Math.max(12, Math.min(window.innerWidth - w - 12, r.left + r.width / 2 - w / 2)) + 'px';
  pop.style.top = r.bottom + 10 + 'px';
}
function closePenPop() { $('penPop').hidden = true; $('penBtn').setAttribute('aria-expanded', 'false'); }
$('penBtn').addEventListener('click', () => ($('penPop').hidden ? openPenPop() : closePenPop()));
document.addEventListener('pointerdown', e => {
  if (!$('penPop').hidden && !e.target.closest('#penPop, #penBtn')) closePenPop();
}, true);
document.querySelectorAll('#penStyle button').forEach(b => b.addEventListener('click', () => {
  prefs.penStyle = b.dataset.style; savePrefs(); applyToolStyle();
  document.querySelectorAll('#penStyle button').forEach(x => x.classList.toggle('active', x === b));
}));

function renderSizes() {
  const g = $('sizeGroup');
  g.innerHTML = '';
  if (prefs.tool === 'lasso') { g.hidden = true; return; }
  const t = paletteKey(prefs.tool);
  const sizes = SIZES[t];
  g.hidden = !sizes;
  if (!sizes) return;
  if (prefs.tool === 'shape') {
    for (const [kind, icon] of Object.entries(SHAPES)) {
      const b = document.createElement('button');
      b.className = 'size-btn kind' + (prefs.shapeKind === kind ? ' active' : '');
      b.innerHTML = `<svg viewBox="0 0 24 24">${icon}</svg>`;
      b.setAttribute('aria-label', kind[0].toUpperCase() + kind.slice(1));
      b.title = b.getAttribute('aria-label');
      b.addEventListener('click', () => { prefs.shapeKind = kind; savePrefs(); applyToolStyle(); renderSizes(); });
      g.appendChild(b);
    }
    const sep = document.createElement('span');
    sep.className = 'tb-sep';
    g.appendChild(sep);
  }
  sizes.forEach((sz, i) => {
    const b = document.createElement('button');
    b.className = 'size-btn' + (prefs.size[t] === i ? ' active' : '');
    const d = t === 'pen' ? Math.round(3 + sz * 2.3) : 6 + i * 3;
    b.innerHTML = t === 'text' ? `<b style="font-size:${[13, 17, 22][i]}px">A</b>` : `<span style="width:${d}px;height:${d}px"></span>`;
    b.setAttribute('aria-label', t === 'text' ? ['Small', 'Medium', 'Large'][i] : `Thickness ${i + 1} of ${sizes.length}`);
    b.addEventListener('click', () => {
      prefs.size[t] = i; savePrefs(); applyToolStyle(); renderSizes();
      const n = document.activeElement;
      if (t === 'text' && n && n.classList.contains('note')) updateNoteStyle(n.closest('.note-wrap').dataset.id, { size: sz });
    });
    g.appendChild(b);
  });
}

document.querySelectorAll('.tool').forEach(b => b.addEventListener('click', () => setTool(b.dataset.tool)));

$('rulerBtn').addEventListener('click', () => {
  const on = ruler.toggle();
  $('rulerBtn').classList.toggle('on', on);
  $('rulerBtn').setAttribute('aria-pressed', on);
  if (on && !['pen', 'highlighter'].includes(prefs.tool)) setTool('pen');
  if (on) toast('Drag the ruler with one finger, turn it with two. Draw along its edge.');
});
$('outlineBtn').addEventListener('click', () => sheet.toggle());

// Scroll a verse into view (from the Observe tab) and flash its number.
function goToVerse(key) {
  const v = walkVerses(passageEl, study.passage.reference).find(x => x.key === key);
  if (!v) return;
  const r = v.el.getBoundingClientRect(), sr = scroller.getBoundingClientRect();
  scroller.scrollTo({ top: scroller.scrollTop + r.top - sr.top - sr.height * 0.3, behavior: 'smooth' });
  v.el.classList.remove('flash');
  void v.el.offsetWidth;
  v.el.classList.add('flash');
  setTimeout(() => v.el.classList.remove('flash'), 2200);
}

// ---------- word spotting ----------

function setSpots(next, connectives = study.connectives) {
  const prev = { spots: study.spots.slice(), connectives: !!study.connectives };
  const after = { spots: next, connectives: !!connectives };
  const apply = st => { study.spots = st.spots.slice(); study.connectives = st.connectives; marks.render(); renderSpotBar(); scheduleSave(); };
  apply(after);
  pushAction({ undo: () => apply(prev), redo: () => apply(after) });
}

function spotWordAt(x, y) {
  if (ink.tool === 'split') {
    const key = marks.verseAt(x, y);
    if (key) sheet.splitAtKey(key);
    return;
  }
  const w = marks.wordAt(x, y);
  if (!w) return;
  if (prefs.spotMode === 'study') {
    const r = page.getBoundingClientRect(), k = r.width / PAGE_W;
    const anchor = { left: r.left + w.x * k, top: r.top + w.y * k, right: r.left + (w.x + w.w) * k, bottom: r.top + (w.y + w.h) * k };
    if (!prefs.wordStudyUsed) { prefs.wordStudyUsed = true; savePrefs(); }
    wordStudy.open({ word: w, node: w.node, all: marks.words() }, anchor, passageEl);
    return;
  }
  toggleSpot(w.norm, w.lower === 'god' || w.lower === 'lord' ? w.text : w.lower);
}

function toggleSpot(norm, label) {
  if (study.spots.some(s => s.norm === norm)) { setSpots(study.spots.filter(s => s.norm !== norm)); return; }
  const used = new Set(study.spots.map(s => s.color));
  const color = SPOT_COLORS.find(c => !used.has(c)) || SPOT_COLORS[study.spots.length % SPOT_COLORS.length];
  setSpots([...study.spots, { norm, label, color }]);
  const n = marks.count(norm);
  toast(`“${label}” appears ${n === 1 ? 'once' : n === 2 ? 'twice' : n + ' times'}`);
}

function renderSpotBar() {
  if (!study || $('spotBar').hidden) return;
  const chips = $('spotChips');
  chips.innerHTML = '';
  for (const sp of study.spots) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'spot-chip';
    b.style.setProperty('--c', sp.color);
    b.innerHTML = `<span></span><span class="n">${marks.count(sp.norm)}</span><span class="x" aria-hidden="true">×</span>`;
    b.firstChild.textContent = sp.label;
    b.setAttribute('aria-label', `Stop spotting ${sp.label}`);
    b.addEventListener('click', () => toggleSpot(sp.norm, sp.label));
    chips.appendChild(b);
  }
  $('connBtn').setAttribute('aria-pressed', !!study.connectives);
  const sug = $('spotSuggest');
  sug.innerHTML = '';
  const reps = marks.repeats();
  $('repeatLabel').hidden = !reps.length;
  for (const r of reps) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'spot-chip suggest';
    b.innerHTML = `<span></span><span class="n">${r.n}</span>`;
    b.firstChild.textContent = r.label;
    b.addEventListener('click', () => toggleSpot(r.norm, r.label));
    sug.appendChild(b);
  }
  $('spotClear').hidden = !(study.spots.length || study.connectives);
}
function syncSpotMode() {
  const mode = prefs.spotMode === 'study' ? 'study' : 'repeat';
  document.querySelectorAll('#spotMode button').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
  $('spotBar').classList.toggle('study-mode', mode === 'study');
  $('spotHint').textContent = mode === 'study' ? 'Tap a word to see the Greek or Hebrew behind it' : 'Tap a word to box every repeat';
}
document.querySelectorAll('#spotMode button').forEach(b => b.addEventListener('click', () => {
  prefs.spotMode = b.dataset.mode; savePrefs(); syncSpotMode();
  if (prefs.spotMode === 'study') toast('Tap any word in the passage');
}));
syncSpotMode();
$('connBtn').addEventListener('click', () => setSpots(study.spots.slice(), !study.connectives));
$('spotClear').addEventListener('click', () => setSpots([], false));

// ---------- text boxes ----------

function renderNotes() {
  notesEl.innerHTML = '';
  study.notes.forEach(n => notesEl.appendChild(noteEl(n)));
}

function noteEl(n) {
  const wrap = document.createElement('div');
  wrap.className = 'note-wrap';
  wrap.dataset.id = n.id;
  wrap.style.left = n.x + 'px';
  wrap.style.top = n.y + 'px';
  const box = document.createElement('div');
  box.className = 'note';
  try { box.contentEditable = 'plaintext-only'; } catch { box.contentEditable = 'true'; }
  if (box.contentEditable !== 'plaintext-only') box.contentEditable = 'true';
  box.textContent = n.text;
  box.style.color = n.color;
  box.style.fontSize = n.size + 'px';
  const del = document.createElement('button');
  del.className = 'note-del';
  del.textContent = '×';
  del.setAttribute('aria-label', 'Delete text box');
  const grip = document.createElement('div');
  grip.className = 'note-grip';
  wrap.append(grip, box, del);

  let before = n.text;
  box.addEventListener('focus', () => { before = noteById(n.id)?.text ?? ''; });
  box.addEventListener('input', () => { const m = noteById(n.id); if (m) { m.text = box.innerText; scheduleSave(); sheet.rescan(); } });
  box.addEventListener('blur', () => {
    const m = noteById(n.id);
    if (!m) return;
    const text = box.innerText.replace(/\n+$/, '');
    m.text = text;
    if (m.isNew) {
      delete m.isNew;
      if (!text.trim()) { removeNote(m.id); return; }
      const copy = { ...m };
      pushAction({ undo: () => removeNote(copy.id), redo: () => addNote({ ...copy }) });
    } else if (text !== before) {
      const was = before;
      if (!text.trim()) {
        const copy = { ...m, text: was };
        removeNote(m.id);
        pushAction({ undo: () => addNote({ ...copy }), redo: () => removeNote(copy.id) });
      } else {
        pushAction({ undo: () => setNoteText(m.id, was), redo: () => setNoteText(m.id, text) });
      }
    }
    scheduleSave();
  });

  del.addEventListener('click', () => {
    const m = noteById(n.id);
    if (!m) return;
    const copy = { ...m };
    delete copy.isNew;
    removeNote(m.id);
    if (copy.text.trim()) pushAction({ undo: () => addNote({ ...copy }), redo: () => removeNote(copy.id) });
  });

  grip.addEventListener('pointerdown', e => {
    e.preventDefault(); e.stopPropagation();
    grip.setPointerCapture(e.pointerId);
    const m = noteById(n.id);
    const start = { x: m.x, y: m.y, cx: e.clientX, cy: e.clientY };
    const move = ev => {
      m.x = Math.round(start.x + (ev.clientX - start.cx) / ink.scale);
      m.y = Math.round(start.y + (ev.clientY - start.cy) / ink.scale);
      wrap.style.left = m.x + 'px'; wrap.style.top = m.y + 'px';
    };
    const up = () => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      grip.removeEventListener('pointercancel', up);
      const from = { x: start.x, y: start.y }, to = { x: m.x, y: m.y };
      if (from.x !== to.x || from.y !== to.y) {
        pushAction({ undo: () => moveNote(m.id, from), redo: () => moveNote(m.id, to) });
        scheduleSave();
        relayout();
      }
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
    grip.addEventListener('pointercancel', up);
  });
  return wrap;
}

const noteById = id => study.notes.find(n => n.id === id);
const noteWrap = id => notesEl.querySelector(`.note-wrap[data-id="${id}"]`);

function createNote(x, y) {
  const t = 'text';
  const n = {
    id: 'n' + Date.now().toString(36),
    x: Math.round(x), y: Math.round(y - 16),
    text: '', color: prefs.color[t], size: SIZES[t][prefs.size[t]], isNew: true,
  };
  study.notes.push(n);
  const el = noteEl(n);
  notesEl.appendChild(el);
  el.querySelector('.note').focus();
}
function addNote(n) { study.notes.push(n); notesEl.appendChild(noteEl(n)); scheduleSave(); relayout(); }
function removeNote(id) {
  study.notes = study.notes.filter(n => n.id !== id);
  const w = noteWrap(id); if (w) w.remove();
  scheduleSave();
}
function setNoteText(id, text) {
  const n = noteById(id); if (!n) return;
  n.text = text; const w = noteWrap(id); if (w) w.querySelector('.note').textContent = text;
}
function moveNote(id, { x, y }) {
  const n = noteById(id); if (!n) return;
  n.x = x; n.y = y; const w = noteWrap(id); if (w) { w.style.left = x + 'px'; w.style.top = y + 'px'; }
}
function updateNoteStyle(id, patch) {
  const n = noteById(id); if (!n) return;
  Object.assign(n, patch);
  const box = noteWrap(id).querySelector('.note');
  box.style.color = n.color; box.style.fontSize = n.size + 'px';
  scheduleSave();
}

// ---------- page options panel ----------

$('menuBtn').addEventListener('click', () => {
  const p = $('menuPanel');
  p.hidden = !p.hidden;
  if (!p.hidden) syncPanel();
});
$('menuClose').addEventListener('click', () => { $('menuPanel').hidden = true; });

function syncPanel() {
  const L = study.layout;
  $('seriesInput').value = study.series || '';
  $('tagsInput').value = (study.tags || []).join(', ');
  $('preachedInput').value = study.preached || '';
  prepStudies().then(all => {
    $('seriesList').innerHTML = [...new Set(all.map(s => s.series).filter(Boolean))].sort().map(x => `<option value="${esc(x)}">`).join('');
  });
  $('fingerDraw').checked = prefs.fingerDraw;
  $('snapShapes').checked = prefs.snapShapes;
  $('scribbleErase').checked = prefs.scribbleErase;
  document.querySelectorAll('#smoothSeg button').forEach(b => b.classList.toggle('active', +b.dataset.smooth === prefs.smoothing));
  $('optVerses').checked = L.verses;
  $('optHeadings').checked = L.headings;
  $('optFootnotes').checked = L.footnotes;
  $('optMarkers').checked = L.markers;
  document.querySelectorAll('#spacingSeg button').forEach(b => b.classList.toggle('active', +b.dataset.spacing === L.spacing));
  document.querySelectorAll('#marginSeg button').forEach(b => b.classList.toggle('active', b.dataset.margin === L.margin));
  $('layoutWarn').hidden = !(ink.strokes.length || study.notes.length);
}

function changeLayout(patch) {
  const prev = { ...study.layout };
  study.layout = { ...study.layout, ...patch };
  const next = { ...study.layout };
  const apply = L => { study.layout = { ...L }; renderPassage(); relayout(); syncPanel(); scheduleSave(); };
  apply(next);
  pushAction({ undo: () => apply(prev), redo: () => apply(next) });
}

$('seriesInput').addEventListener('input', e => { study.series = e.target.value.trim(); scheduleSave(); });
$('tagsInput').addEventListener('input', e => {
  study.tags = [...new Set(e.target.value.split(',').map(t => t.trim().replace(/^#/, '')).filter(Boolean))];
  scheduleSave();
});
$('preachedInput').addEventListener('change', e => { study.preached = e.target.value || ''; scheduleSave(); if (sheet.tab === 'plan') sheet.render(); });

document.querySelectorAll('[data-font]').forEach(b => b.addEventListener('click', () => {
  const f = Math.max(16, Math.min(44, study.layout.font + 2 * +b.dataset.font));
  if (f !== study.layout.font) changeLayout({ font: f });
}));
document.querySelectorAll('[data-spacing]').forEach(b => b.addEventListener('click', () => changeLayout({ spacing: +b.dataset.spacing })));
document.querySelectorAll('[data-margin]').forEach(b => b.addEventListener('click', () => changeLayout({ margin: b.dataset.margin })));
$('optVerses').addEventListener('change', e => changeLayout({ verses: e.target.checked }));
$('optHeadings').addEventListener('change', e => changeLayout({ headings: e.target.checked }));
$('optFootnotes').addEventListener('change', e => changeLayout({ footnotes: e.target.checked }));
$('optMarkers').addEventListener('change', e => changeLayout({ markers: e.target.checked }));

// A finger tap on a footnote or cross-reference letter, or on a verse number, shows its card.
passageEl.addEventListener('click', e => {
  const el = e.target.closest('sup.fn, sup.xr, sup.versenum, .chapternum');
  if (!el || !study || ink.tool === 'split') return;
  if (e.pointerType === 'mouse' && !['hand', 'text', 'spot'].includes(ink.tool)) return; // a mouse click there was drawing
  const v = el.matches('sup.versenum, .chapternum') ? walkVerses(passageEl, study.passage.reference).find(x => x.el === el) : null;
  refs.tapped(el, v && v.key);
});

// ---------- two-finger gestures, as in GoodNotes ----------
// Pinch to zoom the page around your fingers; tap with two fingers to undo, three to redo.
// The Pencil keeps writing throughout, and one finger still scrolls.
const ZOOM_MIN = 0.6, ZOOM_MAX = 2.5;
let gest = null;
const fingersOf = e => [...e.touches].filter(t => t.touchType !== 'stylus');
const spread = f => Math.hypot(f[0].clientX - f[1].clientX, f[0].clientY - f[1].clientY);
const midOf = f => ({ x: (f[0].clientX + f[1].clientX) / 2, y: (f[0].clientY + f[1].clientY) / 2 });
scroller.addEventListener('touchstart', e => {
  const f = fingersOf(e);
  if (!study || f.length < 2 || ink.penDown || ink.tool === 'text') return;
  if (!gest) {
    const pb = pageBox.getBoundingClientRect();
    gest = { t0: performance.now(), n: f.length, moved: false, d0: spread(f), m0: midOf(f), m: midOf(f), r: 1, zoom0: prefs.zoom, s0: ink.scale, pb };
  } else gest.n = Math.max(gest.n, f.length);
  ink.cancelStroke();
  e.preventDefault();
}, { passive: false, capture: true });
scroller.addEventListener('touchmove', e => {
  if (!gest) return;
  const f = fingersOf(e);
  if (f.length < 2) return;
  e.preventDefault();
  const m = midOf(f);
  const r = Math.max(ZOOM_MIN / gest.zoom0, Math.min(ZOOM_MAX / gest.zoom0, spread(f) / gest.d0));
  if (!gest.moved && (Math.abs(r - 1) > 0.04 || Math.hypot(m.x - gest.m0.x, m.y - gest.m0.y) > 12)) gest.moved = true;
  if (!gest.moved || gest.n > 2) return;
  gest.r = r; gest.m = m;
  // Show the zoom straight away with a transform; the page is re-laid out when you lift.
  pageBox.style.transformOrigin = `${gest.m0.x - gest.pb.left}px ${gest.m0.y - gest.pb.top}px`;
  pageBox.style.transform = `translate(${m.x - gest.m0.x}px, ${m.y - gest.m0.y}px) scale(${r})`;
}, { passive: false, capture: true });
const endGesture = e => {
  if (!gest || fingersOf(e).length) return;
  const g = gest; gest = null;
  pageBox.style.transform = ''; pageBox.style.transformOrigin = '';
  if (!g.moved) {
    if (performance.now() - g.t0 < 350) { if (g.n === 2) { undo(); toast('Undo'); } else if (g.n >= 3) { redo(); toast('Redo'); } }
    return;
  }
  if (g.n > 2 || Math.abs(g.r - 1) < 0.02) return;
  // Keep the spot under your fingers in place at the new zoom.
  const px = (g.m0.x - g.pb.left) / g.s0, py = (g.m0.y - g.pb.top) / g.s0;
  prefs.zoom = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Math.abs(g.zoom0 * g.r - 1) < 0.05 ? 1 : g.zoom0 * g.r));
  savePrefs();
  relayout();
  const sr = scroller.getBoundingClientRect(), s1 = ink.scale;
  scroller.scrollLeft = pageBox.offsetLeft + px * s1 - (g.m.x - sr.left);
  scroller.scrollTop = pageBox.offsetTop + py * s1 - (g.m.y - sr.top);
  toast(prefs.zoom === 1 ? 'Fit to width' : Math.round(prefs.zoom * 100) + '%');
};
scroller.addEventListener('touchend', endGesture, { capture: true });
scroller.addEventListener('touchcancel', endGesture, { capture: true });
scroller.addEventListener('gesturestart', e => e.preventDefault());

document.querySelectorAll('[data-zoom]').forEach(b => b.addEventListener('click', () => {
  const d = +b.dataset.zoom;
  const anchor = scroller.scrollTop / ink.scale;
  prefs.zoom = d === 0 ? 1 : Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, prefs.zoom * (d > 0 ? 1.2 : 1 / 1.2)));
  savePrefs();
  relayout();
  scroller.scrollTop = anchor * ink.scale;
}));

$('addSpaceBtn').addEventListener('click', () => {
  study.extraSpace += 1000;
  relayout();
  scheduleSave();
  toast('Added more space at the bottom');
});

$('fingerDraw').addEventListener('change', e => {
  prefs.fingerDraw = e.target.checked;
  savePrefs();
  applyFingerDraw();
});
document.querySelectorAll('[data-smooth]').forEach(b => b.addEventListener('click', () => {
  prefs.smoothing = +b.dataset.smooth;
  ink.smoothing = prefs.smoothing;
  savePrefs();
  syncPanel();
}));
ink.smoothing = prefs.smoothing;
ink.snapShapes = prefs.snapShapes;
ink.scribbleErase = prefs.scribbleErase;
$('scribbleErase').addEventListener('change', e => {
  prefs.scribbleErase = ink.scribbleErase = e.target.checked;
  savePrefs();
});
$('snapShapes').addEventListener('change', e => {
  prefs.snapShapes = ink.snapShapes = e.target.checked;
  savePrefs();
});

function applyFingerDraw() {
  ink.fingerDraw = prefs.fingerDraw;
  scroller.classList.toggle('finger-draw', prefs.fingerDraw);
}
applyFingerDraw();

$('clearInkBtn').addEventListener('click', () => {
  if (!ink.strokes.length) return;
  if (!confirm('Clear all pen and highlighter marks on this page? You can undo this.')) return;
  ink.clearAll();
  $('menuPanel').hidden = true;
});
$('deleteStudyBtn').addEventListener('click', async () => {
  if (!confirm(`Delete "${study.title}"? This cannot be undone.`)) return;
  const id = study.id;
  dontPrepAgain(study);
  study = null;
  await db.deleteStudy(id);
  sync.recordDelete(id);
  showLibrary();
});

// ---------- PDF ----------

async function doExportPdf() {
  if (!study) return;
  $('menuPanel').hidden = true;
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  $('busy').hidden = false;
  try {
    study.rehearsed = Date.now();
    await saveNow();
    marks.render();
    const blob = await exportPdf({ page, passageEl, strokes: ink.strokes, pageH: ink.pageH, title: study.title, marks: marks.items, study });
    const name = (study.title || 'Study').replace(/[\\/:*?"<>|]+/g, '').trim() + '.pdf';
    const file = new File([blob], name, { type: 'application/pdf' });
    $('busy').hidden = true;
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === 'AbortError') return; }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  } catch (err) {
    console.error(err);
    toast('Could not make the PDF');
  } finally {
    $('busy').hidden = true;
  }
}
$('pdfBtn').addEventListener('click', doExportPdf);
$('pdfBtn2').addEventListener('click', doExportPdf);

// ---------- misc ----------

// ---------- preaching from a PDF ----------

const preach = initPreach({ toast, prefs, savePrefs, onClose: () => { if (!study) renderLibrary(); } });

async function renderDecks() {
  let decks = [];
  try { decks = await db.allDecks(); } catch {}
  decks.sort((a, b) => Math.max(b.opened || 0, b.created) - Math.max(a.opened || 0, a.created));
  const ul = $('deckList');
  ul.innerHTML = '';
  $('deckHint').hidden = decks.length > 0;
  $('scTools').hidden = decks.length < 5;
  const q = $('scSearch').value.trim().toLowerCase();
  const shown = decks.filter(d => !q || q.split(/\s+/).every(w => d.name.toLowerCase().includes(w)));
  $('scEmpty').hidden = !(decks.length && !shown.length);
  for (const d of shown) {
    const li = document.createElement('li');
    li.className = 'study-item deck-item';
    const when = new Date(d.opened || d.created).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
    li.innerHTML = `<span class="deck-play"><svg viewBox="0 0 24 24"><path d="M8 5.5v13l10.5-6.5z"/></svg></span>
      <div class="meta"><div class="title"></div><div class="sub"></div></div>
      <button class="ren" aria-label="Rename" title="Rename"><svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/></svg></button>
      <button class="del" aria-label="Remove"><svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 002 2h6a2 2 0 002-2l1-12M9 7V4h6v3"/></svg></button>`;
    li.querySelector('.title').textContent = d.name;
    li.querySelector('.sub').textContent = [`${d.pages} page${d.pages === 1 ? '' : 's'}`, d.studyId ? 'from your study' : 'PDF', (d.opened ? 'opened ' : 'added ') + when].join(' · ');
    // When you preached it, and how long it took.
    const runs = d.preached || [];
    if (runs.length) {
      const last = runs[runs.length - 1];
      const mins = ms => { const t = Math.round(ms / 1000); return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0'); };
      const day = new Date(last.at).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
      const over = last.target ? Math.round(last.ms / 60000 - last.target) : 0;
      const p = document.createElement('div');
      p.className = 'deck-time' + (over > 0 ? ' over' : '');
      p.textContent = `Preached ${day} in ${mins(last.ms)}${last.target ? ` (aim ${last.target}:00${over > 0 ? `, ${over} min over` : ''})` : ''}` +
        (runs.length > 1 ? ` · ${runs.length} times, earlier ${runs.slice(0, -1).slice(-3).reverse().map(r => mins(r.ms)).join(', ')}` : '');
      li.querySelector('.meta').appendChild(p);
    }
    li.addEventListener('click', e => { if (!e.target.closest('.del, .ren')) preach.open(d); });
    li.querySelector('.ren').addEventListener('click', async () => {
      const name = prompt('Name this script', d.name);
      if (!name || !name.trim() || name.trim() === d.name) return;
      d.name = name.trim();
      await db.putDeck(d);
      renderDecks();
    });
    li.querySelector('.del').addEventListener('click', async () => {
      if (!confirm(`Delete the script "${d.name}"? Anything you wrote on it goes too.`)) return;
      await db.deleteDeck(d.id);
      renderDecks();
    });
    ul.appendChild(li);
  }
}

async function importPdf(file) {
  if (!file) return;
  if (!/pdf$/i.test(file.type) && !/\.pdf$/i.test(file.name)) { toast('That is not a PDF'); return; }
  $('busyText').textContent = 'Opening your PDF…';
  $('busy').hidden = false;
  try {
    const deck = await addDeck(file, file.name);
    $('busy').hidden = true;
    await renderDecks();
    preach.open(deck);
  } catch (err) {
    console.error(err);
    toast('Could not read that PDF');
  } finally {
    $('busy').hidden = true;
    $('busyText').textContent = 'Making your PDF…';
  }
}

$('importPdfBtn').addEventListener('click', () => $('pdfFile').click());
$('scSearch').addEventListener('input', renderDecks);
$('pdfFile').addEventListener('change', e => { const f = e.target.files[0]; e.target.value = ''; importPdf(f); });
// Drag a PDF in from the Files app (Split View or Slide Over) onto the home screen.
$('library').addEventListener('dragover', e => { if ([...(e.dataTransfer?.items || [])].some(i => i.kind === 'file')) { e.preventDefault(); $('library').classList.add('dropping'); } });
$('library').addEventListener('dragleave', e => { if (e.target === $('library')) $('library').classList.remove('dropping'); });
$('library').addEventListener('drop', e => {
  e.preventDefault();
  $('library').classList.remove('dropping');
  const f = [...(e.dataTransfer?.files || [])].find(x => /pdf$/i.test(x.type) || /\.pdf$/i.test(x.name));
  if (f) { if (homeMode() !== 'scripts') setHomeMode('scripts'); importPdf(f); } else toast('Drop a PDF to preach from it');
});

// Preach straight from a study: its marked-up page and outline as a PDF.
$('preachStudyBtn').addEventListener('click', async () => {
  if (!study) return;
  $('menuPanel').hidden = true;
  $('busyText').textContent = 'Getting your study ready to preach…';
  $('busy').hidden = false;
  try {
    await saveNow();
    marks.render();
    const blob = await exportPdf({ page, passageEl, strokes: ink.strokes, pageH: ink.pageH, title: study.title, marks: marks.items, study });
    const deck = await addDeck(blob, study.title, { id: 'study-' + study.id, studyId: study.id });
    $('busy').hidden = true;
    preach.open(deck);
  } catch (err) {
    console.error(err);
    toast('Could not get the study ready');
  } finally {
    $('busy').hidden = true;
    $('busyText').textContent = 'Making your PDF…';
  }
});

// ---------- preaching roster ----------

const normRef = r => String(r || '').toLowerCase().replace(/\s+/g, '').replace(/[–—]/g, '-');
const niceDate = d => new Date(d + 'T12:00').toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });

const isLocal = d => d.source === 'file' || d.source === 'image';

function rosterData() {
  const data = roster.loadCached();
  if (!data) return null;
  // A file-based roster stays until a link replaces it; a link-based one needs the link,
  // and a copy read from a different link than the one in Settings is not used.
  if (isLocal(data) ? settings.rosterUrl : !settings.rosterUrl) return null;
  if (!isLocal(data) && data.url && data.url !== settings.rosterUrl) return null;
  return data;
}

function myUpcoming() {
  const data = rosterData();
  if (!data) return [];
  const rows = data.hasPreacher ? roster.mine(data.rows, settings.rosterName) : data.rows;
  return roster.upcoming(rows);
}

async function studyFor(r, all) {
  all = all || await prepStudies();
  return all.find(s => s.rosterDate === r.date && normRef(s.rosterPassage) === normRef(r.passage)) ||
    all.find(s => s.passage && normRef(s.passage.reference) === normRef(r.passage));
}

// This week's prep: the nearest sermon with a date in the next two weeks, with today's
// step from its plan.
async function renderPlanCard() {
  const card = $('planCard');
  $('nextPlan').hidden = true; $('nextPlanOpen').hidden = true;
  if (settings.planOn === false) { card.hidden = true; return; }
  const now = plan.today();
  const all = await prepStudies();
  const soon = all.filter(s => s.preached && s.preached >= now && plan.daysBetween(now, s.preached) <= 13)
    .sort((a, b) => a.preached.localeCompare(b.preached));
  const s = soon[0];
  if (!s) { card.hidden = true; return; }
  const st = plan.status(s, settings, now);
  const sum = plan.summary(st, now);
  const steps = [...st.plan.steps].sort((a, b) => a.due.localeCompare(b.due));
  const dots = steps.map(x => {
    const done = plan.isDone(x, s);
    const cls = done ? 'done' : x.due < now ? 'behind' : x.due === now ? 'today' : '';
    return `<span class="${cls}" title="${esc(x.label)}"></span>`;
  }).join('') + `<em>${st.done} of ${st.total} done</em>`;
  const openPlan = async () => { await openStudy(s.id); sheet.open('plan'); };
  // When it is the sermon already showing in Next up, its plan goes there: one card, not two.
  const up = myUpcoming();
  const nextStudy = up.length && !$('nextUp').hidden ? await studyFor(up[0], all) : null;
  if (nextStudy && nextStudy.id === s.id) {
    card.hidden = true;
    $('nextPlan').hidden = false;
    $('nextPlanLine').textContent = sum.text;
    $('nextPlanLine').className = 'plan-line ' + sum.tone;
    $('nextPlanDots').innerHTML = dots;
    $('nextPlanOpen').hidden = false;
    $('nextPlanOpen').onclick = openPlan;
    return;
  }
  card.hidden = false;
  const days = st.daysLeft;
  $('planWhen').textContent = `Prep plan · ${days === 0 ? 'Preaching today' : days === 1 ? 'Preaching tomorrow' : `${days} days to go`} · ${plan.shortDay(s.preached)}`;
  $('planPassage').textContent = s.title + (s.passage && s.passage.reference && s.passage.reference !== s.title ? ` · ${s.passage.reference}` : '');
  $('planLine').textContent = sum.text;
  $('planLine').className = 'plan-line ' + sum.tone;
  $('planDots').innerHTML = dots;
  $('planOpen').onclick = openPlan;
}

async function renderNextUp() { await renderNextUpCard(); await renderPlanCard(); }

async function renderNextUpCard() {
  const up = myUpcoming();
  $('rosterProblem').hidden = !rosterError || !settings.rosterUrl;
  $('rosterProblem').querySelector('span').textContent = rosterError ? `Could not read your roster link. ${rosterError}${up.length ? ' The roster below is an older copy.' : ''}` : '';
  $('nextUp').hidden = !up.length;
  if (!up.length) return;
  const next = up[0];
  const days = Math.round((new Date(next.date + 'T12:00') - new Date()) / 864e5);
  const when = days <= 0 ? 'Today' : days === 1 ? 'Tomorrow' : days < 7 ? `This ${new Date(next.date + 'T12:00').toLocaleDateString(undefined, { weekday: 'long' })}` : `In ${days} days`;
  $('nextWhen').textContent = `Next up · ${when} · ${niceDate(next.date)}`;
  $('nextPassage').textContent = next.passage;
  $('nextMeta').textContent = [next.title, next.series, next.service].filter(Boolean).join(' · ') || ' ';
  const all = await prepStudies();
  const existing = await studyFor(next, all);
  const fresh = existing && existing.prepped && existing.modified === existing.created;
  $('nextOpen').querySelector('span').textContent = existing ? (fresh ? 'Start study' : 'Continue study') : 'Open passage';
  $('nextReady').hidden = !fresh;
  $('nextOpen').onclick = () => existing ? openStudy(existing.id) : openRosterPassage(next);
  const later = up.slice(1, 4);
  const ready = await Promise.all(later.map(r => studyFor(r, all)));
  $('nextLater').innerHTML = later.map((r, i) => `<li${ready[i] ? ' class="ready"' : ''}><span>${esc(niceDate(r.date))}</span><b>${esc(r.passage)}</b>${r.series ? `<em>${esc(r.series)}</em>` : ''}</li>`).join('');
  const data = rosterData();
  $('rosterAge').textContent = data ? (isLocal(data) ? `From ${data.fileName}, ` : 'Roster checked ') + timeAgo(data.fetchedAt) : '';
}

const rosterExtra = r => ({ title: r.title || r.passage, series: r.series || '', preached: r.date, rosterDate: r.date, rosterPassage: r.passage });

async function openRosterPassage(r) {
  const btn = $('nextOpen');
  btn.disabled = true;
  btn.querySelector('span').textContent = `Getting ${r.passage}…`;
  try {
    const passage = await fetchPassage(r.passage, $('versionSelect').value || 'NIV', settings.workerUrl);
    await createAndOpen(passage, { ...rosterExtra(r), title: r.title || passage.reference });
  } catch (err) {
    toast(err.message);
  } finally {
    btn.disabled = false;
    renderNextUp();
  }
}

// Each week as a date comes within two weeks, fetch the passage and set the study up
// (title, series, date), so it is waiting in the library and works offline.
const PREP_DAYS = 14;
let prepping = false, prepAgain = false;
async function prepAhead() {
  if (prepping) { prepAgain = true; return; }
  if (settings.rosterPrep === false || !navigator.onLine) return;
  if (rosterError && settings.rosterUrl) return; // the roster shown is an old copy: set nothing up from it
  prepping = true;
  const made = [], replaced = [];
  try {
    const soon = myUpcoming().filter(r => (new Date(r.date + 'T12:00') - new Date()) / 864e5 <= PREP_DAYS);
    const all = await prepStudies();
    // A study the app set up by itself and you have not touched, for a Sunday whose passage
    // (or preacher) has since changed on the roster: it is stale, so it goes.
    if (rosterData() && !rosterError) {
      const now = new Set(myUpcoming().map(r => r.date + '|' + normRef(r.passage)));
      const today = roster.isoDay(new Date());
      for (const st of all.slice()) {
        if (!st.prepped || st.modified !== st.created || !st.rosterDate || st.rosterDate < today) continue;
        if (now.has(st.rosterDate + '|' + normRef(st.rosterPassage))) continue;
        await db.deleteStudy(st.id);
        sync.recordDelete(st.id);
        all.splice(all.indexOf(st), 1);
        replaced.push(st);
      }
    }
    const tried = JSON.parse(localStorage.getItem('letspreach.prepTried') || '{}');
    const skips = new Set(prepSkips());
    for (const r of soon) {
      const key = r.date + '|' + normRef(r.passage);
      if (skips.has(key)) continue; // you deleted it: leave it deleted
      if (await studyFor(r, all)) continue;
      if (tried[key] && Date.now() - tried[key] < 6 * 3600e3) continue; // a failed fetch: try again later
      try {
        const passage = await fetchPassage(r.passage, settings.prepVersion || 'NIV', settings.workerUrl);
        const s = Object.assign(newStudy(passage), rosterExtra(r), { prepped: true });
        s.title = r.title || passage.reference;
        s.modified = s.created;
        await db.putStudy(s);
        all.push(s);
        made.push(r);
        delete tried[key];
      } catch {
        tried[key] = Date.now();
      }
    }
    localStorage.setItem('letspreach.prepTried', JSON.stringify(tried));
  } finally {
    prepping = false;
  }
  if (prepAgain) { prepAgain = false; setTimeout(prepAhead, 0); }
  if (replaced.length && !made.length && !study) showLibrary();
  if (made.length) {
    const swap = made.length === 1 && replaced.find(x => x.rosterDate === made[0].date);
    toast(swap ? `The roster changed: ${made[0].passage} replaces ${swap.rosterPassage} for ${niceDate(made[0].date)}`
      : made.length === 1 ? `${made[0].passage} is ready for ${niceDate(made[0].date)}` : `${made.length} upcoming passages are ready`);
    sync.schedule();
    if (!study) showLibrary();
  }
}

// Roster Sundays whose study you deleted: never set those up again by themselves.
const SKIP_KEY = 'letspreach.prepSkip';
const prepSkips = () => { try { return JSON.parse(localStorage.getItem(SKIP_KEY) || '[]'); } catch { return []; } };
function dontPrepAgain(s) {
  if (!s || !s.rosterDate) return;
  const key = s.rosterDate + '|' + normRef(s.rosterPassage || (s.passage && s.passage.reference));
  localStorage.setItem(SKIP_KEY, JSON.stringify([...new Set([...prepSkips(), key])].slice(-200)));
}

let rosterError = ''; // why the last read of the roster link failed, shown on the Next up card
async function refreshRoster(force) {
  const data = roster.loadCached();
  if (!settings.rosterUrl) {
    if (force && data && isLocal(data)) toast(data.source === 'image' ? 'Read a new screenshot in Settings to pick up changes' : `Choose ${data.fileName} again in Settings to pick up changes`);
    renderNextUp(); prepAhead(); return;
  }
  if (force || !data || data.source !== 'link' || Date.now() - data.fetchedAt >= 60 * 60 * 1000) {
    try {
      await roster.fetchRoster(settings.rosterUrl, settings.workerUrl);
      rosterError = '';
      if (force) {
        const n = myUpcoming().length;
        toast(n ? `Roster updated: ${n} upcoming for you` : 'Roster read, but nothing upcoming with your name');
      }
    } catch (err) {
      rosterError = err.message;
      if (force) toast(err.message);
    }
  }
  if (!study) renderNextUp();
  prepAhead();
}

function rosterStatusText() {
  const el = $('rosterStatus');
  const data = roster.loadCached();
  const url = $('rosterInput').value.trim();
  if (!data || (isLocal(data) ? url : !url)) { el.textContent = url ? 'Not read yet.' : ''; return; }
  const name = $('rosterName').value.trim();
  const mineRows = data.hasPreacher ? roster.mine(data.rows, name) : data.rows;
  el.textContent = `${isLocal(data) ? `From ${data.fileName}: ` : ''}${data.rows.length} rows read ${timeAgo(data.fetchedAt)}. ${data.hasPreacher ? `${mineRows.length} with ${name ? '"' + name + '"' : 'your name (add it above)'}.` : 'No preacher column, so every row is yours.'} ${roster.upcoming(mineRows).length} upcoming.`;
}

$('rosterFileBtn').addEventListener('click', () => $('rosterFile').click());
$('rosterFile').addEventListener('change', async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    await roster.importRosterFile(file);
    $('rosterInput').value = '';
    settings.rosterUrl = '';
    saveSettings();
    rosterStatusText();
    toast('Roster read from ' + file.name + '. Tap Save to finish.');
    renderNextUp();
  } catch (err) {
    toast(err.message);
  }
});
$('rosterName').addEventListener('input', rosterStatusText);

// ---------- roster from a screenshot ----------

let shotRows = [];
$('rosterShotBtn').addEventListener('click', () => $('rosterShotFile').click());
$('rosterShotFile').addEventListener('change', async e => {
  const files = [...e.target.files];
  e.target.value = '';
  if (!files.length) return;
  const dlg = $('shotDialog');
  $('shotName').value = $('rosterName').value.trim() || settings.rosterName || '';
  $('shotProgress').hidden = false;
  $('shotReview').hidden = true;
  $('shotOk').disabled = true;
  $('shotBar').style.width = '0';
  $('shotStatus').textContent = 'Getting ready. The first time takes a little longer (about 11 MB, then it works offline).';
  $('shotImgs').innerHTML = '';
  files.forEach(f => { const img = new Image(); img.src = URL.createObjectURL(f); $('shotImgs').appendChild(img); });
  dlg.showModal();
  try {
    const { readScreenshots } = await import('./rosterocr.js');
    shotRows = await readScreenshots(files, (f, label) => {
      $('shotBar').style.width = Math.round(f * 100) + '%';
      $('shotStatus').textContent = label + '…';
    });
    shotRows.forEach(r => { r.on = true; });
    if (!dlg.open) return;
    $('shotProgress').hidden = true;
    $('shotReview').hidden = false;
    renderShotRows();
  } catch (err) {
    console.error(err);
    $('shotStatus').textContent = 'Could not read that image. ' + (navigator.onLine ? '' : 'The first read needs the internet. ') + 'Try a clearer screenshot.';
  }
});

function shotMine(r, name) {
  const parts = name.toLowerCase().split(/\s+/).filter(p => p.length > 1);
  const p = r.preacher.toLowerCase();
  return parts.length > 0 && parts.some(x => p.includes(x));
}

function renderShotRows() {
  const name = $('shotName').value.trim();
  $('shotRows').innerHTML = shotRows.map((r, i) => `<tr data-i="${i}" class="${[shotMine(r, name) ? 'mine' : '', r.unsure ? 'unsure' : '', r.on ? '' : 'off'].join(' ')}">
    <td><input type="checkbox" data-k="on" ${r.on ? 'checked' : ''} aria-label="Include this row"></td>
    <td><input type="date" data-k="date" value="${esc(r.date)}"></td>
    <td><input type="text" class="p" data-k="passage" value="${esc(r.passage)}" placeholder="Passage?"></td>
    <td><input type="text" data-k="preacher" value="${esc(r.preacher)}"></td>
    <td><input type="text" data-k="title" value="${esc(r.title)}"></td></tr>`).join('');
  shotSummary();
}

function shotSummary() {
  const name = $('shotName').value.trim();
  const used = shotRows.filter(r => r.on && r.date && r.passage);
  const mine = used.filter(r => shotMine(r, name));
  const unsure = shotRows.filter(r => r.on && !r.passage).length;
  $('shotSummary').textContent = !shotRows.length ? 'No dates found in that image. Try a sharper screenshot that includes the dates, or add rows yourself.' :
    `Found ${shotRows.length} row${shotRows.length === 1 ? '' : 's'}${name ? `, ${mine.length} with "${name}" (shaded)` : '. Add your name above to pick out yours'}. Tap any cell to fix it.` +
    (unsure ? ` ${unsure} passage${unsure === 1 ? ' needs' : 's need'} filling in.` : '');
  $('shotOk').disabled = !used.length;
}

$('shotName').addEventListener('input', renderShotRows);
$('shotRows').addEventListener('input', e => {
  const tr = e.target.closest('tr'), k = e.target.dataset.k;
  if (!tr || !k) return;
  const r = shotRows[+tr.dataset.i];
  r[k] = k === 'on' ? e.target.checked : e.target.value.trim();
  if (k === 'passage') r.unsure = !r.passage;
  tr.className = [shotMine(r, $('shotName').value.trim()) ? 'mine' : '', r.unsure ? 'unsure' : '', r.on ? '' : 'off'].join(' ');
  shotSummary();
});
$('shotAddRow').addEventListener('click', () => {
  shotRows.push({ date: roster.isoDay(new Date()), passage: '', preacher: $('shotName').value.trim(), series: '', title: '', service: '', unsure: true, on: true });
  renderShotRows();
  $('shotRows').lastElementChild.querySelector('[data-k=passage]').focus();
});
$('shotDialog').addEventListener('close', () => {
  $('shotImgs').querySelectorAll('img').forEach(i => URL.revokeObjectURL(i.src));
  if ($('shotDialog').returnValue !== 'ok') return;
  const name = $('shotName').value.trim();
  const rows = shotRows.filter(r => r.on && r.date && r.passage)
    .map(({ date, passage, preacher, series, title, service }) => ({ date, passage, preacher: preacher || '', series: series || '', title: title || '', service: service || '' }))
    .sort((a, b) => a.date.localeCompare(b.date));
  roster.saveRoster({ fetchedAt: Date.now(), source: 'image', fileName: 'your screenshot', rows, hasPreacher: rows.some(r => r.preacher) });
  settings.rosterUrl = '';
  settings.rosterName = name;
  saveSettings();
  $('rosterInput').value = '';
  $('rosterName').value = name;
  localStorage.removeItem('letspreach.prepTried');
  rosterStatusText();
  const n = roster.upcoming(roster.mine(rows, name)).length;
  toast(n ? `Roster saved: ${n} upcoming for you` : 'Roster saved, but nothing upcoming with your name');
  renderNextUp();
  prepAhead();
});

$('rosterRefresh').addEventListener('click', () => refreshRoster(true));

function setGreeting() {
  const h = new Date().getHours();
  $('greeting').textContent = h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
}

// Keyboard shortcuts (Magic Keyboard / Smart Keyboard)
document.addEventListener('keydown', e => {
  if (!study || !$('preach').hidden || e.target.closest('input, textarea, select, .note, dialog')) return;
  const mod = e.metaKey || e.ctrlKey;
  if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if (e.key === 'Backspace' || e.key === 'Delete') { if (ink.selection) { e.preventDefault(); ink.deleteSelection(); } return; }
  const keys = { p: 'pen', h: 'highlighter', e: 'eraser', t: 'text', l: 'lasso', s: 'shape', w: 'spot' };
  if (!mod && keys[e.key]) setTool(keys[e.key]);
});

// Stop iOS pinch-zooming the whole interface.
document.addEventListener('gesturestart', e => e.preventDefault());

db.requestPersistence();
sync.syncNow().catch(() => {});
refreshRoster(false);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
showLibrary();
