/**
 * go-to-k/cdkd#7313: after every outcome the rollback replay can meet, the
 * stack's record agrees with what AWS holds, or the replay leaves the journal
 * a later `cdkd rollback` resumes from.
 *
 * The outcomes are the rows of `scripts/rollback-outcomes.ts` (rendered to
 * `docs/_generated/rollback-outcomes.md`). Each row runs here against a fake
 * AWS: every resource it holds, and every create / update / delete the replay
 * sends, goes through one in-memory map, which is also what `readCurrentState`
 * reads back. After the replay:
 *
 * 1. The record of every logical id names a resource AWS holds, with the
 *    properties AWS reports (the provider's read-back), or the record is
 *    absent.
 * 2. Every resource AWS still holds is named by a record, by an orphan record
 *    the replay returned, or by the row's own declaration that the user asked
 *    for it to leave management (`--orphan`).
 * 3. When (1) or (2) fails, the replay left the stack unresolved: the
 *    automatic rollback keeps its journal, and `cdkd rollback` keeps the
 *    segment (or the failed op) -- or, for a row that declines with a
 *    warning, records the skip event and counts the warning.
 * 4. The journal decisions both callers reach from the result are the ones
 *    the row declares, so the table cannot drift from the replay.
 * 5. No saved record holds a secret's plaintext: resources, orphans and
 *    superseded copies (go-to-k/cdkd#7688).
 *
 * The same outcome is also checked after a provider throw and after an
 * interrupt (the `thrown` / `interrupted` rows).
 *
 * go-to-k/cdkd#7688: every row also runs under each VALUE FORM of the changed
 * property, in both generations ({@link FORMS}): a plain value, a whole
 * `{{resolve:secretsmanager:...}}` reference, one embedded in a string, and a
 * secret shorter than the value scan's needle floor, whole and embedded; with
 * and without the provider echoing what it wrote. The fake AWS holds the
 * resolved values. The record compared is the one each
 * caller SAVES (the automatic rollback's through the deploy engine's
 * `redactStateForPersist`), resolved the way `cdkd drift` resolves it
 * (`resolveStateSecretExpressions`), so a record re-spelled as a reference
 * AWS does not hold disagrees (#7441). Records carry a readback
 * (`observedProperties`, drift's baseline), compared the same way. No saved
 * record may hold a secret's plaintext.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi } from 'vite-plus/test';
import {
  classifyFailedOp,
  classifyRollbackOp,
  replayRollback,
  replayFailedOperations,
  type CompletedOperation,
  type FailedOperation,
  type RollbackExecutorContext,
} from '../../../src/deployment/rollback-executor.js';
import {
  performRollback,
  type RollbackDeps,
} from '../../../src/deployment/deploy-engine/rollback.js';
import { deletedOutsideReadDeps } from '../../../src/deployment/deploy-engine/rollback/deleted-outside-read.js';
import { partitionDeletedOutsideCdkd } from '../../../src/deployment/deleted-outside-cdkd.js';
import type { ForeignHolding } from '../../../src/deployment/rollback-executor/journaled-orphans/foreign-holder-scan.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { markSameGenerationBag, recordSecretResolution } from '../../../src/deployment/secret-redaction.js';
import { MIN_NEEDLE_LENGTH } from '../../../src/deployment/secret-redaction/rules.js';
import { markWrittenFromDeployedTemplate } from '../../../src/deployment/masked-property-fingerprints.js';
import {
  DriftSecretResolvers,
  resolveStateSecretExpressions,
} from '../../../src/cli/commands/drift/secret-resolution.js';
import { failedOpsToReplay } from '../../../src/cli/commands/rollback/render.js';
import type { DeploymentEvent } from '../../../src/types/deployment-events.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import { RESOURCE_NOT_FOUND } from '../../../src/types/resource.js';
import {
  ROLLBACK_OUTCOMES,
  type OutcomeKey,
  type Caller,
  type OutcomeRow,
  type JournalDecision,
} from '../../../scripts/rollback-outcomes.js';

vi.mock('../../../src/deployment/retry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/retry.js')>();
  return { ...actual, withRetry: vi.fn((fn: () => Promise<unknown>) => fn()) };
});

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ tag: 'process-global' }),
  setAwsClients: vi.fn(),
  AwsClients: vi.fn(),
}));

/**
 * The one secret store: every persisted-leaf resolution (the replay's and
 * `cdkd drift`'s) reads it, recording each pair it resolves as the real
 * resolver does.
 */
vi.mock('../../../src/deployment/intrinsic-resolver/dynamic-refs.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/deployment/intrinsic-resolver/dynamic-refs.js')>();
  const { recordSecretResolution } = await import('../../../src/deployment/secret-redaction/recording.js');
  return {
    ...actual,
    resolveDynamicReferences: vi.fn(
      async (_resolver: unknown, leaf: string, ctx?: { recordedSecretValues?: Map<string, string> }) => {
        let out = leaf;
        for (const [expr, plain] of SECRET_STORE) {
          if (!out.includes(expr)) continue;
          if (ctx?.recordedSecretValues) recordSecretResolution(ctx.recordedSecretValues, expr, plain, { pairEvidence: true });
          out = out.split(expr).join(plain);
        }
        return out;
      }
    ),
  };
});

const __dirname = dirname(fileURLToPath(import.meta.url));
const TYPE = 'AWS::SQS::Queue';
const REGION = 'us-east-1';

type Gen = 1 | 2;
type FormName = 'plain' | 'whole' | 'embedded' | 'sub-floor' | 'sub-floor-embedded';
interface Spelling {
  /** How the template, and so the saved record, spells the value. */
  spelled: string;
  /** What AWS holds. */
  resolved: string;
}

const ref = (name: string): string => `{{resolve:secretsmanager:${name}:SecretString:k::}}`;

/**
 * The value forms of the changed property, per generation. The two sub-floor
 * secrets are shorter than the value scan's needle floor
 * (`MIN_NEEDLE_LENGTH`). A WHOLE-leaf one the scan still matches (a leaf equal
 * to a needle); an EMBEDDED one only the position pass can write as its
 * reference. Nothing else in a record spells `Z1` / `Z2` / `Q1` / `Q2`, so the
 * plaintext check below cannot misfire.
 */
const FORMS: Record<FormName, (g: Gen) => Spelling> = {
  plain: (g) => ({ spelled: `plain-v${g}`, resolved: `plain-v${g}` }),
  whole: (g) => ({ spelled: ref(`inv/whole-${g}`), resolved: `S3cretWholeGen${g}` }),
  embedded: (g) => ({ spelled: `key=${ref(`inv/embedded-${g}`)};`, resolved: `key=S3cretEmbeddedGen${g};` }),
  'sub-floor': (g) => ({ spelled: ref(`inv/pin-${g}`), resolved: `Z${g}` }),
  'sub-floor-embedded': (g) => ({ spelled: `k=${ref(`inv/pin-embedded-${g}`)};`, resolved: `k=Q${g};` }),
};
const FORM_NAMES = Object.keys(FORMS) as FormName[];

/** Every secret's reference and plaintext, for the resolver mock and the plaintext check. */
const SECRET_STORE: ReadonlyArray<readonly [string, string]> = [
  ...([1, 2] as const).flatMap((g) => [
    [ref(`inv/whole-${g}`), `S3cretWholeGen${g}`] as const,
    [ref(`inv/embedded-${g}`), `S3cretEmbeddedGen${g}`] as const,
    [ref(`inv/pin-${g}`), `Z${g}`] as const,
    [ref(`inv/pin-embedded-${g}`), `Q${g}`] as const,
  ]),
];

/** A generation pair of value forms: what the property was, and what the deploy moved it to. */
interface FormPair {
  from: FormName;
  to: FormName;
  /** Whether the provider echoes what it wrote ({@link FakeAws.echo}). */
  echo: boolean;
}
const PLAIN: FormPair = { from: 'plain', to: 'plain', echo: false };
const FORM_PAIRS: FormPair[] = FORM_NAMES.flatMap((from) =>
  FORM_NAMES.flatMap((to) => [false, true].map((echo) => ({ from, to, echo })))
);

/** Which in-memory spelling a caller meets. */
type Holder = 'engine' | 'persisted';

/**
 * The property bags a scenario is built from, at each generation, as the
 * caller meets them. The automatic rollback runs inside the deploy: a record
 * or journaled bag THIS deploy wrote holds the resolved values (marked as the
 * engine marks them), while a record loaded from the previous save holds the
 * persisted spelling. `cdkd rollback` reads everything from S3, so it meets
 * the persisted spelling throughout.
 */
class Values {
  private readonly gens = new WeakMap<object, Gen>();

  constructor(
    readonly pair: FormPair,
    private readonly holder: Holder
  ) {}

  spelling(g: Gen): Spelling {
    return FORMS[g === 1 ? this.pair.from : this.pair.to](g);
  }

  private tag<T extends Record<string, unknown>>(bag: T, g: Gen): T {
    this.gens.set(bag, g);
    return bag;
  }

  /** The persisted spelling: a record of the previous save, a journal read from S3. */
  before(g: Gen): Record<string, unknown> {
    return this.tag({ a: this.spelling(g).spelled }, g);
  }

  /** A record (or a completed op's `properties`) this deploy wrote (`record-shape.ts`). */
  forward(g: Gen): Record<string, unknown> {
    if (this.holder === 'persisted') return this.before(g);
    return this.tag(markWrittenFromDeployedTemplate(markSameGenerationBag({ a: this.spelling(g).resolved })), g);
  }

  /** A failed op's `attemptedProperties` (`engine.attemptedResolvedProps`, unmarked). */
  attempted(g: Gen): Record<string, unknown> {
    if (this.holder === 'persisted') return this.before(g);
    return this.tag({ a: this.spelling(g).resolved }, g);
  }

  /**
   * The readback a write of this deploy drained (`observedProperties`): AWS's
   * resolved values, marked as the same generation the deploy resolved.
   */
  observed(g: Gen): Record<string, unknown> {
    if (this.holder === 'persisted') return this.before(g);
    return markSameGenerationBag({ a: this.spelling(g).resolved });
  }

  /** What AWS holds. */
  live(g: Gen): Record<string, unknown> {
    return { a: this.spelling(g).resolved };
  }

  genOf(bag: unknown): Gen | undefined {
    return bag !== null && typeof bag === 'object' ? this.gens.get(bag) : undefined;
  }
}

type Live = { type: string; props: Record<string, unknown> };

/** One in-memory AWS: what the replay sends and what it reads back. */
class FakeAws {
  readonly live = new Map<string, Live>();
  private seq = 0;
  /** Calls that throw, by method, to drive the `thrown` row. */
  readonly throwOn = new Set<'create' | 'update' | 'delete'>();
  /**
   * The provider returns what AWS now holds as `effectiveProperties` (one that
   * re-reads AWS after its write): the resolved values reach the record, and
   * only the replay's redaction keeps them out of the save.
   */
  echo = false;

  seed(physicalId: string, props: Record<string, unknown>, type = TYPE): void {
    this.live.set(physicalId, { type, props: structuredClone(props) });
  }

  readonly provider = {
    create: async (logicalId: string, type: string, props: Record<string, unknown>) => {
      if (this.throwOn.has('create')) throw new Error('create refused');
      const physicalId = `${logicalId}-made-${++this.seq}`;
      this.live.set(physicalId, { type, props: structuredClone(props) });
      return { physicalId, attributes: {}, ...(this.echo && { effectiveProperties: structuredClone(props) }) };
    },
    update: async (
      _logicalId: string,
      physicalId: string,
      type: string,
      props: Record<string, unknown>
    ) => {
      if (this.throwOn.has('update')) throw new Error('update refused');
      if (!this.live.has(physicalId)) throw new Error(`Resource ${physicalId} not found`);
      this.live.set(physicalId, { type, props: structuredClone(props) });
      return {
        physicalId,
        wasReplaced: false,
        attributes: {},
        ...(this.echo && { effectiveProperties: structuredClone(props) }),
      };
    },
    delete: async (_logicalId: string, physicalId: string) => {
      if (this.throwOn.has('delete')) throw new Error('delete refused');
      this.live.delete(physicalId);
    },
    readCurrentState: async (physicalId: string) => {
      const hit = this.live.get(physicalId);
      return hit ? structuredClone(hit.props) : RESOURCE_NOT_FOUND;
    },
  };
}

/** `props` is held as given: each scenario builds fresh bags, and a clone would drop the engine's marks. */
function rec(physicalId: string, props: Record<string, unknown>, extra: Partial<ResourceState> = {}): ResourceState {
  return {
    physicalId,
    resourceType: TYPE,
    provisionedBy: 'sdk',
    properties: props,
    attributes: {},
    dependencies: [],
    ...extra,
  };
}

/**
 * A record of the previous save: generation 1 in the persisted spelling,
 * with the readback (the drift baseline) that save persisted beside it.
 */
function held(physicalId: string, v: Values, extra: Partial<ResourceState> = {}): ResourceState {
  return rec(physicalId, v.before(1), { observedProperties: v.before(1), ...extra });
}

/** A record this deploy wrote at generation `g`, with the readback its write drained. */
function wrote(physicalId: string, v: Values, g: Gen, extra: Partial<ResourceState> = {}): ResourceState {
  return rec(physicalId, v.forward(g), { observedProperties: v.observed(g), ...extra });
}

/** What a row runs: the journal segment, the state, and what AWS holds. */
interface Scenario {
  completed?: CompletedOperation[];
  failed?: FailedOperation[];
  state: Record<string, ResourceState>;
  seed: (aws: FakeAws) => void;
  orphanLogicalIds?: Set<string>;
  /** Live physical ids the user asked to leave management (`--orphan`). */
  unmanaged?: string[];
  throwOn?: Array<'create' | 'update' | 'delete'>;
  /** The replay is interrupted after this many of its interrupt polls. */
  interruptAfter?: number;
  /**
   * What the holder checks answer (the automatic rollback's cross-prefix
   * `crossPrefixHolder`, `cdkd rollback`'s `foreignHolder`); both are always
   * wired, as in production, and answer "no other holder" by default.
   */
  holding?: ForeignHolding;
  /** The provider echoes what it wrote ({@link FakeAws.echo}). */
  echo?: boolean;
}

/**
 * One scenario per row, built from a {@link Values} so it runs under every
 * value form. Generation 1 is what the stack held before the deploy, 2 what
 * the deploy moved it to. Typed by the row keys, so a row added to the table
 * without a scenario fails the typecheck as well as the coverage case below.
 */
const SCENARIOS: Record<OutcomeKey, (v: Values) => Scenario> = {
  // ---- completed ops ----
  delete: (v) => ({
    completed: [{ logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: 'C-1' }],
    state: { C: wrote('C-1', v, 1) },
    seed: (aws) => aws.seed('C-1', v.live(1)),
  }),
  'delete-with-final-snapshot': (v) => ({
    completed: [{ logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: 'C-1' }],
    state: { C: wrote('C-1', v, 1, { deletionPolicy: 'Snapshot' }) },
    seed: (aws) => aws.seed('C-1', v.live(1)),
  }),
  'orphan-retain': (v) => ({
    completed: [{ logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: 'C-1' }],
    state: { C: wrote('C-1', v, 1, { deletionPolicy: 'Retain' }) },
    seed: (aws) => aws.seed('C-1', v.live(1)),
  }),
  'orphan-flag': (v) => ({
    completed: [{ logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: 'C-1' }],
    state: { C: wrote('C-1', v, 1) },
    seed: (aws) => aws.seed('C-1', v.live(1)),
    orphanLogicalIds: new Set(['C']),
    unmanaged: ['C-1'],
  }),
  revert: (v) => ({
    completed: [
      {
        logicalId: 'U',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'U-1',
        properties: v.forward(2),
        previousState: held('U-1', v),
      },
    ],
    state: { U: wrote('U-1', v, 2) },
    seed: (aws) => aws.seed('U-1', v.live(2)),
  }),
  'restore-policies': (v) => ({
    completed: [
      {
        logicalId: 'U',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'U-1',
        properties: v.forward(1),
        previousState: held('U-1', v, { deletionPolicy: 'Delete' }),
      },
    ],
    state: { U: wrote('U-1', v, 1, { deletionPolicy: 'Retain' }) },
    seed: (aws) => aws.seed('U-1', v.live(1)),
  }),
  'reverse-replacement': (v) => ({
    completed: [
      {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'R-new',
        properties: v.forward(2),
        previousState: held('R-old', v),
        oldResourceRetained: false,
      },
    ],
    state: { R: wrote('R-new', v, 2) },
    seed: (aws) => aws.seed('R-new', v.live(2)),
  }),
  'reverse-replacement-readopt': (v) => ({
    completed: [
      {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'R-new',
        properties: v.forward(2),
        previousState: held('R-old', v),
        oldResourceRetained: true,
      },
    ],
    state: { R: wrote('R-new', v, 2) },
    seed: (aws) => {
      aws.seed('R-old', v.live(1));
      aws.seed('R-new', v.live(2));
    },
  }),
  'skip-already-done': () => ({
    completed: [{ logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: 'C-1' }],
    state: {},
    seed: () => {},
  }),
  // The op's own resource is still alive: the replay cannot tell a later
  // attempt's replacement from a leftover, so it must not be the last word.
  'skip-mismatch': (v) => ({
    completed: [{ logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: 'C-1' }],
    state: { C: wrote('C-2', v, 1) },
    seed: (aws) => {
      aws.seed('C-1', v.live(1));
      aws.seed('C-2', v.live(1));
    },
  }),
  'refuse-stale-update': (v) => ({
    completed: [
      {
        logicalId: 'U',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'U-1',
        properties: v.forward(2),
        previousState: held('U-1', v),
      },
    ],
    // A later attempt replaced U-1 and its rollback kept U-2.
    state: { U: wrote('U-2', v, 2) },
    seed: (aws) => aws.seed('U-2', v.live(2)),
  }),
  'skip-absent': (v) => ({
    completed: [
      {
        logicalId: 'U',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'U-1',
        properties: v.forward(2),
        previousState: held('U-1', v),
      },
    ],
    state: {},
    seed: (aws) => aws.seed('U-1', v.live(2)),
  }),
  'refuse-replacement-routing': (v) => ({
    completed: [
      {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'R-new',
        properties: v.forward(2),
        // Two different journaled old types: the replay cannot route the
        // re-create, so it refuses.
        previousResourceType: 'AWS::SNS::Topic',
        previousState: held('R-old', v),
        oldResourceRetained: false,
      },
    ],
    state: { R: wrote('R-new', v, 2) },
    seed: (aws) => aws.seed('R-new', v.live(2)),
  }),
  'unrecoverable-delete': (v) => ({
    completed: [
      { logicalId: 'D', changeType: 'DELETE', resourceType: TYPE, provisionedBy: 'sdk', previousState: held('D-1', v) },
    ],
    state: {},
    seed: () => {},
  }),

  // ---- failed ops ----
  // A failed op's record is the one the stack held before it (generation 1,
  // as persisted); the op journals what it attempted.
  'revert-failed-update': (v) => ({
    failed: [
      {
        logicalId: 'U',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'U-1',
        previousState: held('U-1', v),
        attemptedProperties: v.attempted(2),
      },
    ],
    state: { U: held('U-1', v) },
    // Partly applied: AWS took the attempted properties before the failure.
    seed: (aws) => aws.seed('U-1', v.live(2)),
  }),
  'delete-failed-create': (v) => ({
    failed: [
      {
        logicalId: 'C',
        changeType: 'CREATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'C-1',
        attemptedProperties: v.attempted(1),
      },
    ],
    state: { C: held('C-1', v) },
    seed: (aws) => aws.seed('C-1', v.live(1)),
  }),
  'delete-failed-create-with-final-snapshot': (v) => ({
    failed: [
      {
        logicalId: 'C',
        changeType: 'CREATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'C-1',
        attemptedProperties: v.attempted(1),
      },
    ],
    state: { C: held('C-1', v, { deletionPolicy: 'Snapshot' }) },
    seed: (aws) => aws.seed('C-1', v.live(1)),
  }),
  'orphan-failed-create-retain': (v) => ({
    failed: [
      {
        logicalId: 'C',
        changeType: 'CREATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'C-1',
        attemptedProperties: v.attempted(1),
      },
    ],
    state: { C: held('C-1', v, { deletionPolicy: 'Retain' }) },
    seed: (aws) => aws.seed('C-1', v.live(1)),
  }),
  // The create may have made something before failing; nothing names it.
  'skip-failed-unknown': (v) => ({
    failed: [
      { logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk', attemptedProperties: v.attempted(1) },
    ],
    state: {},
    seed: (aws) => aws.seed('C-unrecorded', v.live(1)),
  }),
  'skip-failed-noop': (v) => ({
    failed: [
      { logicalId: 'D', changeType: 'DELETE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: 'D-1', previousState: held('D-1', v) },
    ],
    state: { D: held('D-1', v) },
    seed: (aws) => aws.seed('D-1', v.live(1)),
  }),
  'skip-failed-replaced-deleted': (v) => ({
    failed: [
      {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'R-old',
        previousState: held('R-old', v),
        attemptedProperties: v.attempted(2),
        replacementOrphaned: 'delete-first',
      },
    ],
    state: { R: held('R-old', v) },
    // The delete-first removed the old resource; the new one never came up.
    // Journaled without `oldDeletedBeforeCreate`, which only the stamp says.
    seed: () => {},
  }),
  // go-to-k/cdkd#7340: any type, `--replace`'s delete-first fallback
  // included; a type CloudFormation replaces delete-first is #6958's.
  'recreate-failed-replaced-deleted': (v) => ({
    failed: [
      {
        logicalId: 'R',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'R-old',
        previousState: held('R-old', v),
        attemptedProperties: v.attempted(2),
        replacementOrphaned: 'delete-first',
        oldDeletedBeforeCreate: true,
      },
    ],
    state: { R: held('R-old', v) },
    seed: () => {},
  }),
  'skip-failed-superseded': (v) => ({
    failed: [
      {
        logicalId: 'C',
        changeType: 'CREATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'C-1',
        physicalIdRecoveredFromError: false,
        attemptedProperties: v.attempted(1),
      },
    ],
    state: {},
    seed: (aws) => aws.seed('C-1', v.live(1)),
  }),
  'skip-failed-mismatch': (v) => ({
    failed: [
      {
        logicalId: 'C',
        changeType: 'CREATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'C-1',
        attemptedProperties: v.attempted(1),
      },
    ],
    state: { C: held('C-2', v) },
    seed: (aws) => {
      aws.seed('C-1', v.live(1));
      aws.seed('C-2', v.live(1));
    },
  }),
  'skip-failed-absent': (v) => ({
    failed: [
      {
        logicalId: 'U',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'U-1',
        attemptedProperties: v.attempted(2),
      },
    ],
    state: { U: held('U-1', v) },
    // Partly applied, as a failed UPDATE may be.
    seed: (aws) => aws.seed('U-1', v.live(2)),
  }),
  'skip-failed-type-change': (v) => ({
    failed: [
      {
        logicalId: 'U',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'U-1',
        previousState: held('U-1', v, { resourceType: 'AWS::SNS::Topic' }),
        attemptedProperties: v.attempted(2),
      },
    ],
    state: { U: held('U-1', v, { resourceType: 'AWS::SNS::Topic' }) },
    // Partly applied, as a failed UPDATE may be.
    seed: (aws) => aws.seed('U-1', v.live(2), 'AWS::SNS::Topic'),
  }),

  // ---- cross-cutting ----
  thrown: (v) => ({
    completed: [
      {
        logicalId: 'U',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'U-1',
        properties: v.forward(2),
        previousState: held('U-1', v),
      },
    ],
    state: { U: wrote('U-1', v, 2) },
    seed: (aws) => aws.seed('U-1', v.live(2)),
    throwOn: ['update'],
  }),
  'thrown-failed-op': (v) => ({
    failed: [
      {
        logicalId: 'U',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'U-1',
        previousState: held('U-1', v),
        attemptedProperties: v.attempted(2),
      },
    ],
    state: { U: held('U-1', v) },
    seed: (aws) => aws.seed('U-1', v.live(2)),
    throwOn: ['update'],
  }),
  // A failed UPDATE whose resource AWS reports gone (go-to-k/cdkd#6106).
  'deleted-outside': (v) => ({
    failed: [
      {
        logicalId: 'U',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'U-1',
        previousState: held('U-1', v),
        attemptedProperties: v.attempted(2),
      },
    ],
    state: { U: held('U-1', v) },
    seed: () => {},
  }),
  // The same stack under another state prefix holds the created resource
  // (go-to-k/cdkd#4705): the automatic rollback keeps it.
  'held-by-another': (v) => ({
    completed: [{ logicalId: 'C', changeType: 'CREATE', resourceType: TYPE, provisionedBy: 'sdk', physicalId: 'C-1' }],
    state: { C: wrote('C-1', v, 1) },
    seed: (aws) => aws.seed('C-1', v.live(1)),
    holding: { kind: 'held', by: 'S under prefix other/' },
  }),
  // Two ops; the interrupt lands after the first.
  interrupted: (v) => ({
    completed: [
      {
        logicalId: 'V',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'V-1',
        properties: v.forward(2),
        previousState: held('V-1', v),
      },
      {
        logicalId: 'U',
        changeType: 'UPDATE',
        resourceType: TYPE,
        provisionedBy: 'sdk',
        physicalId: 'U-1',
        properties: v.forward(2),
        previousState: held('U-1', v),
      },
    ],
    state: { U: wrote('U-1', v, 2), V: wrote('V-1', v, 2) },
    seed: (aws) => {
      aws.seed('U-1', v.live(2));
      aws.seed('V-1', v.live(2));
    },
    interruptAfter: 1,
  }),
};

type Recorded = Omit<DeploymentEvent, 'timestamp'>;

/** One caller's run of a scenario, on its own copy of AWS and the state. */
interface Run {
  aws: FakeAws;
  state: Record<string, ResourceState>;
  decision: JournalDecision;
  /** The failed ops this caller replayed (the rest it left as they are). */
  replayedFailed: FailedOperation[];
  /** Physical ids of the orphan records the replay returned. */
  orphaned: string[];
  /** The other records the save writes: orphans, and superseded copies (rule 5). */
  besideResources: ResourceState[];
  /** The automatic rollback warned a failed op's resource deleted outside cdkd. */
  goneWarned: boolean;
  warnings: number;
  events: Recorded[];
}

function fakeLogger(): RollbackExecutorContext['logger'] {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    setLevel: vi.fn(),
    child: () => logger,
  } as unknown as RollbackExecutorContext['logger'];
  return logger;
}

/** `s` is built for this one run, so its state is replayed as it is: a clone would drop the engine's marks. */
function setUp(s: Scenario): { aws: FakeAws; state: Record<string, ResourceState>; events: Recorded[] } {
  const aws = new FakeAws();
  s.seed(aws);
  for (const m of s.throwOn ?? []) aws.throwOn.add(m);
  aws.echo = s.echo === true;
  return { aws, state: { ...s.state }, events: [] };
}

/**
 * A deploy engine holding what the failed deploy's resolution left in its
 * secrets run, for the save after the automatic rollback: per op, the
 * template bag it resolved (the persisted spelling of the generation it
 * moved to) and the secrets that resolution met. A failed op's id is marked
 * as left at the previous generation, as `execute/provision-node.ts` marks it
 * (pinned in the source check below); `performRollback` marks the completed
 * ones itself.
 */
function engineAfterForwardDeploy(s: Scenario, v: Values): DeployEngine {
  const engine = new DeployEngine({} as never, {} as never, {} as never, {} as never, {} as never, {}, REGION);
  // The bag each op's forward resolution produced: what a completed UPDATE
  // wrote, a completed CREATE's record, what a failed op attempted.
  const resolvedBy: Array<[CompletedOperation | FailedOperation, unknown]> = [
    ...(s.completed ?? []).map((op): [CompletedOperation, unknown] => [
      op,
      op.changeType === 'UPDATE' ? op.properties : s.state[op.logicalId]?.properties,
    ]),
    ...(s.failed ?? []).map((op): [FailedOperation, unknown] => [op, op.attemptedProperties]),
  ];
  for (const [op, bag] of resolvedBy) {
    const g = op.changeType === 'DELETE' ? undefined : v.genOf(bag);
    if (g === undefined) continue;
    const template = v.before(g);
    const secrets = new Map<string, string>();
    for (const [expr, plain] of SECRET_STORE) {
      if (!JSON.stringify(template).includes(expr)) continue;
      recordSecretResolution(secrets, expr, plain, { pairEvidence: true });
    }
    engine.secretsRun.perResourceTemplateProps.set(op.logicalId, template);
    engine.secretsRun.perResourceResolvedType.set(op.logicalId, op.resourceType);
    engine.secretsRun.perResourceSecrets.set(op.logicalId, secrets);
  }
  for (const op of s.failed ?? []) engine.secretsRun.previousGenerationIds.add(op.logicalId);
  return engine;
}

/** Polls the replay's interrupt check; true from the `interruptAfter + 1`th poll on. */
function interruptAfter(s: Scenario): () => boolean {
  let polls = 0;
  return () => s.interruptAfter !== undefined && polls++ >= s.interruptAfter;
}

/**
 * The automatic rollback, through its real entry (`performRollback`), and
 * the journal decision `execute/rollback-after-failure.ts` reaches from its
 * result: the whole segment is kept on a failure, skip or interrupt; after a
 * clean rollback the failed ops it did not settle are re-written as a
 * failed-only segment (`settle.ts`) for `cdkd rollback --revert-failed`.
 */
async function runAuto(s: Scenario, v: Values): Promise<Run> {
  const { aws, state, events } = setUp(s);
  const interrupted = interruptAfter(s);
  const engine = engineAfterForwardDeploy(s, v);
  const secretsRun = engine.secretsRun;
  const deps = {
    options: {
      eventRecorder: { runId: 'run-1' },
      skipFinalSnapshot: true,
      crossPrefixHolder: async () => s.holding,
    },
    logger: fakeLogger(),
    providerRegistry: {
      getProviderFor: () => ({ provider: aws.provider, provisionedBy: 'sdk' }),
    },
    stackRegion: 'us-east-1',
    recordEvent: (e: Recorded) => events.push(e),
    recordedImports: () => [],
    recordedOutputReads: () => [],
    crossStackReadKeyNormalizer: () => (name: string) => name,
    secretsRun: () => secretsRun,
    resumedCreates: () => new Map(),
    userInterrupted: interrupted,
  } as unknown as RollbackDeps;
  const previous: StackState = {
    version: 10,
    stackName: 'S',
    region: 'us-east-1',
    resources: structuredClone(s.state),
    outputs: {},
    lastModified: 0,
  };
  const failed = s.failed ?? [];
  const result = await performRollback(deps, s.completed ?? [], state, 'S', previous, failed);
  const clean = result.failures === 0 && result.skipped === 0 && !result.interrupted;
  const remaining = new Set(result.remainingFailedOps.map((op) => op.logicalId));
  // After a clean rollback, `settle.ts` drops the failed ops whose resource
  // AWS reports gone (warning each) and re-writes the rest.
  const { gone, kept } = clean
    ? await partitionDeletedOutsideCdkd(deletedOutsideReadDeps(deps), result.remainingFailedOps)
    : { gone: [], kept: result.remainingFailedOps };
  // What the save after the rollback writes (`execute/rollback-after-failure.ts`,
  // through `withParentInfo`): the records, the orphans the replay left in AWS,
  // and the superseded copies still to delete.
  const saved = engine.withParentInfo({
    ...previous,
    resources: state,
    orphans: result.orphaned,
    supersededResources: result.superseded,
  });
  return {
    aws,
    state: saved.resources,
    events,
    goneWarned: gone.length > 0,
    decision: !clean ? 'keep' : kept.length > 0 ? 'keep-failed' : 'drop',
    replayedFailed: failed.filter((op) => !remaining.has(op.logicalId)),
    orphaned: result.orphaned.map((o) => o.state.physicalId),
    besideResources: [
      ...(saved.orphans ?? []).map((o) => o.state),
      ...(saved.supersededResources ?? []).map((o) => o.state),
    ],
    warnings: result.warnings,
  };
}

/**
 * `cdkd rollback` (`cli/commands/rollback/replay.ts`): the failed ops
 * `failedOpsToReplay` selects (all of them under `--revert-failed`), then the
 * completed ops; the segment pops on no failure and no interrupt, dropping
 * the failed ops it left as they are.
 */
async function runCli(s: Scenario, revertFailed: boolean): Promise<Run> {
  const { aws, state, events } = setUp(s);
  const ctx: RollbackExecutorContext = {
    region: 'us-east-1',
    logger: fakeLogger(),
    providerRegistry: {
      getProviderFor: () => ({ provider: aws.provider, provisionedBy: 'sdk' }),
    } as unknown as RollbackExecutorContext['providerRegistry'],
    recordEvent: (e) => events.push(e),
    skipFinalSnapshot: true,
    foreignHolder: async () => s.holding,
  };
  const isInterrupted = interruptAfter(s);
  const toReplay = failedOpsToReplay(s.failed ?? [], revertFailed);
  let failures = 0;
  let interrupted = false;
  let warnings = 0;
  const orphaned: string[] = [];
  const besideResources: ResourceState[] = [];
  if (toReplay.length > 0) {
    const r = await replayFailedOperations(toReplay, state, 'S', ctx, { isInterrupted });
    failures += r.failures;
    warnings += r.warnings;
    interrupted ||= r.interrupted;
    orphaned.push(...r.orphaned.map((o) => o.state.physicalId));
    besideResources.push(...r.orphaned.map((o) => o.state));
  }
  if (!interrupted && s.completed) {
    const r = await replayRollback(s.completed, state, 'S', ctx, {
      orphanLogicalIds: s.orphanLogicalIds,
      isInterrupted,
    });
    failures += r.failures;
    warnings += r.warnings;
    interrupted ||= r.interrupted;
    orphaned.push(...r.orphaned.map((o) => o.state.physicalId));
    besideResources.push(...r.orphaned.map((o) => o.state));
  }
  return {
    aws,
    state,
    events,
    decision: failures === 0 && !interrupted ? 'drop' : 'keep',
    replayedFailed: toReplay,
    orphaned,
    besideResources,
    goneWarned: false,
    warnings,
  };
}

/**
 * Each caller and the spelling it meets: the automatic rollback runs inside
 * the deploy, `cdkd rollback` reads state and journal from S3.
 */
const CALLERS: Record<Caller, { holder: Holder; run: (s: Scenario, v: Values) => Promise<Run> }> = {
  auto: { holder: 'engine', run: runAuto },
  cli: { holder: 'persisted', run: (s) => runCli(s, false) },
  cliRevertFailed: { holder: 'persisted', run: (s) => runCli(s, true) },
};

/**
 * A record bag as `cdkd drift` compares it (`drift/compare.ts`): each
 * `{{resolve:...}}` resolved. `observedProperties` is drift's baseline.
 */
async function asDriftResolves(
  id: string,
  record: ResourceState,
  bag: Record<string, unknown>
): Promise<Record<string, unknown>> {
  return resolveStateSecretExpressions(bag, new DriftSecretResolvers(REGION), new Map(), {
    logicalId: id,
    consumerRegion: REGION,
    producerRegions: { regions: [], complete: true },
    record,
  });
}

/** Disagreements between the record and AWS after the replay (rules 1-2). */
async function disagreements(r: Run, s: Scenario): Promise<string[]> {
  const out: string[] = [];
  const named = new Set<string>(s.unmanaged ?? []);
  for (const [id, record] of Object.entries(r.state)) {
    named.add(record.physicalId);
    const hit = r.aws.live.get(record.physicalId);
    if (!hit) {
      out.push(`${id}: record names ${record.physicalId}, which AWS does not hold`);
      continue;
    }
    const bags: Array<[string, Record<string, unknown> | undefined]> = [
      ['record', record.properties],
      ['readback', record.observedProperties],
    ];
    for (const [what, bag] of bags) {
      if (bag === undefined) continue;
      const resolved = await asDriftResolves(id, record, bag);
      if (JSON.stringify(hit.props) !== JSON.stringify(resolved)) {
        out.push(
          `${id}: ${what} ${JSON.stringify(bag)} (resolved ${JSON.stringify(resolved)}) != AWS ${JSON.stringify(hit.props)}`
        );
      }
    }
  }
  // An orphan record the caller saves on `StackState.orphans` names it too.
  for (const id of r.orphaned) named.add(id);
  for (const id of r.aws.live.keys()) {
    if (!named.has(id)) out.push(`AWS holds ${id}, which no record names`);
  }
  return out;
}

/** A sentinel the decisions are compared through, so a row reads in one line. */
function observed(r: Run, diff: string[]): { decision: JournalDecision; recordMatchesAws: boolean } {
  return { decision: r.decision, recordMatchesAws: diff.length === 0 };
}

/** The secret plaintexts a saved record holds, its references aside (rule 5). */
function plaintextsIn(records: ResourceState[]): string[] {
  let text = JSON.stringify(records);
  for (const [expr] of SECRET_STORE) text = text.split(expr).join('');
  return SECRET_STORE.map(([, plain]) => plain).filter((plain) => text.includes(plain));
}

/** A source file with its line comments removed and whitespace collapsed. */
function squashed(repoPath: string): string {
  return readFileSync(resolve(__dirname, '../../..', repoPath), 'utf8')
    .replace(/^\s*\/\/[^\n]*/gm, '')
    .replace(/\s+/g, ' ');
}

describe('rollback outcome invariant (go-to-k/cdkd#7313)', () => {
  it('every table row has a scenario, and every scenario a row', () => {
    expect(Object.keys(SCENARIOS).sort()).toEqual(Object.keys(ROLLBACK_OUTCOMES).sort());
  });

  // The journal decisions above model the callers; a caller that changes its
  // rule must change the model (and so the rows) with it.
  it('the modelled journal rules are still the callers’ rules', () => {
    expect(squashed('src/deployment/deploy-engine/execute/rollback-after-failure.ts')).toContain(
      'autoRollbackClean = autoRollbackJournaled && rollbackResult.failures === 0 && ' +
        'rollbackResult.skipped === 0 && !rollbackResult.interrupted;'
    );
    expect(squashed('src/deployment/deploy-engine/execute/rollback-after-failure.ts')).toContain(
      'rollbackRemainingFailedOps = rollbackResult.remainingFailedOps;'
    );
    expect(squashed('src/deployment/deploy-engine/rollback/settle.ts')).toContain(
      "if (revertable.length === 0) return true; const kept = await writeRollbackJournalSegment( deps, stackName, [], revertable, 'auto-rollback-clean',"
    );
    // A settle save that does not land counts as a failure, so the segment stays.
    expect(squashed('src/cli/commands/rollback/replay.ts')).toContain(
      'if (result.interrupted) { interrupted = true; break; } if (result.failures > 0) break; ' +
        'if (takeLinkSkips(ctx)) { keptForLinks = true; break; } ' +
        'if (!marksSaved || !(await settleRecreated(ctx.deleteMarks, saveLanded))) { if (declinedRewrite) break; totalFailures++;'
    );
    expect(squashed('src/cli/commands/rollback/replay.ts')).toContain(
      'break; } if (segmentHeld !== undefined) break; ' +
        'await evidence.pop(setup.stateBackend, revisionMoves, segment, stateResources);'
    );
    expect(squashed('src/cli/commands/rollback/replay.ts')).toContain(
      'failedOpsToReplay( failedOps.replay, options.revertFailed === true, orphanLogicalIds )'
    );
  });

  // go-to-k/cdkd#7441: the save after a rollback marks a failed op's record
  // as left at the previous generation; the model above does the same.
  it('the modelled previous-generation marks are still the engine’s', () => {
    expect(squashed('src/deployment/deploy-engine/execute/provision-node.ts')).toContain(
      'failedOperations.push(failedOp); engine.secretsRun.previousGenerationIds.add(logicalId);'
    );
  });

  // The value forms reach what the invariant is to see: a secret the value
  // scan cannot find, and a reference in each direction.
  it('the value forms cover sub-floor secrets, whole and embedded, and both directions', () => {
    expect(FORMS['sub-floor'](1).resolved.length).toBeLessThan(MIN_NEEDLE_LENGTH);
    // Embedded: the leaf is not the secret, so only the position pass finds it.
    expect(SECRET_STORE).toContainEqual([ref('inv/pin-embedded-1'), 'Q1']);
    expect('Q1'.length).toBeLessThan(MIN_NEEDLE_LENGTH);
    expect(FORMS['sub-floor-embedded'](1).resolved).toContain('Q1');
    expect(FORMS['sub-floor-embedded'](1).resolved).not.toBe('Q1');
    for (const name of FORM_NAMES.filter((n) => n !== 'plain')) {
      expect(FORM_PAIRS).toContainEqual({ from: 'plain', to: name, echo: false });
      expect(FORM_PAIRS).toContainEqual({ from: name, to: 'plain', echo: false });
    }
  });

  // go-to-k/cdkd#7441's other save path: an orphan or superseded old copy the
  // save carries is the previous generation, whatever this deploy resolved
  // for its logical id. No row's replay leaves one (the rows' orphans are this
  // deploy's creates), so the save is driven with one directly.
  it.each(FORM_PAIRS.filter((p) => !p.echo))(
    'a retained old copy $from -> $to: the save keeps the generation AWS holds',
    async (pair) => {
      const v = new Values(pair, 'engine');
      const s: Scenario = {
        completed: [
          {
            logicalId: 'R',
            changeType: 'UPDATE',
            resourceType: TYPE,
            provisionedBy: 'sdk',
            physicalId: 'R-new',
            properties: v.forward(2),
            previousState: held('R-old', v),
            oldResourceRetained: true,
          },
        ],
        state: { R: wrote('R-new', v, 2) },
        seed: () => {},
      };
      const engine = engineAfterForwardDeploy(s, v);
      const saved = engine.withParentInfo({
        version: 10,
        stackName: 'S',
        region: REGION,
        resources: s.state,
        orphans: [{ logicalId: 'R', orphanedAt: 0, state: held('R-kept', v) }],
        supersededResources: [{ logicalId: 'R', supersededAt: 0, state: held('R-old', v) }],
        outputs: {},
        lastModified: 0,
      });
      const copies = [...(saved.orphans ?? []), ...(saved.supersededResources ?? [])].map((e) => e.state);
      expect(copies).toHaveLength(2);
      expect(plaintextsIn([...Object.values(saved.resources), ...copies])).toEqual([]);
      for (const copy of copies) {
        for (const bag of [copy.properties, copy.observedProperties!]) {
          expect(await asDriftResolves('R', copy, bag), copy.physicalId).toEqual(v.live(1));
        }
      }
    }
  );

  for (const [key, row] of Object.entries(ROLLBACK_OUTCOMES) as Array<[OutcomeKey, OutcomeRow]>) {
    describe(key, () => {
      if (row.pipeline !== 'any') {
        // The scenario reaches the arm its row names, so a classifier change
        // cannot move a row's case onto another arm unseen.
        it('reaches its arm', () => {
          const s = SCENARIOS[key](new Values(PLAIN, 'persisted'));
          const kind = s.failed
            ? classifyFailedOp(s.failed[0]!, s.state, s.failed)
            : classifyRollbackOp(s.completed![0]!, s.state, s.orphanLogicalIds ?? new Set());
          expect(kind).toBe(key);
        });
      }

      for (const caller of Object.keys(CALLERS) as Caller[]) {
        it.each(FORM_PAIRS)(`${caller} $from -> $to (echo $echo): as the row says, and the record matches AWS or the journal stays`, async (pair) => {
          const v = new Values(pair, CALLERS[caller].holder);
          const s = { ...SCENARIOS[key](v), echo: pair.echo };
          const r = await CALLERS[caller].run(s, v);
          const diff = await disagreements(r, s);
          // Rule 5: whatever the outcome, no saved record holds a secret.
          expect(plaintextsIn([...Object.values(r.state), ...r.besideResources])).toEqual([]);
          // Rule 4: the table says what this caller does.
          expect(observed(r, diff), diff.join('\n')).toEqual(row.callers[caller]);

          // Rule 3: an unresolved outcome is never the journal's last word.
          if (diff.length > 0 && r.decision === 'drop') {
            const reason = row.dropOverMismatch?.[caller];
            expect({ caller, diff, reason }).toMatchObject({ reason: expect.any(String) });
            if (reason === 'warned-gone') {
              expect(caller).toBe('auto');
              expect(r.goneWarned).toBe(true);
            } else if (reason === 'recorded-skip') {
              expect(r.warnings).toBeGreaterThan(0);
              expect(r.events.some((e) => e.eventType === 'ROLLBACK_RESOURCE_SKIPPED')).toBe(true);
            } else {
              // Left as it is: the caller did not replay the op, and its
              // preview names it `(left as-is)`.
              expect(caller).toBe('cli');
              expect(r.replayedFailed).not.toContain(s.failed?.[0]);
            }
          }
        });
      }
    });
  }
});

