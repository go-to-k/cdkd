/** Keep this module import-free: `cdkd diff` uses it too. */

/**
 * Never decode 056 (period inside a label) or 134 (backslash): different names would compare equal
 * and target the wrong record.
 */
export const UNDECODABLE_OCTAL_ESCAPES = new Set(['056', '134']);

export function normalizeRecordName(name: string): string {
  const decoded = name.replace(/\\([0-7]{3})/g, (match, oct: string) =>
    UNDECODABLE_OCTAL_ESCAPES.has(oct) ? match : String.fromCharCode(parseInt(oct, 8))
  );
  // AWS lowercases names; a case mismatch would read as "zone gone" on delete and orphan the
  // record.
  const lowered = decoded.toLowerCase();
  return lowered.endsWith('.') ? lowered : `${lowered}.`;
}
