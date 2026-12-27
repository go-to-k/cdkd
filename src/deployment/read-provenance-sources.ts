import type { CloudFormationTemplate, TemplateResource } from '../types/resource.js';
import type { ReferenceProvenance, ResourceState } from '../types/state.js';
import { TemplateParser } from '../analyzer/template-parser.js';
import type { CrossStackRead, ResolverContext } from './intrinsic-resolver/context.js';
import { readProducerStateOnce } from './intrinsic-resolver/cross-stack.js';
import {
  outputReferenceProvenanceOf,
  recordedProvenanceOf,
  referenceProvenanceOf,
  referenceTokensIn,
} from './reference-provenance-record.js';
import type { MaskedSource } from '../types/state/resource-state.js';
import type { ReadProvenanceSources } from '../analyzer/read-provenance-promotion.js';
import { isHiddenUnsourced, rebuildableOutput } from './secret-redaction/masked-sources/records.js';
import { crossStackNodes, holdsSecretPart, referenceParts } from './moved-source-reads.js';
import { crossStackSourceKey } from './secret-redaction.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

type StateReader = Pick<NonNullable<ResolverContext['stateBackend']>, 'getState'> | undefined;

export function crossStackSources(
  reads: ReadonlyMap<string, CrossStackRead>,
  scope: object,
  stateBackend: StateReader
): Pick<ReadProvenanceSources, 'crossStackOutputs' | 'maskedOutputs'> & {
  /** Whether a producer hides an output that an earlier cdkd showed, and cannot say its source. */
  hidesUnsourced: (value: unknown) => Promise<boolean>;
  /** Whether every output `value` reads is known to hold public text only. */
  readsPublicOutputs: (value: unknown) => boolean;
} {
  return {
    readsPublicOutputs: (value) =>
      [...crossStackNodes(value)].every((node) => {
        const read = reads.get(crossStackSourceKey(node) ?? '');
        return read !== undefined && !read.masked && !read.carriesToken;
      }),
    crossStackOutputs: crossStackOutputProvenanceSource(reads, scope, stateBackend),
    maskedOutputs: async (value) => {
      const out: MaskedSource[] = [];
      for (const node of crossStackNodes(value)) {
        const read = reads.get(crossStackSourceKey(node) ?? '');
        if (read?.masked !== true && read?.carriesToken !== true) continue;
        const { stackName, region, state: inHand } = read;
        const state = await readProducerStateOnce(
          scope,
          stateBackend,
          stackName,
          region,
          () => undefined,
          inHand
        );
        if (read.masked) {
          for (const { source } of rebuildableOutput(state, read.outputKey) ?? []) out.push(source);
          continue;
        }
        const text: unknown = state?.outputs?.[read.outputKey];
        const parts =
          typeof text === 'string'
            ? referenceParts(text, outputReferenceProvenanceOf(state, read.outputKey))
            : undefined;
        if (parts !== undefined && holdsSecretPart(parts)) out.push([...parts]);
      }
      return out;
    },
    hidesUnsourced: async (value) => {
      for (const node of crossStackNodes(value)) {
        const read = reads.get(crossStackSourceKey(node) ?? '');
        if (read?.masked !== true) continue;
        const { stackName, region, state: inHand } = read;
        const state = await readProducerStateOnce(
          scope,
          stateBackend,
          stackName,
          region,
          () => undefined,
          inHand
        );
        if (isHiddenUnsourced(state, read.outputKey)) return true;
      }
      return false;
    },
  };
}

export function crossStackOutputProvenanceSource(
  reads: ReadonlyMap<string, CrossStackRead>,
  scope: object,
  stateBackend: StateReader
): (value: unknown) => Promise<ReadonlyArray<Record<string, ReferenceProvenance>>> {
  return async (value) => {
    const out: Array<Record<string, ReferenceProvenance>> = [];
    for (const node of crossStackNodes(value)) {
      const key = crossStackSourceKey(node);
      if (key === undefined) continue;
      const read = reads.get(key);
      if (read === undefined || !read.carriesToken) continue;
      const state = await readProducerStateOnce(
        scope,
        stateBackend,
        read.stackName,
        read.region,
        () => undefined,
        read.state
      );
      const bag = outputReferenceProvenanceOf(state, read.outputKey);
      if (bag !== undefined) out.push(bag);
    }
    return out;
  };
}

export function inheritedProvenanceForChildDiff(args: {
  row: TemplateResource;
  rowRecord: ResourceState | undefined;
  rowProvisioned: boolean;
  parentRecords: Readonly<Record<string, ResourceState>>;
  parentTemplate: CloudFormationTemplate;
}): ReadonlyMap<string, ReferenceProvenance> | undefined {
  const { row, rowRecord, parentRecords, parentTemplate } = args;
  if (!args.rowProvisioned || rowRecord === undefined) return undefined;
  const recordedParameters = isPlainObject(rowRecord.properties)
    ? rowRecord.properties['Parameters']
    : undefined;
  const tokens = referenceTokensIn(recordedParameters);
  if (tokens.size === 0) return undefined;
  const own = referenceProvenanceOf(rowRecord);
  const parser = new TemplateParser();
  const upstreams = [
    ...parser.extractReferences(
      isPlainObject(row.Properties) ? row.Properties['Parameters'] : undefined
    ),
  ].filter((id) => Object.hasOwn(parentTemplate.Resources, id) && Object.hasOwn(parentRecords, id));
  const out = new Map<string, ReferenceProvenance>();
  for (const token of tokens) {
    const versions = new Set<string>();
    let region: string | undefined;
    for (const id of upstreams) {
      const entry = recordedProvenanceOf(parentRecords[id], token);
      for (const version of entry?.versions ?? []) versions.add(version);
      region ??= entry?.region;
    }
    if (versions.size > 0) {
      out.set(token, { ...(region !== undefined && { region }), versions: [...versions].sort() });
      continue;
    }
    const recorded = own !== undefined && Object.hasOwn(own, token) ? own[token] : undefined;
    if (recorded !== undefined) out.set(token, recorded);
  }
  return out.size === 0 ? undefined : out;
}
