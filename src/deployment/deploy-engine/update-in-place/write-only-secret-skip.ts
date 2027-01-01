import { holdsMaskLeaf } from '../../secret-redaction/recorded-secrecy.js';
/**
 * Skipping a write-only secret is safe only while every send of another version is written ahead
 * (recordToWriteAhead). Any unknown: send.
 */
import type { ResourceState } from '../../../types/state.js';
import type { DeployEngine } from '../../deploy-engine.js';
import { CdkdError } from '../../../utils/error-handler.js';
import { markNonRetryable } from '../../retryable-errors.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';
import { writeOnlyKeysKeptWhenOmittedCandidates } from '../../../provisioning/write-only-properties.js';
import { onlySecretReferencesDiffer } from '../../../provisioning/secret-reference-immutable.js';
import type { MaskerFn } from '../../../provisioning/masked-retry-logger.js';
import { createSecretMasker } from '../../secret-redaction.js';
import type { RecordedSecretValues } from '../../secret-redaction/pairs.js';
import { passProvenanceFor } from '../../secret-redaction/reference-provenance.js';
import {
  recordedProvenanceOf,
  referenceTokensIn,
  withTokenVersionsDropped,
} from '../../reference-provenance-record.js';

export interface WriteOnlySecretSkipInput {
  resourceType: string;
  record: ResourceState;
  route: 'sdk' | 'cc-api' | undefined;
  sdkMigration: boolean;
  skipAllowed: boolean;
  unsettled: ReadonlySet<string>;
  /**
   * Keys changed as written: the value comparison cannot see a literal added around a
   * `{{resolve:}}` reference.
   */
  changed: ReadonlySet<string>;
  previous: Record<string, unknown>;
  desired: Record<string, unknown>;
  secrets: RecordedSecretValues;
  maskSecrets: MaskerFn;
}

function sameAttestedVersion(
  key: string,
  previous: Record<string, unknown>,
  desired: Record<string, unknown>,
  record: ResourceState,
  secrets: RecordedSecretValues,
  maskSecrets: MaskerFn
): boolean {
  if (!Object.hasOwn(previous, key) || !Object.hasOwn(desired, key)) return false;
  const before = previous[key];
  if (holdsMaskLeaf(before)) return false;
  if (!onlySecretReferencesDiffer(desired[key], before, maskSecrets)) return false;
  const tokens = referenceTokensIn(before);
  if (tokens.size === 0) return false;
  for (const token of tokens) {
    const recorded = recordedProvenanceOf(record, token);
    const pass = passProvenanceFor(secrets, token);
    if (
      recorded?.versionsSent !== true ||
      recorded.versions?.length !== 1 ||
      recorded.region === undefined ||
      pass?.versions?.length !== 1 ||
      pass.region === undefined ||
      recorded.versions[0] !== pass.versions[0] ||
      recorded.region !== pass.region
    ) {
      return false;
    }
  }
  return true;
}

export function unchangedWriteOnlySecretProperties(
  input: WriteOnlySecretSkipInput
): ReadonlySet<string> | undefined {
  const { resourceType, record, unsettled, changed, previous, desired, secrets, maskSecrets } =
    input;
  if (!input.skipAllowed) return undefined;
  if (input.route !== 'cc-api' || input.sdkMigration || record.provisionedBy !== 'cc-api') {
    return undefined;
  }
  let out: Set<string> | undefined;
  for (const key of writeOnlyKeysKeptWhenOmittedCandidates(resourceType, desired)) {
    if (unsettled.has(key) || changed.has(key)) continue;
    if (!sameAttestedVersion(key, previous, desired, record, secrets, maskSecrets)) continue;
    (out ??= new Set()).add(key);
  }
  return out;
}

export function recordToWriteAhead(
  input: Pick<
    WriteOnlySecretSkipInput,
    'resourceType' | 'record' | 'changed' | 'desired' | 'secrets' | 'maskSecrets'
  >
): ResourceState | undefined {
  const { resourceType, record, changed, desired, secrets, maskSecrets } = input;
  const recorded = record.properties ?? {};
  const drop = new Set<string>();
  for (const key of writeOnlyKeysKeptWhenOmittedCandidates(resourceType, desired)) {
    if (!Object.hasOwn(recorded, key)) continue;
    const attested = [...referenceTokensIn(recorded[key])].filter(
      (token) => recordedProvenanceOf(record, token)?.versionsSent === true
    );
    if (attested.length === 0) continue;
    if (
      !changed.has(key) &&
      sameAttestedVersion(key, recorded, desired, record, secrets, maskSecrets)
    ) {
      continue;
    }
    for (const token of attested) drop.add(token);
  }
  return drop.size === 0 ? undefined : withTokenVersionsDropped(record, drop);
}

export async function writeOnlySecretsForUpdate(
  engine: Pick<DeployEngine, 'writeAheadRecord' | 'writeOnlySecretSkipAllowed'>,
  logicalId: string,
  input: Omit<WriteOnlySecretSkipInput, 'skipAllowed' | 'maskSecrets'>
): Promise<ReadonlySet<string> | undefined> {
  const { resourceType } = input;
  const full: WriteOnlySecretSkipInput = {
    ...input,
    skipAllowed: engine.writeOnlySecretSkipAllowed,
    maskSecrets: createSecretMasker(input.secrets),
  };
  const ahead = recordToWriteAhead(full);
  if (ahead !== undefined) {
    if (engine.writeAheadRecord === undefined) {
      throw markNonRetryable(
        new CdkdError(
          safeMsg`${logicalId} (${resourceType}): cdkd could not record, before sending it, that a secret value is changing, so it sent nothing. Re-run the deploy.`,
          WRITE_AHEAD_FAILED
        )
      );
    }
    try {
      await engine.writeAheadRecord(logicalId, ahead);
    } catch (error) {
      throw markNonRetryable(
        new CdkdError(
          safeMsg`${logicalId} (${resourceType}): cdkd could not save state before sending a changed secret value, so it sent nothing: ${asIsMessage(describeAwsFailure(error).detail)}. Re-run the deploy once the state bucket accepts writes.`,
          WRITE_AHEAD_FAILED,
          error instanceof Error ? error : undefined
        )
      );
    }
  }
  return unchangedWriteOnlySecretProperties(full);
}

const WRITE_AHEAD_FAILED = 'WRITE_ONLY_SECRET_WRITE_AHEAD_FAILED';
