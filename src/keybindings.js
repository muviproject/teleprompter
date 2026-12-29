// Customizable keyboard & Bluetooth pedal actions matching Eli Promter Android.

export const KEY_ACTIONS = [
  { id: 'PAUSE', label: 'Pausar o reanudar' },
  { id: 'BACK', label: 'Línea / oración anterior' },
  { id: 'FORWARD', label: 'Línea / oración siguiente' },
  { id: 'PREVIOUS_PARAGRAPH', label: 'Inicio del párrafo / párrafo anterior' },
  { id: 'NEXT_PARAGRAPH', label: 'Párrafo siguiente' },
  { id: 'HALF_SCREEN_BACK', label: 'Retroceder media pantalla' },
  { id: 'HALF_SCREEN_FORWARD', label: 'Avanzar media pantalla' },
  { id: 'RESTART', label: 'Volver al inicio' },
  { id: 'PREVIOUS_SECTION', label: 'Inicio de la sección / anterior' },
  { id: 'NEXT_SECTION', label: 'Sección siguiente' },
];

export const VALID_ACTION_IDS = new Set(KEY_ACTIONS.map((a) => a.id));

export const DEFAULT_KEY_BINDINGS = {
  Space: 'PAUSE',
  Enter: 'PAUSE',
  ArrowUp: 'BACK',
  ArrowLeft: 'BACK',
  PageUp: 'BACK',
  MediaTrackPrevious: 'BACK',
  MediaRewind: 'BACK',
  ArrowDown: 'FORWARD',
  ArrowRight: 'FORWARD',
  PageDown: 'FORWARD',
  MediaTrackNext: 'FORWARD',
  MediaFastForward: 'FORWARD',
  MediaPlayPause: 'PAUSE',
};

export function sanitizeBindings(raw) {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_KEY_BINDINGS };
  const clean = {};
  for (const [code, action] of Object.entries(raw)) {
    if (typeof code === 'string' && code && VALID_ACTION_IDS.has(action)) {
      clean[code] = action;
    }
  }
  return clean;
}

export function keyLabel(code) {
  switch (code) {
    case 'Space': return 'Espacio';
    case 'Enter': return 'Enter';
    case 'ArrowUp': return '↑';
    case 'ArrowDown': return '↓';
    case 'ArrowLeft': return '←';
    case 'ArrowRight': return '→';
    case 'PageUp': return 'Page Up';
    case 'PageDown': return 'Page Down';
    case 'MediaTrackNext': return 'Pista siguiente';
    case 'MediaTrackPrevious': return 'Pista anterior';
    case 'MediaPlayPause': return 'Play/Pause';
    case 'MediaFastForward': return 'Avance rápido';
    case 'MediaRewind': return 'Retroceso';
    default: return code.replace(/^Key/, '').replace(/^Digit/, '');
  }
}
