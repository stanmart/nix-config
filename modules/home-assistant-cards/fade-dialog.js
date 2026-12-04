// fade-dialog.js: compact modal for gradual room light fades, triggered via the
// built-in Lovelace `fire-dom-event` action from any card (stock tile, custom tile, etc.).
//
// Card config example:
//   hold_action:
//     action: fire-dom-event
//     fade_dialog:
//       entity: light.dining_room_ceiling_lights
//       script: script.fade_dining_room
//       name: Dining room fade   # optional; defaults to the script's friendly_name
//
// Calls script.fade_<room> (Room fade blueprint) so per-room restart/stop and the
// "Room fade: freeze lights when stopped" automation keep working, and reads running
// state + remaining time from the room script and sensor.room_fades.

const MAX_DURATION_S = 6000; // Zigbee max transition (100 min)
const DEFAULT_MIN_K = 2200;
const DEFAULT_MAX_K = 4000;
const TICK_MS = 250;

const DURATIONS = [
  { label: "Now", s: 0 },
  { label: "10s", s: 10 },
  { label: "30s", s: 30 },
  { label: "1m", s: 60 },
  { label: "2m", s: 120 },
  { label: "5m", s: 300 },
  { label: "10m", s: 600 },
  { label: "15m", s: 900 },
  { label: "30m", s: 1800 },
  { label: "Custom", s: -1 },
];

function getHass() {
  return document.querySelector("home-assistant")?.hass || null;
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function kelvinToCss(k, minK, maxK) {
  const span = Math.max(1, maxK - minK);
  const t = clamp((k - minK) / span, 0, 1);
  const stops = [
    [0, 255, 157, 59],
    [0.45, 255, 210, 150],
    [0.78, 255, 245, 230],
    [1, 217, 236, 255],
  ];
  for (let i = 0; i < stops.length - 1; i++) {
    const [p0, r0, g0, b0] = stops[i];
    const [p1, r1, g1, b1] = stops[i + 1];
    if (t >= p0 && t <= p1) {
      const u = (t - p0) / (p1 - p0);
      return `rgb(${Math.round(r0 + (r1 - r0) * u)}, ${Math.round(g0 + (g1 - g0) * u)}, ${Math.round(b0 + (b1 - b0) * u)})`;
    }
  }
  return "#ffd296";
}

function formatShortDur(s) {
  if (s === 0) return "now";
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm ? `${h}h ${rm}m` : `${h}h`;
}

function formatDelta(sec) {
  const m = Math.max(1, Math.round(sec / 60));
  if (m < 60) return `in ${m} min`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm ? `in ${h}h ${rm}m` : `in ${h}h`;
}

function formatClock(date) {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function formatCountdown(sec) {
  const s = Math.max(0, Math.ceil(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")} left`;
  return `${m}:${String(r).padStart(2, "0")} left`;
}

function buildEndSlots() {
  const baseMs = Date.now();
  // First 5-minute clock boundary at least 2 minutes from now
  const first = new Date(baseMs + 2 * 60000);
  first.setSeconds(0, 0);
  const rem = first.getMinutes() % 5;
  if (rem !== 0) first.setMinutes(first.getMinutes() + (5 - rem));
  const slots = [];
  for (let t = first.getTime(); t - baseMs <= MAX_DURATION_S * 1000; t += 5 * 60000) {
    const d = new Date(t);
    slots.push({
      timeMs: t,
      label: formatClock(d),
      minutes: d.getMinutes(),
    });
  }
  return slots;
}

let _canTransitionDisplay;
function canTransitionDisplay() {
  if (_canTransitionDisplay !== undefined) return _canTransitionDisplay;
  if (!window.CSS?.supports?.("transition-behavior", "allow-discrete") || !document.body) {
    return false;
  }
  const probe = document.createElement("div");
  probe.style.cssText = "transition: display 1s allow-discrete !important; display: block;";
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = "none";
  _canTransitionDisplay = getComputedStyle(probe).display === "block";
  probe.remove();
  return _canTransitionDisplay;
}

function supportsTopLayerExit() {
  return Boolean(window.CSS?.supports?.("overlay", "auto") && canTransitionDisplay());
}

class FadeDialogElement extends HTMLElement {
  constructor() {
    super();
    this._cfg = null;
    this._tickId = null;
    this._tipTimers = new WeakMap();
    this._endSlots = [];
    this._pending = null;
    this._pushedHistory = false;
    this._onPopState = () => {
      if (this._pushedHistory && this._dialog?.open) {
        this._pushedHistory = false;
        this._closeDialog();
      }
    };
    this._state = {
      bEnabled: false,
      bValue: 0,
      ctOpen: false,
      ksEnabled: false,
      ksValue: 2700,
      ktEnabled: false,
      ktValue: 2700,
      timerMode: "dur", // "dur" | "end"
      durPreset: 60,
      customMin: 45,
      endSlotIdx: 3,
      minK: DEFAULT_MIN_K,
      maxK: DEFAULT_MAX_K,
      supportsColorTemp: true,
    };
    this._build();
  }

  _build() {
    const root = this.attachShadow({ mode: "open" });
    root.innerHTML = `
      <style>
        :host {
          --fd-accent: var(--state-light-active-color, #f59e0b);
          --fd-accent-soft: color-mix(in srgb, var(--fd-accent) 16%, transparent);
          --fd-accent-text: color-mix(in srgb, var(--fd-accent) 85%, var(--primary-text-color, #000));
          --fd-surface: var(--ha-card-background, var(--card-background-color, #1c1c1c));
          --fd-subtle: var(--secondary-background-color, var(--primary-background-color, #111));
          --fd-text: var(--primary-text-color, #e1e1e1);
          --fd-muted: var(--secondary-text-color, #9b9b9b);
          --fd-border: var(--divider-color, rgba(128, 128, 128, 0.22));
          --fd-danger: var(--error-color, #db4437);
          font-family: var(--paper-font-body1_-_font-family, Roboto, system-ui, -apple-system, sans-serif);
        }

        dialog {
          padding: 0;
          border: 1px solid var(--fd-border);
          border-radius: 24px;
          background: var(--fd-surface);
          color: var(--fd-text);
          width: min(400px, calc(100vw - 24px));
          max-width: 400px;
          max-height: calc(100dvh - 32px);
          box-shadow: 0 12px 36px rgba(0, 0, 0, 0.36);
          overflow: auto;
          -webkit-tap-highlight-color: transparent;
          opacity: 0;
          transition-property: opacity, transform, display, overlay;
          transition-duration: 240ms;
          transition-timing-function: cubic-bezier(0.2, 0, 0, 1);
          transition-behavior: allow-discrete;
        }

        dialog[open]:not([data-closing]) {
          opacity: 1;
        }
        @starting-style {
          dialog[open]:not([data-closing]) {
            opacity: 0;
          }
        }

        @media (prefers-reduced-motion: no-preference) {
          dialog {
            transform: scale(0.96);
          }
          dialog[open]:not([data-closing]) {
            transform: scale(1);
          }
          @starting-style {
            dialog[open]:not([data-closing]) {
              transform: scale(0.96);
            }
          }
        }

        dialog:modal {
          overscroll-behavior: contain;
        }

        dialog::backdrop {
          background-color: rgba(0, 0, 0, 0);
          overflow: hidden;
          overscroll-behavior: contain;
          transition-property: background-color, display, overlay;
          transition-duration: 240ms;
          transition-timing-function: cubic-bezier(0.2, 0, 0, 1);
          transition-behavior: allow-discrete;
        }

        dialog[open]:not([data-closing])::backdrop {
          background-color: rgba(0, 0, 0, 0.5);
        }
        @starting-style {
          dialog[open]:not([data-closing])::backdrop {
            background-color: rgba(0, 0, 0, 0);
          }
        }

        @media (max-width: 600px) {
          dialog {
            margin: auto 0 0 0;
            width: 100vw;
            max-width: 100vw;
            max-height: 92dvh;
            border-radius: 24px 24px 0 0;
            border-bottom: none;
            border-left: none;
            border-right: none;
            padding-bottom: env(safe-area-inset-bottom, 0px);
          }
        }

        @media (max-width: 600px) and (prefers-reduced-motion: no-preference) {
          dialog {
            opacity: 1;
            transform: translateY(100%);
          }
          dialog[open]:not([data-closing]) {
            opacity: 1;
            transform: translateY(0);
          }
          @starting-style {
            dialog[open]:not([data-closing]) {
              opacity: 1;
              transform: translateY(100%);
            }
          }
        }

        @media (prefers-reduced-motion: reduce) {
          dialog,
          dialog::backdrop {
            transition-duration: 100ms;
          }
        }

        .handle {
          display: none;
          width: 36px;
          height: 4px;
          border-radius: 999px;
          background: var(--fd-border);
          margin: 10px auto 2px;
        }
        @media (max-width: 600px) {
          .handle {
            display: block;
          }
        }

        .header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          padding: 12px 16px;
          border-bottom: 1px solid var(--fd-border);
        }
        .header-left {
          display: flex;
          align-items: center;
          gap: 10px;
          min-width: 0;
        }
        .icon-badge {
          width: 34px;
          height: 34px;
          border-radius: 50%;
          display: flex;
          align-items: center;
          justify-content: center;
          background: var(--fd-accent-soft);
          color: var(--fd-accent);
          flex-shrink: 0;
        }
        .icon-badge ha-icon {
          --mdc-icon-size: 20px;
        }
        .titles {
          min-width: 0;
        }
        h1 {
          margin: 0;
          font-size: 16px;
          font-weight: 600;
          line-height: 1.25;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .subtitle {
          font-size: 12px;
          color: var(--fd-muted);
          font-variant-numeric: tabular-nums;
          line-height: 1.3;
        }
        .close-btn {
          width: 34px;
          height: 34px;
          border: none;
          border-radius: 50%;
          background: transparent;
          color: var(--fd-muted);
          display: flex;
          align-items: center;
          justify-content: center;
          cursor: pointer;
          flex-shrink: 0;
        }
        .close-btn:hover {
          background: var(--fd-subtle);
          color: var(--fd-text);
        }
        .close-btn ha-icon {
          --mdc-icon-size: 20px;
        }

        .running {
          display: none;
          padding: 10px 16px;
          background: var(--fd-accent-soft);
          border-bottom: 1px solid var(--fd-border);
        }
        .running.visible {
          display: block;
        }
        .running-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          font-size: 12px;
          margin-bottom: 6px;
        }
        .running-label {
          font-weight: 500;
          font-variant-numeric: tabular-nums;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        .running-eta {
          font-variant-numeric: tabular-nums;
          color: var(--fd-muted);
          flex-shrink: 0;
        }
        .progress-track {
          height: 5px;
          border-radius: 999px;
          background: var(--fd-border);
          overflow: hidden;
        }
        .progress-bar {
          height: 100%;
          width: 0%;
          border-radius: 999px;
          background: var(--fd-accent);
          transition: width 250ms linear;
        }

        .body {
          padding: 14px 16px 16px;
          display: flex;
          flex-direction: column;
          gap: 14px;
        }

        .section {
          display: flex;
          flex-direction: column;
          gap: 4px;
        }
        .row-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
        }
        .label {
          font-size: 13px;
          font-weight: 500;
          color: var(--fd-text);
        }
        .sub-label {
          font-size: 12px;
          color: var(--fd-muted);
        }

        .pill-btn {
          border: 1px solid var(--fd-border);
          border-radius: 999px;
          padding: 2px 9px;
          font-size: 12px;
          font-weight: 500;
          font-variant-numeric: tabular-nums;
          background: transparent;
          color: var(--fd-muted);
          cursor: pointer;
          line-height: 1.4;
          transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
        }
        .pill-btn.active {
          background: var(--fd-accent-soft);
          color: var(--fd-accent-text);
          border-color: color-mix(in srgb, var(--fd-accent) 45%, transparent);
        }

        .slider-wrap {
          position: relative;
          display: flex;
          align-items: center;
          padding-top: 2px;
        }
        .current-dot {
          position: absolute;
          top: calc(50% + 1px);
          transform: translate(-50%, -50%);
          width: 7px;
          height: 7px;
          border-radius: 50%;
          background: var(--fd-muted);
          opacity: 0.7;
          pointer-events: none;
          z-index: 1;
        }
        .current-dot.on-kelvin {
          width: 8px;
          height: 8px;
          background: rgba(17, 24, 39, 0.5);
          box-shadow: 0 0 0 1.5px rgba(255, 255, 255, 0.7);
          opacity: 1;
        }
        .current-dot.hidden {
          display: none;
        }

        .tooltip {
          position: absolute;
          top: -22px;
          left: 0;
          transform: translateX(-50%) translateY(4px);
          padding: 2px 8px;
          border-radius: 999px;
          background: var(--fd-surface);
          color: var(--fd-text);
          border: 1px solid var(--fd-border);
          box-shadow: 0 2px 6px rgba(0, 0, 0, 0.3);
          font-size: 12px;
          font-weight: 500;
          font-variant-numeric: tabular-nums;
          line-height: 1.4;
          white-space: nowrap;
          pointer-events: none;
          opacity: 0;
          transition: opacity 120ms ease, transform 120ms ease;
          z-index: 3;
        }
        .tooltip.visible {
          opacity: 1;
          transform: translateX(-50%) translateY(0);
        }

        input[type="range"] {
          -webkit-appearance: none;
          appearance: none;
          width: 100%;
          height: 36px;
          margin: 0;
          background: transparent;
          cursor: pointer;
          position: relative;
          z-index: 2;
        }
        input[type="range"]:focus-visible {
          outline: 2px solid var(--fd-accent);
          outline-offset: 2px;
          border-radius: 8px;
        }
        input[type="range"]::-webkit-slider-runnable-track {
          height: 4px;
          border-radius: 999px;
          background: var(--track-bg, var(--fd-border));
        }
        input[type="range"]::-moz-range-track {
          height: 4px;
          border-radius: 999px;
          background: var(--track-bg, var(--fd-border));
        }
        input[type="range"]::-webkit-slider-thumb {
          -webkit-appearance: none;
          appearance: none;
          width: 24px;
          height: 24px;
          margin-top: -10px;
          border-radius: 50%;
          background: var(--knob-color, var(--fd-accent));
          border: 2px solid var(--fd-surface);
          box-shadow: 0 1px 5px rgba(0, 0, 0, 0.35);
          transition: transform 120ms ease, background-color 120ms ease;
        }
        input[type="range"]::-moz-range-thumb {
          width: 24px;
          height: 24px;
          border-radius: 50%;
          background: var(--knob-color, var(--fd-accent));
          border: 2px solid var(--fd-surface);
          box-shadow: 0 1px 5px rgba(0, 0, 0, 0.35);
          transition: transform 120ms ease, background-color 120ms ease;
        }
        input[type="range"]:active::-webkit-slider-thumb {
          transform: scale(1.1);
        }
        input[type="range"].muted::-webkit-slider-thumb {
          background: var(--disabled-color, var(--fd-muted));
        }
        input[type="range"].muted::-moz-range-thumb {
          background: var(--disabled-color, var(--fd-muted));
        }
        input[type="range"].kelvin::-webkit-slider-runnable-track {
          height: 6px;
          background: linear-gradient(90deg, #ff9d3b 0%, #ffd296 45%, #fff5e6 78%, #d9ecff 100%);
        }
        input[type="range"].kelvin::-moz-range-track {
          height: 6px;
          background: linear-gradient(90deg, #ff9d3b 0%, #ffd296 45%, #fff5e6 78%, #d9ecff 100%);
        }
        input[type="range"].kelvin::-webkit-slider-thumb {
          margin-top: -9px;
        }

        .ticks {
          display: flex;
          align-items: center;
          justify-content: space-between;
          font-size: 12px;
          color: var(--fd-muted);
          font-variant-numeric: tabular-nums;
        }
        .tick-btn {
          border: none;
          background: transparent;
          padding: 2px 4px;
          font-size: 12px;
          font-variant-numeric: tabular-nums;
          color: var(--fd-muted);
          cursor: pointer;
          border-radius: 6px;
        }
        .tick-btn:hover {
          color: var(--fd-text);
        }
        .tick-btn.active {
          color: var(--fd-accent-text);
          font-weight: 600;
        }

        .disclosure {
          border: 1px solid var(--fd-border);
          border-radius: 16px;
          background: var(--fd-subtle);
          overflow: hidden;
        }
        .disclosure.hidden {
          display: none;
        }
        .disclosure-head {
          width: 100%;
          border: none;
          background: transparent;
          color: var(--fd-text);
          padding: 10px 12px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          cursor: pointer;
          text-align: left;
        }
        .disclosure-left {
          display: flex;
          align-items: center;
          gap: 8px;
          min-width: 0;
        }
        .ct-dot {
          width: 12px;
          height: 12px;
          border-radius: 50%;
          border: 1px solid var(--fd-border);
          flex-shrink: 0;
          background: linear-gradient(135deg, #ff9d3b, #d9ecff);
        }
        .disclosure-right {
          display: flex;
          align-items: center;
          gap: 4px;
          flex-shrink: 0;
        }
        .ct-summary {
          font-size: 12px;
          color: var(--fd-muted);
          font-variant-numeric: tabular-nums;
        }
        .ct-summary.active {
          color: var(--fd-accent-text);
          font-weight: 500;
        }
        .chevron {
          color: var(--fd-muted);
          transition: transform 150ms ease;
          --mdc-icon-size: 18px;
        }
        .chevron.open {
          transform: rotate(180deg);
        }
        .disclosure-body {
          display: none;
          padding: 8px 12px 12px;
          border-top: 1px solid var(--fd-border);
          flex-direction: column;
          gap: 10px;
        }
        .disclosure-body.open {
          display: flex;
        }
        .ct-sub {
          display: flex;
          flex-direction: column;
          gap: 4px;
        }
        .ct-sub + .ct-sub {
          padding-top: 8px;
          border-top: 1px solid var(--fd-border);
        }
        .ct-slider-block.hidden {
          display: none;
        }

        .segmented {
          display: inline-flex;
          padding: 2px;
          border-radius: 999px;
          background: var(--fd-subtle);
          border: 1px solid var(--fd-border);
        }
        .seg-btn {
          border: none;
          background: transparent;
          color: var(--fd-muted);
          font-size: 12px;
          font-weight: 500;
          padding: 3px 10px;
          border-radius: 999px;
          cursor: pointer;
          transition: background 120ms ease, color 120ms ease;
        }
        .seg-btn.active {
          background: var(--fd-surface);
          color: var(--fd-text);
          box-shadow: 0 1px 2px rgba(0, 0, 0, 0.16);
        }

        .dur-grid {
          display: grid;
          grid-template-columns: repeat(5, minmax(0, 1fr));
          gap: 6px;
          margin-top: 4px;
        }
        .dur-pill {
          border: 1px solid var(--fd-border);
          border-radius: 12px;
          padding: 7px 2px;
          font-size: 12px;
          font-weight: 500;
          font-variant-numeric: tabular-nums;
          background: var(--fd-subtle);
          color: var(--fd-text);
          cursor: pointer;
          text-align: center;
          transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
        }
        .dur-pill.active {
          border-color: var(--fd-accent);
          background: var(--fd-accent-soft);
          color: var(--fd-accent-text);
        }

        .custom-row {
          display: flex;
          align-items: center;
          gap: 10px;
          margin-top: 4px;
        }
        .custom-row.hidden {
          display: none;
        }
        .custom-readout {
          font-size: 12px;
          font-weight: 500;
          font-variant-numeric: tabular-nums;
          min-width: 50px;
          text-align: right;
          color: var(--fd-text);
        }

        .timer-panel.hidden {
          display: none;
        }
        .end-readout-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          font-size: 12px;
          margin-top: 4px;
          font-variant-numeric: tabular-nums;
        }
        .end-clock {
          font-size: 14px;
          font-weight: 600;
          color: var(--fd-text);
        }
        .end-delta {
          color: var(--fd-muted);
        }

        .actions {
          display: flex;
          align-items: center;
          gap: 8px;
          padding-top: 2px;
        }
        .btn-stop {
          flex: 0 0 auto;
          min-width: 82px;
          border: 1px solid var(--fd-border);
          border-radius: 999px;
          padding: 11px 16px;
          font-size: 13px;
          font-weight: 600;
          white-space: nowrap;
          background: var(--fd-subtle);
          color: var(--fd-muted);
          cursor: pointer;
          transition: opacity 120ms ease, border-color 120ms ease, color 120ms ease, background 120ms ease;
        }
        .btn-stop:disabled {
          opacity: 0.45;
          cursor: default;
        }
        .btn-stop:not(:disabled) {
          color: var(--fd-danger);
          border-color: color-mix(in srgb, var(--fd-danger) 55%, transparent);
          background: color-mix(in srgb, var(--fd-danger) 10%, transparent);
        }
        .btn-run {
          flex: 1;
          min-width: 0;
          border: none;
          border-radius: 999px;
          padding: 11px 14px;
          font-size: 13px;
          font-weight: 600;
          font-variant-numeric: tabular-nums;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
          background: var(--fd-accent);
          color: #1c1917;
          cursor: pointer;
          transition: opacity 120ms ease, filter 120ms ease;
        }
        .btn-run:disabled {
          opacity: 0.4;
          cursor: default;
        }
        .btn-run:not(:disabled):active {
          filter: brightness(0.92);
        }
      </style>

      <dialog closedby="any" aria-labelledby="fd-title">
        <div class="handle" aria-hidden="true"></div>
        <div class="header">
          <div class="header-left">
            <div class="icon-badge"><ha-icon id="fd-icon" icon="mdi:transition"></ha-icon></div>
            <div class="titles">
              <h1 id="fd-title">Fade</h1>
              <div id="fd-subtitle" class="subtitle"></div>
            </div>
          </div>
          <button id="fd-close" class="close-btn" type="button" aria-label="Close">
            <ha-icon icon="mdi:close"></ha-icon>
          </button>
        </div>

        <div id="fd-running" class="running" aria-live="polite">
          <div class="running-row">
            <span id="fd-running-label" class="running-label">Fading…</span>
            <span id="fd-running-eta" class="running-eta"></span>
          </div>
          <div class="progress-track"><div id="fd-running-bar" class="progress-bar"></div></div>
        </div>

        <div class="body">
          <div class="section">
            <div class="row-head">
              <span class="label">Brightness</span>
              <button id="fd-b-toggle" class="pill-btn" type="button">Keep current</button>
            </div>
            <div class="slider-wrap">
              <div id="fd-b-dot" class="current-dot" aria-hidden="true"></div>
              <div id="fd-b-tip" class="tooltip" aria-hidden="true"></div>
              <input id="fd-b-slider" type="range" min="0" max="100" step="1" value="0" aria-label="Target brightness" />
            </div>
            <div class="ticks">
              <button type="button" class="tick-btn" data-b="0">Off (0%)</button>
              <button type="button" class="tick-btn" data-b="100">100%</button>
            </div>
          </div>

          <div id="fd-ct-box" class="disclosure">
            <button id="fd-ct-head" class="disclosure-head" type="button" aria-expanded="false">
              <div class="disclosure-left">
                <span id="fd-ct-dot" class="ct-dot"></span>
                <span class="label">Colour temperature</span>
              </div>
              <div class="disclosure-right">
                <span id="fd-ct-summary" class="ct-summary">Keep current</span>
                <ha-icon id="fd-ct-chevron" class="chevron" icon="mdi:chevron-down"></ha-icon>
              </div>
            </button>

            <div id="fd-ct-body" class="disclosure-body">
              <div class="ct-sub">
                <div class="row-head">
                  <span class="sub-label">Start from</span>
                  <button id="fd-ks-toggle" class="pill-btn" type="button"></button>
                </div>
                <div id="fd-ks-wrap" class="ct-slider-block hidden">
                  <div class="slider-wrap">
                    <div id="fd-ks-dot" class="current-dot on-kelvin" aria-hidden="true"></div>
                    <div id="fd-ks-tip" class="tooltip" aria-hidden="true"></div>
                    <input id="fd-ks-slider" class="kelvin" type="range" min="2200" max="4000" step="50" value="2700" aria-label="Start colour temperature" />
                  </div>
                  <div class="ticks">
                    <span id="fd-ks-min">2200 K · Warm</span>
                    <span id="fd-ks-max">4000 K · Cool</span>
                  </div>
                </div>
              </div>

              <div class="ct-sub">
                <div class="row-head">
                  <span class="sub-label">Target</span>
                  <button id="fd-kt-toggle" class="pill-btn" type="button"></button>
                </div>
                <div id="fd-kt-wrap" class="ct-slider-block hidden">
                  <div class="slider-wrap">
                    <div id="fd-kt-dot" class="current-dot on-kelvin" aria-hidden="true"></div>
                    <div id="fd-kt-tip" class="tooltip" aria-hidden="true"></div>
                    <input id="fd-kt-slider" class="kelvin" type="range" min="2200" max="4000" step="50" value="2700" aria-label="Target colour temperature" />
                  </div>
                  <div class="ticks">
                    <span id="fd-kt-min">2200 K · Warm</span>
                    <span id="fd-kt-max">4000 K · Cool</span>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div class="section">
            <div class="row-head">
              <span class="label">Timer</span>
              <div class="segmented" role="group" aria-label="Timer mode">
                <button id="fd-mode-dur" class="seg-btn" type="button">Duration</button>
                <button id="fd-mode-end" class="seg-btn" type="button">End at</button>
              </div>
            </div>

            <div id="fd-dur-panel" class="timer-panel">
              <div id="fd-dur-grid" class="dur-grid"></div>
              <div id="fd-custom-row" class="custom-row hidden">
                <div class="slider-wrap" style="flex: 1;">
                  <div id="fd-custom-tip" class="tooltip" aria-hidden="true"></div>
                  <input id="fd-custom-slider" type="range" min="1" max="100" step="1" value="45" aria-label="Custom duration in minutes" />
                </div>
                <span id="fd-custom-readout" class="custom-readout">45 min</span>
              </div>
            </div>

            <div id="fd-end-panel" class="timer-panel hidden">
              <div class="end-readout-row">
                <span id="fd-end-clock" class="end-clock"></span>
                <span id="fd-end-delta" class="end-delta"></span>
              </div>
              <div class="slider-wrap">
                <div id="fd-end-tip" class="tooltip" aria-hidden="true"></div>
                <input id="fd-end-slider" type="range" min="0" max="18" step="1" value="3" aria-label="End at time" />
              </div>
              <div id="fd-end-ticks" class="ticks"></div>
            </div>
          </div>

          <div class="actions">
            <button id="fd-stop" class="btn-stop" type="button" disabled>Stop</button>
            <button id="fd-run" class="btn-run" type="button" disabled>Pick a target</button>
          </div>
        </div>
      </dialog>
    `;

    this._el = (id) => root.getElementById(id);
    this._dialog = root.querySelector("dialog");

    this._bindEvents(root);
  }

  _bindEvents(root) {
    const dialog = this._dialog;

    // Fallback for light-dismiss where <dialog closedby="any"> isn't supported yet (e.g. Safari/iOS).
    if (!("closedBy" in HTMLDialogElement.prototype)) {
      const outside = (e) => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      let pressedOutside = false;
      dialog.addEventListener("pointerdown", (e) => {
        pressedOutside = outside(e);
      });
      dialog.addEventListener("pointerup", (e) => {
        if (pressedOutside && outside(e)) this._closeDialog();
      });
    }

    // Route native close requests (Esc, closedby light dismiss) through _closeDialog so exit animates everywhere.
    dialog.addEventListener("cancel", (e) => {
      e.preventDefault();
      this._closeDialog();
    });

    dialog.addEventListener("close", () => {
      dialog.removeAttribute("data-closing");
      dialog.returnValue = "";
      this._stopTick();
      window.removeEventListener("popstate", this._onPopState);
      if (this._pushedHistory) {
        this._pushedHistory = false;
        history.back();
      }
    });

    this._el("fd-close").addEventListener("click", () => this._closeDialog());

    // Brightness
    this._el("fd-b-slider").addEventListener("input", (e) => {
      this._state.bEnabled = true;
      this._state.bValue = Number(e.target.value);
      this._showTip(this._el("fd-b-tip"), e.target, `${this._state.bValue}%`);
      this._render();
    });
    this._el("fd-b-toggle").addEventListener("click", () => {
      this._state.bEnabled = !this._state.bEnabled;
      this._render();
    });
    root.querySelectorAll("[data-b]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this._state.bEnabled = true;
        this._state.bValue = Number(btn.dataset.b);
        this._render();
      });
    });

    // Colour temperature disclosure + independent Start / Target controls
    this._el("fd-ct-head").addEventListener("click", () => {
      this._state.ctOpen = !this._state.ctOpen;
      this._render();
    });
    this._el("fd-ks-toggle").addEventListener("click", () => {
      this._state.ksEnabled = !this._state.ksEnabled;
      this._render();
    });
    this._el("fd-ks-slider").addEventListener("input", (e) => {
      this._state.ksEnabled = true;
      this._state.ksValue = Number(e.target.value);
      this._showTip(this._el("fd-ks-tip"), e.target, `${this._state.ksValue} K`);
      this._render();
    });
    this._el("fd-kt-toggle").addEventListener("click", () => {
      this._state.ktEnabled = !this._state.ktEnabled;
      this._render();
    });
    this._el("fd-kt-slider").addEventListener("input", (e) => {
      this._state.ktEnabled = true;
      this._state.ktValue = Number(e.target.value);
      this._showTip(this._el("fd-kt-tip"), e.target, `${this._state.ktValue} K`);
      this._render();
    });

    // Timer
    this._el("fd-mode-dur").addEventListener("click", () => {
      this._state.timerMode = "dur";
      this._render();
    });
    this._el("fd-mode-end").addEventListener("click", () => {
      this._endSlots = buildEndSlots();
      this._state.endSlotIdx = clamp(this._state.endSlotIdx, 0, Math.max(0, this._endSlots.length - 1));
      this._state.timerMode = "end";
      this._render();
    });

    // Duration pills (built once)
    const grid = this._el("fd-dur-grid");
    for (const p of DURATIONS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "dur-pill";
      btn.textContent = p.label;
      btn.dataset.dur = String(p.s);
      btn.addEventListener("click", () => {
        this._state.durPreset = p.s;
        this._render();
      });
      grid.appendChild(btn);
    }

    this._el("fd-custom-slider").addEventListener("input", (e) => {
      this._state.customMin = Number(e.target.value);
      this._showTip(this._el("fd-custom-tip"), e.target, `${this._state.customMin}m`);
      this._render();
    });

    this._el("fd-end-slider").addEventListener("input", (e) => {
      this._state.endSlotIdx = Number(e.target.value);
      const slot = this._currentEndSlot();
      if (slot) this._showTip(this._el("fd-end-tip"), e.target, slot.label);
      this._render();
    });

    // Actions
    this._el("fd-stop").addEventListener("click", () => this._stopFade());
    this._el("fd-run").addEventListener("click", () => this._startFade());
  }

  open(cfg) {
    if (!cfg || !cfg.entity || !cfg.script) return;
    this._cfg = cfg;
    this._pending = null;
    this._endSlots = buildEndSlots();

    const live = this._readLive();
    const initK = live.curK != null ? Math.round(clamp(live.curK, live.minK, live.maxK) / 50) * 50 : clamp(2700, live.minK, live.maxK);

    this._state = {
      bEnabled: false,
      bValue: live.curB,
      ctOpen: false,
      ksEnabled: false,
      ksValue: initK,
      ktEnabled: false,
      ktValue: initK,
      timerMode: "dur",
      durPreset: 60,
      customMin: 45,
      endSlotIdx: Math.min(3, Math.max(0, this._endSlots.length - 1)),
      minK: live.minK,
      maxK: live.maxK,
      supportsColorTemp: live.supportsColorTemp,
    };

    // Configure Kelvin bounds & static labels for this light
    for (const prefix of ["ks", "kt"]) {
      const s = this._el(`fd-${prefix}-slider`);
      s.min = String(live.minK);
      s.max = String(live.maxK);
      this._el(`fd-${prefix}-min`).textContent = `${live.minK} K · Warm`;
      this._el(`fd-${prefix}-max`).textContent = `${live.maxK} K · Cool`;
    }

    this._el("fd-title").textContent = cfg.name || live.title;
    this._el("fd-icon").setAttribute("icon", cfg.icon || live.icon || "mdi:transition");

    this._render();
    this._dialog.removeAttribute("data-closing");
    if (!this._dialog.open) {
      this._dialog.showModal();
      if (!this._pushedHistory) {
        history.pushState({ ...(history.state || {}), fadeDialog: true }, "");
        this._pushedHistory = true;
      }
      window.addEventListener("popstate", this._onPopState);
    }
    this._startTick();
  }

  async _closeDialog() {
    const dialog = this._dialog;
    if (!dialog.open || dialog.hasAttribute("data-closing")) return;
    if (!supportsTopLayerExit()) {
      dialog.setAttribute("data-closing", "");
      const animations = dialog.getAnimations({ subtree: true });
      if (animations.length > 0) {
        await Promise.race([
          Promise.allSettled(animations.map((a) => a.finished)),
          new Promise((r) => setTimeout(r, 400)),
        ]);
      }
      if (!dialog.hasAttribute("data-closing")) return;
      dialog.removeAttribute("data-closing");
    }
    if (dialog.open) dialog.close();
  }

  _startTick() {
    this._stopTick();
    this._tickId = setInterval(() => {
      if (!this._dialog.open) {
        this._stopTick();
        return;
      }
      this._renderLive();
    }, TICK_MS);
  }

  _stopTick() {
    if (this._tickId) {
      clearInterval(this._tickId);
      this._tickId = null;
    }
  }

  _readLive() {
    const hass = getHass();
    const light = hass?.states?.[this._cfg.entity];
    const script = hass?.states?.[this._cfg.script];
    const sensor = hass?.states?.["sensor.room_fades"];
    const attrs = light?.attributes || {};

    const isOn = light?.state === "on";
    const curB = isOn && attrs.brightness != null ? Math.max(1, Math.round(attrs.brightness / 2.55)) : 0;
    const curK = attrs.color_temp_kelvin != null ? Math.round(attrs.color_temp_kelvin) : null;
    const minK = attrs.min_color_temp_kelvin || DEFAULT_MIN_K;
    const maxK = attrs.max_color_temp_kelvin || DEFAULT_MAX_K;
    const modes = attrs.supported_color_modes || [];
    const supportsColorTemp = modes.includes("color_temp") || curK != null;

    const scriptRunning = script?.state === "on";
    const fadeInfo = sensor?.attributes?.fades?.[this._cfg.script] || null;
    const title = script?.attributes?.friendly_name || light?.attributes?.friendly_name || "Room fade";
    const icon = script?.attributes?.icon || attrs.icon || "mdi:transition";

    return { isOn, curB, curK, minK, maxK, supportsColorTemp, scriptRunning, fadeInfo, title, icon };
  }

  _currentEndSlot() {
    if (!this._endSlots.length) return null;
    return this._endSlots[clamp(this._state.endSlotIdx, 0, this._endSlots.length - 1)];
  }

  _activeDurationSec() {
    if (this._state.timerMode === "end") {
      const slot = this._currentEndSlot();
      if (!slot) return 60;
      return clamp(Math.round((slot.timeMs - Date.now()) / 1000), 1, MAX_DURATION_S);
    }
    return this._state.durPreset === -1 ? this._state.customMin * 60 : this._state.durPreset;
  }

  _showTip(tipEl, sliderEl, text) {
    const min = Number(sliderEl.min);
    const max = Number(sliderEl.max);
    const val = Number(sliderEl.value);
    const frac = max > min ? (val - min) / (max - min) : 0;
    tipEl.textContent = text;
    tipEl.style.left = `calc(12px + ${frac} * (100% - 24px))`;
    tipEl.classList.add("visible");
    clearTimeout(this._tipTimers.get(tipEl));
    this._tipTimers.set(
      tipEl,
      setTimeout(() => tipEl.classList.remove("visible"), 700),
    );
  }

  _renderLive() {
    const live = this._readLive();
    const st = this._state;

    // Header subtitle
    if (live.isOn) {
      const bits = [`${live.curB}%`];
      if (live.curK != null) bits.push(`${live.curK} K`);
      this._el("fd-subtitle").textContent = `Currently ${bits.join(" · ")}`;
    } else {
      this._el("fd-subtitle").textContent = "Currently off";
    }

    // Current-value dots on brightness & kelvin tracks
    const bDot = this._el("fd-b-dot");
    bDot.style.left = `calc(12px + ${live.curB / 100} * (100% - 24px))`;

    const spanK = Math.max(1, st.maxK - st.minK);
    const kFrac = live.curK != null ? clamp((live.curK - st.minK) / spanK, 0, 1) : null;
    for (const prefix of ["ks", "kt"]) {
      const dot = this._el(`fd-${prefix}-dot`);
      if (kFrac == null) {
        dot.classList.add("hidden");
      } else {
        dot.classList.remove("hidden");
        dot.style.left = `calc(12px + ${kFrac} * (100% - 24px))`;
      }
    }

    if (!st.ksEnabled) {
      this._el("fd-ks-toggle").textContent = live.curK != null ? `Current (${live.curK} K)` : "Keep current";
    }

    // Active fade banner + Stop button
    const nowSec = Date.now() / 1000;
    if (this._pending && nowSec - this._pending.started > 3) {
      this._pending = null;
    }

    let info = null;
    if (live.scriptRunning) {
      if (live.fadeInfo && (!this._pending || live.fadeInfo.started >= this._pending.started - 2)) {
        info = live.fadeInfo;
      } else if (this._pending) {
        info = this._pending;
      }
    } else if (this._pending && nowSec - this._pending.started < 1.5) {
      info = this._pending;
    }

    const isRunning = live.scriptRunning || !!info;
    const banner = this._el("fd-running");
    banner.classList.toggle("visible", isRunning);

    if (isRunning) {
      const label = info?.label ? `Fading ${info.label}` : "Fade running…";
      this._el("fd-running-label").textContent = label;
      if (info && info.seconds > 0) {
        const elapsed = Math.max(0, nowSec - info.started);
        const remain = Math.max(0, info.seconds - elapsed);
        const pct = clamp((elapsed / info.seconds) * 100, 2, 100);
        this._el("fd-running-eta").textContent = formatCountdown(remain);
        this._el("fd-running-bar").style.width = `${pct}%`;
      } else {
        this._el("fd-running-eta").textContent = "";
        this._el("fd-running-bar").style.width = "100%";
      }
    }

    this._el("fd-stop").disabled = !live.scriptRunning;

    // Keep End-at delta fresh while open
    if (st.timerMode === "end") {
      const slot = this._currentEndSlot();
      if (slot) {
        const sec = clamp(Math.round((slot.timeMs - Date.now()) / 1000), 1, MAX_DURATION_S);
        this._el("fd-end-delta").textContent = formatDelta(sec);
      }
    }

    // Update Run button label (depends on running state)
    this._renderRunButton(live.scriptRunning);
  }

  _renderRunButton(isRunning) {
    const st = this._state;
    const hasTarget = st.bEnabled || st.ktEnabled;
    const runBtn = this._el("fd-run");
    runBtn.disabled = !hasTarget;

    if (!hasTarget) {
      runBtn.textContent = "Pick a target";
      return;
    }

    const parts = [];
    if (st.bEnabled) parts.push(st.bValue === 0 ? "Off" : `${st.bValue}%`);
    if (st.ktEnabled) parts.push(`${st.ktValue}K`);
    else if (st.ksEnabled) parts.push(`${st.ksValue}K`);

    const slot = this._currentEndSlot();
    const durLabel =
      st.timerMode === "end" && slot ? slot.label : formatShortDur(this._activeDurationSec());
    const verb = isRunning ? "Restart" : "Fade";
    runBtn.textContent = `${verb} · ${parts.join(", ")} · ${durLabel}`;
  }

  _render() {
    const st = this._state;
    const live = this._readLive();

    // Brightness
    const bSlider = this._el("fd-b-slider");
    bSlider.value = String(st.bValue);
    bSlider.classList.toggle("muted", !st.bEnabled);
    bSlider.style.setProperty("--knob-color", st.bValue === 0 ? "var(--disabled-color, #9b9b9b)" : "var(--fd-accent)");
    bSlider.style.setProperty(
      "--track-bg",
      st.bEnabled
        ? `linear-gradient(90deg, var(--fd-accent) 0%, var(--fd-accent) ${st.bValue}%, var(--fd-border) ${st.bValue}%, var(--fd-border) 100%)`
        : "var(--fd-border)",
    );
    const bToggle = this._el("fd-b-toggle");
    bToggle.classList.toggle("active", st.bEnabled);
    bToggle.textContent = st.bEnabled ? (st.bValue === 0 ? "Off (0%) ×" : `${st.bValue}% ×`) : "Keep current";

    // Colour temperature disclosure
    this._el("fd-ct-box").classList.toggle("hidden", !st.supportsColorTemp);
    this._el("fd-ct-body").classList.toggle("open", st.ctOpen);
    this._el("fd-ct-chevron").classList.toggle("open", st.ctOpen);
    this._el("fd-ct-head").setAttribute("aria-expanded", String(st.ctOpen));

    const ksSlider = this._el("fd-ks-slider");
    ksSlider.value = String(st.ksValue);
    ksSlider.style.setProperty("--knob-color", kelvinToCss(st.ksValue, st.minK, st.maxK));
    this._el("fd-ks-wrap").classList.toggle("hidden", !st.ksEnabled);
    const ksToggle = this._el("fd-ks-toggle");
    ksToggle.classList.toggle("active", st.ksEnabled);
    ksToggle.textContent = st.ksEnabled
      ? `${st.ksValue} K ×`
      : live.curK != null
        ? `Current (${live.curK} K)`
        : "Keep current";

    const ktSlider = this._el("fd-kt-slider");
    ktSlider.value = String(st.ktValue);
    ktSlider.style.setProperty("--knob-color", kelvinToCss(st.ktValue, st.minK, st.maxK));
    this._el("fd-kt-wrap").classList.toggle("hidden", !st.ktEnabled);
    const ktToggle = this._el("fd-kt-toggle");
    ktToggle.classList.toggle("active", st.ktEnabled);
    ktToggle.textContent = st.ktEnabled ? `${st.ktValue} K ×` : st.ksEnabled ? "Keep starting" : "Keep current";

    const summary = this._el("fd-ct-summary");
    const ctDot = this._el("fd-ct-dot");
    if (st.ksEnabled && st.ktEnabled) {
      summary.textContent = `${st.ksValue} → ${st.ktValue} K`;
      summary.classList.add("active");
      ctDot.style.background = `linear-gradient(135deg, ${kelvinToCss(st.ksValue, st.minK, st.maxK)}, ${kelvinToCss(st.ktValue, st.minK, st.maxK)})`;
    } else if (st.ksEnabled) {
      summary.textContent = `At ${st.ksValue} K`;
      summary.classList.add("active");
      ctDot.style.background = kelvinToCss(st.ksValue, st.minK, st.maxK);
    } else if (st.ktEnabled) {
      summary.textContent = `→ ${st.ktValue} K`;
      summary.classList.add("active");
      const fromCss = kelvinToCss(live.curK ?? 2700, st.minK, st.maxK);
      ctDot.style.background = `linear-gradient(135deg, ${fromCss}, ${kelvinToCss(st.ktValue, st.minK, st.maxK)})`;
    } else {
      summary.textContent = "Keep current";
      summary.classList.remove("active");
      ctDot.style.background = "linear-gradient(135deg, #ff9d3b, #d9ecff)";
    }

    // Timer mode
    const isDur = st.timerMode === "dur";
    this._el("fd-mode-dur").classList.toggle("active", isDur);
    this._el("fd-mode-end").classList.toggle("active", !isDur);
    this._el("fd-dur-panel").classList.toggle("hidden", !isDur);
    this._el("fd-end-panel").classList.toggle("hidden", isDur);

    this._el("fd-dur-grid").querySelectorAll(".dur-pill").forEach((btn) => {
      btn.classList.toggle("active", Number(btn.dataset.dur) === st.durPreset);
    });

    this._el("fd-custom-row").classList.toggle("hidden", st.durPreset !== -1);
    const customSlider = this._el("fd-custom-slider");
    customSlider.value = String(st.customMin);
    const cPct = ((st.customMin - 1) / 99) * 100;
    customSlider.style.setProperty(
      "--track-bg",
      `linear-gradient(90deg, var(--fd-accent) 0%, var(--fd-accent) ${cPct}%, var(--fd-border) ${cPct}%, var(--fd-border) 100%)`,
    );
    this._el("fd-custom-readout").textContent = `${st.customMin} min`;

    // End-at slider & quarter-hour ticks
    const slot = this._currentEndSlot();
    const endSlider = this._el("fd-end-slider");
    const maxIdx = Math.max(1, this._endSlots.length - 1);
    endSlider.min = "0";
    endSlider.max = String(maxIdx);
    endSlider.value = String(st.endSlotIdx);
    const ePct = (st.endSlotIdx / maxIdx) * 100;
    endSlider.style.setProperty(
      "--track-bg",
      `linear-gradient(90deg, var(--fd-accent) 0%, var(--fd-accent) ${ePct}%, var(--fd-border) ${ePct}%, var(--fd-border) 100%)`,
    );
    if (slot) {
      this._el("fd-end-clock").textContent = slot.label;
    }

    const ticksEl = this._el("fd-end-ticks");
    ticksEl.replaceChildren();
    const quarters = this._endSlots.map((s, idx) => ({ ...s, idx })).filter((s) => s.minutes % 15 === 0);
    const picks = [];
    if (quarters.length <= 4) {
      picks.push(...quarters);
    } else {
      const step = (quarters.length - 1) / 3;
      for (let i = 0; i < 4; i++) picks.push(quarters[Math.round(i * step)]);
    }
    for (const p of picks) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tick-btn";
      btn.classList.toggle("active", p.idx === st.endSlotIdx);
      btn.textContent = p.label;
      btn.addEventListener("click", () => {
        st.endSlotIdx = p.idx;
        this._render();
      });
      ticksEl.appendChild(btn);
    }

    this._renderLive();
  }

  _startFade() {
    const hass = getHass();
    const st = this._state;
    if (!hass || !this._cfg || (!st.bEnabled && !st.ktEnabled)) return;

    const duration = this._activeDurationSec();
    const data = { duration };
    if (st.bEnabled) data.target_brightness = st.bValue;
    if (st.ksEnabled) data.start_kelvin = st.ksValue;
    if (st.ktEnabled) data.target_kelvin = st.ktValue;

    const live = this._readLive();
    const bits = [];
    if (st.bEnabled) bits.push(`${live.curB}% → ${st.bValue === 0 ? "Off" : `${st.bValue}%`}`);
    if (st.ktEnabled) {
      const fk = st.ksEnabled ? st.ksValue : live.curK;
      bits.push(`${fk != null ? `${fk}K → ` : "→ "}${st.ktValue}K`);
    } else if (st.ksEnabled) {
      bits.push(`at ${st.ksValue}K`);
    }

    if (duration > 0) {
      this._pending = { started: Date.now() / 1000, seconds: duration, label: bits.join(" · ") };
    }

    const scriptName = this._cfg.script.replace(/^script\./, "");
    hass.callService("script", scriptName, data);

    if (duration === 0) {
      this._closeDialog();
    } else {
      this._renderLive();
    }
  }

  _stopFade() {
    const hass = getHass();
    if (!hass || !this._cfg) return;
    this._pending = null;
    hass.callService("script", "turn_off", { entity_id: this._cfg.script });
    this._renderLive();
  }
}

if (!customElements.get("fade-dialog")) {
  customElements.define("fade-dialog", FadeDialogElement);
}

let dialogEl = null;
function ensureDialog() {
  if (!dialogEl || !dialogEl.isConnected) {
    dialogEl = document.createElement("fade-dialog");
    document.body.appendChild(dialogEl);
  }
  return dialogEl;
}

if (!window.__fadeDialogListener) {
  window.__fadeDialogListener = (event) => {
    const cfg = event?.detail?.fade_dialog;
    if (!cfg) return;
    ensureDialog().open(cfg);
  };
  window.addEventListener("ll-custom", window.__fadeDialogListener);
}
