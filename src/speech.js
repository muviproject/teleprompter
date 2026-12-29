// Browser speech recognition (Web Speech API) + live microphone RMS meter for Sound mode.
// Handles Safari iOS auto-restart with backoff so permission/offline errors never loop.

export class VoiceController {
  constructor({ onTranscript, onLevel, onStatus }) {
    this.onTranscript = onTranscript;
    this.onLevel = onLevel;
    this.onStatus = onStatus;

    this.active = false;
    this.paused = false;
    this.mode = 'voice'; // 'voice' | 'auto' | 'sound'
    this.lang = 'es';
    this.recognition = null;
    this.restartTimer = null;
    this.lastResultAt = 0;
    this.failCount = 0;

    // Audio level / sound mode state
    this.stream = null;
    this.audioCtx = null;
    this.analyser = null;
    this.samples = null;
    this.levelTimer = null;
    this.noiseFloorDb = NaN;
    this.lastVoiceAt = 0;
    this.supported = Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
  }

  get recognitionLang() {
    return this.lang === 'en' ? 'en-US' : 'es-US';
  }

  get isTalking() {
    return performance.now() - this.lastVoiceAt < 650;
  }

  async start({ mode, lang }) {
    this.mode = mode;
    this.lang = lang;
    this.active = true;
    this.paused = false;
    this.failCount = 0;

    if (mode === 'voice' || mode === 'sound') {
      await this.startMicMeter();
    }
    if (mode === 'voice') {
      this.startRecognition();
    } else if (mode === 'sound') {
      this.onStatus(this.stream ? 'sound' : 'error', this.stream ? '' : 'No se pudo acceder al micrófono.');
    } else {
      this.onStatus('auto', '');
    }
  }

  setPaused(paused) {
    this.paused = paused;
    if (paused) {
      this.stopRecognition();
      this.onStatus('paused', '');
    } else if (this.active) {
      if (this.mode === 'voice') this.startRecognition();
      else if (this.mode === 'sound') this.onStatus('sound', '');
      else this.onStatus('auto', '');
    }
  }

  async setMode(mode) {
    if (this.mode === mode) return;
    this.mode = mode;
    this.stopRecognition();
    if (!this.active) return;

    if (mode === 'voice' || mode === 'sound') {
      if (!this.stream) await this.startMicMeter();
    }
    if (this.paused) {
      this.onStatus('paused', '');
      return;
    }
    if (mode === 'voice') this.startRecognition();
    else if (mode === 'sound') this.onStatus(this.stream ? 'sound' : 'error', this.stream ? '' : 'Sin micrófono');
    else this.onStatus('auto', '');
  }

  setLang(lang) {
    if (this.lang === lang) return;
    this.lang = lang;
    if (this.active && !this.paused && this.mode === 'voice') {
      this.stopRecognition();
      this.startRecognition();
    }
  }

  resetUtterance() {
    if (this.active && !this.paused && this.mode === 'voice') {
      this.stopRecognition();
      clearTimeout(this.restartTimer);
      this.restartTimer = setTimeout(() => {
        if (this.active && !this.paused && this.mode === 'voice') this.startRecognition();
      }, 120);
    }
  }

  stop() {
    this.active = false;
    this.paused = false;
    this.stopRecognition();
    this.stopMicMeter();
    this.onLevel(-120, false);
  }

  async startMicMeter() {
    if (this.stream) {
      if (this.audioCtx && this.audioCtx.state === 'suspended') {
        try { await this.audioCtx.resume(); } catch { /* ignore */ }
      }
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.audioCtx = new AudioCtx();
      if (this.audioCtx.state === 'suspended') await this.audioCtx.resume();
      const src = this.audioCtx.createMediaStreamSource(this.stream);
      this.analyser = this.audioCtx.createAnalyser();
      this.analyser.fftSize = 1024;
      src.connect(this.analyser);
      this.samples = new Float32Array(this.analyser.fftSize);
      this.noiseFloorDb = NaN;
      this.levelTimer = setInterval(() => this.sampleLevel(), 90);
    } catch (err) {
      const denied = err && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError');
      this.onStatus('error', denied ? 'Permiso de micrófono denegado.' : 'No se pudo abrir el micrófono.');
    }
  }

  sampleLevel() {
    if (!this.analyser || !this.samples) return;
    this.analyser.getFloatTimeDomainData(this.samples);
    let sum = 0;
    let nonZero = false;
    for (let i = 0; i < this.samples.length; i++) {
      const v = this.samples[i];
      if (v !== 0) nonZero = true;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / this.samples.length);
    const db = rms > 1e-7 ? 20 * Math.log10(rms) : -120;
    if (nonZero) {
      if (Number.isNaN(this.noiseFloorDb)) this.noiseFloorDb = db;
      if (db > this.noiseFloorDb + 9 && db > -48) {
        this.lastVoiceAt = performance.now();
      }
      if (db < this.noiseFloorDb) this.noiseFloorDb = Math.max(db, this.noiseFloorDb - 2.5);
      else this.noiseFloorDb += (db - this.noiseFloorDb) * 0.02;
    }
    this.onLevel(db, !nonZero);
  }

  stopMicMeter() {
    clearInterval(this.levelTimer);
    this.levelTimer = null;
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    if (this.audioCtx) {
      this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
    this.analyser = null;
    this.samples = null;
  }

  startRecognition() {
    if (!this.supported) {
      this.onStatus('unsupported', 'Este navegador no admite reconocimiento de voz. Usa modo Velocidad o Sonido (o abre en Safari / Chrome).');
      return;
    }
    this.stopRecognition();
    clearTimeout(this.restartTimer);

    const Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
    const rec = new Rec();
    rec.lang = this.recognitionLang;
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;

    let fatalError = false;

    rec.onstart = () => {
      if (this.recognition !== rec) return;
      this.onStatus('listening', '');
    };

    rec.onresult = (event) => {
      if (this.recognition !== rec || !this.active || this.paused) return;
      this.failCount = 0;
      this.lastResultAt = performance.now();
      let finals = '';
      let interim = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const res = event.results[i];
        const text = res[0]?.transcript || '';
        if (res.isFinal) finals += ' ' + text;
        else interim += ' ' + text;
      }
      if (finals.trim()) this.onTranscript(finals.trim(), true);
      if (interim.trim()) this.onTranscript(interim.trim(), false);
    };

    rec.onerror = (event) => {
      if (this.recognition !== rec) return;
      const code = event?.error || 'unknown';
      if (code === 'aborted' || code === 'no-speech') return;
      if (code === 'not-allowed' || code === 'service-not-allowed') {
        fatalError = true;
        this.onStatus('error', 'Permiso de voz denegado. Revisa los permisos del micrófono en el navegador.');
        return;
      }
      if (code === 'network') {
        this.failCount++;
        this.onStatus('error', 'Sin conexión para reconocimiento de voz. Puedes cambiar a Velocidad o Sonido.');
        return;
      }
      this.failCount++;
    };

    rec.onend = () => {
      if (this.recognition !== rec) return;
      this.recognition = null;
      if (!this.active || this.paused || this.mode !== 'voice' || fatalError) return;
      if (this.failCount >= 5) {
        this.onStatus('error', 'El reconocimiento de voz se detuvo. Cambia a Velocidad o Sonido, o toca Reanudar.');
        return;
      }
      const delay = this.failCount > 0 ? Math.min(2500, 350 * this.failCount) : 140;
      this.restartTimer = setTimeout(() => {
        if (this.active && !this.paused && this.mode === 'voice') this.startRecognition();
      }, delay);
    };

    this.recognition = rec;
    try {
      rec.start();
    } catch {
      this.failCount++;
      this.restartTimer = setTimeout(() => {
        if (this.active && !this.paused && this.mode === 'voice') this.startRecognition();
      }, 400);
    }
  }

  stopRecognition() {
    clearTimeout(this.restartTimer);
    const rec = this.recognition;
    this.recognition = null;
    if (rec) {
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try { rec.abort(); } catch { /* ignore */ }
    }
  }
}
