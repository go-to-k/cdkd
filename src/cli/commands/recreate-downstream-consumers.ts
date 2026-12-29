import {
  mentionsMask,
  mentionsDynamicReference,
} from '../../deployment/secret-redaction/recorded-secrecy.js';

import { inRunConsumerKey } from '../../deployment/export-change-guard.js';
import type { InRunConsumers } from '../../deployment/in-run-consumers.js';
import { consumerHoldsNothing } from '../../state/empty-consumer-record.js';
import { topLevelStackName } from '../../state/stack-registry.js';
import type { S3StateBackend } from '../../state/s3-state-backend.js';
import { getLogger } from '../../utils/logger.js';
import { canonicalizeRegion } from '../../utils/aws-partition.js';
import { plainIdentOr } from '../../utils/display-safe.js';
import { plainOrDescribed } from '../../utils/pasteable-command.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';

export interface DownstreamConsumer {
  consumerStack: string;
  consumerRegion: string;
  exportName: string;
  intrinsic: 'ImportValue' | 'GetStackOutput';
  /**
   * Means cdkd cannot rule this consumer out (producer name is redacted or masked), not that it
   * matched.
   */
  producerUnresolvable?: true;
}

export function producerNameIsUnresolved(sourceStack: string): boolean {
  return mentionsDynamicReference(sourceStack) || mentionsMask(sourceStack);
}

export async function findDownstreamConsumers(input: {
  producerStack: string;
  producerRegion: string;
  stateBackend: S3StateBackend;
  baseRegion: string;
}): Promise<DownstreamConsumer[]> {
  const logger = getLogger().child('recreate-downstream');
  let refs: Awaited<ReturnType<S3StateBackend['listStacks']>>;
  try {
    refs = await input.stateBackend.listStacks();
  } catch (err) {
    logger.debug(
      `findDownstreamConsumers: listStacks failed; ` +
        `falling back to empty enumeration. ${describeAwsFailure(err).detail}`
    );
    return [];
  }
  const results = await Promise.all(
    refs.map(async (ref) => {
      const region = ref.region ?? input.baseRegion;
      if (ref.stackName === input.producerStack && region === input.producerRegion) {
        return null;
      }
      try {
        const got = await input.stateBackend.getState(ref.stackName, region, { readOnly: true });
        if (!got) return null;
        const out: DownstreamConsumer[] = [];
        const producerRegion = canonicalizeRegion(input.producerRegion);
        const imports = got.state.imports;
        if (imports && imports.length > 0) {
          for (const entry of imports) {
            if (
              entry.sourceStack === input.producerStack &&
              canonicalizeRegion(entry.sourceRegion) === producerRegion
            ) {
              out.push({
                consumerStack: ref.stackName,
                consumerRegion: region,
                exportName: entry.exportName,
                intrinsic: 'ImportValue',
              });
            }
          }
        }
        const outputReads = got.state.outputReads;
        if (outputReads && outputReads.length > 0) {
          for (const entry of outputReads) {
            if (
              canonicalizeRegion(entry.sourceRegion) === producerRegion &&
              producerNameIsUnresolved(entry.sourceStack)
            ) {
              out.push({
                consumerStack: ref.stackName,
                consumerRegion: region,
                exportName: entry.outputName,
                intrinsic: 'GetStackOutput',
                producerUnresolvable: true,
              });
              continue;
            }
            if (
              entry.sourceStack === input.producerStack &&
              canonicalizeRegion(entry.sourceRegion) === producerRegion
            ) {
              out.push({
                consumerStack: ref.stackName,
                consumerRegion: region,
                exportName: entry.outputName,
                intrinsic: 'GetStackOutput',
              });
            }
          }
        }
        if (
          out.length === 0 ||
          (await consumerHoldsNothing(input.stateBackend, ref.stackName, region, got))
        ) {
          return null;
        }
        return out;
      } catch (err) {
        logger.debug(
          `findDownstreamConsumers: skip ${ref.stackName} (${region}); ` +
            `${describeAwsFailure(err).detail}`
        );
        return null;
      }
    })
  );
  return results.filter((r): r is DownstreamConsumer[] => r !== null).flat();
}

/**
 * The consumers this run may leave on the old value. A nested one stays listed: its root's turn
 * does not prove the child is updated.
 */
export function consumersLeftBehind(
  consumers: readonly DownstreamConsumer[],
  producerStack: string,
  inRun: Pick<InRunConsumers, 'runsAfter'>
): DownstreamConsumer[] {
  return consumers.filter(
    (c) =>
      topLevelStackName(c.consumerStack) !== c.consumerStack ||
      !inRun.runsAfter(inRunConsumerKey(c.consumerStack, c.consumerRegion, producerStack))
  );
}

export function renderDownstreamConsumers(
  producerStack: string,
  consumers: ReadonlyArray<DownstreamConsumer>
): string | null {
  if (consumers.length === 0) return null;
  const lines: string[] = [
    `  Downstream consumers of ${producerStack}'s outputs (will need re-deploy after this run):`,
  ];
  for (const c of consumers) {
    // Row values come from writable state: describe non-plain ones, even redacted
    // `{{resolve:...}}` (bash brace-expands it), so pasted text cannot run.
    const consumer =
      `${plainOrDescribed(c.consumerStack, 'stack name')} ` +
      `(${plainOrDescribed(c.consumerRegion, 'region')}) reads ` +
      plainIdentOr(
        c.exportName,
        c.intrinsic === 'ImportValue'
          ? 'an export whose name is not a plain identifier'
          : 'an output whose name is not a plain identifier'
      );
    if (c.producerUnresolvable === true) {
      lines.push(
        `    - ${consumer} via Fn::${c.intrinsic} from a producer cdkd CANNOT NAME: that stack name ` +
          `carried a secret, so it is stored redacted and cannot be compared to a ` +
          `live stack name. It may or may not be this stack.`
      );
      continue;
    }
    lines.push(`    - ${consumer} via Fn::${c.intrinsic}`);
  }
  return lines.join('\n');
}
