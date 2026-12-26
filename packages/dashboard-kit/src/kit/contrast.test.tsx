// Measures what the stylesheets and components draw, in both themes. The kit
// once shipped a dark theme that never set its own accent, so links, focus
// rings and check marks kept the light one and were close to unreadable.
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactElement } from 'react';
import { readFileSync } from 'node:fs';
import { Checkbox } from './DataTable';
import { Toggle } from './filters';
import { StatusBadge, SeverityBadge, FreshnessDot, ROUTING_TONES, SEV } from './badges';

// Vitest hands a CSS import over as an empty string, so read the files.
const tokensCss: string = readFileSync(new URL('../styles/tokens.css', import.meta.url), 'utf8');
const componentsCss: string = readFileSync(new URL('../styles/components.css', import.meta.url), 'utf8');

type Theme = 'light' | 'dark';
type Rgba = [number, number, number, number];

/** Declarations of every rule whose selector is exactly `selector`. */
function rule(css: string, selector: string): Record<string, string> {
  const out: Record<string, string> = {};
  const bare = css.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const [, sel, body] of bare.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (sel!.trim() !== selector) continue;
    for (const decl of body!.split(';')) {
      const at = decl.indexOf(':');
      if (at > 0) out[decl.slice(0, at).trim()] = decl.slice(at + 1).trim();
    }
  }
  return out;
}

const light = rule(tokensCss, ':root');
const VARS: Record<Theme, Record<string, string>> = {
  light,
  dark: { ...light, ...rule(tokensCss, '.theme-dark') },
};

function color(theme: Theme, value: string): Rgba {
  const ref = /^var\((--[\w-]+)\)$/.exec(value);
  if (ref) {
    const next = VARS[theme][ref[1]!];
    if (!next) throw new Error(`${ref[1]} is not defined`);
    return color(theme, next);
  }
  if (value === 'white') return [255, 255, 255, 1];
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value)?.[1];
  if (hex) {
    const full = hex.length === 3 ? [...hex].map((c) => c + c).join('') : hex;
    return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)).concat(1) as Rgba;
  }
  const rgba = /^rgba\(([^)]+)\)$/.exec(value)?.[1];
  if (rgba) return rgba.split(',').map(Number) as Rgba;
  throw new Error(`cannot read colour "${value}"`);
}

function luminance([r, g, b]: Rgba): number {
  const [x, y, z] = [r, g, b].map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * x! + 0.7152 * y! + 0.0722 * z!;
}

/** WCAG ratio of `fg` on `bg`, where a translucent `bg` sits on a card. */
function contrast(theme: Theme, fg: string, bg: string): number {
  const card = color(theme, 'var(--surface)');
  const b = color(theme, bg);
  const under = [0, 1, 2].map((i) => b[i]! * b[3] + card[i]! * (1 - b[3])).concat(1) as Rgba;
  const [hi, lo] = [luminance(color(theme, fg)), luminance(under)].sort((p, q) => q - p);
  return (hi! + 0.05) / (lo! + 0.05);
}

/** Inline `property` values in document order. */
function inline(el: ReactElement, property: string): string[] {
  const html = renderToStaticMarkup(el);
  return [...html.matchAll(/style="([^"]*)"/g)].flatMap(([, style]) =>
    style!.split(';').filter((d) => d.startsWith(`${property}:`)).map((d) => d.slice(property.length + 1)),
  );
}

const TEXT = 4.5;
const GRAPHIC = 3;

describe.each<Theme>(['light', 'dark'])('%s theme', (theme) => {
  it.each(['--text', '--text-2', '--text-3', '--text-4', '--accent', '--ok', '--warn', '--err', '--info'])(
    '%s reads as text on a card',
    (token) => {
      expect(contrast(theme, `var(${token})`, 'var(--surface)')).toBeGreaterThanOrEqual(TEXT);
    },
  );

  it.each(['.btn-primary', '.btn-danger'])('the %s label reads on its fill', (selector) => {
    const btn = { ...rule(componentsCss, selector), ...(theme === 'dark' ? rule(componentsCss, `.theme-dark ${selector}`) : {}) };
    expect(contrast(theme, btn.color!, btn.background!)).toBeGreaterThanOrEqual(TEXT);
  });

  it.each(Object.keys(ROUTING_TONES))('the %s status pill reads on its fill', (status) => {
    const el = <StatusBadge status={status} />;
    expect(contrast(theme, inline(el, 'color')[0]!, inline(el, 'background')[0]!)).toBeGreaterThanOrEqual(TEXT);
  });

  it.each(Object.keys(SEV))('the %s severity pill reads on its fill', (severity) => {
    const el = <SeverityBadge severity={severity} />;
    expect(contrast(theme, inline(el, 'color')[0]!, inline(el, 'background')[0]!)).toBeGreaterThanOrEqual(TEXT);
  });

  it.each(['active', 'recent', 'stale'])('the %s freshness dot shows on a card', (freshness) => {
    const dot = inline(<FreshnessDot freshness={freshness} />, 'background')[0]!;
    expect(contrast(theme, dot, 'var(--surface)')).toBeGreaterThanOrEqual(GRAPHIC);
  });

  it('the check mark shows on a ticked box', () => {
    const el = <Checkbox checked />;
    const mark = inline(el, 'color')[0] ?? 'white';
    expect(contrast(theme, mark, inline(el, 'background')[0]!)).toBeGreaterThanOrEqual(GRAPHIC);
  });

  it('the knob shows on a switched-on toggle', () => {
    const [track, knob] = inline(<Toggle on onChange={() => {}} />, 'background');
    expect(contrast(theme, knob!, track!)).toBeGreaterThanOrEqual(GRAPHIC);
  });
});

it('the accent is sage on light surfaces and lime on dark ones', () => {
  expect(color('light', 'var(--accent)')).toEqual(color('light', '#5a7a4a'));
  expect(color('dark', 'var(--accent)')).toEqual(color('dark', '#cde66b'));
});
