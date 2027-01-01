import { writerStackLabel, type WriterRecord } from '../../../deployment/cross-stack-writers.js';
import { isOwnArnAttribute } from '../../../deployment/intrinsic-resolver/getatt-refusals.js';
import { COMPOSITE_ID_SEPARATOR } from '../../../provisioning/composite-id.js';
import { isCustomResourceType } from '../../../provisioning/custom-resource-secure-references.js';
import { READ_ONLY_PATHS_SNAPSHOT } from '../../../provisioning/read-only-snapshot.generated.js';
import { injectiveKey } from '../../../state/record-keys.js';
import { hasOwnKey, ownValue } from '../../../utils/own-keys.js';
import { cdkdRemedy, proseQuoted } from '../../../utils/pasteable-command.js';
import type { ResourceState } from '../../../types/state.js';
import type { DriftedOutcome, StackDriftReport } from './outcome.js';
import { reportHeading, reportResource } from './report.js';

export interface DeletedResourceIds {
  heading: string;
  resource: string;
  stackName: string;
  region: string;
  logicalId: string;
  ids: readonly string[];
  /** Bare words/numbers among `ids`: match only a whole leaf, never inside a string. */
  wholeOnly: ReadonlySet<string>;
  arns: readonly string[];
}

function stringLeaves(value: unknown, into: Set<string>): Set<string> {
  if (typeof value === 'string') {
    if (value !== '') into.add(value);
  } else if (Array.isArray(value)) for (const v of value) stringLeaves(v, into);
  else if (typeof value === 'object' && value !== null)
    for (const v of Object.values(value)) stringLeaves(v, into);
  return into;
}

const isBareToken = (value: string): boolean => /^[A-Za-z]+$/.test(value) || /^[0-9]+$/.test(value);

// Snapshots keep these IDs even after the source is gone. ClusterSnapshot spells it DbClusterResourceId.
function isDatabaseId(type: string, key: string): boolean {
  return (
    (type === 'AWS::RDS::DBInstance' && key === 'dbiresourceid') ||
    (type === 'AWS::RDS::DBCluster' && key === 'dbclusterresourceid')
  );
}

// A version can repeat its parent's GuardrailId or the shorter PolicyId of an AutomatedReasoningPolicy.
function isOwnId(typeName: string, key: string): boolean {
  return (
    key === 'id' || key === 'uuid' || (key.endsWith('id') && typeName.endsWith(key.slice(0, -2)))
  );
}

function indexOwner(record: WriterRecord, live: Set<string>): void {
  const type = record.resourceType;
  // Handlers choose both Data and PhysicalResourceId. Either can forward a lookup result.
  if (isCustomResourceType(type)) return;
  const typeName = type.split('::').pop()!.toLowerCase();
  const inputs = stringLeaves(record.properties, new Set());
  // Cloud Control also reads back output-only fields. Only writable observations can echo inputs.
  const readOnly = READ_ONLY_PATHS_SNAPSHOT.get(type);
  for (const [name, value] of Object.entries(record.observedProperties ?? {})) {
    if (readOnly?.some((path) => path.length === 1 && path[0] === name)) continue;
    stringLeaves(value, inputs);
  }
  const id = record.physicalId;
  if (typeof id === 'string' && id && (!id.startsWith('arn:') || !inputs.has(id))) {
    // A child such as a queue policy can use its parent's id as its own.
    live.add(injectiveKey(type, id));
    // A URL's FunctionArn and an instance's VpcId identify a different resource.
    const suffix = id.startsWith('arn:') ? 'arn' : 'id';
    live.add(injectiveKey('identity', typeName + suffix, id));
  }
  for (const [name, value] of Object.entries(record.attributes ?? {})) {
    if (typeof value !== 'string' || !value) continue;
    // Prompt.Id appears as PromptVersion.PromptId. Guardrail already uses GuardrailId.
    const key = name.toLowerCase();
    if (isDatabaseId(type, key) && !inputs.has(value)) {
      live.add(injectiveKey('identity', key, value));
    }
    if (isOwnId(typeName, key) && !inputs.has(value)) {
      live.add(injectiveKey('identity', (type + name).toLowerCase(), value));
    }
    if ((key === 'id' || key === typeName + 'id') && !inputs.has(value)) {
      live.add(injectiveKey('identity', typeName + 'id', value));
      // MediaLive's Template.GroupId names the same service's TemplateGroup.Id.
      live.add(injectiveKey('identity', type.toLowerCase() + 'id', value));
    }
    if (value.startsWith('arn:') && isOwnArnAttribute(type, name)) {
      if (!inputs.has(value)) live.add(injectiveKey(value));
    } else if (
      type !== 'AWS::CloudFormation::Stack' &&
      (!inputs.has(value) ||
        record.properties?.[name] === value ||
        record.observedProperties?.[name] === value)
    ) {
      // A subnet and instance share AvailabilityZone. Two trails can share SnsTopicArn
      // without either owning the topic itself.
      live.add(injectiveKey('attribute', name, value));
    }
  }
}

// Revisions belong to one parent, even when every new state machine reports INITIAL.
function isResourceRevision(name: string): boolean {
  if (!/(Version|Revision)(Number|Id|Token)?$/.test(name)) return false;
  // Software releases and the default flag are shared metadata.
  return !/(Engine|EngineFull|Software|SoftwareSet|Server|Platform|Db|Cluster|Mlflow|LatestAvailable|IsDefault)Version$/.test(
    name
  );
}

function deletedIds(record: WriterRecord, live: ReadonlySet<string>): string[] {
  const type = record.resourceType;
  const typeName = type.split('::').pop()!.toLowerCase();
  const ids = new Set<string>();
  // An instance can still record a released EIP's PublicIp, part of PublicIp|AllocationId.
  const parts =
    typeof record.physicalId === 'string' ? record.physicalId.split(COMPOSITE_ID_SEPARATOR) : [];
  for (const [name, value] of Object.entries(record.attributes ?? {})) {
    if (
      typeof value === 'string' &&
      !isResourceRevision(name) &&
      (live.has(injectiveKey('identity', name.toLowerCase(), value)) ||
        live.has(injectiveKey('identity', (type + name).toLowerCase(), value)) ||
        (!parts.includes(value) &&
          !isOwnId(typeName, name.toLowerCase()) &&
          !isDatabaseId(type, name.toLowerCase()) &&
          !(value.startsWith('arn:') && isOwnArnAttribute(type, name)) &&
          live.has(injectiveKey('attribute', name, value))))
    )
      continue;
    stringLeaves(value, ids);
  }
  stringLeaves(record.physicalId, ids);
  for (const input of stringLeaves(record.properties, new Set())) ids.delete(input);
  return [...ids].filter((id) => !live.has(injectiveKey(id)) && !live.has(injectiveKey(type, id)));
}

type RunReport = Pick<
  StackDriftReport,
  'stackName' | 'region' | 'outcomes' | 'state' | 'crossStackWriters'
>;

export function deletedResourceIds(reports: readonly RunReport[]): DeletedResourceIds[] {
  const deleted = reports.flatMap((report) =>
    report.outcomes.filter((o) => o.kind === 'deleted').map((outcome) => ({ report, outcome }))
  );
  if (deleted.length === 0) return [];
  const live = new Set<string>();
  for (const report of reports) {
    const gone = new Set(
      report.outcomes.filter((o) => o.kind === 'deleted').map((o) => o.logicalId)
    );
    for (const [logicalId, record] of Object.entries(report.state.resources ?? {})) {
      if (!gone.has(logicalId)) indexOwner(record, live);
    }
    if (!report.crossStackWriters) continue;
    // Other stacks load this same deleted row as a possible writer before drift is known.
    const deletedWriters = new Set(
      deleted.map(({ report: source, outcome }) =>
        injectiveKey(writerStackLabel(source, report.region), outcome.logicalId)
      )
    );
    for (const [key, record] of Object.entries(report.crossStackWriters.siblings)) {
      if (!deletedWriters.has(key)) indexOwner(record, live);
    }
  }
  const result: DeletedResourceIds[] = [];
  for (const { report, outcome: o } of deleted) {
    const resources = report.state.resources ?? {};
    const record = hasOwnKey(resources, o.logicalId) ? resources[o.logicalId] : undefined;
    if (record === undefined) continue;
    const ids = deletedIds(record, live);
    if (ids.length === 0) continue;
    result.push({
      heading: reportHeading(report as StackDriftReport),
      resource: reportResource(o),
      stackName: report.stackName,
      region: report.region,
      logicalId: o.logicalId,
      ids,
      wholeOnly: new Set(ids.filter((v) => v !== record.physicalId && isBareToken(v))),
      arns: ids.filter((v) => v.startsWith('arn:') && v.length > 'arn:'.length),
    });
  }
  return result;
}

const ID_CHAR = /[A-Za-z0-9_.-]/;
const ID_CHAR_BEFORE = /[A-Za-z0-9_-]/;

/**
 * A `.` ends a token only before the needle (`dualstack.<DNS name>`); after it, it continues one
 * (`q.fifo`).
 */
function containsToken(text: string, needle: string): boolean {
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
    const before = at === 0 ? '' : text[at - 1]!;
    const after = text[at + needle.length] ?? '';
    if (!ID_CHAR_BEFORE.test(before) && !ID_CHAR.test(after)) return true;
  }
  return false;
}

export function namesAnyValue(
  value: unknown,
  needles: readonly string[],
  wholeOnly: ReadonlySet<string> = new Set()
): boolean {
  if (needles.length === 0) return false;
  if (typeof value === 'string') {
    return needles.some((n) => (wholeOnly.has(n) ? value === n : containsToken(value, n)));
  }
  if (Array.isArray(value)) return value.some((v) => namesAnyValue(v, needles, wholeOnly));
  if (typeof value === 'object' && value !== null) {
    return Object.values(value).some((v) => namesAnyValue(v, needles, wholeOnly));
  }
  return false;
}

const dependsOn = (record: ResourceState | undefined, logicalId: string): boolean =>
  Array.isArray(record?.dependencies) && record.dependencies.includes(logicalId);

function firstNestedRow(ancestor: string, descendant: string): string | undefined {
  if (!descendant.startsWith(`${ancestor}~`)) return undefined;
  return descendant.slice(ancestor.length + 1).split('~', 1)[0] || undefined;
}

export function deletedValuesReaderMayName(
  report: Pick<StackDriftReport, 'stackName' | 'region' | 'state'>,
  logicalId: string,
  deleted: DeletedResourceIds,
  reports: readonly Pick<StackDriftReport, 'stackName' | 'region' | 'state'>[]
): readonly string[] {
  const stateOf = (stackName: string, region: string) =>
    reports.find((r) => r.stackName === stackName && r.region === region)?.state;
  const carriedBy = (outputs: unknown[]): string[] =>
    deleted.ids.filter((id) => outputs.some((v) => namesAnyValue(v, [id], deleted.wholeOnly)));
  const values = new Set<string>(deleted.arns);
  if (report.region === deleted.region) {
    const edgeFrom = (stack: string, rec: ResourceState | undefined): boolean => {
      if (stack === deleted.stackName && dependsOn(rec, deleted.logicalId)) return true;
      const row = firstNestedRow(stack, deleted.stackName);
      if (row !== undefined && dependsOn(rec, row)) {
        const child = stateOf(`${stack}~${row}`, report.region);
        for (const v of carriedBy(Object.values(child?.outputs ?? {}))) values.add(v);
      }
      return false;
    };
    const resources = report.state.resources ?? {};
    if (
      edgeFrom(report.stackName, hasOwnKey(resources, logicalId) ? resources[logicalId] : undefined)
    ) {
      return deleted.ids;
    }
    const segments = report.stackName.split('~');
    for (let depth = segments.length - 1; depth >= 1; depth--) {
      const ancestor = segments.slice(0, depth).join('~');
      const row = segments[depth]!;
      const rows = stateOf(ancestor, report.region)?.resources ?? {};
      if (edgeFrom(ancestor, hasOwnKey(rows, row) ? rows[row] : undefined)) return deleted.ids;
    }
  }
  const producer = stateOf(deleted.stackName, deleted.region);
  const read = [
    ...(report.state.imports ?? []).map((i) => [i.sourceStack, i.sourceRegion, i.exportName]),
    ...(report.state.outputReads ?? []).map((i) => [i.sourceStack, i.sourceRegion, i.outputName]),
  ]
    .filter(([stack, region]) => stack === deleted.stackName && region === deleted.region)
    .map(([, , name]) =>
      producer && hasOwnKey(producer.outputs ?? {}, name!) ? producer.outputs[name!] : undefined
    );
  for (const v of carriedBy(read)) values.add(v);
  return [...values];
}

export function valuesAtPath(node: unknown, path: readonly string[]): unknown[] {
  if (path.length === 0) return node === undefined ? [] : [node];
  const [segment, ...rest] = path;
  if (segment === '*') {
    return Array.isArray(node) ? node.flatMap((item) => valuesAtPath(item, rest)) : [];
  }
  if (typeof node !== 'object' || node === null || Array.isArray(node)) return [];
  return hasOwnKey(node as Record<string, unknown>, segment!)
    ? valuesAtPath(ownValue(node as Record<string, unknown>, segment!), rest)
    : [];
}

export function deletedResourcesNamedByRevert(
  outcome: Pick<DriftedOutcome, 'logicalId' | 'changes' | 'awsProperties'>,
  report: Pick<StackDriftReport, 'stackName' | 'region' | 'state'>,
  deleted: readonly DeletedResourceIds[],
  templatePaths: ReadonlyArray<readonly string[]> = [],
  reports: readonly Pick<StackDriftReport, 'stackName' | 'region' | 'state'>[] = [report]
): DeletedResourceIds[] {
  if (deleted.length === 0) return [];
  const resources = report.state.resources;
  const record = hasOwnKey(resources, outcome.logicalId) ? resources[outcome.logicalId] : undefined;
  if (record === undefined) return [];
  const baseline = record.observedProperties ?? record.properties ?? {};
  const declared = record.properties ?? {};
  const sent: Array<[readonly string[], unknown[]]> = [];
  for (const key of new Set(outcome.changes.map((c) => c.path.split('.', 1)[0]!))) {
    sent.push([[key], valuesAtPath(baseline, [key])]);
  }
  for (const path of templatePaths) sent.push([path, valuesAtPath(declared, path)]);
  return deleted.filter((d) => {
    const needles = deletedValuesReaderMayName(report, outcome.logicalId, d, reports);
    return sent.some(([path, values]) => {
      const held = valuesAtPath(outcome.awsProperties, path);
      return needles.some(
        (n) => namesAnyValue(values, [n], d.wholeOnly) && !namesAnyValue(held, [n], d.wholeOnly)
      );
    });
  });
}

export function deletedReferenceRevertRefusal(named: readonly DeletedResourceIds[]): string {
  const list = named.map((d) => `${d.resource} in ${d.heading}`).join(', ');
  return (
    `its revert would send the id of ${list}, which this run found deleted outside cdkd: the ` +
    `revert would point it at a resource that is gone (AWS refuses most such updates), and ` +
    `re-running --revert refuses it again while it is gone. Follow ` +
    `the remedy the deleted resource's own line names first, then run ` +
    `${proseQuoted(cdkdRemedy('cdkd drift'))} again.`
  );
}

export function deletedReferenceRefusals(
  reports: readonly StackDriftReport[],
  templatePaths: (o: DriftedOutcome, report: StackDriftReport) => ReadonlyArray<readonly string[]>,
  skip: (o: DriftedOutcome) => boolean
): Map<DriftedOutcome, string> {
  const refusals = new Map<DriftedOutcome, string>();
  const deleted = deletedResourceIds(reports);
  if (deleted.length === 0) return refusals;
  for (const report of reports) {
    for (const o of report.outcomes) {
      if (o.kind !== 'drifted' || skip(o)) continue;
      const named = deletedResourcesNamedByRevert(
        o,
        report,
        deleted,
        templatePaths(o, report),
        reports
      );
      if (named.length > 0) refusals.set(o, deletedReferenceRevertRefusal(named));
    }
  }
  return refusals;
}

export function revertTemplatePaths(
  writeOnlyResend: readonly string[],
  ccRoute: boolean,
  graftedPaths: ReadonlyArray<readonly string[]>
): ReadonlyArray<readonly string[]> {
  return [...writeOnlyResend.map((key) => [key]), ...(ccRoute ? graftedPaths : [])];
}
