import { AsyncLocalStorage } from 'node:async_hooks';
import { markNotGone } from '../provisioning/not-gone.js';
import { isReadableResourceEntry } from '../state/malformed-resources-bag.js';
import { injectiveKey } from '../state/record-keys.js';
import type { S3StateBackend } from '../state/s3-state-backend.js';
import type { ResourceDeleteResult } from '../types/resource.js';
import type { ResourceState } from '../types/state.js';
import { describeAwsFailure } from '../utils/aws-failure-text.js';
import { asIsMessage, displayStackName, safeMsg } from '../utils/display-safe.js';
import { StateError } from '../utils/error-handler.js';
import { getLogger } from '../utils/logger.js';
import { cdkdRemedy, proseQuoted } from '../utils/pasteable-command.js';
import type { Records, StackTreeRecords } from './nested-cleanup-scope.js';
import { ADOPTED_ACROSS_STACKS_TYPES } from './shared-id-types.js';
import { isGlobalType } from './sibling-redacted-baselines.js';
import type { InFlightWrite, StackRecordsView } from './stack-records-scope.js';

const NESTED_STACK_TYPE = 'AWS::CloudFormation::Stack';
const READ_CONCURRENCY = 16;

export interface AppStackRef {
  readonly stackName: string;
  readonly region: string;
}

interface RunStack extends AppStackRef {
  readonly tree: StackTreeRecords;
  finished: boolean;
}

interface ReadTree extends AppStackRef {
  /** The saved records, by stack of the tree. */
  readonly stacks: ReadonlyMap<string, Records>;
}

interface RunningDelete {
  readonly self: AppStackRef;
  readonly values: ReadonlySet<string>;
  readonly done: Promise<void>;
}

/** The top-level stacks among the saved ones, of the app's names when the app is known. */
export function savedStackRefs(
  refs: ReadonlyArray<{ readonly stackName: string; readonly region?: string | undefined }>,
  appNames?: ReadonlySet<string>
): AppStackRef[] {
  return refs.flatMap(({ stackName, region }) =>
    region === undefined || stackName.includes('~') || appNames?.has(stackName) === false
      ? []
      : [{ stackName, region }]
  );
}

const keyOf = ({ stackName, region }: AppStackRef): string => injectiveKey(stackName, region);

/** Neither a stack name nor a logical id can hold `~`. */
export const rootStackOf = (stackName: string): string => stackName.split('~')[0]!;

const nestedRowsOf = (stack: string, records: Records): string[] =>
  records
    .filter(([, record]) => record.resourceType === NESTED_STACK_TYPE)
    .map(([logicalId]) => `${stack}~${logicalId}`);

/** Two requests for one object share at least the value that names its parent. */
function valuesOf(value: unknown): string[] {
  if (typeof value === 'object' && value !== null) return Object.values(value).flatMap(valuesOf);
  // IAM names ignore case, and one wait too many only costs time.
  return ['string', 'number', 'boolean'].includes(typeof value)
    ? [`${value as string}`.toLowerCase()]
    : [];
}

/** S3 returned the record, and cdkd cannot read it. Any other failure may be gone at the next read. */
function isUnreadableRecord(error: unknown): boolean {
  if (error instanceof StateError && error.cause === undefined) return true;
  let link: unknown = error;
  for (let depth = 0; depth < 10 && link instanceof Error; depth++) {
    if (link instanceof SyntaxError) return true;
    link = link.cause;
  }
  return false;
}

const notDeleted = (what: string, error: unknown): Error =>
  markNotGone(
    new StateError(
      safeMsg`Could not read ${asIsMessage(what)}, which may declare this resource too, so it was not deleted: ${asIsMessage(describeAwsFailure(error).summary)}. Run the command again.`,
      error instanceof Error ? error : undefined
    )
  );

/** AWS may have answered a create in one stack with the object another stack of the app made. */
export class AppStackRecords {
  private list: Promise<readonly AppStackRef[]> | undefined;
  private readonly run = new Map<string, RunStack>();
  private readonly read = new Map<string, Promise<ReadTree>>();
  private readonly released = new WeakSet<ResourceState>();
  private readonly deletes = new Map<string, Set<RunningDelete>>();

  private readonly refs: () => readonly AppStackRef[] | Promise<readonly AppStackRef[]>;
  private readonly backend: Pick<S3StateBackend, 'getState'>;

  constructor(
    refs: () => readonly AppStackRef[] | Promise<readonly AppStackRef[]>,
    backend: Pick<S3StateBackend, 'getState'>
  ) {
    this.refs = refs;
    this.backend = backend;
  }

  started(ref: AppStackRef, tree: StackTreeRecords): void {
    this.run.set(keyOf(ref), { ...ref, tree, finished: false });
  }

  finished(ref: AppStackRef): void {
    const ran = this.run.get(keyOf(ref));
    if (ran !== undefined) ran.finished = true;
  }

  /** Its saved records changed: read them again. */
  changed(ref: AppStackRef): void {
    this.read.delete(keyOf(ref));
  }

  /**
   * What the app's other stacks record. Ask the result again at each question: a
   * stack that runs beside this one records as it goes.
   */
  async othersOf(self: AppStackRef, resourceType: string): Promise<() => Records> {
    const others = await this.others(self, resourceType);
    const trees: ReadTree[] = [];
    for (let at = 0; at < others.length; at += READ_CONCURRENCY) {
      const batch = others.slice(at, at + READ_CONCURRENCY);
      trees.push(...(await Promise.all(batch.map((ref) => this.treeOf(ref)))));
    }
    const asked = new Set(others.map(keyOf));
    // A stack with no saved state may have started its first deploy since.
    const startedSince = (): ReadTree[] =>
      [...this.run.values()]
        .filter((ran) => keyOf(ran) !== keyOf(self) && !asked.has(keyOf(ran)))
        .map(({ stackName, region }) => ({ stackName, region, stacks: new Map() }));
    return () =>
      [...trees, ...startedSince()].flatMap((tree) =>
        this.recordsOf(tree).flatMap(([stack, records]) =>
          records
            .filter(([, record]) => !this.released.has(record))
            .filter(
              ([, { resourceType: type }]) => tree.region === self.region || isGlobalType(type)
            )
            .map(([logicalId, record]): readonly [string, ResourceState] => [
              `${stack}/${logicalId}`,
              record,
            ])
        )
      );
  }

  /** Writes other stacks of this run are making that may be given the object of `properties`. */
  writesBeside(
    self: AppStackRef,
    resourceType: string,
    properties: Record<string, unknown> | undefined
  ): InFlightWrite[] {
    const own = new Set(valuesOf(properties));
    return [...this.run.values()]
      .filter((ran) => !ran.finished && keyOf(ran) !== keyOf(self))
      .filter((ran) => ran.region === self.region || isGlobalType(resourceType))
      .flatMap((ran) => [...ran.tree.views.values()])
      .flatMap((view) => [...(view.inFlight?.() ?? [])])
      .filter((write) => {
        const wanted = write.properties();
        return (
          write.resourceType === resourceType &&
          (wanted === undefined || valuesOf(wanted).some((value) => own.has(value)))
        );
      });
  }

  /**
   * From its last look on, a delete's own record holds nothing: two stacks that drop one object at
   * the same time must not each leave it to the other.
   */
  async releasing(
    records: readonly ResourceState[],
    remove: () => Promise<ResourceDeleteResult | void>
  ): Promise<ResourceDeleteResult | void> {
    for (const record of records) this.released.add(record);
    let dropped = false;
    try {
      const result = await remove();
      dropped = result === undefined || result.outcome === 'deleted';
      return result;
    } finally {
      if (!dropped) for (const record of records) this.released.delete(record);
    }
  }

  /** `remove` starts in this call, so no write can slip in after the caller's last look. */
  async whileDeleting<T>(
    self: AppStackRef,
    resourceType: string,
    properties: Record<string, unknown> | undefined,
    remove: () => Promise<T>
  ): Promise<T> {
    let settle!: () => void;
    const entry: RunningDelete = {
      self,
      values: new Set(valuesOf(properties)),
      done: new Promise<void>((resolve) => (settle = resolve)),
    };
    const running = this.deletes.get(resourceType) ?? new Set();
    this.deletes.set(resourceType, running.add(entry));
    try {
      return await remove();
    } finally {
      running.delete(entry);
      settle();
    }
  }

  /** What a write waits for: a create sent during a delete can be given the object that goes. */
  runningDeletes(region: string, resourceType: string): Promise<unknown> | undefined {
    const running = [...(this.deletes.get(resourceType) ?? [])].filter(
      (entry) => entry.self.region === region || isGlobalType(resourceType)
    );
    return running.length === 0 ? undefined : Promise.all(running.map(({ done }) => done));
  }

  /** Another stack's delete may be putting back what this delete is about to remove. */
  deletesBeside(
    self: AppStackRef,
    resourceType: string,
    properties: Record<string, unknown> | undefined
  ): Array<Promise<void>> {
    const own = valuesOf(properties);
    return [...(this.deletes.get(resourceType) ?? [])]
      .filter((entry) => keyOf(entry.self) !== keyOf(self))
      .filter((entry) => entry.self.region === self.region || isGlobalType(resourceType))
      .filter((entry) => own.some((value) => entry.values.has(value)))
      .map(({ done }) => done);
  }

  /** Whether this run wrote the record `holder` (`stack/logicalId`) of another top-level stack. */
  writtenFresh(holder: string): boolean {
    const at = holder.indexOf('/');
    const stack = holder.slice(0, at);
    const trees = [...this.run.values()]
      .filter((ran) => ran.stackName === rootStackOf(stack))
      .map((ran) => ran.tree);
    return (
      trees.length > 0 &&
      trees.every(
        (tree) =>
          !tree.rewound.has(stack) &&
          tree.views.get(stack)?.writtenFreshThisRun?.(holder.slice(at + 1)) === true
      )
    );
  }

  private async others(self: AppStackRef, resourceType: string): Promise<AppStackRef[]> {
    const found = new Map<string, AppStackRef>();
    this.list ??= Promise.resolve()
      .then(() => this.refs())
      .catch((error: unknown) => {
        this.list = undefined;
        throw notDeleted(safeMsg`the list of the other stacks`, error);
      });
    for (const ref of [...(await this.list), ...this.run.values()]) {
      const root = { stackName: rootStackOf(ref.stackName), region: ref.region };
      if (root.region === self.region || isGlobalType(resourceType)) found.set(keyOf(root), root);
    }
    found.delete(keyOf(self));
    return [...found.values()];
  }

  private treeOf(ref: AppStackRef): Promise<ReadTree> {
    const key = keyOf(ref);
    let read = this.read.get(key);
    if (read === undefined) {
      read = this.readTree(ref);
      this.read.set(key, read);
      read.catch(() => this.read.delete(key));
    }
    return read;
  }

  private async readTree(ref: AppStackRef): Promise<ReadTree> {
    const stacks = new Map<string, Records>();
    const walk = async (stack: string): Promise<void> => {
      // A stack that ran holds its own records in memory.
      if (this.run.get(keyOf(ref))?.tree.views.has(stack) === true) return;
      const records = await this.savedRecords({ stackName: stack, region: ref.region });
      stacks.set(stack, records);
      await Promise.all(nestedRowsOf(stack, records).map(walk));
    };
    const ran = this.run.get(keyOf(ref));
    await Promise.all(
      [
        ref.stackName,
        ...[...(ran?.tree.views ?? [])].flatMap(([stack, view]) =>
          nestedRowsOf(stack, [...(view.recorded ?? view.live)()])
        ),
      ].map(walk)
    );
    return { ...ref, stacks };
  }

  private async savedRecords(ref: AppStackRef): Promise<Records> {
    try {
      const found = await this.backend.getState(ref.stackName, ref.region, { readOnly: true });
      return Object.entries(found?.state.resources ?? {}).filter(([, record]) =>
        isReadableResourceEntry(record)
      );
    } catch (error) {
      const stack = displayStackName(ref.stackName);
      if (!isUnreadableRecord(error)) throw notDeleted(safeMsg`the state of stack ${stack}`, error);
      const why = asIsMessage(describeAwsFailure(error).summary);
      // A record cdkd cannot read must not stop every other stack's deletes.
      getLogger().warn(
        safeMsg`The state of stack ${stack} is not readable (${why}), so a resource this run deletes is removed from AWS even if that stack declares it too. Check that stack with ${proseQuoted(cdkdRemedy('cdkd drift'))}.`
      );
      return [];
    }
  }

  private recordsOf(tree: ReadTree): Array<readonly [string, Records]> {
    const ran = this.run.get(keyOf(tree));
    const views: ReadonlyMap<string, StackRecordsView> = ran?.tree.views ?? new Map();
    const found = new Map<string, Records>();
    const visit = (stack: string): void => {
      if (found.has(stack)) return;
      const view = views.get(stack);
      const records =
        ran?.tree.rewound.get(stack)?.() ??
        (view === undefined
          ? tree.stacks.get(stack)
          : // Also what it is about to drop: that delete may never come.
            [...(view.recorded ?? view.live)()]);
      if (records === undefined) return;
      found.set(stack, records);
      nestedRowsOf(stack, records).forEach(visit);
    };
    visit(tree.stackName);
    // The row of a nested stack still being written is in no list yet.
    if (ran?.finished === false) [...views.keys()].forEach(visit);
    return [...found];
  }
}

const appStackStore = new AsyncLocalStorage<AppStackRecords>();

export function withAppStackRecords<T>(app: AppStackRecords, fn: () => T): T {
  return appStackStore.run(app, fn);
}

export function getAppStackRecords(): AppStackRecords | undefined {
  return appStackStore.getStore();
}

/**
 * Any Cloud Control create may overwrite an existing object and return its id. The data lake
 * settings' delete hands entries to the record it finds, which another stack's state cannot take.
 */
export const sharedAcrossStacks = (
  resourceType: string,
  provisionedBy: 'sdk' | 'cc-api' | undefined
): boolean =>
  ADOPTED_ACROSS_STACKS_TYPES.has(resourceType) ||
  (provisionedBy === 'cc-api' && resourceType !== 'AWS::LakeFormation::DataLakeSettings');
