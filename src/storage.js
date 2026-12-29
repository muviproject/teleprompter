// Local-first script library & settings storage (no server, full team privacy per device).

import { DEFAULT_KEY_BINDINGS, sanitizeBindings } from './keybindings.js';
import { parseMarkdown } from './importers.js';

const SCRIPTS_KEY = 'elipromter.scripts.v1';
const SETTINGS_KEY = 'elipromter.settings.v1';
const CURRENT_KEY = 'elipromter.currentId.v1';

export const DEFAULT_SETTINGS = {
  fontSize: 42,
  lineSpacing: 1.28,
  marginX: 32,
  textAlign: 'left',     // 'left' | 'center' | 'right'
  mirrorX: false,
  mirrorY: false,
  phraseMode: false,
  maxWords: 7,
  wpm: 145,
  scrollMode: 'voice',   // 'voice' | 'auto' | 'sound'
  speechLang: 'auto',    // 'auto' | 'es' | 'en'
  countdownSec: 3,
  leadWords: 1,
  wordHighlight: false,
  keyControl: true,
  keyBindings: { ...DEFAULT_KEY_BINDINGS },
};

const SAMPLE_MARKDOWN = `# Bienvenida a MuVi Prompter

Pega cualquier guion desde **Google Docs** y la app respeta los párrafos, títulos y negritas automáticamente.

[Esta nota entre corchetes se muestra en azul y el seguimiento por voz la salta]

Puedes elegir seguimiento por voz en **Español** o **Inglés**, velocidad constante, o desplazamiento activado por sonido.

# Control y pantalla

Usa el pedal Bluetooth o teclado para volver por oración, por párrafo real o retroceder media pantalla desde **Ajustes → Mando y botones**.

Si vas a usar vidrio de teleprompter o el monitor inalámbrico, activa el modo **Espejo** en la configuración de vista.`;

function safeReadJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function safeWriteJson(key, val) {
  try {
    localStorage.setItem(key, JSON.stringify(val));
    return true;
  } catch {
    return false;
  }
}

export function newId() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-3);
}

export function loadSettings() {
  const saved = safeReadJson(SETTINGS_KEY, {});
  return {
    ...DEFAULT_SETTINGS,
    ...saved,
    keyBindings: saved && 'keyBindings' in saved ? sanitizeBindings(saved.keyBindings) : { ...DEFAULT_KEY_BINDINGS },
  };
}

export function saveSettings(settings) {
  return safeWriteJson(SETTINGS_KEY, settings);
}

export function createSampleScript() {
  const doc = parseMarkdown(SAMPLE_MARKDOWN, 'Guía rápida — MuVi Prompter');
  const now = Date.now();
  return {
    id: newId(),
    title: doc.title,
    format: 'SAMPLE',
    paragraphs: doc.paragraphs,
    speechLang: 'es',
    createdAt: now,
    updatedAt: now,
  };
}

export function loadScripts() {
  const list = safeReadJson(SCRIPTS_KEY, null);
  if (Array.isArray(list) && list.length > 0) {
    return list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }
  const sample = createSampleScript();
  safeWriteJson(SCRIPTS_KEY, [sample]);
  return [sample];
}

export function saveScripts(list) {
  return safeWriteJson(SCRIPTS_KEY, list);
}

export function loadCurrentId(scripts) {
  try {
    const saved = localStorage.getItem(CURRENT_KEY);
    if (saved && scripts.some((s) => s.id === saved)) return saved;
  } catch { /* ignore */ }
  return scripts[0]?.id || null;
}

export function saveCurrentId(id) {
  try {
    if (id) localStorage.setItem(CURRENT_KEY, id);
    else localStorage.removeItem(CURRENT_KEY);
  } catch { /* ignore */ }
}

export function exportBackupJson(scripts) {
  return JSON.stringify({ app: 'muvi-prompter', version: 1, exportedAt: new Date().toISOString(), scripts }, null, 2);
}

export function parseBackupJson(rawText, existingScripts) {
  const data = JSON.parse(rawText);
  const incoming = Array.isArray(data) ? data : (Array.isArray(data?.scripts) ? data.scripts : null);
  if (!incoming) throw new Error('Archivo de respaldo inválido');
  const fingerprints = new Set(
    existingScripts.map((s) => `${(s.title || '').trim()}|${(s.paragraphs || []).map((p) => p.text).join('\n')}`),
  );
  const added = [];
  let duplicates = 0;
  const now = Date.now();
  for (let i = 0; i < incoming.length; i++) {
    const item = incoming[i];
    if (!item || !Array.isArray(item.paragraphs) || !item.paragraphs.length) continue;
    const fp = `${(item.title || '').trim()}|${item.paragraphs.map((p) => p?.text || '').join('\n')}`;
    if (fingerprints.has(fp)) { duplicates++; continue; }
    fingerprints.add(fp);
    added.push({
      id: newId(),
      title: String(item.title || 'Sin título'),
      format: String(item.format || 'TEXT'),
      paragraphs: item.paragraphs
        .filter((p) => p && typeof p.text === 'string' && p.text.trim())
        .map((p) => ({
          text: p.text,
          kind: p.kind === 'HEADING' ? 'HEADING' : 'BODY',
          emphasis: Array.isArray(p.emphasis) ? p.emphasis : [],
        })),
      speechLang: item.speechLang === 'es' || item.speechLang === 'en' ? item.speechLang : null,
      createdAt: now - i,
      updatedAt: now - i,
    });
  }
  return { added, duplicates };
}
