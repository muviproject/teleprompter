// Pure JS document & clipboard importers — mirrors Eli Promter Android behavior.
// Preserves Google Docs single-newline paragraphs, HTML bold spans (ignoring Docs'
// <b style="font-weight:normal"> wrapper), headings, lists, and [stage notes].

const SENTENCE_END = /[.!?…:;。！？；：]["'»”’)\]]*$/;
const BLOCK_START = /^\s*(#{1,6}\s+|([-*+•]|\d{1,3}[.)])\s+|\[[^\]]+\]\s*$)/;
const HEADING_START = /^\s{0,3}#{1,6}\s+/;
const LIST_START = /^\s*([-*+•]|\d{1,3}[.)])\s+/;
const STANDALONE_NOTE = /^\s*\[[^\]]+\]\s*$/;
const HORIZONTAL_RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const MULTI_SPACE = /[ \t]{2,}/g;
const BLANK_LINE_SPLIT = /\n[ \t\u00A0]*\n+/;

const NAMED_ENTITIES = {
  nbsp: '\u00A0', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
  laquo: '«', raquo: '»', mdash: '—', ndash: '–', hellip: '…', shy: '\u00AD',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', bdquo: '„', bull: '•',
  copy: '©', reg: '®', trade: '™', times: '×', minus: '−', deg: '°',
  aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú',
  Aacute: 'Á', Eacute: 'É', Iacute: 'Í', Oacute: 'Ó', Uacute: 'Ú',
  ntilde: 'ñ', Ntilde: 'Ñ', uuml: 'ü', Uuml: 'Ü', iquest: '¿', iexcl: '¡',
};

const REMOVED_HTML_BLOCKS = ['script', 'style', 'head', 'noscript', 'template'];
const HTML_BLOCK_TAGS = new Set([
  'p', 'div', 'br', 'li', 'tr', 'section', 'article', 'blockquote', 'ul', 'ol', 'table', 'hr',
  'header', 'footer', 'main', 'aside', 'nav', 'dd', 'dt', 'pre', 'figure', 'figcaption',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
]);
const HTML_HEADINGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const BOLD_STYLE = /font-weight\s*:\s*(bold|[6-9]00)/i;
const NORMAL_WEIGHT_STYLE = /font-weight\s*:\s*(normal|[1-5]00)/i;
const ENTITY_RE = /&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g;
const HTML_TAG_RE = /<(\/?)([a-zA-Z][a-zA-Z0-9]{0,30})([^<>]*)>/g;

class ParagraphBuilder {
  constructor() {
    this.chars = [];
    this.em = [];
  }

  append(text, emphasized = false) {
    const normalized = String(text || '').normalize('NFC');
    for (let i = 0; i < normalized.length; i++) {
      const ch = normalized[i];
      const code = ch.charCodeAt(0);
      if (code === 0x00AD || code === 0x200B || code === 0x200C || code === 0x200D || code === 0x2060 || code === 0xFEFF) {
        continue;
      }
      if (/\s/.test(ch) || code === 0x00A0 || code === 0x202F || code === 0x2007) {
        if (this.chars.length > 0 && this.chars[this.chars.length - 1] !== ' ') {
          this.chars.push(' ');
          this.em.push(Boolean(emphasized));
        }
      } else if (code >= 32) {
        this.chars.push(ch);
        this.em.push(Boolean(emphasized));
      }
    }
  }

  clear() {
    this.chars = [];
    this.em = [];
  }

  build(kind = 'BODY') {
    let s = 0;
    let e = this.chars.length;
    while (s < e && this.chars[s] === ' ') s++;
    while (e > s && this.chars[e - 1] === ' ') e--;
    if (s >= e) return null;
    const emphasis = [];
    let runStart = -1;
    let runEnd = -1;
    for (let k = s; k < e; k++) {
      if (this.chars[k] === ' ') continue;
      if (this.em[k]) {
        if (runStart < 0) runStart = k;
        runEnd = k;
      } else if (runStart >= 0) {
        emphasis.push([runStart - s, runEnd - s]);
        runStart = -1;
      }
    }
    if (runStart >= 0) emphasis.push([runStart - s, runEnd - s]);
    return { text: this.chars.slice(s, e).join(''), kind, emphasis };
  }
}

export function decodeHtmlEntities(s) {
  return s.replace(ENTITY_RE, (full, e) => {
    if (e[0] === '#') {
      const hex = e[1] === 'x' || e[1] === 'X';
      const cp = parseInt(hex ? e.slice(2) : e.slice(1), hex ? 16 : 10);
      if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10FFFF) {
        try { return String.fromCodePoint(cp); } catch { return ''; }
      }
      return full;
    }
    return NAMED_ENTITIES[e] ?? full;
  });
}

function stripHtmlBlocks(html) {
  let out = '';
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, lt);
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end < 0 ? html.length : end + 3;
      out += ' ';
      continue;
    }
    if (html.startsWith('<!', lt) || html.startsWith('<?', lt)) {
      const gt = html.indexOf('>', lt + 2);
      i = gt < 0 ? html.length : gt + 1;
      out += ' ';
      continue;
    }
    const lowerRest = html.slice(lt + 1, lt + 12).toLowerCase();
    const block = REMOVED_HTML_BLOCKS.find((tag) => {
      if (!lowerRest.startsWith(tag)) return false;
      const next = lowerRest[tag.length];
      return !next || !/[a-z0-9]/.test(next);
    });
    if (block) {
      const closeRe = new RegExp(`</${block}\\s*>`, 'i');
      const m = closeRe.exec(html.slice(lt + 1));
      if (block === 'head' && !m) {
        const bm = /<body\b/i.exec(html.slice(lt + 1));
        if (bm) {
          i = lt + 1 + bm.index;
          out += ' ';
          continue;
        }
      }
      if (!m) {
        const gt = html.indexOf('>', lt + 1);
        i = gt < 0 ? html.length : gt + 1;
      } else {
        i = lt + 1 + m.index + m[0].length;
      }
      out += ' ';
      continue;
    }
    out += '<';
    i = lt + 1;
  }
  return out;
}

export function parseHtml(html, title = 'Guion') {
  const src = stripHtmlBlocks(String(html || ''));
  const paragraphs = [];
  const pb = new ParagraphBuilder();
  let kind = 'BODY';
  let boldDepth = 0;
  const bBold = [];
  const spanBold = [];

  const flush = () => {
    const built = pb.build(kind);
    if (built) paragraphs.push(built);
    pb.clear();
    kind = 'BODY';
  };

  HTML_TAG_RE.lastIndex = 0;
  let last = 0;
  let m;
  while ((m = HTML_TAG_RE.exec(src)) !== null) {
    if (m.index > last) {
      pb.append(decodeHtmlEntities(src.slice(last, m.index)), boldDepth > 0);
    }
    last = m.index + m[0].length;
    const closing = m[1] === '/';
    const name = m[2].toLowerCase();
    const attrs = m[3] || '';
    if (HTML_BLOCK_TAGS.has(name)) {
      flush();
      if (!closing && HTML_HEADINGS.has(name)) kind = 'HEADING';
    } else if (name === 'b' || name === 'strong') {
      if (closing) {
        if (bBold.pop()) boldDepth = Math.max(0, boldDepth - 1);
      } else {
        // Ignore Google Docs' clipboard wrapper <b style="font-weight:normal;" id="docs-internal-guid-...">
        const bold = !NORMAL_WEIGHT_STYLE.test(attrs);
        bBold.push(bold);
        if (bold) boldDepth++;
      }
    } else if (name === 'span') {
      if (closing) {
        if (spanBold.pop()) boldDepth = Math.max(0, boldDepth - 1);
      } else {
        const bold = BOLD_STYLE.test(attrs);
        spanBold.push(bold);
        if (bold) boldDepth++;
      }
    }
  }
  if (last < src.length) pb.append(decodeHtmlEntities(src.slice(last)), boldDepth > 0);
  flush();

  const titleMatch = /<title[^<>]{0,200}>([^<]{0,300})<\/title>/i.exec(String(html || '').slice(0, 65536));
  const resolvedTitle = (titleMatch && decodeHtmlEntities(titleMatch[1]).trim()) || title;
  return { title: resolvedTitle, format: 'HTML', paragraphs, speechLang: null };
}

export function shouldJoinSoftWrap(prevLine, nextLine) {
  if (SENTENCE_END.test(prevLine)) return false;
  if (BLOCK_START.test(nextLine)) return false;
  const first = nextLine[0];
  if (!first) return false;
  return first !== first.toUpperCase() && first === first.toLowerCase();
}

export function parsePlainText(text, title = 'Guion', format = 'TXT') {
  const src = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const hasBlankLines = /\n[ \t\u00A0]*\n/.test(src.trim());
  const paragraphs = [];
  const pb = new ParagraphBuilder();
  let lastRawLine = '';

  const flush = () => {
    const built = pb.build('BODY');
    if (built) paragraphs.push(built);
    pb.clear();
    lastRawLine = '';
  };

  for (const line of src.split('\n')) {
    if (!line.trim()) {
      flush();
      continue;
    }
    const trimmed = line.trim();
    if (hasBlankLines && lastRawLine && shouldJoinSoftWrap(lastRawLine, trimmed)) {
      pb.append(' ');
      pb.append(trimmed);
      lastRawLine = trimmed;
    } else {
      if (lastRawLine) flush();
      pb.append(trimmed);
      lastRawLine = trimmed;
    }
  }
  flush();
  return { title, format, paragraphs, speechLang: null };
}

function stripDelimited(src, open, close) {
  if (!src.includes(open)) return src;
  let out = '';
  let i = 0;
  while (true) {
    const start = src.indexOf(open, i);
    if (start < 0) return out + src.slice(i);
    out += src.slice(i, start);
    const end = src.indexOf(close, start + open.length);
    if (end < 0) return out + src.slice(start);
    i = end + close.length;
  }
}

function stripQuote(line) {
  let i = 0;
  while (i < line.length && /\s/.test(line[i])) i++;
  if (i >= line.length || line[i] !== '>') return line;
  while (i < line.length && line[i] === '>') {
    i++;
    if (i < line.length && /\s/.test(line[i])) i++;
  }
  return line.slice(i);
}

function isHorizontalRule(line) {
  let i = 0;
  while (i < line.length && /\s/.test(line[i])) i++;
  if (i > 3 || i >= line.length) return false;
  const marker = line[i];
  if (marker !== '-' && marker !== '*' && marker !== '_') return false;
  let count = 0;
  for (let k = i; k < line.length; k++) {
    const c = line[k];
    if (c === marker) count++;
    else if (!/\s/.test(c)) return false;
  }
  return count >= 3;
}

function headingText(rest) {
  const t = rest.trimEnd();
  const trimmed = t.replace(/#+$/, '');
  const hashes = t.length - trimmed.length;
  if (hashes > 0 && (hashes === t.length || /\s/.test(t[t.length - hashes - 1]))) {
    return trimmed.trimEnd();
  }
  return t;
}

function stripItalic(s) {
  if (!s.includes('*') && !s.includes('_')) return s;
  const isBlank = (c) => /\s/.test(c);
  const joins = (c) => /[\p{L}\p{N}*_]/u.test(c);
  const starClosers = [];
  const underClosers = [];
  for (let j = 1; j < s.length; j++) {
    const c = s[j];
    if ((c === '*' || c === '_') && !isBlank(s[j - 1]) && (j + 1 === s.length || !joins(s[j + 1]))) {
      (c === '*' ? starClosers : underClosers).push(j);
    }
  }
  let out = '';
  let copied = 0;
  let nextStar = 0;
  let nextUnder = 0;
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if ((c === '*' || c === '_') && (i === 0 || !joins(s[i - 1])) && i + 1 < s.length && !isBlank(s[i + 1])) {
      const closers = c === '*' ? starClosers : underClosers;
      let k = c === '*' ? nextStar : nextUnder;
      while (k < closers.length && closers[k] < i + 2) k++;
      if (c === '*') nextStar = k;
      else nextUnder = k;
      if (k < closers.length) {
        const close = closers[k];
        out += s.slice(copied, i) + s.slice(i + 1, close);
        copied = close + 1;
        i = close + 1;
        continue;
      }
    }
    i++;
  }
  return out + s.slice(copied);
}

function parseInlineMarkdown(raw, kind) {
  const escapes = [];
  let s = String(raw || '').replace(/\\([\\`*_{}[\]()#+\-.!=~|<>%])/g, (_, ch) => {
    escapes.push(ch);
    return `\uE000${escapes.length - 1}\uE001`;
  });
  const target = '\\(([^()]*(?:\\([^()]*\\)[^()]*)*)\\)';
  s = s.replace(new RegExp(`!\\[[^\\[\\]]*\\]${target}|!\\[\\[[^\\[\\]]*\\]\\]`, 'g'), '');
  s = s.replace(/\[\[([^[\]|#]*)(?:#[^[\]|]*)?(?:\|([^[\]]+))?\]\]/g, (_, a, b) => b || a);
  s = s.replace(new RegExp(`\\[([^\\[\\]]+)\\]${target}`, 'g'), '$1');
  s = s.replace(/<(https?:\/\/|mailto:)[^<>\s]+>/g, '');
  s = s.replace(/`+([^`]*)`+/g, '$1');
  s = stripDelimited(s, '~~', '~~');
  s = s.replace(/<\/?[a-zA-Z][^<>]*>/g, '');

  const restore = (str) => escapes.length === 0 ? str : str.replace(/\uE000(\d+)\uE001/g, (_, idx) => escapes[Number(idx)] ?? '');
  const pb = new ParagraphBuilder();
  const strongRe = /(\*\*|__|==)(.+?)\1/g;
  let last = 0;
  let m;
  while ((m = strongRe.exec(s)) !== null) {
    pb.append(restore(stripItalic(s.slice(last, m.index))), false);
    pb.append(restore(stripItalic(m[2])), true);
    last = m.index + m[0].length;
  }
  pb.append(restore(stripItalic(s.slice(last))), false);
  return pb.build(kind);
}

export function parseMarkdown(text, title = 'Guion', { preserveLineBreaks = false } = {}) {
  let src = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (src.startsWith('---\n')) {
    const end = src.indexOf('\n---', 3);
    if (end > 0) {
      const after = src.indexOf('\n', end + 4);
      src = after < 0 ? '' : src.slice(after + 1);
    }
  }
  src = stripDelimited(stripDelimited(src, '<!--', '-->'), '%%', '%%');

  const paragraphs = [];
  let pending = '';
  let inFence = false;

  const emit = (raw, kind) => {
    const built = parseInlineMarkdown(raw, kind);
    if (built) paragraphs.push(built);
  };

  const flush = () => {
    if (pending.trim()) emit(pending, 'BODY');
    pending = '';
  };

  for (const rawLine of src.split('\n')) {
    const line = rawLine.trimEnd();
    if (/^\s*(```|~~~)/.test(line)) {
      flush();
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      if (line.trim()) {
        const pb = new ParagraphBuilder();
        pb.append(line);
        const built = pb.build('BODY');
        if (built) paragraphs.push(built);
      }
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    const hm = HEADING_START.exec(line);
    if (hm) {
      flush();
      emit(headingText(line.slice(hm[0].length)), 'HEADING');
      continue;
    }
    if (isHorizontalRule(line)) {
      flush();
      continue;
    }
    let content = stripQuote(line);
    const lm = /^(\s*([-*+]|\d{1,3}[.)])\s+)/.exec(content);
    if (lm) {
      flush();
      content = content.slice(lm[0].length).replace(/^\[[ xX]\]\s+/, '');
      emit(content, 'BODY');
      continue;
    }
    if (content.trimStart().startsWith('|')) {
      const t = content.trim();
      if (t.includes('--') && /^[|:\-\s]+$/.test(t)) continue;
      content = t.replace(/^\||\|$/g, '').split('|').map((c) => c.trim()).join(' ');
    }
    if (preserveLineBreaks) {
      flush();
      emit(content.trim(), 'BODY');
    } else {
      pending = pending ? `${pending} ${content.trim()}` : content.trim();
    }
  }
  flush();
  return { title, format: 'MD', paragraphs, speechLang: null };
}

function escapeInlineMd(t) {
  let out = '';
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    const prev = i > 0 ? t[i - 1] : ' ';
    const next = i + 1 < t.length ? t[i + 1] : ' ';
    const shouldEscape =
      (c === '\\' && ('\\`*_{}[]()#+-.!=~|<>%'.includes(next) || i + 1 === t.length)) ||
      c === '*' || c === '_' || c === '`' ||
      ((c === '=' || c === '~') && next === c) ||
      (c === '%' && prev === '%') ||
      (c === '[' && (prev === '!' || prev === '[')) ||
      (c === '(' && prev === ']') ||
      (c === '<' && (/[a-zA-Z/!]/.test(next))) ||
      (c === '!' && prev === '<');
    if (shouldEscape) out += '\\';
    out += c;
  }
  return out;
}

function escapeLineStartMd(line) {
  if (!line) return line;
  if ('#>|+-~'.includes(line[0])) return '\\' + line;
  const dm = /^(\d{1,3})([.)])(\s|$)/.exec(line);
  if (dm) return `${dm[1]}\\${dm[2]}${line.slice(dm[1].length + 1)}`;
  return line;
}

export function toMarkdown(doc) {
  return (doc.paragraphs || []).map((p) => {
    if (p.kind === 'HEADING') {
      const escaped = escapeInlineMd(p.text);
      const t = escaped.replace(/#+$/, '');
      const hashes = escaped.length - t.length;
      const safe = hashes > 0 && (hashes === escaped.length || /\s/.test(escaped[escaped.length - hashes - 1]))
        ? t + '\\#'.repeat(hashes)
        : escaped;
      return '# ' + safe;
    }
    const sorted = [...(p.emphasis || [])].sort((a, b) => a[0] - b[0]);
    let last = 0;
    let body = '';
    for (const [s, e] of sorted) {
      if (s < last || e >= p.text.length) continue;
      body += escapeInlineMd(p.text.slice(last, s));
      body += '**' + escapeInlineMd(p.text.slice(s, e + 1)) + '**';
      last = e + 1;
    }
    body += escapeInlineMd(p.text.slice(last));
    return escapeLineStartMd(body);
  }).join('\n\n');
}

export function fromPlainText(text, title = 'Guion') {
  const looksLikeMarkdown = /(^|\n)(#{1,6} |[-*] |> )|\*\*[^*\n]{1,500}\*\*/.test(text);
  const doc = looksLikeMarkdown
    ? parseMarkdown(text, title, { preserveLineBreaks: true })
    : parsePlainText(text, title);
  return { ...doc, format: 'TEXT' };
}

export function fromClipboard(plainText, htmlText, title = 'Portapapeles') {
  if (htmlText && htmlText.trim()) {
    const parsed = parseHtml(htmlText, title);
    if (parsed.paragraphs.some((p) => p.text.trim())) {
      return { ...parsed, title, format: 'TEXT' };
    }
  }
  return fromPlainText(plainText || '', title);
}

export function parseSrtVtt(text, title = 'Subtítulos', format = 'SRT') {
  const src = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = src.split(/\n{2,}/);
  const paragraphs = [];
  for (const raw of blocks) {
    const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length) continue;
    if (lines[0].startsWith('WEBVTT') || lines[0].startsWith('STYLE') || lines[0].startsWith('NOTE')) continue;
    const textLines = lines.filter((l) => !/^\d+$/.test(l) && !/-->/.test(l));
    if (!textLines.length) continue;
    const cleaned = textLines.join(' ').replace(/<[^>]+>/g, '').replace(/\{\\[^}]*\}/g, '').trim();
    if (!cleaned) continue;
    const pb = new ParagraphBuilder();
    pb.append(decodeHtmlEntities(cleaned));
    const built = pb.build('BODY');
    if (built) paragraphs.push(built);
  }
  return { title, format, paragraphs, speechLang: null };
}

export function reflowText(input) {
  const normalized = String(input || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = normalized.split(BLANK_LINE_SPLIT);
  const outBlocks = [];

  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trimEnd()).filter((l) => l.trim().length > 0);
    if (!lines.length) continue;
    const outLines = [];
    let pending = '';

    const flushPending = () => {
      if (pending) {
        outLines.push(pending);
        pending = '';
      }
    };

    for (const raw of lines) {
      const trimmed = raw.trim();
      const keepOwnLine = HEADING_START.test(trimmed) || STANDALONE_NOTE.test(trimmed) || HORIZONTAL_RULE.test(trimmed);
      const isList = LIST_START.test(trimmed);

      if (keepOwnLine) {
        flushPending();
        outLines.push(trimmed);
      } else if (isList) {
        flushPending();
        pending = trimmed;
      } else if (!pending) {
        pending = trimmed;
      } else {
        const lastChar = pending[pending.length - 1];
        const prevChar = pending.length > 1 ? pending[pending.length - 2] : '';
        const firstChar = trimmed[0];
        const firstIsLower = firstChar === firstChar.toLowerCase() && firstChar !== firstChar.toUpperCase();
        if (lastChar === '-' && /\p{L}/u.test(prevChar) && firstIsLower) {
          pending = pending.slice(0, -1) + trimmed;
        } else if (SENTENCE_END.test(pending) && !firstIsLower) {
          flushPending();
          pending = trimmed;
        } else {
          pending += ' ' + trimmed;
        }
      }
    }
    flushPending();
    outBlocks.push(outLines.map((l) => l.replace(MULTI_SPACE, ' ')).join('\n'));
  }

  return outBlocks.join('\n\n');
}

export function importUploadedFile(text, fileName = '') {
  const lower = String(fileName || '').toLowerCase();
  const title = (fileName ? fileName.replace(/\.[^.]+$/, '') : '') || 'Guion';
  if (lower.endsWith('.srt')) return parseSrtVtt(text, title, 'SRT');
  if (lower.endsWith('.vtt') || text.trimStart().startsWith('WEBVTT')) return parseSrtVtt(text, title, 'VTT');
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return parseHtml(text, title);
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return parseMarkdown(text, title);
  return parsePlainText(text, title);
}
