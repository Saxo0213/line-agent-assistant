import { describe, expect, it } from 'vitest';
import { providerLabel } from './providerLabel.js';

describe('providerLabel', () => {
  it('names every provider', () => {
    expect(providerLabel('claude')).toBe('Claude');
    expect(providerLabel('codex')).toBe('Codex');
    expect(providerLabel('agy')).toBe('AGY');
  });
});
