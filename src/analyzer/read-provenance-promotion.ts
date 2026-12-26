import type { CloudFormationTemplate } from '../types/resource.js';
import type { ReferenceProvenance, ResourceState, StackState } from '../types/state.js';
import {
  recordedProvenanceOf,
  referenceProvenanceOf,
  referenceTokensIn,
} from '../deployment/reference-provenance-record.js';
import { asGivenNow } from '../deployment/intrinsic-resolver/recorded-reference-routes.js';
import { NESTED_STACK_RESOURCE_TYPE } from '../deployment/secret-redaction/nested-stack/parameter-tables.js';
import type { MaskedSource } from '../types/state/resource-state.js';
import { takenFnIfArms } from '../deployment/recreate-target-readers.js';
import { maskedSourcesOf } from '../deployment/secret-redaction/masked-sources.js';
import {
  readsMovedInput,
  readsMovedSource,
} from '../deployment/secret-redaction/moved-source-reads.js';
import { TemplateParser } from './template-parser.js';

export interface ReadProvenanceSources {
  inherited?: ReadonlyMap<string, ReferenceProvenance>;
  /**
   * May read the producer's state: call once per reader, only if it has `readVersions` and reads
   * across stacks.
   */
  crossStackOutputs?: (
    value: unknown
  ) => Promise<ReadonlyArray<Record<string, ReferenceProvenance>>>;
  /** What the masked outputs `value` reads are built from. The same conditions apply. */
  maskedOutputs?: (value: unknown) => Promise<readonly MaskedSource[]>;
  /** What each parameter that brings a secret is built from. */
  parameterSources?: ReadonlyMap<string, MaskedSource> | undefined;
  /** Properties whose value was found to differ from the one recorded in the clear. */
  respelledMoves?: ReadonlyMap<string, ReadonlySet<string>> | undefined;
  /** An earlier run may have passed other values, whose sends no record shows. */
  parametersInDoubt?: boolean | undefined;
}

export interface ReadProvenancePromotion {
  logicalId: string;
  keys: Array<{ key: string; upstreams: string[] }>;
  tokens: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function readsAcrossStacks(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(readsAcrossStacks);
  if (!isPlainObject(value)) return false;
  if (Object.hasOwn(value, 'Fn::ImportValue') || Object.hasOwn(value, 'Fn::GetStackOutput')) {
    return true;
  }
  return Object.values(value).some(readsAcrossStacks);
}

function recordedReadVersions(record: unknown): Map<string, readonly string[]> | undefined {
  if (!isPlainObject(record) || !Object.hasOwn(record, 'referenceProvenance')) return undefined;
  const field = referenceProvenanceOf(record);
  if (field === undefined) return undefined;
  let out: Map<string, readonly string[]> | undefined;
  for (const [token, entry] of Object.entries(field)) {
    if (entry.readVersions !== undefined && entry.readVersions.length > 0) {
      (out ??= new Map()).set(token, entry.readVersions);
    }
  }
  return out;
}

interface KeyReads {
  key: string;
  value: unknown;
  resources: string[];
  parameters: boolean;
  crossStack: boolean;
}

export async function readProvenancePromotions(args: {
  rows: Iterable<{ logicalId: string; changeType: string }>;
  currentState: StackState;
  desiredTemplate: CloudFormationTemplate;
  sources: ReadProvenanceSources | undefined;
  parser?: TemplateParser;
  conditions?: Readonly<Record<string, boolean>> | undefined;
}): Promise<ReadProvenancePromotion[]> {
  const { currentState, desiredTemplate, sources } = args;
  const parser = args.parser ?? new TemplateParser();
  const records = currentState.resources;
  const parameters = isPlainObject(desiredTemplate.Parameters)
    ? desiredTemplate.Parameters
    : undefined;
  const passed = sources?.parameterSources ?? new Map<string, MaskedSource>();
  const hidesInput =
    passed.size > 0 ||
    Object.values(records).some(
      (record) => record?.maskedSources !== undefined || record?.referenceProvenance !== undefined
    );
  const out: ReadProvenancePromotion[] = [];
  for (const { logicalId, changeType } of args.rows) {
    if (changeType !== 'NO_CHANGE' && changeType !== 'UPDATE') continue;
    const record: ResourceState | undefined = Object.hasOwn(records, logicalId)
      ? records[logicalId]
      : undefined;
    const readVersions = recordedReadVersions(record);
    const masked = record !== undefined && maskedSourcesOf(record).length > 0;
    const respelled = sources?.respelledMoves?.get(logicalId);
    if (readVersions === undefined && !masked && !hidesInput && !respelled) continue;
    const resource = Object.hasOwn(desiredTemplate.Resources, logicalId)
      ? desiredTemplate.Resources[logicalId]
      : undefined;
    const properties = isPlainObject(resource?.Properties) ? resource.Properties : {};

    const reads: KeyReads[] = [];
    for (const [key, value] of Object.entries(properties)) {
      const referenced = [...parser.extractReferences(value)].filter((id) => id !== logicalId);
      const resourceIds = referenced.filter((id) => Object.hasOwn(desiredTemplate.Resources, id));
      const readsParameter =
        parameters !== undefined && referenced.some((id) => Object.hasOwn(parameters, id));
      const crossStack = readsAcrossStacks(value);
      if (resourceIds.length === 0 && !readsParameter && !crossStack) continue;
      reads.push({ key, value, resources: resourceIds, parameters: readsParameter, crossStack });
    }
    if (reads.length === 0) continue;

    const keys: ReadProvenancePromotion['keys'] = [];
    for (const { key, value, resources: upstreams, parameters } of hidesInput && record
      ? reads
      : []) {
      if (upstreams.length === 0 && !parameters) continue;
      const taken = takenFnIfArms(value, args.conditions ?? {});
      const names = new Set(
        [...parser.extractReferences(taken)].filter((name) => passed.has(name))
      );
      const inDoubt = sources?.parametersInDoubt === true && names.size > 0;
      const inputs = { records, parameters: passed, names };
      if (inDoubt || readsMovedInput(record!, key, taken, inputs)) keys.push({ key, upstreams });
    }
    for (const { key, resources: upstreams } of respelled ? reads : []) {
      if (respelled!.has(key) && !keys.some((found) => found.key === key)) {
        keys.push({ key, upstreams });
      }
    }
    if (masked && sources?.maskedOutputs !== undefined) {
      for (const { key, value, crossStack } of reads) {
        if (!crossStack || keys.some((found) => found.key === key)) continue;
        if (readsMovedSource(record, key, await sources.maskedOutputs(value))) {
          keys.push({ key, upstreams: [] });
        }
      }
    }

    let crossStackBags: ReadonlyArray<Record<string, ReferenceProvenance>> = [];
    if (readVersions !== undefined && sources?.crossStackOutputs !== undefined) {
      const crossValues = reads.filter((r) => r.crossStack).map((r) => r.value);
      if (crossValues.length > 0) crossStackBags = await sources.crossStackOutputs(crossValues);
    }
    const upstreamIds = new Set(reads.flatMap((r) => r.resources));
    const readsAnyParameter = reads.some((r) => r.parameters);

    const moved: string[] = [];
    for (const [token, recorded] of readVersions ?? []) {
      const domain = new Set<string>();
      let member = false;
      const join = (versions: readonly string[] | undefined): void => {
        if (versions === undefined || versions.length === 0) return;
        member = true;
        for (const version of versions) domain.add(version);
      };
      for (const id of upstreamIds) {
        const upstream = Object.hasOwn(records, id) ? records[id] : undefined;
        const entry = recordedProvenanceOf(upstream, token);
        const now = upstream?.resourceType === NESTED_STACK_RESOURCE_TYPE;
        join((now ? asGivenNow(entry) : entry)?.versions);
      }
      if (readsAnyParameter && sources?.inherited !== undefined) {
        join(sources.inherited.get(token)?.versions);
      }
      for (const bag of crossStackBags) {
        if (Object.hasOwn(bag, token)) join(asGivenNow(bag[token])?.versions);
      }
      // No member holding the token's versions means NO verdict, not an empty set.
      if (!member) continue;
      if (recorded.some((version) => !domain.has(version))) moved.push(token);
    }

    const recordProperties = isPlainObject(record?.properties) ? record.properties : {};
    for (const r of reads) {
      if (keys.some(({ key }) => key === r.key)) continue;
      if (!Object.hasOwn(recordProperties, r.key)) continue;
      const held = referenceTokensIn(recordProperties[r.key]);
      if (!moved.some((token) => held.has(token))) continue;
      keys.push({ key: r.key, upstreams: r.resources });
    }
    if (keys.length === 0) continue;
    out.push({ logicalId, keys, tokens: moved });
  }
  return out;
}
