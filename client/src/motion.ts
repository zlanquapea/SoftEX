/**
 * Small moments of motion: a burst of confetti when something gets done, and numbers that count up.
 * Everything here stands still for people who ask their system for reduced motion.
 */

export const reducedMotion = () => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

const COLORS = ['var(--c-coral)', 'var(--c-gold)', 'var(--c-green)', 'var(--c-blue)', 'var(--c-purple)', 'var(--c-mint)'];

/** A little burst of confetti from a point on the screen (for example a ticked checkbox). */
export function burst(x: number, y: number, pieces = 14) {
  if (reducedMotion() || typeof document === 'undefined') return;
  const layer = document.createElement('div');
  layer.className = 'confetti-layer';
  layer.setAttribute('aria-hidden', 'true');
  layer.style.left = `${x}px`;
  layer.style.top = `${y}px`;
  for (let i = 0; i < pieces; i++) {
    const p = document.createElement('span');
    const angle = (Math.PI * 2 * i) / pieces + (Math.random() - 0.5) * 0.6;
    const distance = 26 + Math.random() * 30;
    p.style.setProperty('--dx', `${Math.cos(angle) * distance}px`);
    p.style.setProperty('--dy', `${Math.sin(angle) * distance - 10}px`);
    p.style.setProperty('--r', `${Math.round(Math.random() * 360)}deg`);
    p.style.background = COLORS[i % COLORS.length];
    if (i % 3 === 0) p.style.borderRadius = '50%';
    layer.appendChild(p);
  }
  document.body.appendChild(layer);
  window.setTimeout(() => layer.remove(), 900);
}

/** Confetti from the middle of an element. */
export function burstFrom(el: Element | null, pieces?: number) {
  if (!el) return;
  const r = el.getBoundingClientRect();
  burst(r.left + r.width / 2, r.top + r.height / 2, pieces);
}

const NUMBER = /-?\d[\d,]*(?:\.\d+)?/;

/**
 * Split text into what comes before its number, the number, and what follows, when the number leads
 * (after at most a currency sign): "$43.7K", "3", "12 days". Dates and labels like "Dec 12" are left alone.
 */
export function numberParts(text: string) {
  const m = NUMBER.exec(text);
  if (!m) return null;
  const before = text.slice(0, m.index);
  if (/[A-Za-z0-9]/.test(before) || before.length > 3) return null;
  const raw = m[0];
  const decimals = raw.includes('.') ? raw.split('.')[1].length : 0;
  const value = Number(raw.replace(/,/g, ''));
  if (!Number.isFinite(value)) return null;
  return { before, after: text.slice(m.index + raw.length), value, decimals, commas: raw.includes(',') };
}

export function formatLike(n: number, parts: NonNullable<ReturnType<typeof numberParts>>) {
  const fixed = n.toFixed(parts.decimals);
  const out = parts.commas ? Number(fixed).toLocaleString('en-US', { minimumFractionDigits: parts.decimals, maximumFractionDigits: parts.decimals }) : fixed;
  return `${parts.before}${out}${parts.after}`;
}
