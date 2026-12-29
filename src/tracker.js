// Local-alignment fuzzy voice tracker ported from Eli Promter's ScriptTracker.kt.

const TAIL = 8;
const FOLLOW_MAX = 3;
const FOLLOW_MIN_SCORE = 0.6;
const JUMP_MIN_EVIDENCE = 1.4;
const JUMP_SURE_EVIDENCE = 3.2;
const JUMP_MARGIN = 0.6;
const NEAR_LINES = 2;
const NEAR_WORDS = 30;
const NEAR_MIN_EVIDENCE = 0.9;
const NEAR_MARGIN = 0.4;
const PREFIX_SIM = 0.75;
const MATCH_SIM = 0.72;
const MISMATCH = -0.7;
const GAP_HYP = 0.6;
const GAP_SCRIPT = 0.35;
const LAST_WORD_PENALTY = 0.4;
const MAX_GAP = 2;

const FILLERS = new Set(['uh', 'um', 'er', 'ah', 'eh', 'emm', 'mmm', 'este']);

function levenshtein(a, b) {
  const n = a.length;
  const m = b.length;
  if (n === 0) return m;
  if (m === 0) return n;
  const prev = new Int32Array(m + 1);
  const cur = new Int32Array(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j;
  for (let i = 1; i <= n; i++) {
    cur[0] = i;
    const ca = a[i - 1];
    for (let j = 1; j <= m; j++) {
      const cost = ca === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    prev.set(cur);
  }
  return prev[m];
}

function similarity(a, b) {
  if (a === b) return 1;
  if (!a || !b) return 0;
  const maxLen = Math.max(a.length, b.length);
  if (Math.abs(a.length - b.length) > 2 && maxLen <= 5) return 0;
  const dist = levenshtein(a, b);
  return Math.max(0, 1 - dist / maxLen);
}

function stem(w, lang) {
  if (w.length <= 4) return w;
  if (lang === 'en') {
    return w.replace(/(ings?|ed|es|s)$/, '').slice(0, 6);
  }
  // Spanish simple suffix trim for verb/plural robustness.
  return w.replace(/(ando|iendo|mente|cion|sion|es|s)$/, '').slice(0, 6);
}

function createRow(n) {
  return {
    h: new Float32Array(n),
    strong: new Int32Array(n),
    ev: new Float32Array(n),
    ends: new Uint8Array(n),
    scriptGap: new Int32Array(n),
    hypGap: new Int32Array(n),
    start: new Int32Array(n).fill(-1),
    prefix: new Uint8Array(n),
  };
}

function clearRow(r) {
  r.h.fill(0);
  r.strong.fill(0);
  r.ev.fill(0);
  r.ends.fill(0);
  r.scriptGap.fill(0);
  r.hypGap.fill(0);
  r.start.fill(-1);
  r.prefix.fill(0);
}

function copyCell(r, from, to) {
  r.h[to] = r.h[from];
  r.strong[to] = r.strong[from];
  r.ev[to] = r.ev[from];
  r.ends[to] = r.ends[from];
  r.scriptGap[to] = r.scriptGap[from];
  r.hypGap[to] = r.hypGap[from];
  r.start[to] = r.start[from];
  r.prefix[to] = r.prefix[from];
}

function copyRow(src, dst) {
  dst.h.set(src.h);
  dst.strong.set(src.strong);
  dst.ev.set(src.ev);
  dst.ends.set(src.ends);
  dst.scriptGap.set(src.scriptGap);
  dst.hypGap.set(src.hypGap);
  dst.start.set(src.start);
  dst.prefix.set(src.prefix);
}

export class ScriptTracker {
  constructor(tokens = [], lang = 'es') {
    this.lang = lang;
    this.tokenCount = tokens.length;
    const spoken = [];
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].spoken) spoken.push(i);
    }
    this.spokenIdx = Int32Array.from(spoken);
    this.words = spoken.map((idx) => tokens[idx].norm);
    this.anchors = Uint8Array.from(spoken.map((idx) => (tokens[idx].anchor ? 1 : 0)));

    this.lineIndex = new Int32Array(this.words.length);
    let lineN = 0;
    for (let j = 0; j < this.words.length; j++) {
      if (this.anchors[j]) lineN++;
      this.lineIndex[j] = lineN;
    }

    const stems = this.words.map((w) => stem(w, lang));
    const df = new Map();
    for (const st of stems) df.set(st, (df.get(st) || 0) + 1);

    this.weights = new Float32Array(this.words.length);
    this.weightedBefore = new Int32Array(this.words.length + 1);
    for (let j = 0; j < this.words.length; j++) {
      const base = tokens[spoken[j]].weight;
      const w = base === 0 ? 0 : base * (0.35 + 0.65 / (df.get(stems[j]) || 1));
      this.weights[j] = w;
      this.weightedBefore[j + 1] = this.weightedBefore[j] + (w > 0 ? 1 : 0);
    }

    const vocabMap = new Map();
    this.vocabId = new Int32Array(this.words.length);
    for (let j = 0; j < this.words.length; j++) {
      const w = this.words[j];
      if (!vocabMap.has(w)) vocabMap.set(w, vocabMap.size);
      this.vocabId[j] = vocabMap.get(w);
    }
    this.vocab = Array.from(vocabMap.keys());
    this.simCache = new Map();

    const n = this.words.length + 1;
    this.rowA = createRow(n);
    this.rowB = createRow(n);
    this.rowPrevLast = createRow(n);

    this.position = 0;
    this.pendingTarget = -1;
    this.lastHyp = '';
  }

  get size() {
    return this.words.length;
  }

  tokenIndexAt(pos) {
    if (pos >= this.spokenIdx.length) return this.tokenCount;
    return this.spokenIdx[Math.max(0, pos)];
  }

  nextTokenIndex() {
    return this.tokenIndexAt(this.position);
  }

  reset(toPosition = 0) {
    this.position = Math.max(0, Math.min(this.size, toPosition));
    this.pendingTarget = -1;
    this.lastHyp = '';
  }

  jumpToToken(tokenIndex) {
    // Binary search for first spoken token >= tokenIndex.
    let lo = 0;
    let hi = this.spokenIdx.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.spokenIdx[mid] < tokenIndex) lo = mid + 1;
      else hi = mid;
    }
    this.reset(lo);
  }

  wordDelta(target) {
    const t = Math.max(0, Math.min(this.size, target));
    const p = Math.max(0, Math.min(this.size, this.position));
    const d = this.weightedBefore[t] - this.weightedBefore[p];
    return target < this.position ? Math.min(d, -1) : d;
  }

  isNear(c) {
    if (this.size === 0) return false;
    const here = this.lineIndex[Math.max(0, Math.min(this.size - 1, this.position))];
    return Math.abs(this.lineIndex[c.end] - here) <= NEAR_LINES && Math.abs(this.wordDelta(c.end + 1)) <= NEAR_WORDS;
  }

  net(c) {
    const delta = this.wordDelta(c.end + 1);
    let cost = 1.2;
    if (delta >= 0 && delta <= FOLLOW_MAX) cost = 0;
    else if (this.isNear(c) && c.start >= 0 && this.anchors[c.start]) cost = 0.3;
    else if (delta >= -3 && delta <= -1) cost = 0.9;
    else if (delta < 0) cost = 1.0;
    else if (delta <= 12) cost = 0.6;
    return c.score - cost;
  }

  align(hyp) {
    const m = hyp.length;
    const w = this.size;
    const hypSet = new Set(hyp);
    for (const k of this.simCache.keys()) {
      if (!hypSet.has(k)) this.simCache.delete(k);
    }
    const sims = hyp.map((word) => {
      let row = this.simCache.get(word);
      if (!row) {
        row = new Float32Array(this.vocab.length);
        for (let v = 0; v < this.vocab.length; v++) row[v] = similarity(word, this.vocab[v]);
        this.simCache.set(word, row);
      }
      return row;
    });

    const lastWord = hyp[m - 1];
    const lastMayBePrefix = lastWord.length >= 2;
    let prev = this.rowA;
    let cur = this.rowB;
    clearRow(prev);
    clearRow(this.rowPrevLast);

    for (let i = 1; i <= m; i++) {
      const word = hyp[i - 1];
      const simRow = sims[i - 1];
      cur.h[0] = 0;
      cur.strong[0] = 0;
      cur.ev[0] = 0;
      cur.ends[0] = 0;
      cur.scriptGap[0] = 0;
      cur.hypGap[0] = 0;
      cur.start[0] = -1;
      cur.prefix[0] = 0;

      for (let j = 1; j <= w; j++) {
        const sj = j - 1;
        let weight = this.weights[sj];
        if (weight === 0) {
          copyCell(cur, j - 1, j);
          cur.ends[j] = 0;
          cur.prefix[j] = 0;
          continue;
        }
        let sim = simRow[this.vocabId[sj]];
        let isMatch = sim >= MATCH_SIM;
        let isStrong = isMatch;
        if (!isMatch && i === m && lastMayBePrefix && this.words[sj].length > word.length && this.words[sj].startsWith(word)) {
          isMatch = true;
          isStrong = false;
          sim = PREFIX_SIM;
          weight *= 0.5;
        }

        const mismatchAllowed = prev.scriptGap[j - 1] < MAX_GAP && prev.hypGap[j - 1] < MAX_GAP;
        const diag = isMatch ? prev.h[j - 1] + weight * (1 + sim) : mismatchAllowed ? prev.h[j - 1] + MISMATCH : 0;
        const up = prev.hypGap[j] < MAX_GAP ? prev.h[j] - GAP_HYP : 0;
        const left = cur.scriptGap[j - 1] < MAX_GAP ? cur.h[j - 1] - GAP_SCRIPT * Math.max(weight, 0.1) : 0;

        let best = 0;
        let s = 0;
        let e = 0;
        let matched = 0;
        let sg = 0;
        let hg = 0;
        let st = -1;
        let pre = 0;

        if (diag > best) {
          best = diag;
          s = prev.strong[j - 1] + (isStrong ? 1 : 0);
          e = prev.ev[j - 1] + (isMatch ? weight * sim : 0);
          matched = isMatch ? 1 : 0;
          pre = isMatch && !isStrong ? 1 : 0;
          st = prev.h[j - 1] > 0 ? prev.start[j - 1] : isMatch ? sj : -1;
          if (!isMatch) {
            sg = prev.scriptGap[j - 1] + 1;
            hg = prev.hypGap[j - 1] + 1;
          }
        }
        if (up > best) {
          best = up;
          s = prev.strong[j];
          e = prev.ev[j];
          matched = 0;
          pre = 0;
          st = prev.start[j];
          sg = prev.scriptGap[j];
          hg = prev.hypGap[j] + 1;
        }
        if (left > best) {
          best = left;
          s = cur.strong[j - 1];
          e = cur.ev[j - 1];
          matched = 0;
          pre = 0;
          st = cur.start[j - 1];
          hg = cur.hypGap[j - 1];
          sg = cur.scriptGap[j - 1] + 1;
        }

        cur.h[j] = best;
        cur.strong[j] = s;
        cur.ev[j] = e;
        cur.ends[j] = matched;
        cur.scriptGap[j] = sg;
        cur.hypGap[j] = hg;
        cur.start[j] = st;
        cur.prefix[j] = pre;
      }

      if (i === m - 1) copyRow(cur, this.rowPrevLast);
      const tmp = prev;
      prev = cur;
      cur = tmp;
    }

    const last = prev;
    const out = [];
    for (let j = 1; j <= w; j++) {
      let bestScore = 0;
      let bestRow = null;
      if (m >= 2 && this.rowPrevLast.ends[j]) {
        const sc = this.rowPrevLast.h[j] - LAST_WORD_PENALTY;
        if (sc > bestScore) {
          bestScore = sc;
          bestRow = this.rowPrevLast;
        }
      }
      if (last.ends[j] && last.h[j] > bestScore) {
        bestScore = last.h[j];
        bestRow = last;
      }
      if (bestRow) {
        out.push({
          end: j - 1,
          score: bestScore,
          strong: bestRow.strong[j],
          evidence: bestRow.ev[j],
          start: bestRow.start[j],
          endsWithPrefix: bestRow.prefix[j] === 1,
        });
      }
    }
    return out;
  }

  onHypothesis(hypothesisWords) {
    const filtered = hypothesisWords.filter((w) => w && !FILLERS.has(w));
    const hyp = filtered.slice(-TAIL);
    const sig = hyp.join(' ');
    if (!hyp.length || sig === this.lastHyp || this.size === 0) {
      return { moved: false, position: this.position, nextToken: this.nextTokenIndex(), reason: 'no new words' };
    }
    this.lastHyp = sig;

    const candidates = this.align(hyp);
    if (!candidates.length) {
      return { moved: false, position: this.position, nextToken: this.nextTokenIndex(), reason: 'no match' };
    }

    let best = candidates[0];
    let bestNet = this.net(best);
    for (let i = 1; i < candidates.length; i++) {
      const n = this.net(candidates[i]);
      if (n > bestNet) {
        best = candidates[i];
        bestNet = n;
      }
    }

    const target = best.end + 1;
    const delta = this.wordDelta(target);
    if (delta >= 0 && delta <= FOLLOW_MAX) {
      if (best.score < FOLLOW_MIN_SCORE) {
        return { moved: false, position: this.position, nextToken: this.nextTokenIndex(), reason: 'weak follow' };
      }
      this.pendingTarget = -1;
      return this.move(target, best, 'follow');
    }

    let rival = 0;
    for (const c of candidates) {
      if (Math.abs(c.end - best.end) > 3) {
        const n = this.net(c);
        if (n > rival) rival = n;
      }
    }
    const lead = bestNet - rival;

    if (this.isNear(best)) {
      const anchored = best.start >= 0 && this.anchors[best.start] === 1;
      const quick = anchored && best.evidence >= NEAR_MIN_EVIDENCE && lead >= NEAR_MARGIN &&
        (best.strong >= 2 || (best.strong >= 1 && best.endsWithPrefix));
      const solid = best.strong >= 3 && best.evidence >= NEAR_MIN_EVIDENCE && lead >= NEAR_MARGIN;
      if (quick || solid) {
        this.pendingTarget = -1;
        return this.move(target, best, delta < 0 ? 'back' : 'jump ahead');
      }
    }

    const strong = best.strong >= 3 && best.evidence >= JUMP_MIN_EVIDENCE && lead >= JUMP_MARGIN;
    if (!strong) {
      return { moved: false, position: this.position, nextToken: this.nextTokenIndex(), reason: 'weak jump' };
    }
    const confirmed = this.pendingTarget >= 0 && target - this.pendingTarget >= 0 && target - this.pendingTarget <= 2;
    this.pendingTarget = target;
    if (!confirmed && best.evidence < JUMP_SURE_EVIDENCE) {
      return { moved: false, position: this.position, nextToken: this.nextTokenIndex(), reason: 'pending confirmation' };
    }
    this.pendingTarget = -1;
    return this.move(target, best, delta < 0 ? 'back' : 'jump ahead');
  }

  move(target, c, reason) {
    const moved = target !== this.position;
    this.position = Math.max(0, Math.min(this.size, target));
    return {
      moved,
      position: this.position,
      nextToken: this.nextTokenIndex(),
      matches: c.strong,
      score: c.evidence,
      reason,
      matchStart: c.start,
    };
  }
}
