// A rotary knob. Drag up/down (or left/right), scroll, or use arrow keys.
// Hold Shift for fine control; double-click to reset.

const SWEEP = 270;

export function makeKnob({ label, value = 0, def = value, steps = 0, bipolar = false, color = 'var(--cream)', format, onInput }) {
  const el = document.createElement('div');
  el.className = 'knob';
  el.tabIndex = 0;
  el.setAttribute('role', 'slider');
  el.setAttribute('aria-label', label);
  el.setAttribute('aria-valuemin', '0');
  el.setAttribute('aria-valuemax', '100');
  el.style.setProperty('--knob', color);
  el.innerHTML = `
    <svg viewBox="0 0 48 48" aria-hidden="true">
      <circle class="knob-track" cx="24" cy="24" r="20" pathLength="100"/>
      <circle class="knob-fill" cx="24" cy="24" r="20" pathLength="100"/>
      <circle class="knob-cap" cx="24" cy="24" r="14"/>
      <g class="knob-hand"><rect x="22.5" y="11" width="3" height="9" rx="1.5"/></g>
    </svg>
    <span class="knob-label"></span>`;
  const fill = el.querySelector('.knob-fill');
  const hand = el.querySelector('.knob-hand');
  const text = el.querySelector('.knob-label');
  const snap = (v) => {
    if (steps > 1) return Math.round(v * (steps - 1)) / (steps - 1);
    if (bipolar && Math.abs(v - 0.5) < 0.03) return 0.5; // a soft notch at centre
    return v;
  };
  const show = format || ((v) => `${Math.round(v * 100)}`);
  let raw = value;
  let hint = 0;

  function paint() {
    const v = el.value;
    const arc = 75; // the sweep is three quarters of the circle
    if (bipolar) {
      const lo = Math.min(v, 0.5) * arc;
      fill.style.strokeDasharray = `0 ${lo} ${Math.abs(v - 0.5) * arc} 100`;
    } else {
      fill.style.strokeDasharray = `${v * arc} 100`;
    }
    hand.style.transform = `rotate(${-SWEEP / 2 + v * SWEEP}deg)`;
    el.setAttribute('aria-valuenow', String(Math.round(v * 100)));
    el.setAttribute('aria-valuetext', show(v));
  }

  function flashValue() {
    text.textContent = show(el.value);
    el.classList.add('is-reading');
    clearTimeout(hint);
    hint = setTimeout(() => {
      text.textContent = label;
      el.classList.remove('is-reading');
    }, 900);
  }

  function set(v, silent) {
    raw = Math.max(0, Math.min(1, v));
    const next = snap(raw);
    if (next === el.value) return;
    el.value = next;
    paint();
    if (!silent) {
      flashValue();
      onInput && onInput(next);
    }
  }
  el.set = (v, silent = true) => { raw = v; el.value = NaN; set(v, silent); };

  let drag = null;
  el.addEventListener('pointerdown', (e) => {
    if (e.button) return;
    el.setPointerCapture(e.pointerId);
    drag = { x: e.clientX, y: e.clientY, from: raw };
    el.classList.add('is-held');
    e.preventDefault();
    el.focus({ preventScroll: true });
  });
  el.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const travel = drag.y - e.clientY + (e.clientX - drag.x);
    set(drag.from + travel / (e.shiftKey ? 900 : 170));
  });
  const release = () => { drag = null; el.classList.remove('is-held'); };
  el.addEventListener('pointerup', release);
  el.addEventListener('pointercancel', release);
  el.addEventListener('dblclick', () => set(def));
  el.addEventListener('wheel', (e) => {
    e.preventDefault();
    const step = steps > 1 ? 1 / (steps - 1) : e.shiftKey ? 0.005 : 0.03;
    set(el.value + (e.deltaY < 0 ? step : -step));
  }, { passive: false });
  el.addEventListener('keydown', (e) => {
    const step = steps > 1 ? 1 / (steps - 1) : e.shiftKey ? 0.01 : 0.05;
    if (e.key === 'ArrowUp' || e.key === 'ArrowRight') set(el.value + step);
    else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') set(el.value - step);
    else if (e.key === 'Home') set(0);
    else if (e.key === 'End') set(1);
    else return;
    e.preventDefault();
    e.stopPropagation();
  });

  text.textContent = label;
  el.value = snap(raw);
  paint();
  return el;
}
