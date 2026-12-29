import { relative, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CONDITIONAL_CREATE_ONLY_SNAPSHOT_PATH,
  CLOSED_OBJECTS_SNAPSHOT_PATH,
  NESTED_REQUIRED_SNAPSHOT_PATH,
  PROPERTY_SHAPES_SNAPSHOT_PATH,
  UNREACHED_NESTED_REQUIRED_SNAPSHOT_PATH,
  READ_ONLY_SNAPSHOT_PATH,
  SNAPSHOT_PATH as CREATE_ONLY_SNAPSHOT_PATH,
  HANDLERS_SNAPSHOT_PATH,
  REPLACEMENT_STRATEGIES_SNAPSHOT_PATH,
  TAG_SCHEMAS_SNAPSHOT_PATH,
  TOP_LEVEL_DEFAULTS_SNAPSHOT_PATH,
  TOP_LEVEL_DEPRECATED_SNAPSHOT_PATH,
  HANDLER_TIMEOUTS_SNAPSHOT_PATH,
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

export const REGISTRY_REFRESH_STEP = 'Refresh fixtures from the public schema bundle';
export const DOCS_REFRESH_STEP = "Refresh the reference's not-updatable capture";

export interface RefreshCapture {
  readonly path: string;
  readonly task: string;
  readonly script: string;
  readonly step: string;
  readonly remeasure: readonly string[];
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
  registry(CONDITIONAL_CREATE_ONLY_SNAPSHOT_PATH, CREATE_ONLY_TASK, CREATE_ONLY_SCRIPT),
  registry(READ_ONLY_SNAPSHOT_PATH, CREATE_ONLY_TASK, CREATE_ONLY_SCRIPT),
  registry(
    TOP_LEVEL_REQUIRED_SNAPSHOT_PATH,
    CREATE_ONLY_TASK,
    CREATE_ONLY_SCRIPT,
    [MEASURE_TOP_LEVEL_REQUIRED],
    [MEASURE_UNDECLARED]
  ),
  registry(TOP_LEVEL_PROPERTIES_SNAPSHOT_PATH, CREATE_ONLY_TASK, CREATE_ONLY_SCRIPT, [MEASURE_UNDECLARED]),
  registry(NESTED_REQUIRED_SNAPSHOT_PATH, CREATE_ONLY_TASK, CREATE_ONLY_SCRIPT, [MEASURE_UNDECLARED]),
  registry(UNREACHED_NESTED_REQUIRED_SNAPSHOT_PATH, CREATE_ONLY_TASK, CREATE_ONLY_SCRIPT),
  registry(CLOSED_OBJECTS_SNAPSHOT_PATH, CREATE_ONLY_TASK, CREATE_ONLY_SCRIPT, [MEASURE_UNDECLARED]),
  registry(PROPERTY_SHAPES_SNAPSHOT_PATH, CREATE_ONLY_TASK, CREATE_ONLY_SCRIPT, [MEASURE_PROPERTY_SHAPE]),
  registry(TOP_LEVEL_DEFAULTS_SNAPSHOT_PATH, CREATE_ONLY_TASK, CREATE_ONLY_SCRIPT),
  registry(TOP_LEVEL_DEPRECATED_SNAPSHOT_PATH, CREATE_ONLY_TASK, CREATE_ONLY_SCRIPT),
  registry(PRIMARY_IDENTIFIERS_SNAPSHOT_PATH, CREATE_ONLY_TASK, CREATE_ONLY_SCRIPT),
  registry(HANDLER_TIMEOUTS_SNAPSHOT_PATH, CREATE_ONLY_TASK, CREATE_ONLY_SCRIPT),
  registry(REPLACEMENT_STRATEGIES_SNAPSHOT_PATH, CREATE_ONLY_TASK, CREATE_ONLY_SCRIPT),
  registry(HANDLERS_SNAPSHOT_PATH, CREATE_ONLY_TASK, CREATE_ONLY_SCRIPT),
  registry(TAG_SCHEMAS_SNAPSHOT_PATH, CREATE_ONLY_TASK, CREATE_ONLY_SCRIPT),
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
