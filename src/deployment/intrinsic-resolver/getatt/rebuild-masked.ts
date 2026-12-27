import type { IntrinsicFunctionResolver } from '../../intrinsic-function-resolver.js';
import type { ResourceState } from '../../../types/state.js';
import type { MaskedLeafSource } from '../../../types/state/resource-state.js';
import { describeAwsFailure } from '../../../utils/aws-failure-text.js';
import { asIsMessage, safeMsg } from '../../../utils/display-safe.js';
import type { RecordedSecretValues } from '../../secret-redaction.js';
import { noteSecretSource, type MaskedReference } from '../../secret-redaction/masked-sources.js';
import { rebuildableLeaves, rebuildText } from '../../secret-redaction/masked-sources/records.js';
import { noteGivenNow } from '../../secret-redaction/reference-provenance.js';
import { withDetachedConsumption } from '../../secret-redaction/consumed-references.js';
import {
  isDeliberateResolutionRefusal,
  withoutProducerRegions,
  type ResolverContext,
} from '../context.js';
import { resolveDynamicReferences } from '../dynamic-refs.js';
import { displayLeaf, logOperand } from '../masking-display.js';
import { reresolveRecordedReferences } from './reresolve.js';
import { carryStoredForm, leavesRepeatedReference } from './secret-echo.js';

/**
 * The value of an attribute the record masks, from the secret version its producer was sent.
 * `undefined` where the record cannot rebuild it, which leaves the read to the caller's refusals.
 */
export async function rebuildMaskedAttribute(
  resolver: IntrinsicFunctionResolver,
  logicalId: string,
  resource: ResourceState,
  attributeName: string,
  recorded: unknown,
  context: ResolverContext,
  sourceKey: string | undefined
): Promise<{ value: unknown } | undefined> {
  return rebuildMasked(
    resolver,
    rebuildableLeaves(resource, attributeName),
    recorded,
    context,
    sourceKey,
    {
      holder: (shown) =>
        safeMsg`${logOperand(resolver, logicalId, shown, { render: 'plain' })} was sent, which its attribute ${logOperand(resolver, attributeName, shown, { render: 'plain' })} holds`,
      producer: resource,
      settle: (value, own) =>
        reresolveRecordedReferences(
          resolver,
          value,
          logicalId,
          own,
          `${logicalId}.${displayLeaf(resolver, attributeName, context)}`,
          undefined
        ),
    }
  );
}

/** The same for an output or an export of another stack. */
export function rebuildMaskedOutput(
  resolver: IntrinsicFunctionResolver,
  origin: string,
  leaves: readonly MaskedLeafSource[] | undefined,
  recorded: unknown,
  context: ResolverContext,
  sourceKey: string | undefined,
  readKey: string | undefined
): Promise<{ value: unknown } | undefined> {
  return rebuildMasked(resolver, leaves, recorded, context, sourceKey, {
    readKey,
    holder: (shown) =>
      safeMsg`that ${logOperand(resolver, origin, shown, { render: 'plain' })} was made from`,
  });
}

async function rebuildMasked(
  resolver: IntrinsicFunctionResolver,
  leaves: readonly MaskedLeafSource[] | undefined,
  recorded: unknown,
  context: ResolverContext,
  sourceKey: string | undefined,
  about: {
    holder: (shown: ResolverContext) => string;
    settle?: (value: unknown, own: ResolverContext) => Promise<unknown>;
    producer?: ResourceState;
    readKey?: string | undefined;
  }
): Promise<{ value: unknown } | undefined> {
  const bag = context.recordedSecretValues;
  if (bag === undefined || context.provenanceCapture || context.skipDynamicReferences) {
    return undefined;
  }
  if (leaves === undefined) return undefined;
  const own: RecordedSecretValues = new Map();
  const { provenanceSink: _reader, abandonedResolutions: _collected, ...rest } = context;
  const resolve = (reference: MaskedReference): Promise<string> => {
    noteGivenNow(bag, reference.ref, false);
    return readVersion(resolver, reference, context, own);
  };
  let value = structuredClone(recorded);
  try {
    for (const { path, source } of leaves) {
      const text = await rebuildText(source, resolve);
      noteSecretSource(text, source);
      value = withLeaf(value, path.slice(2), text);
    }
    value = (await about.settle?.(value, { ...rest, recordedSecretValues: own })) ?? value;
  } catch (error) {
    if (isDeliberateResolutionRefusal(error)) throw error;
    const shown = { ...rest, recordedSecretValues: own };
    resolver.logger.warn(
      safeMsg`Could not read the secret version ${asIsMessage(about.holder(shown))}: ${logOperand(resolver, describeAwsFailure(error).detail, shown, { render: 'plain' })}`
    );
    return undefined;
  }
  if (leavesRepeatedReference(value, context)) return undefined;
  carryStoredForm(resolver, value, recorded, undefined, own, bag, context, sourceKey, {
    composed: true,
    producer: about.producer,
    ...(about.readKey !== undefined && { readKey: about.readKey }),
  });
  return { value };
}

async function readVersion(
  resolver: IntrinsicFunctionResolver,
  { ref, version, region }: MaskedReference,
  context: ResolverContext,
  own: RecordedSecretValues
): Promise<string> {
  const { provenanceSink: _reader, abandonedResolutions: _collected, ...rest } = context;
  const text = await withDetachedConsumption(() =>
    resolveDynamicReferences(
      region === undefined ? resolver : resolver.resolverForProducerRegion(region, context),
      ref,
      {
        ...withoutProducerRegions(rest)!,
        recordedSecretValues: own,
        referencePins: new Map([[ref, version]]),
      }
    )
  );
  if (text === ref) throw new Error('the reference was not resolved');
  return text;
}

/** Reads versions a record names, only to compare what they held. One not read stays unknown. */
export async function readVersionsToCompare(
  resolver: IntrinsicFunctionResolver,
  references: readonly MaskedReference[],
  context: ResolverContext
): Promise<void> {
  for (const reference of references) {
    try {
      await readVersion(resolver, reference, context, new Map());
    } catch (error) {
      resolver.logger.debug(
        safeMsg`Could not read an earlier secret version to compare: ${logOperand(resolver, describeAwsFailure(error).detail, context, { render: 'plain' })}`
      );
    }
  }
}

function withLeaf(value: unknown, path: readonly (string | number)[], text: string): unknown {
  const [segment, ...below] = path;
  if (segment === undefined) return text;
  const node = value as Record<string | number, unknown>;
  // allow-template-keyed-bag-read: the path was found by a walk of this value
  node[segment] = withLeaf(node[segment], below, text);
  return node;
}
