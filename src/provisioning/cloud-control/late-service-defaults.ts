import { hasOwnKey, defineOwnKey } from '../../utils/own-keys.js';

type Bag = Record<string, unknown>;

export interface LateServiceDefault {
  readonly path: readonly string[];
  /** What a read right after the create answers, before AWS applies `settled`. */
  readonly interim: unknown;
  readonly settled: unknown;
}

/**
 * Members AWS changes on its own shortly after a create, with no status to wait on, so a baseline
 * captured by the create holds `interim` for a key the template never declared.
 */
export const LATE_SERVICE_DEFAULTS: ReadonlyMap<string, readonly LateServiceDefault[]> = new Map([
  [
    'AWS::APS::Workspace',
    [
      {
        path: ['WorkspaceConfiguration', 'OutOfOrderTimeWindowInSeconds'],
        interim: 0,
        settled: 60,
      },
      { path: ['WorkspaceConfiguration', 'RuleQueryOffsetInSeconds'], interim: 0, settled: 60 },
    ],
  ],
]);

/**
 * Members AWS computes from resources beside this one, so creating a sibling moves them with no
 * change to the resource. Undeclared, they hold no setting to compare or to revert.
 */
export const SIBLING_DERIVED_MEMBERS: ReadonlyMap<string, readonly (readonly string[])[]> = new Map(
  [
    // Whether the checkpoint is the newest version: any later `AWS::Glue::SchemaVersion` clears it.
    // `CheckpointVersion.VersionNumber` is the checkpoint itself and stays compared.
    ['AWS::Glue::Schema', [['CheckpointVersion', 'IsLatest']]],
  ]
);

const isBag = (value: unknown): value is Bag =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function valueAt(bag: unknown, path: readonly string[]): unknown {
  let node = bag;
  for (const segment of path) {
    if (!isBag(node) || !hasOwnKey(node, segment)) return undefined;
    node = node[segment];
  }
  return node;
}

function withValueAt(bag: Bag, path: readonly string[], value: unknown): Bag {
  const [segment, ...rest] = path;
  if (segment === undefined) return bag;
  const out: Bag = { ...bag };
  const child = hasOwnKey(bag, segment) ? bag[segment] : undefined;
  defineOwnKey(
    out,
    segment,
    rest.length === 0 ? value : withValueAt(isBag(child) ? child : {}, rest, value)
  );
  return out;
}

/**
 * The baseline with `settled` at each undeclared late-default path it holds at `interim` while AWS
 * no longer does: AWS's own default is then the value to compare against and to revert to.
 * Returns `baseline` by identity when nothing applies.
 */
export function withLateServiceDefaultsSettled(
  resourceType: string,
  baseline: Bag,
  aws: Bag,
  properties: Bag
): Bag {
  let out = baseline;
  for (const entry of LATE_SERVICE_DEFAULTS.get(resourceType) ?? []) {
    if (valueAt(properties, entry.path) !== undefined) continue;
    if (valueAt(out, entry.path) !== entry.interim) continue;
    const live = valueAt(aws, entry.path);
    if (live === undefined || live === entry.interim) continue;
    out = withValueAt(out, entry.path, entry.settled);
  }
  return out;
}

/**
 * The baseline with AWS's current answer at each undeclared sibling-derived member it holds.
 * Returns `baseline` by identity when nothing applies.
 */
export function withSiblingDerivedMembersLive(
  resourceType: string,
  baseline: Bag,
  aws: Bag,
  properties: Bag
): Bag {
  let out = baseline;
  for (const path of SIBLING_DERIVED_MEMBERS.get(resourceType) ?? []) {
    if (valueAt(properties, path) !== undefined) continue;
    const live = valueAt(aws, path);
    const held = valueAt(out, path);
    if (held === undefined || live === undefined || held === live) continue;
    out = withValueAt(out, path, live);
  }
  return out;
}
