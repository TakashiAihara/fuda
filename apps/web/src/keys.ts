/**
 * A key press as the key sheet writes it: `Ctrl+=`, `Shift+Enter`, `?`.
 *
 * Shift is named only for keys with no character of their own. `?` and `+`
 * already carry it, and naming it there would make the same key read
 * differently from one keyboard layout to another.
 */
export function combo(press: {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}): string {
  // Option and 1 on a Mac types ¡, so with Alt a digit is read from where its key is.
  const digit = press.altKey && press.code?.startsWith('Digit') === true ? press.code.slice(5) : undefined;
  // A letter is read in lower case, so CapsLock does not turn d into another key.
  const character = /^[A-Za-z]$/.test(press.key) ? press.key.toLowerCase() : press.key;
  const key = digit ?? (press.key === ' ' ? 'Space' : character);

  return [
    press.ctrlKey || press.metaKey ? 'Ctrl+' : '',
    press.altKey ? 'Alt+' : '',
    press.shiftKey && key.length > 1 ? 'Shift+' : '',
    key,
  ].join('');
}

const ARROWS: Record<string, string> = {
  ArrowLeft: '←',
  ArrowRight: '→',
  ArrowUp: '↑',
  ArrowDown: '↓',
};

/** A combo as it is shown to a person. */
export const shown = (keys: string): string => keys.replace(/Arrow\w+/, (arrow) => ARROWS[arrow] ?? arrow);
