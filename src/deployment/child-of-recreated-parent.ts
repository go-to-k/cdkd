import { TemplateParser } from '../analyzer/template-parser.js';
import { takenFnIfArms } from './recreate-target-readers.js';

/**
 * Add a type only after measuring on real AWS: delete the parent, re-create it at once under the
 * same name, then read the child. A documentation quote is not enough.
 */
interface ChildEntry {
  readonly measured: {
    readonly issue: `go-to-k/cdkd#${number}`;
    readonly verdict: 'deleted-by-aws' | 'removed-by-cdkd-delete' | 'survives-detached';
  };
  readonly properties: readonly string[];
  readonly parentTypes: readonly string[];
  /**
   * `reput`: names several parents, updated in place. `reattach`: survives the parent; an in-place
   * update re-attaches it.
   */
  readonly mode?: 'reput' | 'reattach';
  readonly byProperty?: Readonly<Record<string, readonly string[]>>;
  readonly clears?: Readonly<Record<string, string>>;
}

const LAMBDA_FUNCTION = 'AWS::Lambda::Function';
const IAM_ROLE = 'AWS::IAM::Role';
const IAM_USER = 'AWS::IAM::User';
const IAM_GROUP = 'AWS::IAM::Group';
const IAM_PRINCIPAL_TYPES = [IAM_ROLE, IAM_USER, IAM_GROUP];
const IAM_PRINCIPAL_LISTS = { Roles: [IAM_ROLE], Users: [IAM_USER], Groups: [IAM_GROUP] };

const AWS_DELETES = { issue: 'go-to-k/cdkd#8229', verdict: 'deleted-by-aws' } as const;
const CDKD_DELETES = { issue: 'go-to-k/cdkd#8229', verdict: 'removed-by-cdkd-delete' } as const;
const DETACHED = { issue: 'go-to-k/cdkd#8229', verdict: 'survives-detached' } as const;

const CHILD_STORED_IN_PARENT: Readonly<Record<string, ChildEntry>> = {
  'AWS::Lambda::Permission': {
    measured: AWS_DELETES,
    properties: ['FunctionName'],
    parentTypes: [LAMBDA_FUNCTION, 'AWS::Lambda::Alias', 'AWS::Lambda::Version'],
  },
  'AWS::Lambda::Version': {
    measured: AWS_DELETES,
    properties: ['FunctionName'],
    parentTypes: [LAMBDA_FUNCTION],
  },
  'AWS::Lambda::Alias': {
    measured: AWS_DELETES,
    properties: ['FunctionName'],
    parentTypes: [LAMBDA_FUNCTION],
  },
  'AWS::Lambda::LayerVersion': {
    measured: { issue: 'go-to-k/cdkd#8865', verdict: 'deleted-by-aws' },
    properties: ['LayerName'],
    parentTypes: ['AWS::Lambda::Layer'],
  },
  'AWS::CustomerProfiles::IntentDefinition': {
    measured: { issue: 'go-to-k/cdkd#9671', verdict: 'deleted-by-aws' },
    properties: ['DomainName'],
    parentTypes: ['AWS::CustomerProfiles::Domain'],
  },
  'AWS::SNS::Subscription': {
    measured: CDKD_DELETES,
    properties: ['TopicArn'],
    parentTypes: ['AWS::SNS::Topic'],
  },
  'AWS::SNS::TopicInlinePolicy': {
    measured: AWS_DELETES,
    properties: ['TopicArn'],
    parentTypes: ['AWS::SNS::Topic'],
  },
  'AWS::SQS::QueueInlinePolicy': {
    measured: AWS_DELETES,
    properties: ['Queue'],
    parentTypes: ['AWS::SQS::Queue'],
  },
  'AWS::Logs::LogStream': {
    measured: AWS_DELETES,
    properties: ['LogGroupName'],
    parentTypes: ['AWS::Logs::LogGroup'],
  },
  'AWS::SNS::TopicPolicy': {
    measured: AWS_DELETES,
    properties: ['Topics'],
    parentTypes: ['AWS::SNS::Topic'],
    mode: 'reput',
  },
  'AWS::SQS::QueuePolicy': {
    measured: AWS_DELETES,
    properties: ['Queues'],
    parentTypes: ['AWS::SQS::Queue'],
    mode: 'reput',
  },
  'AWS::S3::BucketPolicy': {
    measured: AWS_DELETES,
    properties: ['Bucket'],
    parentTypes: ['AWS::S3::Bucket'],
  },
  'AWS::Logs::MetricFilter': {
    measured: AWS_DELETES,
    properties: ['LogGroupName'],
    parentTypes: ['AWS::Logs::LogGroup'],
  },
  'AWS::Logs::SubscriptionFilter': {
    measured: AWS_DELETES,
    properties: ['LogGroupName'],
    parentTypes: ['AWS::Logs::LogGroup'],
  },
  'AWS::IAM::RolePolicy': {
    measured: CDKD_DELETES,
    properties: ['RoleName'],
    parentTypes: ['AWS::IAM::Role'],
  },
  'AWS::IAM::UserPolicy': {
    measured: CDKD_DELETES,
    properties: ['UserName'],
    parentTypes: [IAM_USER],
  },
  'AWS::IAM::GroupPolicy': {
    measured: CDKD_DELETES,
    properties: ['GroupName'],
    parentTypes: [IAM_GROUP],
  },
  'AWS::ApplicationAutoScaling::ScalingPolicy': {
    measured: AWS_DELETES,
    properties: ['ScalingTargetId'],
    parentTypes: ['AWS::ApplicationAutoScaling::ScalableTarget'],
  },
  'AWS::IAM::Policy': {
    measured: CDKD_DELETES,
    properties: ['Roles', 'Users', 'Groups'],
    parentTypes: IAM_PRINCIPAL_TYPES,
    byProperty: IAM_PRINCIPAL_LISTS,
    mode: 'reput',
  },
  'AWS::IAM::ManagedPolicy': {
    measured: DETACHED,
    properties: ['Roles', 'Users', 'Groups'],
    parentTypes: IAM_PRINCIPAL_TYPES,
    byProperty: IAM_PRINCIPAL_LISTS,
    mode: 'reattach',
  },
  'AWS::IAM::InstanceProfile': {
    measured: DETACHED,
    properties: ['Roles'],
    parentTypes: [IAM_ROLE],
    mode: 'reattach',
  },
  'AWS::IAM::User': {
    measured: DETACHED,
    properties: ['Groups'],
    parentTypes: [IAM_GROUP],
    mode: 'reattach',
  },
  'AWS::IAM::UserToGroupAddition': {
    measured: DETACHED,
    properties: ['GroupName', 'Users'],
    parentTypes: [IAM_GROUP, IAM_USER],
    byProperty: { GroupName: [IAM_GROUP], Users: [IAM_USER] },
    mode: 'reattach',
    clears: { GroupName: 'Users' },
  },
};

export function childEntryProvenance(): ReadonlyArray<{
  childType: string;
  issue: string;
  verdict: ChildEntry['measured']['verdict'];
  mode: 'recreate' | 'reput' | 'reattach';
  parentTypes: readonly string[];
}> {
  return Object.entries(CHILD_STORED_IN_PARENT)
    .map(([childType, entry]) => ({
      childType,
      issue: entry.measured.issue,
      verdict: entry.measured.verdict,
      mode: entry.mode ?? ('recreate' as const),
      parentTypes: entry.parentTypes,
    }))
    .sort((a, b) => a.childType.localeCompare(b.childType));
}

function typesFor(entry: ChildEntry, property: string): readonly string[] {
  return entry.byProperty !== undefined && Object.hasOwn(entry.byProperty, property)
    ? entry.byProperty[property]!
    : entry.parentTypes;
}

export function survivesParent(resourceType: string): boolean {
  return (
    Object.hasOwn(CHILD_STORED_IN_PARENT, resourceType) &&
    CHILD_STORED_IN_PARENT[resourceType]!.mode === 'reattach'
  );
}

export function mayBeStoredIn(childType: string, parentType: string): boolean {
  if (!Object.hasOwn(CHILD_STORED_IN_PARENT, childType)) return false;
  const entry = CHILD_STORED_IN_PARENT[childType]!;
  return entry.properties.some((property) => typesFor(entry, property).includes(parentType));
}

/** The properties by which a record of `childType` names a parent whose delete takes it. */
export function parentNamingProperties(
  childType: string
): ReadonlyArray<{ property: string; parentTypes: readonly string[] }> {
  if (!Object.hasOwn(CHILD_STORED_IN_PARENT, childType)) return [];
  const entry = CHILD_STORED_IN_PARENT[childType]!;
  if (entry.measured.verdict === 'survives-detached') return [];
  return entry.properties.map((property) => ({ property, parentTypes: typesFor(entry, property) }));
}

/** Every type whose delete takes a child record with it. */
export function cascadeParentTypes(): ReadonlySet<string> {
  return new Set(
    Object.keys(CHILD_STORED_IN_PARENT).flatMap((type) =>
      parentNamingProperties(type).flatMap((p) => p.parentTypes)
    )
  );
}

/** Whether a child's value names this parent: its id, or a Lambda address of it. */
export function namesParentResource(
  value: unknown,
  parent: { resourceType: string; physicalId: string }
): boolean {
  return namesPhysicalId(value, parent.physicalId) || namesLambdaParent(value, parent);
}

export function childStoredInParentTypes(): readonly string[] {
  return Object.keys(CHILD_STORED_IN_PARENT).sort();
}

// Built lazily: a test's hoisted logger mock is not yet initialised at import time.
let parser: TemplateParser | undefined;

export function childLostWithRecreatedParent(input: {
  resourceType: string;
  templateProperties: Record<string, unknown> | undefined;
  recreatedUnderSameId: ReadonlySet<string>;
  recordedTypeOf: (logicalId: string) => string | undefined;
  conditions?: Readonly<Record<string, boolean>> | undefined;
}): { parent: string; property: string; mode: 'recreate' | 'reput' | 'reattach' } | undefined {
  if (input.recreatedUnderSameId.size === 0) return undefined;
  if (!Object.hasOwn(CHILD_STORED_IN_PARENT, input.resourceType)) return undefined;
  const entry = CHILD_STORED_IN_PARENT[input.resourceType]!;
  const properties = input.templateProperties ?? {};
  for (const property of entry.properties) {
    if (!Object.hasOwn(properties, property)) continue;
    const value =
      input.conditions === undefined
        ? properties[property]
        : takenFnIfArms(properties[property], input.conditions);
    parser ??= new TemplateParser();
    for (const referencedId of parser.extractReferences(value)) {
      if (!input.recreatedUnderSameId.has(referencedId)) continue;
      const parentType = input.recordedTypeOf(referencedId);
      if (parentType !== undefined && typesFor(entry, property).includes(parentType)) {
        return { parent: referencedId, property, mode: entry.mode ?? 'recreate' };
      }
    }
  }
  return undefined;
}

export function namesRecreatedParent(
  childType: string,
  property: string,
  parentType: string | undefined
): boolean {
  if (parentType === undefined || !Object.hasOwn(CHILD_STORED_IN_PARENT, childType)) return false;
  const entry = CHILD_STORED_IN_PARENT[childType]!;
  return (
    entry.mode === undefined &&
    entry.properties.includes(property) &&
    typesFor(entry, property).includes(parentType)
  );
}

export type LostChildAction =
  | { logicalId: string; parent: string; action: 'forget' }
  | { logicalId: string; parent: string; action: 'trim'; trimmed: Record<string, unknown[]> };

export function lostChildActions(input: {
  templateResources: Readonly<
    Record<string, { Type: string; Properties?: Record<string, unknown> }>
  >;
  records: Readonly<
    Record<
      string,
      { resourceType: string; physicalId: string; properties?: Record<string, unknown> }
    >
  >;
  recreatedUnderSameId: ReadonlySet<string>;
  written: ReadonlySet<string>;
  conditions?: Readonly<Record<string, boolean>> | undefined;
}): LostChildAction[] {
  if (input.recreatedUnderSameId.size === 0) return [];
  const recordOf = (id: string) =>
    Object.hasOwn(input.records, id) ? input.records[id] : undefined;
  const recreated = new Set(input.recreatedUnderSameId);
  const decided = new Map<string, LostChildAction>();
  for (;;) {
    const before = decided.size;
    for (const action of scanLostChildren(input, recreated, recordOf, decided)) {
      decided.set(action.logicalId, action);
      const type = recordOf(action.logicalId)?.resourceType;
      if (action.action === 'forget' && type !== undefined && PARENT_TYPES.has(type)) {
        recreated.add(action.logicalId);
      }
    }
    if (decided.size === before) break;
  }
  return [...decided.values()];
}

const PARENT_TYPES: ReadonlySet<string> = new Set(
  Object.values(CHILD_STORED_IN_PARENT).flatMap((entry) => entry.parentTypes)
);

function scanLostChildren(
  input: Parameters<typeof lostChildActions>[0],
  recreated: ReadonlySet<string>,
  recordOf: (
    id: string
  ) =>
    | { resourceType: string; physicalId: string; properties?: Record<string, unknown> }
    | undefined,
  decided: ReadonlyMap<string, LostChildAction>
): LostChildAction[] {
  const recreatedIdsOf = (parentTypes: readonly string[]): string[] =>
    [...recreated]
      .map((id) => recordOf(id))
      .filter((r) => r !== undefined && parentTypes.includes(r.resourceType))
      .map((r) => r!.physicalId)
      .filter((id) => id !== '');
  const actions: LostChildAction[] = [];
  for (const [logicalId, resource] of Object.entries(input.templateResources)) {
    if (decided.has(logicalId) || input.written.has(logicalId) || recreated.has(logicalId)) {
      continue;
    }
    const record = recordOf(logicalId);
    if (record === undefined || record.resourceType !== resource.Type) continue;
    const lost = childLostWithRecreatedParent({
      resourceType: resource.Type,
      templateProperties: resource.Properties,
      recreatedUnderSameId: recreated,
      recordedTypeOf: (id) => recordOf(id)?.resourceType,
      conditions: input.conditions,
    });
    if (lost === undefined) continue;
    const parent = recordOf(lost.parent);
    if (parent === undefined) continue;
    const recorded = record.properties ?? {};
    if (lost.mode !== 'recreate') {
      const trimmed = trimmedHolders(
        CHILD_STORED_IN_PARENT[resource.Type]!,
        recorded,
        recreatedIdsOf
      );
      if (trimmed === undefined) continue;
      actions.push(
        lost.mode === 'reattach' ||
          heldElsewhere(CHILD_STORED_IN_PARENT[resource.Type]!, { ...recorded, ...trimmed })
          ? { logicalId, parent: lost.parent, action: 'trim', trimmed }
          : { logicalId, parent: lost.parent, action: 'forget' }
      );
      continue;
    }
    if (!Object.hasOwn(recorded, lost.property)) continue;
    const value = recorded[lost.property];
    if (namesPhysicalId(value, parent.physicalId)) {
      actions.push({ logicalId, parent: lost.parent, action: 'forget' });
    }
  }
  return actions;
}

function trimmedHolders(
  entry: ChildEntry,
  recorded: Record<string, unknown>,
  recreatedIdsOf: (parentTypes: readonly string[]) => string[]
): Record<string, unknown[]> | undefined {
  const trimmed: Record<string, unknown[]> = {};
  for (const [property, cleared] of Object.entries(entry.clears ?? {})) {
    const value = recorded[property];
    const members = recorded[cleared];
    if (
      typeof value === 'string' &&
      recreatedIdsOf(typesFor(entry, property)).includes(value) &&
      Array.isArray(members) &&
      members.length > 0
    ) {
      trimmed[cleared] = [];
    }
  }
  for (const property of entry.properties) {
    if (Object.hasOwn(trimmed, property) || !Object.hasOwn(recorded, property)) continue;
    const value = recorded[property];
    if (!Array.isArray(value)) continue;
    const ids = recreatedIdsOf(typesFor(entry, property));
    const kept = value.filter((item) => !ids.some((id) => namesPhysicalId(item, id)));
    if (kept.length !== value.length) trimmed[property] = kept;
  }
  return Object.keys(trimmed).length > 0 ? trimmed : undefined;
}

function heldElsewhere(entry: ChildEntry, recorded: Record<string, unknown>): boolean {
  return entry.properties.some((key) => {
    const value = recorded[key];
    return Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null;
  });
}

/** Match only these exact forms: a looser suffix match would forget a live, unrelated child. */
function namesPhysicalId(value: unknown, physicalId: string): boolean {
  if (physicalId === '') return false;
  if (typeof value === 'string') {
    if (value === physicalId) return true;
    const parent = physicalId.split(':');
    // A layer's id is its ARN; its versions may record the bare layer name.
    if (
      parent.length === 7 &&
      parent[0] === 'arn' &&
      parent[2] === 'lambda' &&
      parent[5] === 'layer'
    ) {
      return value === parent[6];
    }
    const parts = value.split(':');
    if (parts[0] === 'arn' && (parts.length === 7 || parts.length === 8)) {
      return parts[2] === 'lambda' && parts[5] === 'function' && parts[6] === physicalId;
    }
    if (/^\d{12}$/.test(parts[0]!) && (parts.length === 3 || parts.length === 4)) {
      return parts[1] === 'function' && parts[2] === physicalId;
    }
    return false;
  }
  if (Array.isArray(value)) return value.some((item) => namesPhysicalId(item, physicalId));
  return false;
}

export function noChangeChildrenOfRecreatedParents(input: {
  changes: ReadonlyMap<string, { changeType: string }>;
  skip: ReadonlySet<string>;
  templateResources: Readonly<
    Record<string, { Type: string; Properties?: Record<string, unknown> }>
  >;
  recreatedUnderSameId: ReadonlySet<string>;
  recordedTypeOf: (logicalId: string) => string | undefined;
  conditions?: Readonly<Record<string, boolean>> | undefined;
}): string[] {
  if (input.recreatedUnderSameId.size === 0) return [];
  const found: string[] = [];
  for (const [logicalId, change] of input.changes) {
    if (change.changeType !== 'NO_CHANGE' || input.skip.has(logicalId)) continue;
    if (!Object.hasOwn(input.templateResources, logicalId)) continue;
    const resource = input.templateResources[logicalId]!;
    if (input.recordedTypeOf(logicalId) !== resource.Type) continue;
    const lost = childLostWithRecreatedParent({
      resourceType: resource.Type,
      templateProperties: resource.Properties,
      recreatedUnderSameId: input.recreatedUnderSameId,
      recordedTypeOf: input.recordedTypeOf,
      conditions: input.conditions,
    });
    if (lost !== undefined) found.push(logicalId);
  }
  return found;
}

/** In memory only: never rewrite the record. */
export function withRecreatedAttachmentsDropped(input: {
  resourceType: string;
  templateProperties: Record<string, unknown> | undefined;
  previous: Record<string, unknown>;
  recreatedUnderSameId: ReadonlySet<string>;
  recordOf: (logicalId: string) => { resourceType: string; physicalId: string } | undefined;
  conditions?: Readonly<Record<string, boolean>> | undefined;
}): { previous: Record<string, unknown>; parents: string[] } | undefined {
  if (input.recreatedUnderSameId.size === 0) return undefined;
  if (!Object.hasOwn(CHILD_STORED_IN_PARENT, input.resourceType)) return undefined;
  const entry = CHILD_STORED_IN_PARENT[input.resourceType]!;
  if (entry.mode !== 'reattach') return undefined;
  const properties = input.templateProperties ?? {};
  const out: Record<string, unknown> = { ...input.previous };
  const parents: string[] = [];
  for (const property of entry.properties) {
    if (!Object.hasOwn(properties, property)) continue;
    const value =
      input.conditions === undefined
        ? properties[property]
        : takenFnIfArms(properties[property], input.conditions);
    parser ??= new TemplateParser();
    const recreated = [...parser.extractReferences(value)]
      .filter((id) => input.recreatedUnderSameId.has(id))
      .map((id) => ({ id, record: input.recordOf(id) }))
      .filter(
        (p): p is { id: string; record: { resourceType: string; physicalId: string } } =>
          p.record !== undefined && typesFor(entry, property).includes(p.record.resourceType)
      );
    if (recreated.length === 0) continue;
    const cleared =
      entry.clears !== undefined && Object.hasOwn(entry.clears, property)
        ? entry.clears[property]!
        : undefined;
    if (cleared !== undefined) {
      // The record must name the recreated parent too: a child re-pointed from another parent
      // still has members there.
      const names = new Set(recreated.map((p) => p.record.physicalId));
      const recordedParent = out[property];
      if (typeof recordedParent !== 'string' || !names.has(recordedParent)) continue;
      const members = out[cleared];
      if (!Array.isArray(members) || members.length === 0) continue;
      out[cleared] = [];
    } else {
      const recorded = out[property];
      if (!Array.isArray(recorded)) continue;
      const names = new Set(recreated.map((p) => p.record.physicalId));
      const kept = recorded.filter((name) => !(typeof name === 'string' && names.has(name)));
      if (kept.length === recorded.length) continue;
      out[property] = kept;
    }
    for (const { id } of recreated) if (!parents.includes(id)) parents.push(id);
  }
  return parents.length > 0 ? { previous: out, parents } : undefined;
}

/** Reads `fn[:q]`, `<account>:function:fn[:q]` and the function's ARN. */
function lambdaFunctionParts(value: string): { name: string; qualifier?: string } | undefined {
  const parts = value.split(':');
  let rest = parts;
  // One or two parts are always a name, even for a function called `arn`.
  if (parts.length > 2 && parts[0] === 'arn') {
    if (parts[2] !== 'lambda' || parts[5] !== 'function') return undefined;
    rest = parts.slice(6);
  } else if (parts.length > 2) {
    if (parts[1] !== 'function') return undefined;
    rest = parts.slice(2);
  }
  const [name, qualifier] = rest;
  if (name === undefined || name === '' || rest.length > 2) return undefined;
  return { name, ...(qualifier !== undefined && { qualifier }) };
}

/** Whether a literal names the Lambda function, version or alias `parent`, or one of its own. */
function namesLambdaParent(
  value: unknown,
  parent: { resourceType: string; physicalId: string }
): boolean {
  if (!parent.resourceType.startsWith('AWS::Lambda::') || typeof value !== 'string') return false;
  const named = lambdaFunctionParts(value);
  const own = lambdaFunctionParts(parent.physicalId);
  if (named === undefined || own === undefined || named.name !== own.name) return false;
  return parent.resourceType === LAMBDA_FUNCTION || named.qualifier === own.qualifier;
}

/** Every resource AWS deletes with `parentId` when it is re-created under the same id. */
export function childrenLostWith(
  parentId: string,
  input: {
    templateResources: Readonly<
      Record<
        string,
        { Type: string; Properties?: Record<string, unknown>; UpdateReplacePolicy?: string }
      >
    >;
    records: Readonly<
      Record<
        string,
        { resourceType: string; physicalId: string; properties?: Record<string, unknown> }
      >
    >;
    conditions?: Readonly<Record<string, boolean>> | undefined;
  }
): ReadonlySet<string> {
  const recordOf = (id: string) =>
    Object.hasOwn(input.records, id) ? input.records[id] : undefined;
  // A child may name its parent by a literal, which only the recorded id reveals.
  const recordedIn = (resourceType: string, properties: Record<string, unknown>): boolean => {
    if (!Object.hasOwn(CHILD_STORED_IN_PARENT, resourceType)) return false;
    const entry = CHILD_STORED_IN_PARENT[resourceType]!;
    if (entry.mode !== undefined) return false;
    return entry.properties.some((property) =>
      [...gone].some((id) => {
        const parent = recordOf(id);
        return (
          parent !== undefined &&
          input.templateResources[id]?.UpdateReplacePolicy !== 'Retain' &&
          typesFor(entry, property).includes(parent.resourceType) &&
          (namesPhysicalId(properties[property], parent.physicalId) ||
            namesLambdaParent(properties[property], parent))
        );
      })
    );
  };
  const gone = new Set([parentId]);
  for (let before = 0; before !== gone.size;) {
    before = gone.size;
    for (const [id, resource] of Object.entries(input.templateResources)) {
      const record = recordOf(id);
      if (gone.has(id) || record?.resourceType !== resource.Type) continue;
      const lost = childLostWithRecreatedParent({
        resourceType: resource.Type,
        templateProperties: resource.Properties,
        recreatedUnderSameId: gone,
        recordedTypeOf: (parent) => recordOf(parent)?.resourceType,
        conditions: input.conditions,
      });
      if (lost?.mode === 'recreate' || recordedIn(resource.Type, record.properties ?? {})) {
        gone.add(id);
      }
    }
  }
  gone.delete(parentId);
  return gone;
}
