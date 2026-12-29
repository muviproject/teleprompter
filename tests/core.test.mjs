import assert from 'node:assert/strict';
import test from 'node:test';
import {
  fromClipboard,
  parseHtml,
  parseMarkdown,
  parsePlainText,
  reflowText,
  toMarkdown,
} from '../src/importers.js';
import {
  DEFAULT_KEY_BINDINGS,
  KEY_ACTIONS,
  sanitizeBindings,
} from '../src/keybindings.js';
import {
  buildScriptModel,
  detectLang,
  fallbackScreenTarget,
  normalizeSpeechWords,
  stepLineTarget,
  stepParagraphTarget,
  stepSectionTarget,
} from '../src/layout.js';
import { ScriptTracker } from '../src/tracker.js';

test('parseHtml preserves Google Docs paragraphs and ignores normal-weight wrapper <b>', () => {
  const html = '<b style="font-weight:normal;" id="docs-internal-guid-1">' +
    '<h1>Intro</h1>' +
    '<p><span style="font-weight:400;">Uno </span><span style="font-weight:700;">clave</span>.</p>' +
    '<p>Dos.</p></b>';
  const doc = fromClipboard('Intro\nUno clave.\nDos.', html, 'Clipboard');
  assert.equal(doc.format, 'TEXT');
  assert.deepEqual(doc.paragraphs.map((p) => p.text), ['Intro', 'Uno clave.', 'Dos.']);
  assert.equal(doc.paragraphs[0].kind, 'HEADING');
  assert.deepEqual(doc.paragraphs[0].emphasis, []);
  assert.deepEqual(
    doc.paragraphs[1].emphasis.map(([s, e]) => doc.paragraphs[1].text.slice(s, e + 1)),
    ['clave'],
  );
  assert.deepEqual(doc.paragraphs[2].emphasis, []);
});

test('parseHtml handles <br>, entities, and strips scripts/styles', () => {
  const html = '<html><head><style>p{}</style><title>Guion</title></head><body><script>bad()</script><p>Hola&nbsp;&laquo;equipo&raquo;<br>Segunda l&iacute;nea.</p></body></html>';
  const doc = parseHtml(html, 'fallback');
  assert.equal(doc.title, 'Guion');
  assert.deepEqual(doc.paragraphs.map((p) => p.text), ['Hola «equipo»', 'Segunda línea.']);
});

test('parsePlainText preserves Google Docs single-newline paragraphs even with blank lines', () => {
  const docsStyle = 'Título\n\nPrimer párrafo completo.\nSegundo párrafo completo.\n¿Pregunta nueva?';
  assert.deepEqual(
    parsePlainText(docsStyle, 't').paragraphs.map((p) => p.text),
    ['Título', 'Primer párrafo completo.', 'Segundo párrafo completo.', '¿Pregunta nueva?'],
  );
  const wrapped = 'Línea rota,\ncontinúa aquí.\n\nOtro párrafo.';
  assert.deepEqual(
    parsePlainText(wrapped, 't').paragraphs.map((p) => p.text),
    ['Línea rota, continúa aquí.', 'Otro párrafo.'],
  );
});

test('parseMarkdown preserveLineBreaks keeps paragraphs and round-trips', () => {
  const raw = 'Párrafo uno.\nPárrafo dos con **énfasis**.\n# Título\nPárrafo tres.';
  const doc = parseMarkdown(raw, 't', { preserveLineBreaks: true });
  assert.deepEqual(
    doc.paragraphs.map((p) => p.text),
    ['Párrafo uno.', 'Párrafo dos con énfasis.', 'Título', 'Párrafo tres.'],
  );
  assert.equal(doc.paragraphs[2].kind, 'HEADING');
  const rt = parseMarkdown(toMarkdown(doc), 't', { preserveLineBreaks: true });
  assert.deepEqual(rt.paragraphs, doc.paragraphs);
});

test('reflowText fixes broken PDF lines and hyphens while preserving complete paragraphs', () => {
  const pdf = 'Esta es una presen-\ntación importante\npara el equipo.';
  assert.equal(reflowText(pdf), 'Esta es una presentación importante para el equipo.');
  const docs = 'Primer párrafo completo.\nSegundo párrafo completo.\n¿Tercer párrafo?';
  assert.equal(reflowText(docs), docs);
});

test('buildScriptModel detects Spanish/English, notes, and sections', () => {
  const esDoc = parseMarkdown('# Inicio\n\nHola a todos en el estudio.\n\n[Sonreír]\n\n# Cierre\n\nMuchas gracias por ver.', 't');
  assert.equal(detectLang(esDoc), 'es');
  const m = buildScriptModel(esDoc, { phraseMode: false });
  assert.equal(m.lang, 'es');
  assert.equal(m.sections.length, 2);
  assert.equal(m.sections[0].title, 'Inicio');
  assert.equal(m.sections[1].title, 'Cierre');
  assert.ok(m.tokens.some((t) => !t.spoken && t.norm === 'sonreir'));

  const enDoc = parsePlainText('The quick brown fox jumps over the lazy dog and the cat.', 'en');
  assert.equal(detectLang(enDoc), 'en');
});

test('ScriptTracker follows Spanish speech without diacritics and jumps back on retakes', () => {
  const doc = parsePlainText(
    'Bienvenidos al programa especial sobre tecnología.\n' +
    'Hoy analizaremos la situación actual en detalle.\n' +
    'Finalmente responderemos todas sus preguntas importantes.',
    'es',
  );
  const model = buildScriptModel(doc, { phraseMode: false, lang: 'es' });
  const tracker = new ScriptTracker(model.tokens, 'es');

  const u1 = tracker.onHypothesis(normalizeSpeechWords('bienvenidos al programa especial'));
  assert.equal(u1.moved, true);
  assert.equal(model.tokens[u1.nextToken].norm, 'sobre');

  const u2 = tracker.onHypothesis(normalizeSpeechWords('sobre tecnologia hoy analizaremos la situacion'));
  assert.equal(u2.moved, true);
  assert.equal(model.tokens[u2.nextToken].norm, 'actual');

  // Retake from the start of sentence 2
  const u3 = tracker.onHypothesis(normalizeSpeechWords('hoy analizaremos la situacion actual'));
  assert.equal(tracker.position >= 10, true);
  assert.ok(u3);
});

test('stepLineTarget, stepParagraphTarget, stepSectionTarget, and fallbackScreenTarget work accurately', () => {
  const doc = {
    title: 'Nav',
    paragraphs: [
      { text: 'Intro', kind: 'HEADING', emphasis: [] },
      { text: 'First sentence one. First sentence two.', kind: 'BODY', emphasis: [] },
      { text: 'Second sentence one. Second sentence two.', kind: 'BODY', emphasis: [] },
      { text: 'Outro', kind: 'HEADING', emphasis: [] },
      { text: 'Third sentence one. Third sentence two.', kind: 'BODY', emphasis: [] },
    ],
  };
  const m = buildScriptModel(doc, { phraseMode: false, lang: 'en' });
  // Sentence-level step back inside paragraph 1:
  const p1s2 = m.tokens.findIndex((t) => t.norm === 'two');
  assert.equal(stepLineTarget(m, p1s2, -1), m.tokens.findIndex((t, i) => i > 0 && t.norm === 'first' && m.tokens[i - 1].norm === 'one'));

  // Paragraph jump: from inside paragraph 2 -> start of paragraph 2 -> start of paragraph 1
  const p2Start = m.tokens.findIndex((t) => t.norm === 'second');
  const p2Mid = m.tokens.findIndex((t, i) => i > p2Start + 2 && t.norm === 'sentence');
  assert.equal(stepParagraphTarget(m, p2Mid, -1), p2Start);
  assert.equal(stepParagraphTarget(m, p2Start, -1), m.tokens.findIndex((t) => t.norm === 'first'));
  assert.equal(stepParagraphTarget(m, p2Start, 1), m.tokens.findIndex((t) => t.norm === 'third'));

  // Section jump:
  assert.equal(stepSectionTarget(m, p2Start, 1), m.tokens.findIndex((t) => t.norm === 'third'));

  // Fallback screen jump:
  const longDoc = parsePlainText(Array.from({ length: 80 }, (_, i) => `w${i}`).join(' '), 'long');
  const lm = buildScriptModel(longDoc, { phraseMode: false, lang: 'en' });
  assert.equal(fallbackScreenTarget(lm, 40, 80, -0.5), 15);
  assert.equal(fallbackScreenTarget(lm, 40, 80, 0.5), 65);
});

test('keybindings include all 10 actions and sanitize unknown entries', () => {
  assert.equal(KEY_ACTIONS.length, 10);
  const sanitized = sanitizeBindings({ Space: 'PAUSE', PageUp: 'HALF_SCREEN_BACK', Foo: 'BOGUS' });
  assert.deepEqual(sanitized, { Space: 'PAUSE', PageUp: 'HALF_SCREEN_BACK' });
  assert.equal(DEFAULT_KEY_BINDINGS.PageUp, 'BACK');
  assert.equal(DEFAULT_KEY_BINDINGS.PageDown, 'FORWARD');
});
