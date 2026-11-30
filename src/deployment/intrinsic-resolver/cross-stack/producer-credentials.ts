import type { StackState } from '../../../types/state.js';
import { displaySecretSegmentsOfState } from '../../../provisioning/secret-physical-id.js';
import { holdsCredential } from '../../../provisioning/nested-output-credentials.js';
import { recordLogOnlyValue, wholeStringLeavesOf } from '../../secret-redaction.js';
import type { ResolverContext } from '../support.js';
import { readProducerStateOnce } from './producer-state.js';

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
 * go-to-k/cdkd#7409: a value read out of ANOTHER stack's state (a producer's
 * export through `Fn::ImportValue` / `Fn::GetStackOutput`, or a nested child's
 * output through the parent row's `Outputs.<Key>`) that holds one of that
 * stack's credentials (`displaySecretSegmentsOfState`: a credential attribute
 * such as an `AWS::IAM::AccessKey`'s `SecretAccessKey`, a bearer id segment, a
 * nested row's `secretNamedAttributes` leaf) is recorded as a LOG-ONLY needle
 * into {@link ResolverContext.producerCredentialSink}, so the reader's diff
 * prints it masked, as the producer's own diff does. The reader's own records
 * name no such credential, so without it both sides of a consumer's row
 * printed in clear text.
 *
 * Only where the caller opted in with the sink (the diff pass: `cdkd diff`,
 * `cdkd refactor`): one GET of the producer's state per producer, memoized per
 * pass bag (`readProducerStateOnce`'s scope); no deploy path sets the sink.
 * Never across an account boundary (the producer's state is not this
 * account's to read). A record that is absent records nothing, silently; a
 * read that FAILS records nothing (the value prints as before) and calls
 * `onFailure` once per sink and record, so the caller can say so.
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
  const sink = context.producerCredentialSink;
  if (sink === undefined) return;
  const leaves = [...wholeStringLeavesOf(value)].filter((leaf) => leaf !== '');
  if (leaves.length === 0) return;
  const state = await readProducerStateOnce(
    context.recordedImports ?? context.recordedSecretValues ?? context,
    context.stateBackend,
    producer.stackName,
    producer.region,
    () => {
      // Once per sink (one diff node) and record, however many reads it served.
      let seen = reportedFailures.get(sink);
      if (seen === undefined) {
        seen = new Set();
        reportedFailures.set(sink, seen);
      }
      const key = JSON.stringify([producer.stackName, producer.region]);
      if (seen.has(key)) return;
      seen.add(key);
      onFailure();
    },
    producer.state
  );
  if (state === undefined) return;
  for (const needle of producerNeedlesOf(state)) {
    if (leaves.some((leaf) => holdsCredential(leaf, needle))) recordLogOnlyValue(sink, needle);
  }
}
