// @vitest-environment node
import { readFileSync } from 'node:fs';
import postcss, { type Root } from 'postcss';
import tailwindcss from 'tailwindcss';
import { expect, it } from 'vitest';
import config from '../../../../tailwind.config';

it('emits overlay, hit-testing, bounded-height and theme-token glass rules from the real Tailwind config', async () => {
  const content = ['chat-composer-layout.tsx', 'chat-input-bar.tsx', 'chat-markdown-preview.tsx']
    .map(file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')).join('\n');
  const result = await postcss([tailwindcss({ ...config, content: [{ raw: content, extension: 'tsx' }] })])
    .process('@tailwind utilities;', { from: undefined });
  const declarations = (selector: string, root: Root = result.root) => {
    const values: Record<string, string> = {};
    root.walkRules(rule => {
      if (rule.selector === selector) rule.walkDecls(decl => { values[decl.prop] = decl.value; });
    });
    return values;
  };
  expect(declarations('.absolute')['position']).toBe('absolute');
  expect(declarations('.bottom-0')['bottom']).toBe('0px');
  expect(declarations('.pointer-events-none')['pointer-events']).toBe('none');
  expect(declarations('.pointer-events-auto')['pointer-events']).toBe('auto');
  expect(declarations('.max-h-\\[60\\%\\]')['max-height']).toBe('60%');
  expect(declarations('.min-h-0')['min-height']).toBe('0px');
  expect(declarations('.overflow-y-auto')['overflow-y']).toBe('auto');
  expect(declarations('.bg-transparent')['background-color']).toBe('transparent');
  expect(declarations('.bg-card\\/95')['background-color']).toBe('hsl(var(--card) / 0.95)');
  expect(declarations('.bg-inputDark\\/95')['background-color']).toBe('hsl(var(--input-bg) / 0.95)');
  expect(declarations('.text-foreground')['color']).toBe('hsl(var(--foreground))');
  expect(declarations('.backdrop-blur-3xl')['--tw-backdrop-blur']).toBe('blur(64px)');
  expect(declarations('.backdrop-blur-3xl')['backdrop-filter']).toContain('var(--tw-backdrop-blur)');
  expect(declarations('.backdrop-blur-3xl')['-webkit-backdrop-filter']).toContain('var(--tw-backdrop-blur)');

  const supportedBackgrounds: string[] = [];
  result.root.walkAtRules('supports', rule => {
    if (rule.params.replace(/\s/g, '') === '(backdrop-filter:blur(0))') {
      rule.walkDecls('background-color', decl => { supportedBackgrounds.push(decl.value); });
    }
  });
  expect(supportedBackgrounds).toContain('hsl(var(--card) / 0.85)');
  expect(supportedBackgrounds).toContain('hsl(var(--input-bg) / 0.85)');
});
