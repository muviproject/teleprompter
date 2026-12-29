// High-FPS teleprompter renderer with visual-line geometry, continuous intra-line glide,
// critically damped SmoothDamp spring (zero overshoot), mirror X/Y, WakeLock, and touch/wheel gestures.

const SMOOTH_FORWARD_SEC = 0.42;
const SMOOTH_BACK_SEC = 0.20;
const MAX_LINES_PER_SEC_FORWARD = 2.2;
const MAX_LINES_PER_SEC_BACK = 6.0;
const MANUAL_HOLD_MS = 3000;

export class PrompterStage {
  constructor(container, { linesAbove = 1.5, onWordTap = () => {} } = {}) {
    this.container = container;
    this.linesAbove = linesAbove;
    this.onWordTap = onWordTap;

    this.viewport = document.createElement('div');
    this.viewport.className = 'prompter-viewport';

    this.mirrorLayer = document.createElement('div');
    this.mirrorLayer.className = 'prompter-mirror-layer';

    this.track = document.createElement('div');
    this.track.className = 'prompter-track';

    this.guide = document.createElement('div');
    this.guide.className = 'prompter-guide';

    this.textEl = document.createElement('div');
    this.textEl.className = 'prompter-text';

    this.track.appendChild(this.guide);
    this.track.appendChild(this.textEl);
    this.mirrorLayer.appendChild(this.track);
    this.viewport.appendChild(this.mirrorLayer);
    container.innerHTML = '';
    container.appendChild(this.viewport);

    this.model = null;
    this.tokenEls = [];
    this.lines = []; // [{ top, bottom, left, right, firstToken, lastToken }]
    this.lineHeightPx = 54;
    this.fontSize = 42;
    this.lineSpacing = 1.28;
    this.marginX = 32;
    this.textAlign = 'left';
    this.wordHighlight = false;
    this.mirrorX = false;
    this.mirrorY = false;

    this.nextToken = 0;
    this.currentLine = 0;
    this.posY = 0;
    this.targetY = 0;
    this.velY = 0;
    this.lastFrame = 0;
    this.manualUntil = 0;
    this.rafId = 0;

    // Drag / tap gesture tracking
    this.pointerId = null;
    this.startY = 0;
    this.lastY = 0;
    this.moved = false;
    this.downToken = -1;

    this.bindEvents();
    this.resizeObserver = new ResizeObserver(() => {
      this.measureLines();
      this.applyProgress(false);
    });
    this.resizeObserver.observe(this.viewport);
  }

  applySettings({ fontSize, lineSpacing, marginX, textAlign, mirrorX, mirrorY, wordHighlight }) {
    const layoutChanged =
      fontSize !== this.fontSize ||
      lineSpacing !== this.lineSpacing ||
      marginX !== this.marginX ||
      textAlign !== this.textAlign;

    this.fontSize = fontSize;
    this.lineSpacing = lineSpacing;
    this.marginX = marginX;
    this.textAlign = textAlign;
    this.mirrorX = Boolean(mirrorX);
    this.mirrorY = Boolean(mirrorY);
    this.wordHighlight = Boolean(wordHighlight);

    this.textEl.style.fontSize = `${this.fontSize}px`;
    this.textEl.style.lineHeight = `${this.lineSpacing}`;
    this.textEl.style.textAlign = this.textAlign;
    this.textEl.style.paddingLeft = `${Math.max(18, this.marginX)}px`;
    this.textEl.style.paddingRight = `${Math.max(18, this.marginX)}px`;
    this.lineHeightPx = Math.max(18, this.fontSize * this.lineSpacing);

    const sx = this.mirrorX ? -1 : 1;
    const sy = this.mirrorY ? -1 : 1;
    this.mirrorLayer.style.transform = (sx !== 1 || sy !== 1) ? `scale(${sx}, ${sy})` : '';

    if (layoutChanged) {
      requestAnimationFrame(() => {
        this.measureLines();
        this.applyProgress(false);
      });
    } else {
      this.applyProgress(false);
    }
  }

  setModel(model) {
    this.model = model;
    this.renderText();
    this.nextToken = 0;
    this.currentLine = 0;
    this.velY = 0;
    this.manualUntil = 0;
    this.measureLines();
    this.applyProgress(false);
    this.posY = this.targetY;
    this.track.style.transform = `translate3d(0, ${-this.posY}px, 0)`;
  }

  renderText() {
    this.textEl.innerHTML = '';
    this.tokenEls = [];
    if (!this.model || !this.model.displayText) return;

    const text = this.model.displayText;
    const tokens = this.model.tokens;
    const boldMask = new Uint8Array(text.length);
    const noteMask = new Uint8Array(text.length);
    for (const [s, e] of this.model.emphasis || []) {
      for (let k = Math.max(0, s); k <= Math.min(text.length - 1, e); k++) boldMask[k] = 1;
    }
    for (const [s, e] of this.model.notes || []) {
      for (let k = Math.max(0, s); k <= Math.min(text.length - 1, e); k++) noteMask[k] = 1;
    }

    const frag = document.createDocumentFragment();
    let cursor = 0;
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t.start > cursor) {
        const between = text.slice(cursor, t.start);
        if (noteMask[cursor] === 1) {
          const s = document.createElement('span');
          s.className = 'tk note';
          s.textContent = between;
          frag.appendChild(s);
        } else {
          frag.appendChild(document.createTextNode(between));
        }
      }
      const span = document.createElement('span');
      let cls = 'tk';
      if (boldMask[t.start] === 1) cls += ' bold';
      if (noteMask[t.start] === 1) cls += ' note';
      span.className = cls;
      span.dataset.t = String(i);
      span.textContent = text.slice(t.start, t.end);
      frag.appendChild(span);
      this.tokenEls.push(span);
      cursor = t.end;
    }
    if (cursor < text.length) {
      const tail = text.slice(cursor);
      if (noteMask[cursor] === 1) {
        const s = document.createElement('span');
        s.className = 'tk note';
        s.textContent = tail;
        frag.appendChild(s);
      } else {
        frag.appendChild(document.createTextNode(tail));
      }
    }
    this.textEl.appendChild(frag);
  }

  // Uses offsetTop / offsetLeft / offsetHeight so mirror CSS scale transforms never skew line math.
  measureLines() {
    this.lines = [];
    if (!this.tokenEls.length) return;
    const threshold = Math.max(6, this.fontSize * 0.45);
    let curLine = null;
    for (let i = 0; i < this.tokenEls.length; i++) {
      const el = this.tokenEls[i];
      const top = el.offsetTop;
      const height = el.offsetHeight || this.lineHeightPx;
      const left = el.offsetLeft;
      const right = left + el.offsetWidth;
      if (!curLine || Math.abs(top - curLine.top) > threshold) {
        curLine = {
          top,
          bottom: top + height,
          left,
          right,
          firstToken: i,
          lastToken: i,
        };
        this.lines.push(curLine);
      } else {
        curLine.top = Math.min(curLine.top, top);
        curLine.bottom = Math.max(curLine.bottom, top + height);
        curLine.left = Math.min(curLine.left, left);
        curLine.right = Math.max(curLine.right, right);
        curLine.lastToken = i;
      }
    }
  }

  findLineForToken(tokenIdx) {
    if (!this.lines.length) return 0;
    const clamped = Math.max(0, Math.min(this.tokenEls.length - 1, tokenIdx));
    for (let i = 0; i < this.lines.length; i++) {
      if (clamped >= this.lines[i].firstToken && clamped <= this.lines[i].lastToken) return i;
      if (this.lines[i].firstToken > clamped) return Math.max(0, i - 1);
    }
    return this.lines.length - 1;
  }

  setProgress(nextTokenIndex, animate = true) {
    this.nextToken = nextTokenIndex;
    this.applyProgress(animate);
  }

  applyProgress(animate = true) {
    if (!this.model || !this.tokenEls.length) {
      this.guide.style.opacity = '0';
      return;
    }
    if (!this.lines.length) this.measureLines();

    const atEnd = this.nextToken >= this.tokenEls.length;
    const lineIdx = atEnd ? this.lines.length - 1 : this.findLineForToken(this.nextToken);
    this.currentLine = Math.max(0, lineIdx);
    const line = this.lines[this.currentLine];
    const dimBefore = atEnd ? this.tokenEls.length : (line ? line.firstToken : 0);

    for (let i = 0; i < this.tokenEls.length; i++) {
      const el = this.tokenEls[i];
      el.classList.toggle('spoken', i < dimBefore);
      el.classList.toggle('highlight', this.wordHighlight && !atEnd && i === this.nextToken);
    }

    if (line && !atEnd) {
      const padLeft = Math.max(18, this.marginX);
      const trackWidth = this.textEl.clientWidth || this.viewport.clientWidth;
      let guideX;
      if (this.textAlign === 'right') {
        guideX = trackWidth - padLeft + 10;
      } else if (this.textAlign === 'center') {
        guideX = Math.max(6, line.left - 12);
      } else {
        guideX = Math.max(6, padLeft - 12);
      }
      this.guide.style.opacity = '1';
      this.guide.style.left = `${guideX}px`;
      this.guide.style.top = `${line.top + 12 + 4}px`;
      this.guide.style.height = `${Math.max(16, (line.bottom - line.top) - 6)}px`;
    } else {
      this.guide.style.opacity = '0';
    }

    if (line) {
      let frac = 0;
      if (!atEnd && this.linesAbove >= 1 && line.lastToken > line.firstToken) {
        frac = ((this.nextToken - line.firstToken) / (line.lastToken - line.firstToken)) * 0.85;
      }
      const nextLineStep = lineIdx + 1 < this.lines.length
        ? Math.min(this.lineHeightPx * 1.4, this.lines[lineIdx + 1].top - line.top)
        : this.lineHeightPx;
      const firstSpokenIdx = this.model.tokens.findIndex((t) => t.spoken);
      if (this.nextToken <= firstSpokenIdx && lineIdx <= 3) {
        this.targetY = 0;
      } else {
        this.targetY = Math.max(0, line.top + nextLineStep * frac - this.linesAbove * this.lineHeightPx);
      }
    } else {
      this.targetY = 0;
    }

    if (!animate) {
      this.posY = this.targetY;
      this.velY = 0;
      this.track.style.transform = `translate3d(0, ${-this.posY}px, 0)`;
    } else {
      this.ensureLoop();
    }
  }

  tokenAtViewportOffset(fraction) {
    if (!this.model || !this.lines.length) return null;
    const tokens = this.model.tokens;
    const cur = Math.max(0, Math.min(this.lines.length - 1, this.currentLine));
    const visibleH = Math.max(this.lineHeightPx, this.viewport.clientHeight);
    const desiredY = Math.max(0, this.lines[cur].top + visibleH * fraction);

    let targetLine = cur;
    let bestDist = Infinity;
    for (let i = 0; i < this.lines.length; i++) {
      const dist = Math.abs(this.lines[i].top - desiredY);
      if (dist < bestDist) {
        bestDist = dist;
        targetLine = i;
      }
    }
    if (fraction < 0 && targetLine >= cur) targetLine = Math.max(0, cur - 1);
    if (fraction > 0 && targetLine <= cur) targetLine = Math.min(this.lines.length - 1, cur + 1);

    const step = fraction < 0 ? -1 : 1;
    for (let l = targetLine; l >= 0 && l < this.lines.length; l += step) {
      const { firstToken, lastToken } = this.lines[l];
      for (let t = firstToken; t <= lastToken; t++) {
        if (tokens[t]?.spoken) return t;
      }
    }
    return null;
  }

  ensureLoop() {
    if (this.rafId) return;
    this.lastFrame = performance.now();
    this.rafId = requestAnimationFrame((now) => this.tick(now));
  }

  tick(now) {
    this.rafId = 0;
    const dt = Math.max(1, Math.min(64, now - (this.lastFrame || now)));
    this.lastFrame = now;

    if (now >= this.manualUntil) {
      const dtSec = dt / 1000;
      const goingBack = this.targetY < this.posY;
      const smoothTime = goingBack ? SMOOTH_BACK_SEC : SMOOTH_FORWARD_SEC;
      const maxSpeed = Math.max(20, this.lineHeightPx) * (goingBack ? MAX_LINES_PER_SEC_BACK : MAX_LINES_PER_SEC_FORWARD);
      const omega = 2 / smoothTime;
      const x = omega * dtSec;
      const expFactor = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
      let change = this.posY - this.targetY;
      const maxChange = maxSpeed * smoothTime;
      change = Math.max(-maxChange, Math.min(maxChange, change));
      const originalTo = this.targetY;
      const adjustedTarget = this.posY - change;
      const temp = (this.velY + omega * change) * dtSec;
      this.velY = (this.velY - omega * temp) * expFactor;
      let nextPos = adjustedTarget + (change + temp) * expFactor;
      if ((originalTo - this.posY > 0) === (nextPos > originalTo)) {
        nextPos = originalTo;
        this.velY = 0;
      }
      this.posY = nextPos;
      if (Math.abs(this.targetY - this.posY) < 0.4 && Math.abs(this.velY) < 1) {
        this.posY = this.targetY;
        this.velY = 0;
      }
      this.track.style.transform = `translate3d(0, ${-this.posY}px, 0)`;
    }

    if (this.posY !== this.targetY || this.velY !== 0 || now < this.manualUntil) {
      this.rafId = requestAnimationFrame((t) => this.tick(t));
    } else {
      this.lastFrame = 0;
    }
  }

  bindEvents() {
    this.viewport.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      this.pointerId = e.pointerId;
      this.startY = e.clientY;
      this.lastY = e.clientY;
      this.moved = false;
      const tk = e.target.closest?.('.tk[data-t]');
      this.downToken = tk ? Number(tk.dataset.t) : -1;
      this.viewport.setPointerCapture?.(e.pointerId);
    });

    this.viewport.addEventListener('pointermove', (e) => {
      if (this.pointerId !== e.pointerId) return;
      const dyRaw = e.clientY - this.lastY;
      const totalMove = Math.abs(e.clientY - this.startY);
      if (totalMove > 6) {
        this.moved = true;
        this.viewport.classList.add('dragging');
      }
      if (this.moved) {
        const dy = this.mirrorY ? -dyRaw : dyRaw;
        this.manualUntil = performance.now() + MANUAL_HOLD_MS;
        const maxScroll = Math.max(0, this.textEl.scrollHeight - 40);
        this.posY = Math.max(0, Math.min(maxScroll, this.posY - dy));
        this.velY = 0;
        this.track.style.transform = `translate3d(0, ${-this.posY}px, 0)`;
        this.ensureLoop();
      }
      this.lastY = e.clientY;
    });

    const endPointer = (e) => {
      if (this.pointerId !== e.pointerId) return;
      this.viewport.classList.remove('dragging');
      if (!this.moved && this.downToken >= 0) {
        this.manualUntil = 0;
        this.onWordTap(this.downToken);
      }
      this.pointerId = null;
      this.downToken = -1;
    };
    this.viewport.addEventListener('pointerup', endPointer);
    this.viewport.addEventListener('pointercancel', endPointer);

    this.viewport.addEventListener('wheel', (e) => {
      e.preventDefault();
      const dy = this.mirrorY ? -e.deltaY : e.deltaY;
      this.manualUntil = performance.now() + MANUAL_HOLD_MS;
      const maxScroll = Math.max(0, this.textEl.scrollHeight - 40);
      this.posY = Math.max(0, Math.min(maxScroll, this.posY + dy));
      this.velY = 0;
      this.track.style.transform = `translate3d(0, ${-this.posY}px, 0)`;
      this.ensureLoop();
    }, { passive: false });
  }

  destroy() {
    cancelAnimationFrame(this.rafId);
    this.rafId = 0;
    this.resizeObserver.disconnect();
  }
}

export class WakeLockGuard {
  constructor() {
    this.lock = null;
    this.wanted = false;
    this.onVis = () => {
      if (document.visibilityState === 'visible' && this.wanted) this.acquire();
    };
    document.addEventListener('visibilitychange', this.onVis);
  }

  async acquire() {
    this.wanted = true;
    if (!('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
    try {
      this.lock = await navigator.wakeLock.request('screen');
      this.lock.addEventListener('release', () => { this.lock = null; });
    } catch { /* unsupported or blocked */ }
  }

  release() {
    this.wanted = false;
    if (this.lock) {
      this.lock.release().catch(() => {});
      this.lock = null;
    }
  }

  destroy() {
    this.release();
    document.removeEventListener('visibilitychange', this.onVis);
  }
}
