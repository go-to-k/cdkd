/**
 * Spelled by code point, not imported from `display-safe.ts`, so a changed pattern there cannot
 * also satisfy these assertions.
 */

const FORGING_RANGES: readonly (readonly [number, number])[] = [
  [0x0000, 0x001f],
  [0x007f, 0x009f],
  [0x2028, 0x2029],
  [0x202a, 0x202e],
  [0x2066, 0x2069],
];

export function hasForgingCharacter(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0);
    if (code === undefined) continue;
    if (FORGING_RANGES.some(([low, high]) => code >= low && code <= high)) return true;
  }
  return false;
}

export const ESC = String.fromCharCode(0x1b);
export const CSI = String.fromCharCode(0x9b);
export const ST = String.fromCharCode(0x9d);
export const NEL = String.fromCharCode(0x85);
export const LINE_SEP = String.fromCharCode(0x2028);
export const PARA_SEP = String.fromCharCode(0x2029);
export const RLO = String.fromCharCode(0x202e);
export const LRI = String.fromCharCode(0x2066);

/**
 * Deliberately outside `hasForgingCharacter`'s class: only `asciiOnly` mode removes it, so it
 * tells the two modes apart.
 */
export const ZWSP = String.fromCharCode(0x200b);
