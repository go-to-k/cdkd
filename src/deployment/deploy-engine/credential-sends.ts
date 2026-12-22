import type { DeployEngine } from '../deploy-engine.js';
import { unsentCredentialKeysOf } from '../create-only-credential-reads.js';
import { supersededResourcesOf } from '../superseded-resources.js';
import { AUDITED_WHOLE_WRITES } from '../credential-whole-writes.js';
import { sentValuesOf } from '../../provisioning/sent-whole-values.js';
import { matchCredentialMac, type CredentialMacMatch } from '../rotated-credential-macs.js';
import type { ResourceUpdateResult } from '../../types/resource/results.js';
import type { SupersededResourceRecord } from '../../types/state.js';

/** A completed in-place write: paths written whole, and each held holder's sent-leaf verdict. */
export interface CompletedSend {
  physicalId: string;
  resourceType: string;
  paths: ReadonlyArray<readonly string[]>;
  sentLeaves: Map<object, Promise<CredentialMacMatch>>;
}

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';

const covers = (written: readonly string[], position: readonly string[]): boolean =>
  written.length <= position.length && written.every((segment, i) => segment === position[i]);

const isPosition = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((segment) => typeof segment === 'string' && segment !== '');

/** What a completed write sent, and the template expressions it was resolved from. */
export interface SentValues {
  properties: Record<string, unknown>;
  templateProperties: unknown;
  route: 'sdk' | 'cc-api' | undefined;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** The sent value at `position`: ABSENT only where a present plain-object parent lacks it. */
const ABSENT = Symbol('absent');
const UNREADABLE = Symbol('unreadable');
function sentAt(properties: unknown, position: readonly string[]): unknown {
  let node = properties;
  for (const [i, segment] of position.entries()) {
    if (!isPlainObject(node)) return UNREADABLE;
    if (!Object.hasOwn(node, segment)) return i === position.length - 1 ? ABSENT : UNREADABLE;
    node = node[segment];
  }
  return node;
}

const SUB_REFERENCE = /\$\{([^!}][^}.]*)/g;

// Whether a template expression can only resolve to a value not taken from the credential: no
// dynamic reference, no cross-stack read, no reference to the producer or one of its holders.
function cannotCarry(node: unknown, excluded: ReadonlySet<string>): boolean {
  if (typeof node === 'string') return !node.includes('{{resolve:');
  if (node === null || typeof node !== 'object') return true;
  if (Array.isArray(node)) return node.every((item) => cannotCarry(item, excluded));
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === 'Fn::ImportValue' || key === 'Fn::GetStackOutput') return false;
    if (key === 'Ref' && (typeof value !== 'string' || excluded.has(value))) return false;
    if (key === 'Fn::GetAtt') {
      const target = Array.isArray(value)
        ? value[0]
        : typeof value === 'string'
          ? value.split('.')[0]
          : undefined;
      if (typeof target !== 'string' || excluded.has(target)) return false;
    }
    if (key === 'Fn::Sub') {
      const text = Array.isArray(value) ? value[0] : value;
      if (typeof text !== 'string') return false;
      for (const match of text.matchAll(SUB_REFERENCE)) {
        if (excluded.has(match[1]!.trim())) return false;
      }
    }
    if (!cannotCarry(value, excluded)) return false;
  }
  return true;
}

const holderIdsOf = (holders: readonly unknown[]): string[] =>
  holders.flatMap((holder) => {
    const id = (holder as { logicalId?: unknown } | null)?.logicalId;
    return typeof id === 'string' ? [id] : [];
  });

const SSM_PARAMETER_TYPE = /^\s*AWS::SSM::Parameter::Value</;

const sameIdentity = (
  h: Record<string, unknown>,
  logicalId: string,
  physicalId: string,
  resourceType: string
): boolean =>
  h['logicalId'] === logicalId &&
  h['physicalId'] === physicalId &&
  h['resourceType'] === resourceType;

function excludedFor(entry: SupersededResourceRecord, holders: readonly unknown[], writer: string) {
  const excluded = new Set([entry.logicalId, ...holderIdsOf(holders)]);
  excluded.delete(writer);
  return excluded;
}

const CARRYING_RESOURCE = /^(Custom::|AWS::CloudFormation::(CustomResource|Stack)$)/;

/** Template ids read at deploy time: SSM-typed parameters, custom resources, nested stacks. */
function deployTimeSourcesOf(template: unknown): string[] {
  const { Parameters: parameters, Resources: resources } = (template ?? {}) as Record<
    string,
    unknown
  >;
  const typed = (bag: unknown, test: (type: string) => boolean): string[] =>
    isPlainObject(bag)
      ? Object.entries(bag).flatMap(([name, definition]) => {
          const type = isPlainObject(definition) ? definition['Type'] : undefined;
          return typeof type === 'string' && test(type) ? [name] : [];
        })
      : [];
  return [
    ...typed(parameters, (type) => SSM_PARAMETER_TYPE.test(type)),
    ...typed(resources, (type) => CARRYING_RESOURCE.test(type)),
  ];
}

const ownHolders = (
  holders: readonly unknown[],
  logicalId: string,
  physicalId: string,
  resourceType: string
): Array<Record<string, unknown>> =>
  holders.filter(
    (holder): holder is Record<string, unknown> =>
      holder !== null &&
      typeof holder === 'object' &&
      sameIdentity(holder as Record<string, unknown>, logicalId, physicalId, resourceType)
  );

/**
 * The template members whose resolution an update of a held reader counts: its audited write's
 * sources, `'all'` for another type, `undefined` when it holds no copy.
 */
export function heldReaderMembers(
  run: DeployEngine['replacementRun'],
  logicalId: string,
  resourceType: string,
  physicalId: string
): readonly string[] | 'all' | undefined {
  const held = heldEntriesOf(run);
  if (held.length === 0) return undefined;
  const holds = held.some((entry) => {
    const holders = entry.heldForCredentialReaders!.holders;
    return (
      ownHolders(Array.isArray(holders) ? holders : [], logicalId, physicalId, resourceType)
        .length > 0
    );
  });
  if (!holds) return undefined;
  return Object.hasOwn(AUDITED_WHOLE_WRITES, resourceType)
    ? AUDITED_WHOLE_WRITES[resourceType]!.sources
    : 'all';
}

/**
 * Before a held reader's update is sent: marks its holders tainted when the written member could
 * carry the credential. Returns whether a holder was newly marked, which must be saved first.
 */
export function noteHeldReaderWrite(
  engine: Pick<DeployEngine, 'replacementRun'>,
  logicalId: string,
  resourceType: string,
  physicalId: string,
  template: unknown
): boolean {
  const run = engine.replacementRun;
  const held = heldEntriesOf(run);
  if (held.length === 0) return false;
  const reads = run.resolutionReadsOf.get(logicalId);
  const templateProperties = (
    template as { Resources?: Record<string, { Properties?: unknown }> } | undefined
  )?.Resources?.[logicalId]?.Properties;
  const members = heldReaderMembers(run, logicalId, resourceType, physicalId);
  const read =
    members === undefined || members === 'all' || !isPlainObject(templateProperties)
      ? [templateProperties]
      : members.map((key) => templateProperties[key]);
  const deployTime = deployTimeSourcesOf(template);
  let changed = false;
  for (const entry of held) {
    const hold = entry.heldForCredentialReaders!;
    const holders: unknown[] = Array.isArray(hold.holders) ? hold.holders : [];
    const own = ownHolders(holders, logicalId, physicalId, resourceType);
    if (own.length === 0) continue;
    const excluded = excludedFor(entry, holders, logicalId);
    for (const name of deployTime) excluded.add(name);
    const tainted =
      reads === undefined ||
      reads.dynamicReferences > 0 ||
      !read.every((node) => cannotCarry(node, excluded));
    if (!tainted) continue;
    for (const holder of own) {
      if (holder['tainted'] !== true) changed = true;
      holder['tainted'] = true;
      run.taintedThisDeploy.add(holder);
    }
  }
  return changed;
}

export function heldEntriesOf(
  run: DeployEngine['replacementRun']
): readonly SupersededResourceRecord[] {
  const rows = run.supersededHost?.supersededResources;
  const cached = run.heldEntriesCache;
  if (cached !== undefined && cached.rows === rows) return cached.held;
  const held = supersededResourcesOf(run.supersededHost).filter((e) => e.heldForCredentialReaders);
  run.heldEntriesCache = { rows, held };
  return held;
}

/**
 * Records a completed in-place write while the stack holds a credential-held copy. A held holder's
 * sent leaf is checked, then dropped: only its verdict is kept.
 */
export function recordCompletedSend(
  engine: Pick<DeployEngine, 'replacementRun' | 'noEchoRun' | 'logger'>,
  stackName: string,
  logicalId: string,
  resourceType: string,
  physicalId: string,
  result: Pick<ResourceUpdateResult, 'wroteWholeValuesAt' | 'leftUnsettled' | 'withheld'>,
  sent: SentValues
): void {
  const declared = result.wroteWholeValuesAt;
  if (declared === undefined || declared.length === 0 || resourceType === NESTED_STACK_TYPE) return;
  const run = engine.replacementRun;
  const held = heldEntriesOf(run);
  if (held.length === 0) return;
  const kept = engine.noEchoRun.noEchoMacKept.get(logicalId);
  const unsent = unsentCredentialKeysOf(engine, stackName, logicalId);
  const notTaken = new Set(
    [...(result.leftUnsettled ?? []), ...(result.withheld ?? []).map((entry) => entry.path)].map(
      (path) => path.split('.')[0]
    )
  );
  const paths = declared.filter((path) => {
    const key = path[0];
    return (
      typeof key === 'string' &&
      path.every((segment) => typeof segment === 'string') &&
      kept?.has(key) !== true &&
      unsent?.has(key) !== true &&
      !notTaken.has(key)
    );
  });
  if (paths.length === 0) return;
  const sentLeaves = new Map<object, Promise<CredentialMacMatch>>();
  const audited = Object.hasOwn(AUDITED_WHOLE_WRITES, resourceType)
    ? AUDITED_WHOLE_WRITES[resourceType]
    : undefined;
  const templateOf = (key: string): unknown =>
    (sent.templateProperties as Record<string, unknown>)[key];
  for (const entry of held) {
    const hold = entry.heldForCredentialReaders!;
    const holders: unknown[] = Array.isArray(hold.holders) ? hold.holders : [];
    let excluded: Set<string> | undefined;
    for (const holder of holders) {
      if (holder === null || typeof holder !== 'object') continue;
      const h = holder as Record<string, unknown>;
      if (
        !sameIdentity(h, logicalId, physicalId, resourceType) ||
        typeof h['attribute'] !== 'string' ||
        !isPosition(h['path'])
      ) {
        continue;
      }
      const position = h['path'];
      const sentLeaf = sentAt(sentValuesOf(result) ?? sent.properties, position);
      excluded ??= excludedFor(entry, holders, logicalId);
      const carry = excluded;
      const unproven =
        run.taintedThisDeploy.has(holder) ||
        audited === undefined ||
        sent.route !== 'sdk' ||
        position[0] !== audited.written ||
        !paths.some((written) => covers(written, position)) ||
        !isPlainObject(sent.templateProperties) ||
        !audited.sources.every((key) => cannotCarry(templateOf(key), carry));
      // A clean audited write replaced the whole value at the position.
      if (!unproven) delete h['tainted'];
      const verdict: Promise<CredentialMacMatch> = unproven
        ? Promise.resolve('unknown')
        : sentLeaf === ABSENT
          ? Promise.resolve('differs')
          : typeof sentLeaf !== 'string' || sentLeaf === ''
            ? Promise.resolve('unknown')
            : matchCredentialMac(
                {
                  logicalId: entry.logicalId,
                  physicalId: entry.state.physicalId,
                  newCredentialMacs: hold.macs,
                  newCredentialMacBinding: hold.binding,
                },
                h['attribute'],
                sentLeaf,
                { logger: engine.logger }
              ).catch(() => 'unknown' as const);
      sentLeaves.set(holder, verdict);
    }
  }
  run.completedSends ??= new Map();
  run.completedSends.set(logicalId, { physicalId, resourceType, paths, sentLeaves });
}

/** Whether this deploy's completed write of the holder sent a value proven not the key. */
export async function sentOver(
  engine: Pick<DeployEngine, 'replacementRun'>,
  holder: object,
  identity: { logicalId: string; physicalId: string; resourceType: string }
): Promise<boolean> {
  const send = engine.replacementRun.completedSends?.get(identity.logicalId);
  if (
    send === undefined ||
    send.physicalId !== identity.physicalId ||
    send.resourceType !== identity.resourceType
  ) {
    return false;
  }
  const verdict = send.sentLeaves.get(holder);
  return verdict !== undefined && (await verdict) === 'differs';
}
