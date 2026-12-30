import {
  type RecordedSecretValues,
  carryLeafResolutions,
  recordResolvedPair,
  mergePairTables,
  recordPaddedPlaintext,
  recordTrimmedAlias,
  sharePairTable,
} from './pairs.js';
import { carryLogOnlyValues, recordLogOnlyValue, shareLogOnlyValues } from './log-only.js';
import { boundParameterText } from '../../utils/parameter-types.js';
import { carrySecretConsumption, shareSecretConsumption } from './consumed-references.js';
import {
  carryMaskOnlyMarks,
  carryPublicProofs,
  sharePublicProofs,
  containmentValuesOf,
  freshNoEchoValuesOf,
  noEchoParameterValuesOf,
  sideSetOf,
} from './mask-only.js';
import { carryCrossStackAssociations, shareCrossStackAssociations } from './cross-stack.js';
import { mergeReferenceProvenance, shareReferenceProvenance } from './reference-provenance.js';
import { physicalNameCopiesOf, recordPhysicalNameCopy } from './physical-name-copies.js';

export const RECORDING_KINDS = [
  'pairs',
  'log-only',
  'mask-only-marks',
  'reference-provenance',
  'physical-name-copies',
  'public-proofs',
  'secret-consumption',
  'leaf-resolutions',
  'cross-stack-reads',
] as const;

export type RecordingKind = (typeof RECORDING_KINDS)[number];

export type RecordingPolicy = Readonly<Record<RecordingKind, 'carry' | 'withhold'>>;

export type LiveScopePolicy = RecordingPolicy & { readonly 'log-only': 'carry' };

export interface RecordingScope {
  readonly secrets: RecordedSecretValues;
  readonly pass: RecordedSecretValues;
}

const scopeMaps = new WeakSet<RecordedSecretValues>();

/** Node 26 `getOrInsert*` must route through `set`, or the pass misses the needle. */
class WriteThroughSecrets extends Map<string, string> {
  private readonly pass: RecordedSecretValues;

  constructor(pass: RecordedSecretValues) {
    super();
    this.pass = pass;
  }

  override set(plaintext: string, expression: string): this {
    super.set(plaintext, expression);
    this.pass.set(plaintext, expression);
    return this;
  }

  getOrInsert(plaintext: string, expression: string): string {
    if (!this.has(plaintext)) this.set(plaintext, expression);
    return this.get(plaintext) as string;
  }

  getOrInsertComputed(plaintext: string, compute: (plaintext: string) => string): string {
    if (!this.has(plaintext)) this.set(plaintext, compute(plaintext));
    return this.get(plaintext) as string;
  }
}

/**
 * `carry` shares the table, so for `mask-only-marks` it is wider than `foldRecording`, which
 * carries only marks `to` holds as mask-only.
 */
export function openRecordingScope(
  pass: RecordedSecretValues,
  policy: LiveScopePolicy
): RecordingScope {
  const secrets = new WriteThroughSecrets(pass);
  scopeMaps.add(secrets);
  shareLogOnlyValues(secrets, pass);
  for (const [kind, share] of Object.entries(SCOPE_SHARERS) as Array<
    [SharedKind, (scope: RecordedSecretValues, to: RecordedSecretValues) => void]
  >) {
    if (policy[kind] === 'carry') share(secrets, pass);
  }
  return { secrets, pass };
}

type SharedKind = Exclude<RecordingKind, 'log-only'>;

const SCOPE_SHARERS: Readonly<
  Record<SharedKind, (scope: RecordedSecretValues, pass: RecordedSecretValues) => void>
> = {
  pairs: sharePairTable,
  'mask-only-marks': (scope, pass) => {
    for (const table of [freshNoEchoValuesOf, containmentValuesOf, noEchoParameterValuesOf]) {
      table.set(scope, sideSetOf(table, pass));
    }
  },
  'reference-provenance': shareReferenceProvenance,
  'physical-name-copies': (scope, pass) => {
    physicalNameCopiesOf.set(scope, sideSetOf(physicalNameCopiesOf, pass));
  },
  'public-proofs': sharePublicProofs,
  'secret-consumption': shareSecretConsumption,
  'leaf-resolutions': carryLeafResolutions,
  'cross-stack-reads': shareCrossStackAssociations,
};

export function isRecordingScope(secrets: RecordedSecretValues): boolean {
  return scopeMaps.has(secrets);
}

export function foldRecording(
  from: RecordedSecretValues,
  to: RecordedSecretValues,
  policy: RecordingPolicy
): void {
  if (from === to) return;
  for (const [plaintext, expression] of from) to.set(plaintext, expression);
  for (const [kind, carry] of Object.entries(FOLD_CARRIERS) as Array<
    [RecordingKind, (from: RecordedSecretValues, to: RecordedSecretValues) => void]
  >) {
    if (policy[kind] === 'carry') carry(from, to);
  }
}

/**
 * Runs after the entries, in this order: a mask-only mark is carried only for a plaintext `to`
 * already holds as mask-only.
 */
const FOLD_CARRIERS: Readonly<
  Record<RecordingKind, (from: RecordedSecretValues, to: RecordedSecretValues) => void>
> = {
  'mask-only-marks': carryMaskOnlyMarks,
  'reference-provenance': mergeReferenceProvenance,
  pairs: mergePairTables,
  'log-only': carryLogOnlyValues,
  'physical-name-copies': (from, to) => {
    for (const physicalId of physicalNameCopiesOf.get(from) ?? []) {
      recordPhysicalNameCopy(to, physicalId);
    }
  },
  'public-proofs': carryPublicProofs,
  'secret-consumption': carrySecretConsumption,
  'leaf-resolutions': carryLeafResolutions,
  'cross-stack-reads': carryCrossStackAssociations,
};

export function recordSecretResolution(
  secrets: RecordedSecretValues,
  expression: string,
  plaintext: string,
  options: { readonly pairEvidence: boolean }
): void {
  secrets.set(plaintext, expression);
  if (options.pairEvidence) recordResolvedPair(secrets, expression, plaintext);
  // A parameter binding the value holds it trimmed: a nested child, and what AWS reads back of it.
  const trimmed = boundParameterText(plaintext);
  if (trimmed === plaintext) return;
  recordLogOnlyValue(secrets, plaintext);
  recordPaddedPlaintext(secrets, expression, plaintext);
  if (trimmed !== '' && trimmed !== expression && !secrets.has(trimmed)) {
    secrets.set(trimmed, expression);
    recordTrimmedAlias(secrets, trimmed, expression);
  }
}
