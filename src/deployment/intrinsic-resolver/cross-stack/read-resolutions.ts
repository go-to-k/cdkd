import type { IntrinsicLeafResolution, RecordedSecretValues } from '../../secret-redaction.js';

export type ReadResolution = Pick<
  IntrinsicLeafResolution,
  'input' | 'output' | 'substitutions' | 'complete'
>;
const CONFLICTING = Symbol('conflicting cross-stack read resolution');
const readResolutions = new WeakMap<
  RecordedSecretValues,
  Map<string, ReadResolution | typeof CONFLICTING>
>();

export function noteCrossStackReadResolution(
  secrets: RecordedSecretValues,
  key: string,
  resolution: ReadResolution
): void {
  let table = readResolutions.get(secrets);
  if (table === undefined) {
    table = new Map();
    readResolutions.set(secrets, table);
  }
  const seen = table.get(key);
  if (seen === undefined) {
    table.set(key, {
      input: resolution.input,
      output: resolution.output,
      substitutions: resolution.substitutions.map(({ token, value, secret }) => ({
        token,
        value,
        secret,
      })),
      complete: resolution.complete,
    });
    return;
  }
  if (seen === CONFLICTING) return;
  const same =
    seen.input === resolution.input &&
    seen.output === resolution.output &&
    seen.complete === resolution.complete &&
    seen.substitutions.length === resolution.substitutions.length &&
    seen.substitutions.every(
      (s, i) =>
        s.token === resolution.substitutions[i]!.token &&
        s.value === resolution.substitutions[i]!.value &&
        s.secret === resolution.substitutions[i]!.secret
    );
  if (!same) table.set(key, CONFLICTING);
}

export function crossStackReadResolutionOf(
  secrets: RecordedSecretValues,
  key: string,
  output: string
): ReadResolution | undefined {
  const seen = readResolutions.get(secrets)?.get(key);
  if (seen === undefined || seen === CONFLICTING || seen.output !== output) return undefined;
  return seen;
}
