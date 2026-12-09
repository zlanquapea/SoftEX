/**
 * Amounts are kept as whole minor units (cents) so sums never drift. These turn them into text and back.
 * Liberian dollars show as "L$", since Intl spells them "LRD".
 */
const SYMBOL_FIX: Record<string, string> = { LRD: 'L$' };

export function formatMoney(cents: number, currency = 'USD', options: { compact?: boolean; sign?: boolean } = {}) {
  const value = cents / 100;
  // Compact from a thousand up ("$5.2K"), so big numbers fit small cards.
  const compact = !!options.compact && Math.abs(value) >= 1_000;
  let text: string;
  try {
    text = new Intl.NumberFormat(undefined, {
      style: 'currency',
      currency,
      notation: compact ? 'compact' : 'standard',
      maximumFractionDigits: compact ? 1 : 2,
      minimumFractionDigits: compact ? 0 : 2,
      signDisplay: options.sign ? 'exceptZero' : 'auto',
    }).format(value);
  } catch {
    text = `${currency} ${value.toFixed(2)}`;
  }
  const fix = SYMBOL_FIX[currency];
  return fix ? text.replace(currency, fix).replace(/L\$\s+/, 'L$') : text;
}

/** "1,250.50", "$1250.5" or "1250" → 125050. Empty or not a number → null. */
export function parseMoney(input: string): number | null {
  const cleaned = input.replace(/[^0-9.,-]/g, '').replace(/,/g, '');
  if (!cleaned || !/^-?\d*(\.\d*)?$/.test(cleaned) || cleaned === '.' || cleaned === '-') return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

/** Cents as an editable number ("1250.5" → "1250.50"); empty for zero when `blankZero`. */
export const centsToInput = (cents: number | null | undefined, blankZero = false) => (cents == null || (blankZero && !cents) ? '' : (cents / 100).toFixed(2));
