// Spanish + English script layout, normalization, phrase breaking, and navigation targets.

export const PARAGRAPH_SEPARATOR = '\n\n';
export const MAX_STEP_WORDS = 10;
export const FALLBACK_SCREEN_WORDS = 50;

const WORD_RE = /[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*/gu;
const SENTENCE_END_RE = /[.!?…。！？]+["'»”’)\]]*$/;
const CLAUSE_END_RE = /[,;:]+["'»”’)\]]*$/;
const DASHES = new Set(['—', '–', '-']);

const STOP_ES = new Set([
  'el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas', 'de', 'del', 'al', 'a', 'en', 'y', 'e', 'o', 'u',
  'que', 'es', 'son', 'se', 'no', 'si', 'por', 'para', 'con', 'sin', 'su', 'sus', 'mi', 'mis', 'tu', 'tus',
  'lo', 'le', 'les', 'me', 'te', 'nos', 'os', 'pero', 'mas', 'como', 'ya', 'muy', 'esta', 'este', 'esto',
  'eso', 'esa', 'fue', 'ser', 'ha', 'han', 'hay', 'sobre', 'entre', 'hasta', 'desde',
]);

const STOP_EN = new Set([
  'the', 'a', 'an', 'of', 'to', 'in', 'is', 'are', 'was', 'were', 'be', 'been', 'and', 'or', 'but',
  'if', 'then', 'that', 'this', 'it', 'its', 'for', 'on', 'with', 'as', 'at', 'by', 'from', 'so', 'not',
  'no', 'do', 'does', 'did', 'my', 'your', 'our', 'their', 'his', 'her', 'we', 'you', 'they', 'i', 'he', 'she',
]);

const CONJ_ES = new Set([
  'y', 'e', 'pero', 'sino', 'porque', 'aunque', 'cuando', 'donde', 'mientras', 'como', 'que', 'o', 'u',
  'entonces', 'ademas', 'pues', 'si', 'para', 'hasta',
]);

const CONJ_EN = new Set([
  'and', 'but', 'or', 'so', 'because', 'which', 'that', 'when', 'if', 'while', 'although', 'though',
  'where', 'who', 'unless', 'until', 'then',
]);

const ABBREV_ES = new Set(['sr.', 'sra.', 'srta.', 'dr.', 'dra.', 'ing.', 'lic.', 'etc.', 'ej.', 'p.', 'pág.', 'vs.', 'ud.', 'uds.']);
const ABBREV_EN = new Set(['mr.', 'mrs.', 'ms.', 'dr.', 'prof.', 'st.', 'etc.', 'e.g.', 'i.e.', 'vs.', 'jr.', 'sr.']);

export function normalizeWord(word) {
  return String(word || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’]/g, "'")
    .replace(/[^a-z0-9']/g, '');
}

export function normalizeSpeechWords(text) {
  const out = [];
  const raw = String(text || '').match(WORD_RE) || [];
  for (const w of raw) {
    const n = normalizeWord(w);
    if (n) out.push(n);
  }
  return out;
}

export function detectLang(doc) {
  const text = (doc?.paragraphs || []).map((p) => p.text).join(' ');
  if (!text) return 'es';
  if (/[áéíóúñü¿¡]/i.test(text)) return 'es';
  const words = normalizeSpeechWords(text);
  let esHits = 0;
  let enHits = 0;
  for (const w of words) {
    if (STOP_ES.has(w)) esHits++;
    if (STOP_EN.has(w)) enHits++;
  }
  return enHits > esHits ? 'en' : 'es';
}

export function wordWeight(norm, lang) {
  if (!norm) return 0;
  if (/^\d+$/.test(norm)) return 0;
  const stops = lang === 'en' ? STOP_EN : STOP_ES;
  if (stops.has(norm)) return 0.2;
  if (norm.length <= 2) return 0.35;
  return 1.0 + Math.min(norm.length, 10) * 0.06;
}

export function isAbbreviation(word, lang) {
  const lower = word.toLowerCase();
  return lang === 'en' ? ABBREV_EN.has(lower) : ABBREV_ES.has(lower);
}

export function breakPhrases(text, maxWords = 7, lang = 'es') {
  const conjunctions = lang === 'en' ? CONJ_EN : CONJ_ES;
  const endsSentence = (w) => SENTENCE_END_RE.test(w) && !isAbbreviation(w, lang);

  const starts = [];
  const words = [];
  let i = 0;
  while (i < text.length) {
    while (i < text.length && text[i] === ' ') i++;
    if (i >= text.length) break;
    const s = i;
    while (i < text.length && text[i] !== ' ') i++;
    starts.push(s);
    words.push(text.slice(s, i));
  }
  if (words.length <= 1) return [];

  const breakAfter = new Array(words.length).fill(false);
  let count = 0;
  for (let k = 0; k < words.length - 1; k++) {
    count++;
    const w = words[k];
    const next = normalizeWord(words[k + 1]);
    const cut =
      endsSentence(w) ||
      ((CLAUSE_END_RE.test(w) || DASHES.has(w)) && count >= 3) ||
      count >= maxWords ||
      (count >= Math.max(3, maxWords - 2) && conjunctions.has(next));
    if (cut) {
      breakAfter[k] = true;
      count = 0;
    }
  }
  // Avoid stranding a single word alone unless it is a complete sentence.
  let phraseStart = 0;
  for (let k = 0; k < words.length; k++) {
    const endsPhrase = k === words.length - 1 || breakAfter[k];
    if (!endsPhrase) continue;
    if (k === phraseStart && phraseStart > 0 && !endsSentence(words[phraseStart - 1])) {
      breakAfter[phraseStart - 1] = false;
    }
    phraseStart = k + 1;
  }
  const positions = [];
  for (let k = 0; k < words.length - 1; k++) {
    if (breakAfter[k]) {
      const pos = starts[k + 1] - 1;
      if (pos >= 0 && text[pos] === ' ') positions.push(pos);
    }
  }
  return positions;
}

function wordEndingAt(text, last) {
  let s = last;
  while (s > 0 && !/\s/.test(text[s - 1])) s--;
  return text.slice(s, last + 1);
}

function startsLine(text, offset, lang) {
  let i = offset - 1;
  while (i >= 0 && ' "«(“‘—–'.includes(text[i])) i--;
  if (i < 0) return true;
  if (!'\n.!?…:;]。！？；：'.includes(text[i])) return false;
  return !(text[i] === '.' && isAbbreviation(wordEndingAt(text, i), lang));
}

function bracketNotes(text) {
  const out = [];
  let i = text.indexOf('[');
  while (i >= 0) {
    const close = text.indexOf(']', i + 1);
    if (close < 0) break;
    const paraEndRaw = text.indexOf(PARAGRAPH_SEPARATOR, i);
    const paraEnd = paraEndRaw < 0 ? text.length : paraEndRaw;
    const reopen = text.indexOf('[', i + 1);
    if (close > paraEnd || (reopen >= 0 && reopen < close)) {
      i = reopen;
      continue;
    }
    out.push([i, close]);
    i = text.indexOf('[', close + 1);
  }
  return out;
}

export function buildScriptModel(doc, { phraseMode = true, maxWords = 7, lang = null } = {}) {
  const resolvedLang = lang && lang !== 'auto' ? lang : (doc?.speechLang || detectLang(doc));
  let text = '';
  const emphasis = [];
  const headings = [];

  for (const p of doc?.paragraphs || []) {
    if (!p.text || !p.text.trim()) continue;
    if (text.length > 0) text += PARAGRAPH_SEPARATOR;
    const offset = text.length;
    const chars = p.text.split('');
    if (phraseMode && p.kind === 'BODY') {
      for (const pos of breakPhrases(p.text, maxWords, resolvedLang)) {
        chars[pos] = '\n';
      }
    }
    text += chars.join('');
    for (const [s, e] of p.emphasis || []) {
      emphasis.push([s + offset, e + offset]);
    }
    if (p.kind === 'HEADING') {
      headings.push([offset, offset + p.text.length - 1]);
    }
  }

  const notes = [...headings, ...bracketNotes(text)].sort((a, b) => a[0] - b[0]);
  const noteChars = new Uint8Array(text.length);
  for (const [s, e] of notes) {
    for (let k = Math.max(0, s); k <= Math.min(text.length - 1, e); k++) noteChars[k] = 1;
  }

  const tokens = [];
  WORD_RE.lastIndex = 0;
  let m;
  while ((m = WORD_RE.exec(text)) !== null) {
    const norm = normalizeWord(m[0]);
    if (!norm) continue;
    const start = m.index;
    const end = m.index + m[0].length;
    const inNote = noteChars[start] === 1;
    tokens.push({
      norm,
      start,
      end,
      spoken: !inNote,
      weight: wordWeight(norm, resolvedLang),
      anchor: startsLine(text, start, resolvedLang),
    });
  }

  const sections = [];
  if (headings.length >= 2) {
    for (let h = 0; h < headings.length; h++) {
      const [hs, he] = headings[h];
      const nextStart = h + 1 < headings.length ? headings[h + 1][0] : text.length;
      const firstToken = tokens.findIndex((t) => t.spoken && t.start > he && t.start < nextStart);
      if (firstToken >= 0) {
        const spokenCount = tokens.filter((t) => t.spoken && t.start > he && t.start < nextStart).length;
        sections.push({
          title: text.slice(hs, he + 1).trim(),
          first: firstToken,
          spokenTokens: spokenCount,
        });
      }
    }
  }

  const spokenTokens = tokens.reduce((acc, t) => acc + (t.spoken ? 1 : 0), 0);
  return {
    title: doc?.title || 'Guion',
    displayText: text,
    tokens,
    emphasis,
    notes,
    headings,
    lang: resolvedLang,
    sections: sections.length >= 2 ? sections : [],
    spokenTokens,
    durationSeconds(wpm) {
      if (!wpm || wpm <= 0) return 0;
      return Math.ceil((spokenTokens * 60) / wpm);
    },
    sectionAt(tokenIdx) {
      if (!this.sections.length) return -1;
      for (let i = this.sections.length - 1; i >= 0; i--) {
        if (this.sections[i].first <= tokenIdx) return i;
      }
      return 0;
    },
  };
}

export function stepLineTarget(model, curToken, delta) {
  const tokens = model.tokens;
  const text = model.displayText;
  const firsts = [];
  let lastLineStart = -1;
  let spokenSinceStop = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t.spoken) continue;
    const lineStart = t.start > 0 ? text.lastIndexOf('\n', t.start - 1) + 1 : 0;
    const isNewLine = lineStart !== lastLineStart;
    const tooLong = firsts.length > 0 && spokenSinceStop >= MAX_STEP_WORDS;
    if (isNewLine || t.anchor || tooLong) {
      firsts.push(i);
      lastLineStart = lineStart;
      spokenSinceStop = 1;
    } else {
      spokenSinceStop++;
    }
  }
  if (!firsts.length) return null;
  let line = -1;
  for (let i = firsts.length - 1; i >= 0; i--) {
    if (firsts[i] <= curToken) { line = i; break; }
  }
  let target;
  if (delta < 0 && line < 0) target = firsts[0];
  else if (delta < 0 && firsts[line] < curToken) target = firsts[line];
  else if (delta < 0) target = firsts[Math.max(0, line + delta)];
  else if (line + delta >= firsts.length) return null;
  else target = firsts[Math.max(0, line + delta)];
  return target === curToken ? null : target;
}

export function stepParagraphTarget(model, curToken, delta) {
  const tokens = model.tokens;
  const text = model.displayText;
  const sep = PARAGRAPH_SEPARATOR;
  const firsts = [];
  let lastParaStart = -1;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t.spoken) continue;
    const sepIdx = t.start < sep.length ? -1 : text.lastIndexOf(sep, t.start - sep.length);
    const paraStart = sepIdx < 0 ? 0 : sepIdx + sep.length;
    if (paraStart !== lastParaStart) {
      firsts.push(i);
      lastParaStart = paraStart;
    }
  }
  if (!firsts.length) return null;
  let idx = -1;
  for (let i = firsts.length - 1; i >= 0; i--) {
    if (firsts[i] <= curToken) { idx = i; break; }
  }
  let target;
  if (delta < 0 && idx < 0) target = firsts[0];
  else if (delta < 0 && firsts[idx] < curToken) target = firsts[idx];
  else if (delta < 0) target = firsts[Math.max(0, idx + delta)];
  else if (idx + delta >= firsts.length) return null;
  else target = firsts[Math.max(0, idx + delta)];
  return target === curToken ? null : target;
}

export function stepSectionTarget(model, curToken, delta) {
  const sections = model.sections;
  if (!sections.length) return null;
  const at = model.sectionAt(curToken);
  if (delta > 0) return sections[at + 1]?.first ?? null;
  if (curToken > sections[at].first) return sections[at].first;
  return sections[Math.max(0, at - 1)].first;
}

export function fallbackScreenTarget(model, curSpokenPos, totalSpoken, fraction) {
  if (totalSpoken <= 0) return null;
  let deltaWords = Math.round(fraction * FALLBACK_SCREEN_WORDS);
  if (deltaWords === 0) deltaWords = fraction < 0 ? -1 : 1;
  const nextPos = Math.max(0, Math.min(totalSpoken - 1, curSpokenPos + deltaWords));
  let seen = 0;
  for (let i = 0; i < model.tokens.length; i++) {
    if (!model.tokens[i].spoken) continue;
    if (seen === nextPos) return i;
    seen++;
  }
  return null;
}

export function formatDuration(seconds) {
  const s = Math.max(0, Math.floor(seconds || 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}
