import { describe, expect, it } from 'vitest';
import { closesFence, openingFence } from './markdownSyntax';

describe('shared markdown fences', () => {
  it('accepts both markers, up to three spaces, and the first info word', () => {
    expect(openingFence('   ~~~~ts title="example"')).toEqual({ marker: '~~~~', lang: 'ts', indent: 3 });
    expect(openingFence('```')).toEqual({ marker: '```', lang: '', indent: 0 });
    expect(openingFence('    ```ts')).toBeNull();
    expect(openingFence('```a`b')).toBeNull();
    expect(openingFence('``')).toBeNull();
  });
  it('requires the same marker and sufficient length with no trailing code', () => {
    expect(closesFence('  `````\t', '````')).toBe(true);
    for (const line of ['```', '~~~~', '````ts', '    ````']) expect(closesFence(line, '````')).toBe(false);
  });
});
