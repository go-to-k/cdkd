export function isScalar(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

/** YAML 1.1 and many services read these words as a boolean too. */
const TRUE_TEXT = /^(true|yes|on|1)$/i;
const FALSE_TEXT = /^(false|no|off|0)$/i;

/** Whether a service that holds `text` as a number or boolean may return `value`. */
export function spellsScalar(text: string, value: unknown): boolean {
  if (typeof value === 'number') return text.trim() !== '' && Number(text) === value;
  if (typeof value === 'boolean') return (value ? TRUE_TEXT : FALSE_TEXT).test(text.trim());
  return text === value;
}
