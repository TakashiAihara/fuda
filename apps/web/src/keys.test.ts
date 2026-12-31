import { expect, it } from 'vitest';
import { combo, shown } from './keys.ts';

const press = (key: string, over: Partial<Parameters<typeof combo>[0]> = {}) =>
  combo({ key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...over });

it('names a key the way the sheet writes it', () => {
  expect(press('Enter', { shiftKey: true })).toBe('Shift+Enter');
  expect(press(' ')).toBe('Space');
  expect(press('=', { ctrlKey: true })).toBe('Ctrl+=');
  expect(press('0', { metaKey: true })).toBe('Ctrl+0');
  expect(press('ArrowUp', { altKey: true })).toBe('Alt+ArrowUp');
});

it('leaves Shift out where the character already carries it', () => {
  expect(press('?', { shiftKey: true })).toBe('?');
  expect(press('+', { shiftKey: true })).toBe('+');
});

it('reads a letter in lower case, and a digit with Option from its key', () => {
  expect(press('D')).toBe('d');
  expect(press('¡', { altKey: true, code: 'Digit1' })).toBe('Alt+1');
});

it('shows arrows as arrows', () => {
  expect(shown('Alt+ArrowDown')).toBe('Alt+↓');
});
