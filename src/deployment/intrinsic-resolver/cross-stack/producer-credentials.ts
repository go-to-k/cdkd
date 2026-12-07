import type { StackState } from '../../../types/state.js';
import { displaySecretSegmentsOfState } from '../../../provisioning/secret-physical-id.js';
import { holdsCredential } from '../../../provisioning/nested-output-credentials.js';
import {
  type RecordedSecretValues,
  recordLogOnlyValue,
  wholeStringLeavesOf,
} from '../../secret-redaction.js';
import type { ResolverContext } from '../support.js';
import { readProducerStateOnce } from './producer-state.js';
import type { ExportIndexEntry } from '../../../state/export-index-store.js';

/** The failed reads already reported, per sink (go-to-k/cdkd#7409). */
const reportedFailures = new WeakMap<object, Set<string>>();

/** One judge per producer state: its secret leaves are computed once. */
const needlesByState = new WeakMap<object, readonly string[]>();

function producerNeedlesOf(state: StackState): readonly string[] {
  let needles = needlesByState.get(state);
  if (needles === undefined) {
    needles = [...new Set(displaySecretSegmentsOfState(state))].filter((n) => n !== '');
    needlesByState.set(state, needles);
  }
  return needles;
}

/**
 * Where a producer credential a cross-stack read served is recorded, or
 * `undefined` when this pass records none.
 *
 * A diff pass names its own print-only sink ({@link
 * ResolverContext.producerCredentialSink}, go-to-k/cdkd#7409). Every other
 * pass records into the bag a credential `Fn::GetAtt` read records into
 * (go-to-k/cdkd#7828, `recordCredentialAttributeRead`), under the same gate:
 * a context without `secretNameNeedles` may DECIDE from its bag's log-only
 * needles (the outputs pass's export-name verdict), so it records nothing
 * (go-to-k/cdkd#7831).
 */
function producerCredentialBagOf(context: ResolverContext): RecordedSecretValues | undefined {
  if (context.producerCredentialSink !== undefined) return context.producerCredentialSink;
  if (context.secretNameNeedles === undefined) return undefined;
  return context.secretNameSink ?? context.printingSecrets ?? context.recordedSecretValues;
}

function nonEmptyLeavesOf(value: unknown): string[] {
  return [...wholeStringLeavesOf(value)].filter((leaf) => leaf !== '');
}

function recordHeldNeedles(
  bag: RecordedSecretValues,
  leaves: readonly string[],
  state: StackState
): void {
  for (const needle of producerNeedlesOf(state)) {
    if (leaves.some((leaf) => holdsCredential(leaf, needle))) recordLogOnlyValue(bag, needle);
  }
}

/**
 * go-to-k/cdkd#7409 / #7831: a value read out of ANOTHER stack's state (a
 * producer's export through `Fn::ImportValue` / `Fn::GetStackOutput`, or a
 * nested child's output through the parent row's `Outputs.<Key>`) that holds
 * one of that stack's credentials (`displaySecretSegmentsOfState`: a
 * credential attribute such as an AppSync `ApiKey` or an `AWS::IAM::AccessKey`'s
 * `SecretAccessKey`, a bearer id segment, a nested row's
 * `secretNamedAttributes` leaf) is recorded as a LOG-ONLY needle of the
 * reader's bag ({@link producerCredentialBagOf}). The reader's own records
 * name no such credential, so without it a diff printed both sides of a
 * consumer's row in clear text (#7409), and a deploy printed every `Fn::Sub` /
 * `Fn::Join` composing it, and the reading resource's provider lines (#7831).
 *
 * LOG-ONLY: the value served, and what any bag persists, are unchanged.
 *
 READS only for the diff pass (the caller opted in with
 * `producerCredentialSink`): one GET of the producer's state per producer,
 * memoized per pass bag (`readProducerStateOnce`'s scope). Every other pass
 * judges only a state the caller holds (the `Fn::ImportValue` scan arm,
 * `Fn::GetStackOutput`) and reads nothing here: a deploy adds no S3 call for
 * this (go-to-k/cdkd#4852's gate: a no-change consumer reads no producer
 * state). A deploy's exports-index hit is covered by the entry's marker
 * ({@link recordMarkedExportNeedles}) and, where the re-resolution reads the
 * producer's state anyway, by that read. Never across an account boundary: a
 * cross-account read passes its state through
 * {@link recordCredentialNeedlesOfState} instead. A record that is absent
 * records nothing, silently; a read that FAILS records nothing (the value
 * prints as before) and calls `onFailure` once per sink and record, so the
 * caller can say so.
 *
 * A leaf holds a credential when it equals one, or embeds one of at least
 * `EMBEDDED_CREDENTIAL_FLOOR` characters (as a nested row's marker judges).
 */
export async function recordProducerCredentialNeedles(
  context: ResolverContext,
  value: unknown,
  producer: { stackName: string; region: string; state?: StackState | undefined },
  onFailure: () => void
): Promise<void> {
  if (context.producerCredentialSink === undefined) {
    recordCredentialNeedlesOfState(context, value, producer.state);
    return;
  }
  const bag = context.producerCredentialSink;
  const leaves = nonEmptyLeavesOf(value);
  if (leaves.length === 0) return;
  const state = await readProducerStateOnce(
    context.recordedImports ?? context.recordedSecretValues ?? context,
    context.stateBackend,
    producer.stackName,
    producer.region,
    () => {
      // Once per sink (one diff node) and record, however many reads it served.
      let seen = reportedFailures.get(bag);
      if (seen === undefined) {
        seen = new Set();
        reportedFailures.set(bag, seen);
      }
      const key = JSON.stringify([producer.stackName, producer.region]);
      if (seen.has(key)) return;
      seen.add(key);
      onFailure();
    },
    producer.state
  );
  if (state === undefined) return;
  recordHeldNeedles(bag, leaves, state);
}

/**
 * {@link recordProducerCredentialNeedles}'s judgement of a producer state the
 * caller already holds (go-to-k/cdkd#7831), reading nothing: a state in hand,
 * one the re-resolution read anyway, or one read across an ACCOUNT boundary
 * (`Fn::GetStackOutput` with a `RoleArn`), which is never cached: the run's
 * producer-state memo is keyed by stack and region only, so a same-named
 * stack in this account would be served the other account's record.
 */
export function recordCredentialNeedlesOfState(
  context: ResolverContext,
  value: unknown,
  state: StackState | undefined
): void {
  if (state === undefined || state === null || typeof state !== 'object') return;
  const bag = producerCredentialBagOf(context);
  if (bag === undefined) return;
  const leaves = nonEmptyLeavesOf(value);
  if (leaves.length === 0) return;
  recordHeldNeedles(bag, leaves, state);
}

/**
 * Record the value an exports-index entry MARKED as holding one of its
 * producer's credentials ({@link ExportIndexEntry.credential}, written by the
 * producer's deploy, go-to-k/cdkd#7831) as LOG-ONLY needles: each non-empty
 * string leaf that is not a dynamic reference or the mask, whole. Reads
 * nothing; an unmarked entry (one an older binary wrote) records nothing here.
 */
export function recordMarkedExportNeedles(
  context: ResolverContext,
  entry: Pick<ExportIndexEntry, 'value' | 'credential'>
): void {
  if (entry.credential !== true) return;
  const bag = producerCredentialBagOf(context);
  if (bag === undefined) return;
  for (const leaf of nonEmptyLeavesOf(entry.value)) {
    if (leaf !== '***' && !leaf.includes('{{resolve:')) recordLogOnlyValue(bag, leaf);
  }
}
