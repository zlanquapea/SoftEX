import { describe, expect, it } from 'vitest';
import { plainMentions } from '../src/util.js';

describe('plainMentions', () => {
  it('turns mentions into names', () => {
    expect(plainMentions('ask @[Ada Owner](0b7e6c2a-1d2e-4f5a-9b8c-7d6e5f4a3b2c) or @[Design](team:0b7e6c2a-1d2e-4f5a-9b8c-7d6e5f4a3b2c)')).toBe('ask @Ada Owner or @Design');
    expect(plainMentions('no mention @[x](not-an-id)')).toBe('no mention @[x](not-an-id)');
  });
  it('stays fast on crafted text', () => {
    const start = Date.now();
    plainMentions('@[\\'.repeat(100_000));
    plainMentions(`@[${'a'.repeat(100_000)}`);
    expect(Date.now() - start).toBeLessThan(500);
  });
});
