import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import postcss from 'postcss'

import {
  applyTheme,
  legacyThemePreference,
  resolveThemeMode,
  themeModeChoices,
  themeSkins,
  themeTokens,
} from './theme.ts'

test('uses the existing accent colors in dark mode', () => {
  assert.deepEqual(themeTokens('dark', 'Sage'), { accent: '#c4eaaa', accentText: '#1a2a1a', connection: '#c4eaaa', focus: '#c4eaaa' })
  assert.deepEqual(themeTokens('dark', 'Sky'), { accent: '#a5cfe5', accentText: '#152a34', connection: '#a5cfe5', focus: '#a5cfe5' })
})

test('uses readable accent variants for every light theme preference', () => {
  assert.deepEqual(themeTokens('light', 'Sage'), { accent: '#426b31', accentText: '#ffffff', connection: '#426b31', focus: '#426b31' })
  assert.deepEqual(themeTokens('light', 'Sky'), { accent: '#2d6078', accentText: '#ffffff', connection: '#2d6078', focus: '#2d6078' })
  assert.deepEqual(themeTokens('light', 'Lavender'), { accent: '#65548e', accentText: '#ffffff', connection: '#65548e', focus: '#65548e' })
  assert.deepEqual(themeTokens('light', 'Sand'), { accent: '#78552b', accentText: '#ffffff', connection: '#78552b', focus: '#78552b' })
})

test('falls back to Sage for an unknown accent preference', () => {
  assert.deepEqual(themeTokens('light', 'unknown'), themeTokens('light', 'Sage'))
})

test('Octopus pins mint actions and blue highlights independently of the Sepia accent', () => {
  const properties = new Map()
  const root = {
    dataset: {}, style: { setProperty: (name, value) => properties.set(name, value) },
    classList: { toggle() {} }, ownerDocument: { querySelector: () => null },
  }
  for (const [mode, primary, accent, accentText] of [
    ['dark', '#6ba887', '#608da4', '#151107'],
    ['light', '#599576', '#6996ad', '#f9f8f5'],
  ]) {
    for (const choice of ['Sky', 'Sand']) {
      assert.deepEqual(themeTokens(mode, choice, 'octopus'), { primary, accent, accentText, connection: accent, focus: accent })
      applyTheme(root, { themeSkin: 'octopus', themeMode: 'system', accent: choice }, mode === 'light')
      assert.equal(properties.get('--primary'), primary)
      assert.equal(properties.get('--accent'), accent)
      assert.equal(properties.get('--focus'), accent)
      assert.equal(properties.get('--connection'), accent)
    }
  }
  applyTheme(root, { themeSkin: 'sepia', themeMode: 'light', accent: 'Sky' })
  assert.equal(properties.get('--primary'), '#2d6078')
  assert.equal(properties.get('--accent'), '#2d6078')
})

test('Octopus buttons use the primary while navigation and the first chart series use the accent', () => {
  const css = postcss.parse(readFileSync(new URL('./styles.css', import.meta.url), 'utf8'))
  const rule = selector => Object.fromEntries(css.nodes.find(node => node.selector === selector).nodes.map(d => [d.prop, d.value]))
  assert.equal(rule('.button.primary').background, 'var(--primary)')
  assert.equal(rule('.button.primary')['border-color'], 'var(--primary)')
  assert.equal(rule('.nav-octopus-item.active').color, 'var(--accent)')
  for (const mode of ['dark', 'light']) {
    const palette = rule(`:root[data-skin='octopus'][data-theme='${mode}']`)
    const tokens = themeTokens(mode, 'Sage', 'octopus')
    assert.equal(palette['--primary'], tokens.primary)
    assert.equal(palette['--accent'], tokens.accent)
    assert.equal(palette['--chart-accent'], 'var(--accent)')
    assert.equal(palette['--chart-series-2'], 'var(--primary)')
    assert.equal(palette['--ov-series-2'], 'var(--chart-series-2)')
  }
})

test('the colour mode resolves on its own for either theme', () => {
  assert.equal(resolveThemeMode('dark', true), 'dark')
  assert.equal(resolveThemeMode('light', false), 'light')
  assert.equal(resolveThemeMode('system', true), 'light')
  assert.equal(resolveThemeMode('system', false), 'dark')
  assert.deepEqual(themeSkins, ['sepia', 'octopus'])
  assert.deepEqual(themeModeChoices, ['dark', 'light', 'system'])
})

test('a theme saved before skins and modes split keeps its look and log style', () => {
  assert.deepEqual(legacyThemePreference('Sepia dark'), { themeSkin: 'sepia', themeMode: 'dark', logStyle: 'sepia' })
  assert.deepEqual(legacyThemePreference('Light'), { themeSkin: 'sepia', themeMode: 'light', logStyle: 'sepia' })
  assert.deepEqual(legacyThemePreference('System'), { themeSkin: 'sepia', themeMode: 'system', logStyle: 'sepia' })
  assert.deepEqual(legacyThemePreference('Octopus dark'), { themeSkin: 'octopus', themeMode: 'dark', logStyle: 'octopus' })
  assert.deepEqual(legacyThemePreference('Octopus light'), { themeSkin: 'octopus', themeMode: 'light', logStyle: 'octopus' })
})
