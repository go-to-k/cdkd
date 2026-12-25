export function isScalar(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

/** Whether a service that holds `text` as a number or boolean may return `value`. */
export function spellsScalar(text: string, value: unknown): boolean {
  if (typeof value === 'number') return text.trim() !== '' && Number(text) === value;
  if (typeof value === 'boolean') return text.trim().toLowerCase() === String(value);
  return text === value;
}
