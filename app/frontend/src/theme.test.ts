import { describe, expect, it } from 'vitest';
import { ERROR, PRIMARY, WARNING } from './theme';

const luminance = (hex: string): number => {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

const contrast = (a: string, b: string): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
};

describe('theme', () => {
  it.each(['light', 'dark'] as const)('should give %s button text WCAG AA contrast on the primary fill', (mode) => {
    expect(contrast(PRIMARY[mode].main, PRIMARY[mode].contrastText)).toBeGreaterThanOrEqual(4.5);
  });

  it.each(['light', 'dark'] as const)('should give %s error button text WCAG AA contrast on the error fill', (mode) => {
    expect(contrast(ERROR[mode].main, ERROR[mode].contrastText)).toBeGreaterThanOrEqual(4.5);
  });

  it('should give warning chip text WCAG AA contrast on the warning fill', () => {
    expect(contrast(WARNING.main, WARNING.contrastText)).toBeGreaterThanOrEqual(4.5);
  });
});
