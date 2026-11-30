import type { StackState } from '../../../types/state.js';
import { displaySecretSegmentsOfState } from '../../../provisioning/secret-physical-id.js';
import { recordLogOnlyValue, wholeStringLeavesOf } from '../../secret-redaction.js';
import type { ResolverContext } from '../support.js';
import { readProducerStateOnce } from './producer-state.js';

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
 * Only where the caller opted in with the sink (`cdkd diff`): the read is one
 * GET of the producer's state per producer per pass, memoized, and no deploy
 * path sets the sink. Never across an account boundary (the producer's state
 * is not this account's to read). A failed read records nothing: the value
 * prints as it did before.
 */
export async function recordProducerCredentialNeedles(
  context: ResolverContext,
  value: unknown,
  producer: { stackName: string; region: string; state?: StackState | undefined }
): Promise<void> {
  const sink = context.producerCredentialSink;
  if (sink === undefined) return;
  const leaves = [...wholeStringLeavesOf(value)].filter((leaf) => leaf !== '' && leaf !== '***');
  if (leaves.length === 0) return;
  const state = await readProducerStateOnce(
    context.recordedImports ?? context.recordedSecretValues ?? context,
    context.stateBackend,
    producer.stackName,
    producer.region,
    () => undefined,
    producer.state
  );
  if (state === undefined) return;
  for (const needle of producerNeedlesOf(state)) {
    if (leaves.some((leaf) => leaf.includes(needle))) recordLogOnlyValue(sink, needle);
  }
}
