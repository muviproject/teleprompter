// Eli Promter — MuViProject Web App / PWA main controller.

import { icon } from './icons.js';
import {
  fromClipboard,
  importUploadedFile,
  parseMarkdown,
  reflowText,
  toMarkdown,
} from './importers.js';
import {
  DEFAULT_KEY_BINDINGS,
  KEY_ACTIONS,
  keyLabel,
} from './keybindings.js';
import {
  buildScriptModel,
  detectLang,
  fallbackScreenTarget,
  formatDuration,
  normalizeSpeechWords,
  stepLineTarget,
  stepParagraphTarget,
  stepSectionTarget,
} from './layout.js';
import { PrompterStage, WakeLockGuard } from './prompter.js';
import { VoiceController } from './speech.js';
import {
  exportBackupJson,
  loadCurrentId,
  loadScripts,
  loadSettings,
  newId,
  parseBackupJson,
  saveCurrentId,
  saveScripts,
  saveSettings,
} from './storage.js';
import { ScriptTracker } from './tracker.js';

const root = document.getElementById('app');
const toastRoot = document.getElementById('toast-root');

const state = {
  screen: 'library', // 'library' | 'script' | 'editor' | 'stage' | 'settings'
  settingsReturnTo: 'library',
  settingsTab: 'vista', // 'vista' | 'voz' | 'texto' | 'mando' | 'respaldo'
  scripts: loadScripts(),
  settings: loadSettings(),
  currentId: null,
  searchQuery: '',

  // Editor state
  editorId: null, // null = new script
  editorTitle: '',
  editorText: '',
  editorSpeechLang: null,
  editorDirty: false,

  // Active model & session
  model: null,
  tracker: null,
  nextToken: 0,
  paused: false,
  controlsHidden: false,
  voiceStatus: 'idle', // 'idle' | 'listening' | 'auto' | 'sound' | 'paused' | 'error' | 'unsupported'
  voiceError: '',
  levelDb: -120,
  micMuted: false,
  countdown: 0,
  countdownTimer: null,
  autoCarry: 0,
  autoTicker: null,
  lastTickAt: 0,
  finalWords: [],
  partialWords: [],
  displayPos: 0,

  // Modals / sheets
  sheet: null, // null | 'view' | 'sections' | 'paste'
  learningAction: null,
  lastTestedKey: null,
};

state.currentId = loadCurrentId(state.scripts);

let activeStage = null;
let previewStage = null;
const wakeLock = new WakeLockGuard();

const voice = new VoiceController({
  onTranscript: (text, isFinal) => handleTranscript(text, isFinal),
  onLevel: (db, muted) => {
    state.levelDb = db;
    state.micMuted = muted;
    updateMeterDom();
  },
  onStatus: (status, message) => {
    state.voiceStatus = status;
    state.voiceError = message || '';
    updateStageStatusDom();
  },
});

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(msg, { isError = false, ms = 3200 } = {}) {
  const el = document.createElement('div');
  el.className = 'toast' + (isError ? ' error' : '');
  el.textContent = msg;
  toastRoot.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 180ms ease';
    setTimeout(() => el.remove(), 200);
  }, ms);
}

function getCurrentScript() {
  return state.scripts.find((s) => s.id === state.currentId) || state.scripts[0] || null;
}

function effectiveLang(doc) {
  if (!doc) return 'es';
  if (doc.speechLang === 'es' || doc.speechLang === 'en') return doc.speechLang;
  if (state.settings.speechLang === 'es' || state.settings.speechLang === 'en') return state.settings.speechLang;
  return detectLang(doc);
}

function rebuildModel(resetPos = true) {
  const doc = getCurrentScript();
  if (!doc) {
    state.model = buildScriptModel({ title: '', paragraphs: [] });
    state.tracker = new ScriptTracker([], 'es');
    state.nextToken = 0;
    return;
  }
  const lang = effectiveLang(doc);
  state.model = buildScriptModel(doc, {
    phraseMode: state.settings.phraseMode,
    maxWords: state.settings.maxWords,
    lang,
  });
  const prevToken = resetPos ? 0 : Math.min(state.nextToken, Math.max(0, state.model.tokens.length - 1));
  state.tracker = new ScriptTracker(state.model.tokens, lang);
  state.tracker.jumpToToken(prevToken);
  state.nextToken = state.tracker.nextTokenIndex();
  state.displayPos = state.tracker.position;
  state.finalWords = [];
  state.partialWords = [];
  voice.setLang(lang);
}

function persistSettings() {
  saveSettings(state.settings);
  if (activeStage) activeStage.applySettings(state.settings);
  if (previewStage) {
    previewStage.applySettings({
      ...state.settings,
      fontSize: Math.min(34, Math.max(20, Math.round(state.settings.fontSize * 0.62))),
      marginX: 22,
    });
  }
}

function persistScripts() {
  state.scripts.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  saveScripts(state.scripts);
}

function addScriptAndOpen(doc) {
  const now = Date.now();
  const saved = {
    id: newId(),
    title: (doc.title || 'Sin título').trim() || 'Sin título',
    format: doc.format || 'TEXT',
    paragraphs: doc.paragraphs || [],
    speechLang: doc.speechLang || null,
    createdAt: now,
    updatedAt: now,
  };
  if (!saved.paragraphs.length) {
    showToast('No se encontró texto para guardar.', { isError: true });
    return;
  }
  state.scripts.unshift(saved);
  state.currentId = saved.id;
  saveCurrentId(saved.id);
  persistScripts();
  rebuildModel(true);
  navigate('script');
}

function navigate(screen) {
  if (state.screen === 'stage' && screen !== 'stage') {
    stopStageSession();
  }
  if (previewStage && screen !== 'script') {
    previewStage.destroy();
    previewStage = null;
  }
  if (screen === 'settings' && state.screen !== 'settings') {
    state.settingsReturnTo = state.screen === 'script' ? 'script' : 'library';
  }
  state.sheet = null;
  state.learningAction = null;
  state.screen = screen;
  render();
}

// ---- Session Engine ----

function startStageSession() {
  if (!state.model) rebuildModel(true);
  state.paused = false;
  state.controlsHidden = false;
  state.autoCarry = 0;
  state.finalWords = [];
  state.partialWords = [];
  state.displayPos = state.tracker.position;
  state.nextToken = state.tracker.nextTokenIndex();
  state.lastTickAt = performance.now();

  wakeLock.acquire();
  const lang = effectiveLang(getCurrentScript());
  voice.start({ mode: state.settings.scrollMode, lang });

  clearInterval(state.autoTicker);
  state.autoTicker = setInterval(() => tickAutoScroll(), 90);
  if (state.settings.scrollMode === 'auto') startCountdown();
}

function stopStageSession() {
  clearInterval(state.autoTicker);
  state.autoTicker = null;
  clearInterval(state.countdownTimer);
  state.countdownTimer = null;
  state.countdown = 0;
  voice.stop();
  wakeLock.release();
  if (activeStage) {
    activeStage.destroy();
    activeStage = null;
  }
}

function startCountdown() {
  clearInterval(state.countdownTimer);
  const sec = Number(state.settings.countdownSec) || 0;
  if (sec <= 0) {
    state.countdown = 0;
    updateCountdownDom();
    return;
  }
  state.countdown = sec;
  updateCountdownDom();
  state.countdownTimer = setInterval(() => {
    state.countdown--;
    if (state.countdown <= 0) {
      state.countdown = 0;
      clearInterval(state.countdownTimer);
      state.countdownTimer = null;
      state.lastTickAt = performance.now();
      state.autoCarry = 0;
    }
    updateCountdownDom();
  }, 1000);
}

function tickAutoScroll() {
  if (state.screen !== 'stage' || state.paused || state.countdown > 0) {
    state.lastTickAt = performance.now();
    return;
  }
  const now = performance.now();
  const dt = Math.min(0.3, Math.max(0, (now - state.lastTickAt) / 1000));
  state.lastTickAt = now;

  const isAuto = state.settings.scrollMode === 'auto';
  const isSoundTalking = state.settings.scrollMode === 'sound' && voice.isTalking;
  if (!isAuto && !isSoundTalking) return;

  state.autoCarry += (state.settings.wpm / 60) * dt;
  if (state.autoCarry >= 1) {
    const steps = Math.floor(state.autoCarry);
    state.autoCarry -= steps;
    state.tracker.reset(state.tracker.position + steps);
    state.displayPos = state.tracker.position;
    state.nextToken = state.tracker.nextTokenIndex();
    activeStage?.setProgress(state.nextToken, true);
  }
}

function handleTranscript(text, isFinal) {
  if (state.screen !== 'stage' || state.paused || state.settings.scrollMode !== 'voice') return;
  const words = normalizeSpeechWords(text);
  if (!words.length) return;

  if (isFinal) {
    for (const w of words) state.finalWords.push(w);
    while (state.finalWords.length > 24) state.finalWords.shift();
    state.partialWords = [];
  } else {
    state.partialWords = words;
  }

  const before = state.tracker.position;
  state.tracker.onHypothesis([...state.finalWords, ...state.partialWords]);
  const pos = state.tracker.position;
  if (pos < before) state.displayPos = pos;
  const maxLead = Number(state.settings.leadWords) || 0;
  const lead = isFinal ? 0 : maxLead;
  state.displayPos = Math.min(pos + maxLead, Math.max(state.displayPos, Math.min(pos + lead, state.tracker.size)));
  state.nextToken = state.tracker.tokenIndexAt(state.displayPos);
  activeStage?.setProgress(state.nextToken, true);
}

function jumpToToken(tokenIdx, animate = true) {
  if (!state.tracker) return;
  state.tracker.jumpToToken(tokenIdx);
  state.finalWords = [];
  state.partialWords = [];
  state.displayPos = state.tracker.position;
  state.nextToken = state.tracker.nextTokenIndex();
  state.autoCarry = 0;
  voice.resetUtterance();
  activeStage?.setProgress(state.nextToken, animate);
  previewStage?.setProgress(state.nextToken, animate);
}

function performAction(actionId) {
  if (!state.model || !state.tracker) return;
  switch (actionId) {
    case 'PAUSE':
      state.paused = !state.paused;
      voice.setPaused(state.paused);
      if (!state.paused && state.settings.scrollMode === 'auto' && state.screen === 'stage') startCountdown();
      updateStageTransportDom();
      break;
    case 'BACK': {
      const t = stepLineTarget(state.model, state.nextToken, -1);
      if (t !== null) jumpToToken(t, true);
      break;
    }
    case 'FORWARD': {
      const t = stepLineTarget(state.model, state.nextToken, 1);
      if (t !== null) jumpToToken(t, true);
      break;
    }
    case 'PREVIOUS_PARAGRAPH': {
      const t = stepParagraphTarget(state.model, state.nextToken, -1);
      if (t !== null) jumpToToken(t, true);
      break;
    }
    case 'NEXT_PARAGRAPH': {
      const t = stepParagraphTarget(state.model, state.nextToken, 1);
      if (t !== null) jumpToToken(t, true);
      break;
    }
    case 'HALF_SCREEN_BACK': {
      const stage = activeStage || previewStage;
      const t = stage?.tokenAtViewportOffset(-0.5)
        ?? fallbackScreenTarget(state.model, state.tracker.position, state.tracker.size, -0.5);
      if (t !== null) jumpToToken(t, true);
      break;
    }
    case 'HALF_SCREEN_FORWARD': {
      const stage = activeStage || previewStage;
      const t = stage?.tokenAtViewportOffset(0.5)
        ?? fallbackScreenTarget(state.model, state.tracker.position, state.tracker.size, 0.5);
      if (t !== null) jumpToToken(t, true);
      break;
    }
    case 'RESTART':
      jumpToToken(0, true);
      if (state.settings.scrollMode === 'auto' && state.screen === 'stage') startCountdown();
      break;
    case 'PREVIOUS_SECTION': {
      const t = stepSectionTarget(state.model, state.nextToken, -1);
      if (t !== null) {
        jumpToToken(t, true);
        if (state.settings.scrollMode === 'auto' && state.screen === 'stage') startCountdown();
      }
      break;
    }
    case 'NEXT_SECTION': {
      const t = stepSectionTarget(state.model, state.nextToken, 1);
      if (t !== null) {
        jumpToToken(t, true);
        if (state.settings.scrollMode === 'auto' && state.screen === 'stage') startCountdown();
      }
      break;
    }
  }
}

function cycleScrollMode() {
  const order = ['voice', 'auto', 'sound'];
  const next = order[(order.indexOf(state.settings.scrollMode) + 1) % order.length];
  state.settings.scrollMode = next;
  state.autoCarry = 0;
  persistSettings();
  voice.setMode(next);
  if (next === 'auto' && state.screen === 'stage' && !state.paused) startCountdown();
  else {
    clearInterval(state.countdownTimer);
    state.countdown = 0;
    updateCountdownDom();
  }
  updateStageTransportDom();
  updateStageStatusDom();
}

// ---- Partial DOM updaters for 60fps stage smoothness ----

function updateMeterDom() {
  const el = document.getElementById('stage-meter-fill');
  if (!el) return;
  const pct = state.micMuted ? 100 : Math.max(0, Math.min(100, ((state.levelDb + 60) / 60) * 100));
  el.style.width = `${pct}%`;
  el.classList.toggle('muted', state.micMuted);
}

function statusMeta() {
  if (state.paused) return { cls: 'paused', label: 'En pausa' };
  if (state.settings.scrollMode === 'auto') return { cls: 'auto', label: `Velocidad · ${state.settings.wpm} ppm` };
  if (state.settings.scrollMode === 'sound') return { cls: 'sound', label: `Por sonido · ${state.settings.wpm} ppm` };
  if (state.voiceStatus === 'listening') return { cls: 'listening', label: `Escuchando (${effectiveLang(getCurrentScript()).toUpperCase()})` };
  if (state.voiceStatus === 'unsupported') return { cls: 'error', label: 'Sin voz en este navegador' };
  if (state.voiceStatus === 'error') return { cls: 'error', label: 'Error de micrófono / voz' };
  return { cls: '', label: 'Listo' };
}

function updateStageStatusDom() {
  const dot = document.getElementById('stage-status-dot');
  const txt = document.getElementById('stage-status-text');
  const err = document.getElementById('stage-error-banner');
  const m = statusMeta();
  if (dot) dot.className = `status-dot ${m.cls}`;
  if (txt) txt.textContent = m.label;
  if (err) {
    if (state.voiceError && state.settings.scrollMode === 'voice') {
      err.hidden = false;
      const msgEl = err.querySelector('.stage-error-msg');
      if (msgEl) msgEl.textContent = state.voiceError;
    } else {
      err.hidden = true;
    }
  }
}

function updateStageTransportDom() {
  const playBtn = document.getElementById('stage-play-btn');
  if (playBtn) {
    playBtn.innerHTML = icon(state.paused ? 'play' : 'pause', 'ic-lg');
    playBtn.setAttribute('aria-label', state.paused ? 'Reanudar' : 'Pausar');
  }
  const modeBtn = document.getElementById('stage-mode-btn');
  const modeCap = document.getElementById('stage-mode-cap');
  const modeIcon = state.settings.scrollMode === 'auto' ? 'speed' : state.settings.scrollMode === 'sound' ? 'sound' : 'mic';
  const modeLabel = state.settings.scrollMode === 'auto' ? 'Velocidad' : state.settings.scrollMode === 'sound' ? 'Sonido' : 'Voz';
  if (modeBtn) modeBtn.innerHTML = icon(modeIcon);
  if (modeCap) modeCap.textContent = modeLabel;
}

function updateCountdownDom() {
  const el = document.getElementById('stage-countdown');
  if (!el) return;
  if (state.countdown > 0) {
    el.hidden = false;
    el.textContent = String(state.countdown);
  } else {
    el.hidden = true;
    el.textContent = '';
  }
}

// ---- Clipboard & File Import ----

async function handleQuickPaste() {
  try {
    if (navigator.clipboard && navigator.clipboard.read) {
      const items = await navigator.clipboard.read();
      let html = '';
      let plain = '';
      for (const item of items) {
        if (!html && item.types.includes('text/html')) {
          html = await (await item.getType('text/html')).text();
        }
        if (!plain && item.types.includes('text/plain')) {
          plain = await (await item.getType('text/plain')).text();
        }
      }
      if (html || plain) {
        const title = (plain.trim().split('\n')[0] || 'Guion pegado').slice(0, 64);
        addScriptAndOpen(fromClipboard(plain, html, title));
        showToast('Guion pegado conservando párrafos.');
        return;
      }
    }
    if (navigator.clipboard && navigator.clipboard.readText) {
      const plain = await navigator.clipboard.readText();
      if (plain && plain.trim()) {
        const title = (plain.trim().split('\n')[0] || 'Guion pegado').slice(0, 64);
        addScriptAndOpen(fromClipboard(plain, '', title));
        showToast('Guion pegado.');
        return;
      }
    }
  } catch {
    // iOS Safari often blocks programmatic clipboard.read(): fall back to native paste modal.
  }
  state.sheet = 'paste';
  renderSheet();
}

function handleFileInput(acceptBackup = false) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = acceptBackup ? '.json,application/json' : '.txt,.md,.markdown,.html,.htm,.srt,.vtt,.json';
  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      if (acceptBackup || file.name.toLowerCase().endsWith('.json')) {
        const { added, duplicates } = parseBackupJson(text, state.scripts);
        if (added.length) {
          state.scripts.unshift(...added);
          persistScripts();
          if (!state.currentId) {
            state.currentId = added[0].id;
            saveCurrentId(state.currentId);
            rebuildModel(true);
          }
          showToast(`Respaldo importado: ${added.length} guion(es)` + (duplicates ? `, ${duplicates} duplicado(s) omitido(s)` : ''));
          render();
        } else {
          showToast(duplicates ? 'Todos los guiones del respaldo ya existían.' : 'El archivo no contiene guiones válidos.', { isError: !duplicates });
        }
        return;
      }
      const doc = importUploadedFile(text, file.name);
      addScriptAndOpen(doc);
      showToast(`Importado: ${doc.title}`);
    } catch (err) {
      showToast(`No se pudo leer el archivo: ${err.message || err}`, { isError: true });
    }
  });
  input.click();
}

function downloadBackup() {
  const blob = new Blob([exportBackupJson(state.scripts)], { type: 'application/json' });
  const a = document.createElement('a');
  const day = new Date().toISOString().slice(0, 10);
  a.href = URL.createObjectURL(blob);
  a.download = `muvi-prompter-respaldo-${day}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  showToast('Respaldo descargado.');
}

// ---- Render Screens ----

function scriptWordCount(s) {
  return buildScriptModel(s, { phraseMode: false, lang: effectiveLang(s) }).spokenTokens;
}

function renderLibrary() {
  const q = state.searchQuery.trim().toLowerCase();
  const list = q ? state.scripts.filter((s) => (s.title || '').toLowerCase().includes(q)) : state.scripts;
  const rowsHtml = list.length
    ? list.map((s) => {
        const words = scriptWordCount(s);
        const dur = formatDuration(Math.ceil((words * 60) / state.settings.wpm));
        const langBadge = (s.speechLang || detectLang(s)).toUpperCase();
        return `
          <div class="script-row" data-open="${esc(s.id)}" role="button" tabindex="0">
            <div class="script-row-main">
              <p class="script-row-title">${esc(s.title)}</p>
              <p class="script-row-sub tabular">${words} palabras · ${dur} · ${esc(langBadge)}</p>
            </div>
            <span class="script-row-badge">${esc(s.format === 'SAMPLE' ? 'Guía' : s.format)}</span>
            ${icon('chevronRight', 'ic-sm')}
          </div>`;
      }).join('')
    : `<div class="empty-state">
         <h2>${q ? 'Sin coincidencias' : 'Tu biblioteca está vacía'}</h2>
         <p>${q ? 'Prueba con otro título.' : 'Pega un guion desde Google Docs, escribe uno nuevo o importa un archivo.'}</p>
       </div>`;

  root.innerHTML = `
    <div class="screen">
      <header class="topbar">
        <div class="topbar-title-wrap">
          <img class="brand-mark" src="./icons/icon.svg" alt="">
          <h1 class="topbar-title">MuVi Prompter</h1>
        </div>
        <div class="topbar-actions">
          <button class="icon-btn" id="btn-settings" aria-label="Ajustes">${icon('settings')}</button>
        </div>
      </header>
      <main class="scroll-body">
        <div class="container">
          <div class="library-actions">
            <button class="btn btn-primary" id="btn-paste">${icon('paste')}<span>Pegar de Google Docs</span></button>
            <button class="btn" id="btn-new">${icon('plus')}<span>Nuevo guion</span></button>
            <button class="btn" id="btn-import">${icon('upload')}<span>Importar</span></button>
          </div>
          <div class="library-meta-row">
            <p class="section-label">Guiones guardados (${state.scripts.length})</p>
            ${state.scripts.length > 3 ? `<input class="search-input" id="search-scripts" type="search" placeholder="Buscar…" value="${esc(state.searchQuery)}" aria-label="Buscar guiones">` : ''}
          </div>
          <div class="script-list">${rowsHtml}</div>
        </div>
      </main>
    </div>`;

  document.getElementById('btn-settings').onclick = () => navigate('settings');
  document.getElementById('btn-paste').onclick = handleQuickPaste;
  document.getElementById('btn-new').onclick = () => {
    state.editorId = null;
    state.editorTitle = '';
    state.editorText = '';
    state.editorSpeechLang = null;
    state.editorDirty = false;
    navigate('editor');
  };
  document.getElementById('btn-import').onclick = () => handleFileInput(false);

  const search = document.getElementById('search-scripts');
  if (search) {
    search.oninput = (e) => {
      state.searchQuery = e.target.value;
      const caret = search.selectionStart;
      renderLibrary();
      const s2 = document.getElementById('search-scripts');
      if (s2) { s2.focus(); s2.setSelectionRange(caret, caret); }
    };
  }

  root.querySelectorAll('[data-open]').forEach((row) => {
    const open = () => {
      state.currentId = row.dataset.open;
      saveCurrentId(state.currentId);
      rebuildModel(true);
      navigate('script');
    };
    row.onclick = open;
    row.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } };
  });
}

function renderScriptDetail() {
  const doc = getCurrentScript();
  if (!doc) { navigate('library'); return; }
  if (!state.model || state.model.title !== doc.title) rebuildModel(true);
  const lang = effectiveLang(doc);
  const words = state.model.spokenTokens;
  const dur = formatDuration(state.model.durationSeconds(state.settings.wpm));

  root.innerHTML = `
    <div class="screen">
      <header class="topbar">
        <button class="icon-btn" id="btn-back" aria-label="Volver">${icon('back')}</button>
        <div class="topbar-title-wrap"><h1 class="topbar-title">${esc(doc.title)}</h1></div>
        <div class="topbar-actions">
          <button class="icon-btn" id="btn-edit" aria-label="Editar">${icon('edit')}</button>
          <button class="icon-btn" id="btn-copy" aria-label="Copiar texto">${icon('copy')}</button>
          <button class="icon-btn" id="btn-dup" aria-label="Duplicar">${icon('duplicate')}</button>
          <button class="icon-btn danger" id="btn-del" aria-label="Eliminar">${icon('trash')}</button>
        </div>
      </header>
      <div class="script-detail-layout">
        <div class="script-preview-box">
          <div class="preview-fade-top"></div>
          <div id="preview-mount" style="width:100%;height:100%;"></div>
          <div class="preview-fade-bottom"></div>
        </div>
        <div class="script-controls-col">
          <div class="pill-scroll">
            <button class="pill" id="chip-lang">Idioma: ${lang === 'en' ? 'Inglés' : 'Español'}</button>
            <button class="pill tabular" id="chip-speed">${state.settings.wpm} ppm</button>
            <button class="pill ${state.settings.mirrorX || state.settings.mirrorY ? 'selected' : ''}" id="chip-mirror">
              ${state.settings.mirrorX && state.settings.mirrorY ? 'Espejo X+Y' : state.settings.mirrorX ? 'Espejo H' : state.settings.mirrorY ? 'Espejo V' : 'Sin espejo'}
            </button>
            ${state.model.sections.length ? `<button class="pill" id="chip-sections">Secciones (${state.model.sections.length})</button>` : ''}
          </div>
          <p class="stats-line tabular">${dur} aprox. · ${words} palabras · ${doc.paragraphs.length} párrafos</p>
          <button class="btn btn-primary btn-lg" id="btn-start-stage">
            ${icon('fullscreen')}
            <span>Iniciar teleprompter</span>
          </button>
          <button class="btn btn-lg" id="btn-open-settings">
            ${icon('sliders')}
            <span>Ajustes de vista y mando</span>
          </button>
          <div class="setting-card">
            <p class="setting-heading">Modo de seguimiento</p>
            <div class="pill-row" role="radiogroup" aria-label="Modo de seguimiento">
              <button class="pill ${state.settings.scrollMode === 'voice' ? 'selected' : ''}" data-mode="voice">${icon('mic', 'ic-sm')}<span>Voz</span></button>
              <button class="pill ${state.settings.scrollMode === 'auto' ? 'selected' : ''}" data-mode="auto">${icon('speed', 'ic-sm')}<span>Velocidad</span></button>
              <button class="pill ${state.settings.scrollMode === 'sound' ? 'selected' : ''}" data-mode="sound">${icon('sound', 'ic-sm')}<span>Sonido</span></button>
            </div>
            <div class="setting-row">
              <div class="setting-row-text">
                <p class="setting-label">Alineación</p>
              </div>
              <div class="pill-row" role="radiogroup" aria-label="Alineación">
                <button class="pill ${state.settings.textAlign === 'left' ? 'selected' : ''}" data-align="left" aria-label="Izquierda">${icon('alignLeft', 'ic-sm')}</button>
                <button class="pill ${state.settings.textAlign === 'center' ? 'selected' : ''}" data-align="center" aria-label="Centro">${icon('alignCenter', 'ic-sm')}</button>
                <button class="pill ${state.settings.textAlign === 'right' ? 'selected' : ''}" data-align="right" aria-label="Derecha">${icon('alignRight', 'ic-sm')}</button>
              </div>
            </div>
          </div>
          ${!window.SpeechRecognition && !window.webkitSpeechRecognition
            ? `<div class="notice-box warn">${icon('warn', 'ic-sm')}<span>Este navegador no incluye reconocimiento de voz. Usa <strong>Velocidad</strong> o <strong>Sonido</strong>, o ábrelo en Safari/Chrome.</span></div>`
            : ''}
        </div>
      </div>
    </div>`;

  const mount = document.getElementById('preview-mount');
  previewStage = new PrompterStage(mount, {
    linesAbove: 1,
    onWordTap: (idx) => jumpToToken(idx, true),
  });
  previewStage.applySettings({
    ...state.settings,
    fontSize: Math.min(34, Math.max(20, Math.round(state.settings.fontSize * 0.62))),
    marginX: 22,
  });
  previewStage.setModel(state.model);
  previewStage.setProgress(state.nextToken, false);

  document.getElementById('btn-back').onclick = () => navigate('library');
  document.getElementById('btn-edit').onclick = () => {
    state.editorId = doc.id;
    state.editorTitle = doc.title;
    state.editorText = toMarkdown(doc);
    state.editorSpeechLang = doc.speechLang || null;
    state.editorDirty = false;
    navigate('editor');
  };
  document.getElementById('btn-copy').onclick = async () => {
    try {
      await navigator.clipboard.writeText(toMarkdown(doc));
      showToast('Texto copiado.');
    } catch {
      showToast('No se pudo copiar desde el navegador.', { isError: true });
    }
  };
  document.getElementById('btn-dup').onclick = () => {
    addScriptAndOpen({ ...doc, title: `${doc.title} (copia)`, format: doc.format });
  };
  document.getElementById('btn-del').onclick = () => {
    if (!confirm(`¿Eliminar "${doc.title}"?`)) return;
    state.scripts = state.scripts.filter((s) => s.id !== doc.id);
    if (!state.scripts.length) state.scripts = loadScripts();
    state.currentId = state.scripts[0]?.id || null;
    saveCurrentId(state.currentId);
    persistScripts();
    rebuildModel(true);
    navigate('library');
  };

  document.getElementById('chip-lang').onclick = () => {
    const next = lang === 'es' ? 'en' : 'es';
    doc.speechLang = next;
    doc.updatedAt = Date.now();
    persistScripts();
    rebuildModel(false);
    renderScriptDetail();
  };
  document.getElementById('chip-speed').onclick = () => { state.sheet = 'view'; renderSheet(); };
  document.getElementById('chip-mirror').onclick = () => {
    if (!state.settings.mirrorX && !state.settings.mirrorY) { state.settings.mirrorX = true; state.settings.mirrorY = false; }
    else if (state.settings.mirrorX && !state.settings.mirrorY) { state.settings.mirrorX = false; state.settings.mirrorY = true; }
    else if (!state.settings.mirrorX && state.settings.mirrorY) { state.settings.mirrorX = true; state.settings.mirrorY = true; }
    else { state.settings.mirrorX = false; state.settings.mirrorY = false; }
    persistSettings();
    renderScriptDetail();
  };
  const secChip = document.getElementById('chip-sections');
  if (secChip) secChip.onclick = () => { state.sheet = 'sections'; renderSheet(); };

  document.getElementById('btn-start-stage').onclick = () => navigate('stage');
  document.getElementById('btn-open-settings').onclick = () => navigate('settings');

  root.querySelectorAll('[data-mode]').forEach((btn) => {
    btn.onclick = () => {
      state.settings.scrollMode = btn.dataset.mode;
      persistSettings();
      renderScriptDetail();
    };
  });
  root.querySelectorAll('[data-align]').forEach((btn) => {
    btn.onclick = () => {
      state.settings.textAlign = btn.dataset.align;
      persistSettings();
      renderScriptDetail();
    };
  });
}

function renderEditor() {
  const isNew = state.editorId === null;
  root.innerHTML = `
    <div class="screen">
      <header class="topbar">
        <button class="icon-btn" id="ed-back" aria-label="Cancelar">${icon('back')}</button>
        <div class="topbar-title-wrap"><h1 class="topbar-title">${isNew ? 'Nuevo guion' : 'Editar guion'}</h1></div>
        <div class="topbar-actions">
          <button class="text-btn" id="ed-reflow">${icon('wrap', 'ic-sm')}<span>Unir líneas</span></button>
          <button class="text-btn accent" id="ed-save">Guardar</button>
        </div>
      </header>
      <div class="editor-shell">
        <div class="editor-scroll">
          <div class="editor-inner">
            <input class="editor-title-input" id="ed-title" type="text" placeholder="Título del guion" value="${esc(state.editorTitle)}">
            <textarea class="editor-textarea" id="ed-text" placeholder="Pega aquí tu guion desde Google Docs o escribe directamente.&#10;&#10;Usa # para títulos, **negritas** y [notas que no se leen].">${esc(state.editorText)}</textarea>
          </div>
        </div>
        <footer class="editor-footer">
          <span class="editor-footer-stats tabular" id="ed-stats"></span>
          <span class="editor-footer-hint"># título · **negrita** · [nota]</span>
        </footer>
      </div>
    </div>`;

  const titleEl = document.getElementById('ed-title');
  const textEl = document.getElementById('ed-text');
  const statsEl = document.getElementById('ed-stats');

  const refreshStats = () => {
    const doc = parseMarkdown(textEl.value, '', { preserveLineBreaks: true });
    const m = buildScriptModel(doc, { phraseMode: false, lang: effectiveLang({ ...doc, speechLang: state.editorSpeechLang }) });
    const dur = formatDuration(m.durationSeconds(state.settings.wpm));
    statsEl.textContent = `${m.spokenTokens} palabras · ${dur} a ${state.settings.wpm} ppm · ${doc.paragraphs.length} párrafos`;
  };
  refreshStats();

  titleEl.oninput = () => { state.editorTitle = titleEl.value; state.editorDirty = true; };
  textEl.oninput = () => { state.editorText = textEl.value; state.editorDirty = true; refreshStats(); };

  // Preserve Google Docs HTML paragraphs & bold spans on direct paste into the editor!
  textEl.addEventListener('paste', (e) => {
    const html = e.clipboardData?.getData('text/html');
    const plain = e.clipboardData?.getData('text/plain');
    if (html && html.trim()) {
      e.preventDefault();
      const doc = fromClipboard(plain || '', html, 'pegado');
      const md = toMarkdown(doc);
      const s = textEl.selectionStart ?? textEl.value.length;
      const end = textEl.selectionEnd ?? textEl.value.length;
      textEl.value = textEl.value.slice(0, s) + md + textEl.value.slice(end);
      textEl.selectionStart = textEl.selectionEnd = s + md.length;
      state.editorText = textEl.value;
      state.editorDirty = true;
      refreshStats();
      showToast('Pegado desde documento conservando párrafos.');
    }
  });

  document.getElementById('ed-reflow').onclick = () => {
    if (!textEl.value.trim()) return;
    textEl.value = reflowText(textEl.value);
    state.editorText = textEl.value;
    state.editorDirty = true;
    refreshStats();
    showToast('Líneas rotas unidas.');
  };

  document.getElementById('ed-back').onclick = () => {
    if (state.editorDirty && !confirm('¿Descartar los cambios?')) return;
    navigate(state.editorId ? 'script' : 'library');
  };

  document.getElementById('ed-save').onclick = () => {
    if (!textEl.value.trim()) {
      showToast('Escribe o pega un texto antes de guardar.', { isError: true });
      return;
    }
    const title = titleEl.value.trim() || 'Sin título';
    const parsed = parseMarkdown(textEl.value, title, { preserveLineBreaks: true });
    if (!parsed.paragraphs.length) {
      showToast('No se encontraron palabras para guardar.', { isError: true });
      return;
    }
    if (isNew) {
      addScriptAndOpen({ ...parsed, format: 'TEXT', speechLang: state.editorSpeechLang });
    } else {
      const idx = state.scripts.findIndex((s) => s.id === state.editorId);
      if (idx >= 0) {
        state.scripts[idx] = {
          ...state.scripts[idx],
          title,
          paragraphs: parsed.paragraphs,
          updatedAt: Date.now(),
        };
        state.currentId = state.scripts[idx].id;
        persistScripts();
        rebuildModel(true);
      }
      navigate('script');
    }
  };
}

function renderStage() {
  const m = statusMeta();
  const modeIcon = state.settings.scrollMode === 'auto' ? 'speed' : state.settings.scrollMode === 'sound' ? 'sound' : 'mic';
  const modeLabel = state.settings.scrollMode === 'auto' ? 'Velocidad' : state.settings.scrollMode === 'sound' ? 'Sonido' : 'Voz';

  root.innerHTML = `
    <div class="screen screen-stage">
      ${!state.controlsHidden ? `
        <div class="stage-top">
          <button class="icon-btn" id="stage-back" aria-label="Salir">${icon('back')}</button>
          <div class="stage-status">
            <span class="status-dot ${m.cls}" id="stage-status-dot"></span>
            <span class="status-text" id="stage-status-text">${esc(m.label)}</span>
            <div class="level-meter"><div class="level-meter-fill" id="stage-meter-fill"></div></div>
          </div>
          ${state.model?.sections?.length ? `<button class="pill" id="stage-sections">${icon('sections', 'ic-sm')}</button>` : ''}
          <button class="pill" id="stage-view">Vista</button>
          <button class="icon-btn" id="stage-hide" aria-label="Ocultar controles">${icon('eyeOff')}</button>
        </div>
        <div class="stage-error-banner" id="stage-error-banner" hidden>
          <span class="stage-error-msg"></span>
          <button class="text-btn accent" id="stage-switch-auto">Usar Velocidad</button>
        </div>` : ''}
      <div class="stage-main">
        <div id="stage-mount" style="width:100%;height:100%;"></div>
        <div class="stage-countdown" id="stage-countdown" hidden></div>
        ${state.controlsHidden ? `<button class="stage-unhide" id="stage-unhide" aria-label="Mostrar controles">${icon('exitFullscreen')}</button>` : ''}
      </div>
      ${!state.controlsHidden ? `
        <div class="stage-bottom">
          <div class="transport">
            <button class="round-btn" id="stage-restart" aria-label="Inicio">${icon('replay')}</button>
            <button class="round-btn" id="stage-prev" aria-label="Anterior">${icon('up')}</button>
            <button class="round-btn play" id="stage-play-btn" aria-label="${state.paused ? 'Reanudar' : 'Pausar'}">${icon(state.paused ? 'play' : 'pause', 'ic-lg')}</button>
            <button class="round-btn" id="stage-next" aria-label="Siguiente">${icon('down')}</button>
            <div class="mode-wrap">
              <button class="round-btn" id="stage-mode-btn" aria-label="Modo de desplazamiento">${icon(modeIcon)}</button>
              <span class="mode-caption" id="stage-mode-cap">${modeLabel}</span>
            </div>
          </div>
        </div>` : ''}
    </div>`;

  const mount = document.getElementById('stage-mount');
  activeStage = new PrompterStage(mount, {
    linesAbove: 1.5,
    onWordTap: (idx) => jumpToToken(idx, true),
  });
  activeStage.applySettings(state.settings);
  activeStage.setModel(state.model);
  activeStage.setProgress(state.nextToken, false);

  if (!state.controlsHidden) {
    document.getElementById('stage-back').onclick = () => navigate('script');
    document.getElementById('stage-view').onclick = () => { state.sheet = 'view'; renderSheet(); };
    document.getElementById('stage-hide').onclick = () => { state.controlsHidden = true; renderStagePreservingSession(); };
    const secBtn = document.getElementById('stage-sections');
    if (secBtn) secBtn.onclick = () => { state.sheet = 'sections'; renderSheet(); };
    document.getElementById('stage-switch-auto').onclick = () => {
      state.settings.scrollMode = 'auto';
      persistSettings();
      voice.setMode('auto');
      startCountdown();
      updateStageTransportDom();
      updateStageStatusDom();
    };
    document.getElementById('stage-restart').onclick = () => performAction('RESTART');
    document.getElementById('stage-prev').onclick = () => performAction('BACK');
    document.getElementById('stage-play-btn').onclick = () => performAction('PAUSE');
    document.getElementById('stage-next').onclick = () => performAction('FORWARD');
    document.getElementById('stage-mode-btn').onclick = cycleScrollMode;
  } else {
    document.getElementById('stage-unhide').onclick = () => { state.controlsHidden = false; renderStagePreservingSession(); };
  }

  updateStageStatusDom();
  updateCountdownDom();
  updateMeterDom();
}

function renderStagePreservingSession() {
  if (activeStage) { activeStage.destroy(); activeStage = null; }
  renderStage();
}

function renderSettings() {
  const tabs = [
    ['vista', 'Vista'],
    ['voz', 'Voz e idioma'],
    ['texto', 'Texto'],
    ['mando', 'Mando y botones'],
    ['respaldo', 'Respaldo'],
  ];

  let body = '';
  if (state.settingsTab === 'vista') {
    body = `
      <div class="setting-card">
        <div class="range-wrap">
          <div class="range-head"><span>Tamaño de letra</span><strong>${state.settings.fontSize} px</strong></div>
          <input id="s-font" type="range" min="20" max="96" step="2" value="${state.settings.fontSize}">
        </div>
        <div class="range-wrap">
          <div class="range-head"><span>Interlineado</span><strong>${Math.round(state.settings.lineSpacing * 100)}%</strong></div>
          <input id="s-lh" type="range" min="1.05" max="1.8" step="0.05" value="${state.settings.lineSpacing}">
        </div>
        <div class="range-wrap">
          <div class="range-head"><span>Márgenes laterales</span><strong>${state.settings.marginX} px</strong></div>
          <input id="s-mx" type="range" min="16" max="220" step="4" value="${state.settings.marginX}">
        </div>
        <div class="setting-row">
          <div class="setting-row-text"><p class="setting-label">Alineación del texto</p></div>
          <div class="pill-row" role="radiogroup">
            <button class="pill ${state.settings.textAlign === 'left' ? 'selected' : ''}" data-s-align="left">Izquierda</button>
            <button class="pill ${state.settings.textAlign === 'center' ? 'selected' : ''}" data-s-align="center">Centro</button>
            <button class="pill ${state.settings.textAlign === 'right' ? 'selected' : ''}" data-s-align="right">Derecha</button>
          </div>
        </div>
        <div class="setting-row">
          <div class="setting-row-text">
            <p class="setting-label">Espejo horizontal</p>
            <p class="setting-hint">Para vidrio de teleprompter o reflejo en monitor</p>
          </div>
          <button class="switch" id="s-mx-flip" role="switch" aria-checked="${state.settings.mirrorX}"></button>
        </div>
        <div class="setting-row">
          <div class="setting-row-text"><p class="setting-label">Espejo vertical</p></div>
          <button class="switch" id="s-my-flip" role="switch" aria-checked="${state.settings.mirrorY}"></button>
        </div>
        <div class="setting-row">
          <div class="setting-row-text">
            <p class="setting-label">Resaltar palabra actual</p>
            <p class="setting-hint">Marca en ámbar la palabra que espera el motor de voz</p>
          </div>
          <button class="switch" id="s-hl" role="switch" aria-checked="${state.settings.wordHighlight}"></button>
        </div>
      </div>`;
  } else if (state.settingsTab === 'voz') {
    body = `
      <div class="setting-card">
        <div class="setting-row">
          <div class="setting-row-text">
            <p class="setting-label">Idioma predeterminado</p>
            <p class="setting-hint">Usa el motor nativo de Safari/Chrome (sin bajar paquetes)</p>
          </div>
          <select class="select" id="s-lang">
            <option value="auto" ${state.settings.speechLang === 'auto' ? 'selected' : ''}>Automático</option>
            <option value="es" ${state.settings.speechLang === 'es' ? 'selected' : ''}>Español</option>
            <option value="en" ${state.settings.speechLang === 'en' ? 'selected' : ''}>Inglés</option>
          </select>
        </div>
        <div class="setting-row">
          <div class="setting-row-text">
            <p class="setting-label">Velocidad (modo Velocidad / Sonido)</p>
            <p class="setting-hint">Palabras por minuto</p>
          </div>
          <div class="stepper">
            <button class="step-btn" id="s-wpm-minus" aria-label="Menos">${icon('minus', 'ic-sm')}</button>
            <span class="stepper-val">${state.settings.wpm}</span>
            <button class="step-btn" id="s-wpm-plus" aria-label="Más">${icon('plus', 'ic-sm')}</button>
          </div>
        </div>
        <div class="setting-row">
          <div class="setting-row-text">
            <p class="setting-label">Cuenta regresiva</p>
            <p class="setting-hint">Segundos antes de arrancar en modo Velocidad</p>
          </div>
          <div class="stepper">
            <button class="step-btn" id="s-cd-minus" aria-label="Menos">${icon('minus', 'ic-sm')}</button>
            <span class="stepper-val">${state.settings.countdownSec} s</span>
            <button class="step-btn" id="s-cd-plus" aria-label="Más">${icon('plus', 'ic-sm')}</button>
          </div>
        </div>
        <div class="setting-row">
          <div class="setting-row-text">
            <p class="setting-label">Adelanto de voz</p>
            <p class="setting-hint">Palabras por delante para compensar latencia</p>
          </div>
          <div class="stepper">
            <button class="step-btn" id="s-lead-minus" aria-label="Menos">${icon('minus', 'ic-sm')}</button>
            <span class="stepper-val">${state.settings.leadWords}</span>
            <button class="step-btn" id="s-lead-plus" aria-label="Más">${icon('plus', 'ic-sm')}</button>
          </div>
        </div>
      </div>`;
  } else if (state.settingsTab === 'texto') {
    body = `
      <div class="setting-card">
        <div class="setting-row">
          <div class="setting-row-text">
            <p class="setting-label">Una frase por línea</p>
            <p class="setting-hint">Divide párrafos largos por oraciones y pausas</p>
          </div>
          <button class="switch" id="s-phrase" role="switch" aria-checked="${state.settings.phraseMode}"></button>
        </div>
        ${state.settings.phraseMode ? `
          <div class="setting-row">
            <div class="setting-row-text"><p class="setting-label">Máximo de palabras por línea</p></div>
            <div class="stepper">
              <button class="step-btn" id="s-mw-minus" aria-label="Menos">${icon('minus', 'ic-sm')}</button>
              <span class="stepper-val">${state.settings.maxWords}</span>
              <button class="step-btn" id="s-mw-plus" aria-label="Más">${icon('plus', 'ic-sm')}</button>
            </div>
          </div>` : ''}
      </div>`;
  } else if (state.settingsTab === 'mando') {
    const bindings = state.settings.keyBindings;
    const actionRows = KEY_ACTIONS.map((a) => {
      const codes = Object.entries(bindings).filter(([, act]) => act === a.id).map(([c]) => c);
      const learning = state.learningAction === a.id;
      return `
        <div class="key-action-row">
          <div class="key-action-top">
            <span class="setting-label">${esc(a.label)}</span>
            <button class="pill ${learning ? 'selected' : ''}" data-learn="${a.id}">${learning ? 'Cancelar' : 'Asignar'}</button>
          </div>
          <div class="key-chips">
            ${learning
              ? `<span class="setting-hint" style="color:var(--accent)">Pulsa una tecla o botón del pedal Bluetooth…</span>`
              : codes.length
                ? codes.map((c) => `<button class="key-chip" data-unbind="${esc(c)}" title="Quitar">${esc(keyLabel(c))} ${icon('x', 'ic-sm')}</button>`).join('')
                : `<span class="setting-hint">Sin tecla asignada</span>`}
          </div>
        </div>`;
    }).join('');

    body = `
      <div class="setting-card">
        <div class="setting-row">
          <div class="setting-row-text">
            <p class="setting-label">Control por teclado y pedal Bluetooth</p>
            <p class="setting-hint">En Safari iOS no se capturan botones de volumen, solo teclas tipo flechas, Page Up/Down, Espacio o Enter</p>
          </div>
          <button class="switch" id="s-kc" role="switch" aria-checked="${state.settings.keyControl}"></button>
        </div>
        <div class="key-tester" id="key-tester">
          ${icon('keyboard', 'ic-sm')}
          <span>${state.lastTestedKey
            ? `Última tecla detectada: <strong>${esc(keyLabel(state.lastTestedKey.code))}</strong> (<code>${esc(state.lastTestedKey.code)}</code>)`
            : 'Probador en vivo: pulsa cualquier botón de tu pedal o teclado para ver qué señal envía.'}</span>
        </div>
      </div>
      <div class="setting-card">
        <div class="setting-row">
          <p class="setting-heading">Acciones asignables</p>
          <button class="text-btn accent" id="s-keys-reset">Restablecer</button>
        </div>
        <div>${actionRows}</div>
      </div>`;
  } else {
    body = `
      <div class="setting-card">
        <p class="setting-heading">Guiones en este dispositivo</p>
        <p class="setting-hint" style="margin-top:-8px">Cada integrante del equipo guarda sus guiones localmente en su navegador. Usa un respaldo JSON para compartir guiones entre dispositivos.</p>
        <div class="pill-row">
          <button class="btn" id="s-export">${icon('download')}<span>Exportar respaldo</span></button>
          <button class="btn" id="s-import">${icon('upload')}<span>Importar respaldo</span></button>
        </div>
      </div>
      <div class="setting-card">
        <p class="setting-heading">Instalar como app en iPhone / iPad</p>
        <p class="setting-hint" style="margin-top:-8px">Abre esta página en Safari → toca el botón <strong>Compartir</strong> → <strong>Agregar a pantalla de inicio</strong>. Queda a pantalla completa y funciona sin barras de navegación.</p>
      </div>`;
  }

  root.innerHTML = `
    <div class="screen">
      <header class="topbar">
        <button class="icon-btn" id="set-back" aria-label="Volver">${icon('back')}</button>
        <div class="topbar-title-wrap"><h1 class="topbar-title">Ajustes</h1></div>
      </header>
      <main class="scroll-body">
        <div class="container-narrow">
          <div class="settings-tabs" role="tablist">
            ${tabs.map(([id, label]) => `<button class="pill ${state.settingsTab === id ? 'selected' : ''}" role="tab" aria-selected="${state.settingsTab === id}" data-tab="${id}">${label}</button>`).join('')}
          </div>
          ${body}
        </div>
      </main>
    </div>`;

  document.getElementById('set-back').onclick = () => {
    state.learningAction = null;
    navigate(state.settingsReturnTo === 'script' && getCurrentScript() ? 'script' : 'library');
  };
  root.querySelectorAll('[data-tab]').forEach((b) => {
    b.onclick = () => {
      state.learningAction = null;
      state.settingsTab = b.dataset.tab;
      renderSettings();
    };
  });

  // Bind tab-specific listeners
  const bindSwitch = (id, key, onAfter) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.onclick = () => {
      state.settings[key] = !state.settings[key];
      persistSettings();
      if (onAfter) onAfter();
      renderSettings();
    };
  };

  if (state.settingsTab === 'vista') {
    const f = document.getElementById('s-font');
    const lh = document.getElementById('s-lh');
    const mx = document.getElementById('s-mx');
    f.oninput = () => { state.settings.fontSize = Number(f.value); f.previousElementSibling.querySelector('strong').textContent = `${f.value} px`; persistSettings(); };
    lh.oninput = () => { state.settings.lineSpacing = Number(lh.value); lh.previousElementSibling.querySelector('strong').textContent = `${Math.round(Number(lh.value) * 100)}%`; persistSettings(); };
    mx.oninput = () => { state.settings.marginX = Number(mx.value); mx.previousElementSibling.querySelector('strong').textContent = `${mx.value} px`; persistSettings(); };
    root.querySelectorAll('[data-s-align]').forEach((b) => {
      b.onclick = () => { state.settings.textAlign = b.dataset.sAlign; persistSettings(); renderSettings(); };
    });
    bindSwitch('s-mx-flip', 'mirrorX');
    bindSwitch('s-my-flip', 'mirrorY');
    bindSwitch('s-hl', 'wordHighlight');
  } else if (state.settingsTab === 'voz') {
    document.getElementById('s-lang').onchange = (e) => { state.settings.speechLang = e.target.value; persistSettings(); rebuildModel(false); };
    document.getElementById('s-wpm-minus').onclick = () => { state.settings.wpm = Math.max(60, state.settings.wpm - 10); persistSettings(); renderSettings(); };
    document.getElementById('s-wpm-plus').onclick = () => { state.settings.wpm = Math.min(320, state.settings.wpm + 10); persistSettings(); renderSettings(); };
    document.getElementById('s-cd-minus').onclick = () => { state.settings.countdownSec = Math.max(0, state.settings.countdownSec - 1); persistSettings(); renderSettings(); };
    document.getElementById('s-cd-plus').onclick = () => { state.settings.countdownSec = Math.min(5, state.settings.countdownSec + 1); persistSettings(); renderSettings(); };
    document.getElementById('s-lead-minus').onclick = () => { state.settings.leadWords = Math.max(0, state.settings.leadWords - 1); persistSettings(); renderSettings(); };
    document.getElementById('s-lead-plus').onclick = () => { state.settings.leadWords = Math.min(4, state.settings.leadWords + 1); persistSettings(); renderSettings(); };
  } else if (state.settingsTab === 'texto') {
    bindSwitch('s-phrase', 'phraseMode', () => rebuildModel(false));
    const mwm = document.getElementById('s-mw-minus');
    const mwp = document.getElementById('s-mw-plus');
    if (mwm) mwm.onclick = () => { state.settings.maxWords = Math.max(3, state.settings.maxWords - 1); persistSettings(); rebuildModel(false); renderSettings(); };
    if (mwp) mwp.onclick = () => { state.settings.maxWords = Math.min(14, state.settings.maxWords + 1); persistSettings(); rebuildModel(false); renderSettings(); };
  } else if (state.settingsTab === 'mando') {
    bindSwitch('s-kc', 'keyControl');
    document.getElementById('s-keys-reset').onclick = () => {
      state.settings.keyBindings = { ...DEFAULT_KEY_BINDINGS };
      state.learningAction = null;
      persistSettings();
      renderSettings();
      showToast('Asignaciones restablecidas.');
    };
    root.querySelectorAll('[data-learn]').forEach((b) => {
      b.onclick = () => {
        state.learningAction = state.learningAction === b.dataset.learn ? null : b.dataset.learn;
        renderSettings();
      };
    });
    root.querySelectorAll('[data-unbind]').forEach((b) => {
      b.onclick = () => {
        delete state.settings.keyBindings[b.dataset.unbind];
        persistSettings();
        renderSettings();
      };
    });
  } else {
    document.getElementById('s-export').onclick = downloadBackup;
    document.getElementById('s-import').onclick = () => handleFileInput(true);
  }
}

function renderSheet() {
  document.getElementById('active-sheet')?.remove();
  if (!state.sheet) return;

  const backdrop = document.createElement('div');
  backdrop.id = 'active-sheet';
  backdrop.className = 'sheet-backdrop';
  backdrop.onclick = (e) => {
    if (e.target === backdrop) { state.sheet = null; backdrop.remove(); }
  };

  if (state.sheet === 'paste') {
    backdrop.innerHTML = `
      <div class="sheet" role="dialog" aria-modal="true" aria-labelledby="sheet-title">
        <div class="sheet-head">
          <h2 class="sheet-title" id="sheet-title">Pegar desde Google Docs</h2>
          <button class="icon-btn" id="sh-close" aria-label="Cerrar">${icon('x')}</button>
        </div>
        <div class="sheet-body">
          <p class="setting-hint" style="margin:0">Pega abajo con <strong>Ctrl+V / Cmd+V</strong> o manteniendo pulsado → <strong>Pegar</strong>. Se respetarán los párrafos y negritas automáticamente.</p>
          <input class="search-input" id="sh-title" type="text" placeholder="Título (opcional)" style="max-width:none;height:42px;">
          <textarea id="sh-paste-box" class="editor-textarea" style="min-height:190px;background:var(--bg);border:1px solid var(--outline);border-radius:12px;padding:12px;" placeholder="Pega tu guion aquí…"></textarea>
          <button class="btn btn-primary" id="sh-save">Guardar y abrir guion</button>
        </div>
      </div>`;
    document.body.appendChild(backdrop);

    let capturedHtml = '';
    const box = document.getElementById('sh-paste-box');
    const titleEl = document.getElementById('sh-title');
    box.addEventListener('paste', (e) => {
      const h = e.clipboardData?.getData('text/html');
      if (h) capturedHtml = h;
      const plain = e.clipboardData?.getData('text/plain') || '';
      if (!titleEl.value && plain.trim()) {
        titleEl.value = plain.trim().split('\n')[0].slice(0, 64);
      }
    });
    document.getElementById('sh-close').onclick = () => { state.sheet = null; backdrop.remove(); };
    document.getElementById('sh-save').onclick = () => {
      const plain = box.value;
      if (!plain.trim() && !capturedHtml.trim()) {
        showToast('Pega algún texto primero.', { isError: true });
        return;
      }
      const title = titleEl.value.trim() || (plain.trim().split('\n')[0] || 'Guion pegado').slice(0, 64);
      state.sheet = null;
      backdrop.remove();
      addScriptAndOpen(fromClipboard(plain, capturedHtml, title));
    };
    setTimeout(() => box.focus(), 60);
    return;
  }

  if (state.sheet === 'sections') {
    const sections = state.model?.sections || [];
    backdrop.innerHTML = `
      <div class="sheet" role="dialog" aria-modal="true" aria-labelledby="sheet-title">
        <div class="sheet-head">
          <h2 class="sheet-title" id="sheet-title">Secciones</h2>
          <button class="icon-btn" id="sh-close" aria-label="Cerrar">${icon('x')}</button>
        </div>
        <div class="sheet-body">
          ${sections.map((sec, i) => `
            <button class="section-item" data-sec-idx="${i}">
              <span>${esc(sec.title)}</span>
              <span class="setting-hint tabular">${sec.spokenTokens} pal.</span>
            </button>`).join('')}
        </div>
      </div>`;
    document.body.appendChild(backdrop);
    document.getElementById('sh-close').onclick = () => { state.sheet = null; backdrop.remove(); };
    backdrop.querySelectorAll('[data-sec-idx]').forEach((btn) => {
      btn.onclick = () => {
        const sec = sections[Number(btn.dataset.secIdx)];
        if (sec) jumpToToken(sec.first, true);
        state.sheet = null;
        backdrop.remove();
      };
    });
    return;
  }

  // View sheet
  backdrop.innerHTML = `
    <div class="sheet" role="dialog" aria-modal="true" aria-labelledby="sheet-title">
      <div class="sheet-head">
        <h2 class="sheet-title" id="sheet-title">Vista</h2>
        <button class="icon-btn" id="sh-close" aria-label="Cerrar">${icon('x')}</button>
      </div>
      <div class="sheet-body">
        <div class="range-wrap">
          <div class="range-head"><span>Tamaño de letra</span><strong id="sh-font-v">${state.settings.fontSize} px</strong></div>
          <input id="sh-font" type="range" min="20" max="96" step="2" value="${state.settings.fontSize}">
        </div>
        <div class="range-wrap">
          <div class="range-head"><span>Márgenes laterales</span><strong id="sh-mx-v">${state.settings.marginX} px</strong></div>
          <input id="sh-mx" type="range" min="16" max="220" step="4" value="${state.settings.marginX}">
        </div>
        <div class="setting-row">
          <span class="setting-label">Velocidad (ppm)</span>
          <div class="stepper">
            <button class="step-btn" id="sh-wpm-m">${icon('minus', 'ic-sm')}</button>
            <span class="stepper-val" id="sh-wpm-v">${state.settings.wpm}</span>
            <button class="step-btn" id="sh-wpm-p">${icon('plus', 'ic-sm')}</button>
          </div>
        </div>
        <div class="setting-row">
          <span class="setting-label">Alineación</span>
          <div class="pill-row">
            <button class="pill ${state.settings.textAlign === 'left' ? 'selected' : ''}" data-sh-align="left">Izq</button>
            <button class="pill ${state.settings.textAlign === 'center' ? 'selected' : ''}" data-sh-align="center">Centro</button>
            <button class="pill ${state.settings.textAlign === 'right' ? 'selected' : ''}" data-sh-align="right">Der</button>
          </div>
        </div>
        <div class="setting-row">
          <span class="setting-label">Espejo horizontal</span>
          <button class="switch" id="sh-flip-x" role="switch" aria-checked="${state.settings.mirrorX}"></button>
        </div>
        <div class="setting-row">
          <span class="setting-label">Espejo vertical</span>
          <button class="switch" id="sh-flip-y" role="switch" aria-checked="${state.settings.mirrorY}"></button>
        </div>
      </div>
    </div>`;
  document.body.appendChild(backdrop);

  document.getElementById('sh-close').onclick = () => { state.sheet = null; backdrop.remove(); };
  document.getElementById('sh-font').oninput = (e) => {
    state.settings.fontSize = Number(e.target.value);
    document.getElementById('sh-font-v').textContent = `${state.settings.fontSize} px`;
    persistSettings();
  };
  document.getElementById('sh-mx').oninput = (e) => {
    state.settings.marginX = Number(e.target.value);
    document.getElementById('sh-mx-v').textContent = `${state.settings.marginX} px`;
    persistSettings();
  };
  document.getElementById('sh-wpm-m').onclick = () => {
    state.settings.wpm = Math.max(60, state.settings.wpm - 10);
    document.getElementById('sh-wpm-v').textContent = state.settings.wpm;
    persistSettings();
    updateStageStatusDom();
  };
  document.getElementById('sh-wpm-p').onclick = () => {
    state.settings.wpm = Math.min(320, state.settings.wpm + 10);
    document.getElementById('sh-wpm-v').textContent = state.settings.wpm;
    persistSettings();
    updateStageStatusDom();
  };
  backdrop.querySelectorAll('[data-sh-align]').forEach((b) => {
    b.onclick = () => {
      state.settings.textAlign = b.dataset.shAlign;
      persistSettings();
      backdrop.querySelectorAll('[data-sh-align]').forEach((x) => x.classList.toggle('selected', x === b));
    };
  });
  document.getElementById('sh-flip-x').onclick = (e) => {
    state.settings.mirrorX = !state.settings.mirrorX;
    e.currentTarget.setAttribute('aria-checked', String(state.settings.mirrorX));
    persistSettings();
  };
  document.getElementById('sh-flip-y').onclick = (e) => {
    state.settings.mirrorY = !state.settings.mirrorY;
    e.currentTarget.setAttribute('aria-checked', String(state.settings.mirrorY));
    persistSettings();
  };
}

function render() {
  if (previewStage) { previewStage.destroy(); previewStage = null; }
  if (state.screen === 'library') renderLibrary();
  else if (state.screen === 'script') renderScriptDetail();
  else if (state.screen === 'editor') renderEditor();
  else if (state.screen === 'stage') { renderStage(); startStageSession(); }
  else if (state.screen === 'settings') renderSettings();
  renderSheet();
}

// ---- Global Keyboard & Bluetooth Pedal Handler ----

window.addEventListener('keydown', (e) => {
  if (state.screen === 'settings' && state.settingsTab === 'mando') {
    const code = e.code || e.key;
    if (state.learningAction) {
      e.preventDefault();
      state.settings.keyBindings[code] = state.learningAction;
      state.lastTestedKey = { code };
      state.learningAction = null;
      persistSettings();
      renderSettings();
      showToast(`Tecla ${keyLabel(code)} asignada.`);
      return;
    }
    const tag = e.target?.tagName;
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
      state.lastTestedKey = { code };
      const tester = document.getElementById('key-tester');
      if (tester) {
        tester.innerHTML = `${icon('keyboard', 'ic-sm')}<span>Última tecla detectada: <strong>${esc(keyLabel(code))}</strong> (<code>${esc(code)}</code>)</span>`;
      }
    }
    return;
  }

  if (state.screen !== 'stage' || !state.settings.keyControl) return;
  const tag = e.target?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (e.repeat) return;

  const code = e.code || e.key;
  const action = state.settings.keyBindings[code];
  if (action) {
    e.preventDefault();
    performAction(action);
  }
});

// ---- Boot ----

rebuildModel(true);
render();

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}
