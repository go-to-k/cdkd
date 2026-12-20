/**
 * The list of every capture the CFn schema refresh writes, beside
 * `tests/fixtures/cfn-schemas/` (go-to-k/cdkd#8095).
 *
 * `.github/workflows/cfn-schema-refresh.yml` runs each capture's task, counts
 * each path as drift, commits it, and probes it before clearing a PR's
 * marking. Those path lists are literal shell. This list is built from the
 * path constants the refresh scripts write to, and
 * `tests/unit/scripts/registry-capture-refresh-8095.test.ts` holds each
 * workflow list EQUAL to it. The same test holds every committed
 * `tests/fixtures/cfn-registry-*.json` to be in this list, so a capture added
 * by hand fails until it is refreshed and committed.
 *
 * Before this list existed, #8082 / #8099 added five captures to
 * `refresh-registry-create-only-paths.ts` and none to the workflow's lists:
 * the daily job rewrote them and never committed them. #8086 added a capture
 * with no refresh at all.
 *
 * `remeasure` names the scripts whose measured fixture was taken over this
 * capture. When a refresh changes the capture, a population test fails until
 * that script runs again (`docs/schema-refresh-runbook.md`, "A registry
 * capture changed").
 */
import { relative, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CLOSED_OBJECTS_SNAPSHOT_PATH,
  NESTED_REQUIRED_SNAPSHOT_PATH,
  PROPERTY_SHAPES_SNAPSHOT_PATH,
  UNREACHED_NESTED_REQUIRED_SNAPSHOT_PATH,
  READ_ONLY_SNAPSHOT_PATH,
  SNAPSHOT_PATH as CREATE_ONLY_SNAPSHOT_PATH,
  TOP_LEVEL_DEFAULTS_SNAPSHOT_PATH,
  TOP_LEVEL_DEPRECATED_SNAPSHOT_PATH,
  PRIMARY_IDENTIFIERS_SNAPSHOT_PATH,
  TOP_LEVEL_PROPERTIES_SNAPSHOT_PATH,
  TOP_LEVEL_REQUIRED_SNAPSHOT_PATH,
} from './refresh-registry-create-only-paths.ts';
import { SNAPSHOT_PATH as SECRET_SNAPSHOT_PATH } from './refresh-registry-secret-paths.ts';
import {
  POSITIONAL_SETS_PATH,
  SNAPSHOT_PATH as UNORDERED_SNAPSHOT_PATH,
} from './refresh-registry-unordered-paths.ts';
import { SNAPSHOT_PATH as SCALAR_SNAPSHOT_PATH } from './refresh-registry-scalar-types.ts';
import { SNAPSHOT_PATH as OPTIONAL_NAMES_SNAPSHOT_PATH } from './refresh-registry-optional-names.ts';
import { SNAPSHOT_PATH as DOCS_SNAPSHOT_PATH } from './refresh-cfn-docs-updates-not-supported.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const rel = (path: string): string => relative(repoRoot, path);

/** The workflow step that runs the registry tasks. */
export const REGISTRY_REFRESH_STEP = 'Refresh fixtures from the public schema bundle';
/** The workflow step that runs the reference crawl (weekly, allowed to fail). */
export const DOCS_REFRESH_STEP = "Refresh the reference's not-updatable capture";

export interface RefreshCapture {
  /** Repo-relative path of the committed capture. */
  readonly path: string;
  /** The Vite+ task that writes it. */
  readonly task: string;
  /** The script that task runs. */
  readonly script: string;
  /** The workflow step that runs the task. */
  readonly step: string;
  /** Measure scripts whose committed measurement was taken over this capture. */
  readonly remeasure: readonly string[];
  /** Measure scripts that read this capture but whose rows do not depend on it. */
  readonly alsoReadBy?: readonly string[];
}

const registry = (
  path: string,
  task: string,
  script: string,
  remeasure: readonly string[] = [],
  alsoReadBy: readonly string[] = []
): RefreshCapture => ({
  path: rel(path),
  task,
  script,
  step: REGISTRY_REFRESH_STEP,
  remeasure,
  ...(alsoReadBy.length > 0 ? { alsoReadBy } : {}),
});

const CREATE_ONLY_TASK = 'gen:cfn-registry-create-only-paths';
const CREATE_ONLY_SCRIPT = 'scripts/refresh-registry-create-only-paths.ts';
const MEASURE_TOP_LEVEL_REQUIRED = 'scripts/measure-top-level-required.ts';
const MEASURE_UNDECLARED = 'scripts/measure-undeclared-and-nested-required.ts';
const MEASURE_PROPERTY_SHAPE = 'scripts/measure-property-shape.ts';

export const REFRESH_CAPTURES: readonly RefreshCapture[] = [
  registry(CREATE_ONLY_SNAPSHOT_PATH, CREATE_ONLY_TASK, CREATE_ONLY_SCRIPT),
  registry(READ_ONLY_SNAPSHOT_PATH, CREATE_ONLY_TASK, CREATE_ONLY_SCRIPT),
  // The undeclared measurement reads this list only to budget the validation
  // errors a change set predicts (`planChunks`), never as a measured value.
  registry(
    TOP_LEVEL_REQUIRED_SNAPSHOT_PATH,
    CREATE_ONLY_TASK,
    CREATE_ONLY_SCRIPT,
    [MEASURE_TOP_LEVEL_REQUIRED],
    [MEASURE_UNDECLARED]
  ),
  registry(TOP_LEVEL_PROPERTIES_SNAPSHOT_PATH, CREATE_ONLY_TASK, CREATE_ONLY_SCRIPT, [MEASURE_UNDECLARED]),
  registry(NESTED_REQUIRED_SNAPSHOT_PATH, CREATE_ONLY_TASK, CREATE_ONLY_SCRIPT, [MEASURE_UNDECLARED]),
  // go-to-k/cdkd#8241: no measure script covers these rows yet; each is a
  // verdict or a line of scripts/preflight-unmeasured-baseline.txt.
  registry(UNREACHED_NESTED_REQUIRED_SNAPSHOT_PATH, CREATE_ONLY_TASK, CREATE_ONLY_SCRIPT),
  registry(CLOSED_OBJECTS_SNAPSHOT_PATH, CREATE_ONLY_TASK, CREATE_ONLY_SCRIPT, [MEASURE_UNDECLARED]),
  registry(PROPERTY_SHAPES_SNAPSHOT_PATH, CREATE_ONLY_TASK, CREATE_ONLY_SCRIPT, [MEASURE_PROPERTY_SHAPE]),
  // go-to-k/cdkd#8171: read by gen-top-level-required.ts only; no measure re-runs on it.
  registry(TOP_LEVEL_DEFAULTS_SNAPSHOT_PATH, CREATE_ONLY_TASK, CREATE_ONLY_SCRIPT),
  // go-to-k/cdkd#8696: read by cc-read-model-aliases-population.test.ts only.
  registry(TOP_LEVEL_DEPRECATED_SNAPSHOT_PATH, CREATE_ONLY_TASK, CREATE_ONLY_SCRIPT),
  // go-to-k/cdkd#8359: read by gen-property-coverage.ts only; no measure re-runs on it.
  registry(PRIMARY_IDENTIFIERS_SNAPSHOT_PATH, CREATE_ONLY_TASK, CREATE_ONLY_SCRIPT),
  registry(SECRET_SNAPSHOT_PATH, 'gen:cfn-registry-secret-paths', 'scripts/refresh-registry-secret-paths.ts'),
  registry(
    UNORDERED_SNAPSHOT_PATH,
    'gen:cfn-registry-unordered-paths',
    'scripts/refresh-registry-unordered-paths.ts'
  ),
  registry(POSITIONAL_SETS_PATH, 'gen:cfn-registry-unordered-paths', 'scripts/refresh-registry-unordered-paths.ts'),
  registry(SCALAR_SNAPSHOT_PATH, 'gen:cfn-registry-scalar-types', 'scripts/refresh-registry-scalar-types.ts'),
  registry(
    OPTIONAL_NAMES_SNAPSHOT_PATH,
    'gen:cfn-registry-optional-names',
    'scripts/refresh-registry-optional-names.ts'
  ),
  {
    path: rel(DOCS_SNAPSHOT_PATH),
    task: 'gen:cfn-docs-updates-not-supported',
    script: 'scripts/refresh-cfn-docs-updates-not-supported.ts',
    step: DOCS_REFRESH_STEP,
    remeasure: [],
  },
];
