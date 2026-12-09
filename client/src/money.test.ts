import { describe, expect, it } from 'vitest';
import { centsToInput, formatMoney, parseMoney } from './money';

describe('money', () => {
  it('reads what people type', () => {
    expect(parseMoney('1,250.50')).toBe(125050);
    expect(parseMoney('$1250.5')).toBe(125050);
    expect(parseMoney('19.999')).toBe(2000);
    expect(parseMoney('')).toBeNull();
    expect(parseMoney('abc')).toBeNull();
    expect(parseMoney('1.2.3')).toBeNull();
  });
  it('writes amounts with the currency', () => {
    expect(formatMoney(125050, 'USD')).toMatch(/1,250\.50/);
    expect(formatMoney(125050, 'LRD')).toMatch(/^L\$1,250\.50$/);
    expect(formatMoney(150_000_000, 'USD', { compact: true })).toMatch(/1\.5M/);
    expect(formatMoney(520_000, 'USD', { compact: true })).toMatch(/5\.2K/);
    expect(formatMoney(52_000, 'USD', { compact: true })).toMatch(/520\.00/);
    expect(centsToInput(125050)).toBe('1250.50');
    expect(centsToInput(0, true)).toBe('');
  });
});
