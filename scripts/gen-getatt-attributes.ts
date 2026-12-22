/**
 * Match whole names only: certifying a dotted attribute's container would persist sibling
 * credentials in clear text.
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, '..');
export const OUT_FILE = resolve(repoRoot, 'src/provisioning/getatt-attributes.generated.ts');
const SPEC_PACKAGE = '@aws-cdk/aws-service-spec';
const PRINT_WIDTH = 100;

/**
 * Certifying persists the value in clear text, so an attribute that can hold a secret must stay
 * excluded.
 */
export const EXCLUDED: ReadonlyMap<string, string> = new Map([
  [
    'AWS::SSM::Parameter.Value',
    'GetParameter returns the plaintext a dynamic reference or NoEcho Ref deployed; ' +
      'ssm-parameter-provider.ts records Value only for a plain literal, and the ' +
      'Cloud Control route has no such guard',
  ],
]);

export const SECRET_NAME_PATTERN = /pass|secret|token|key|cred|value|private|auth|cert/i;

export interface SecretNameReview {
  matched: readonly string[];
  reason: string;
}

export const SECRET_NAME_ALLOWED: ReadonlyMap<string, SecretNameReview> = new Map([
  [
    'AWS::CodeArtifact::Domain.EncryptionKey',
    { matched: ['EncryptionKey'], reason: 'the KMS key ARN, not key material' },
  ],
  [
    'AWS::Events::EventBus.Policy',
    { matched: ['<json>@Policy'], reason: 'the bus resource policy document; no credential' },
  ],
  [
    'AWS::MediaLive::Input.Sources',
    {
      matched: ['Sources[].PasswordParam'],
      reason: 'the NAME of the SSM parameter holding the password, not the password',
    },
  ],
  [
    'AWS::RedshiftServerless::Workgroup.Workgroup',
    {
      matched: [
        'Workgroup.ConfigParameters[].ParameterKey',
        'Workgroup.ConfigParameters[].ParameterValue',
        'Workgroup.Endpoint.VpcEndpoints[].NetworkInterfaces[].PrivateIpAddress',
      ],
      reason:
        'ParameterKey / ParameterValue are session settings and PrivateIpAddress an ENI ' +
        'address; no credential',
    },
  ],
]);

export interface SpecResource {
  cloudFormationType?: unknown;
  attributes?: unknown;
  properties?: unknown;
}

export interface SpecTypeDefinition {
  $id?: unknown;
  properties?: unknown;
}

export interface DeriveOptions {
  excluded?: ReadonlyMap<string, string>;
  secretNameAllowed?: ReadonlyMap<string, SecretNameReview>;
  typeDefinitions: ReadonlyMap<string, SpecTypeDefinition>;
}

function objectKeys(value: unknown): string[] {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? Object.keys(value)
    : [];
}

function fieldType(entries: unknown, name: string): unknown {
  const entry = (entries as Record<string, { type?: unknown } | undefined>)[name];
  return entry?.type;
}

export function normalizeSpecType(type: unknown): unknown {
  if (type === null || typeof type !== 'object') return type;
  const t = type as { type?: unknown; element?: unknown; reference?: unknown; types?: unknown };
  const out: Record<string, unknown> = { type: t.type };
  if (t.element !== undefined) out['element'] = normalizeSpecType(t.element);
  if (t.reference !== undefined) out['reference'] = t.reference;
  if (Array.isArray(t.types)) out['types'] = t.types.map(normalizeSpecType);
  return out;
}

export interface ValueShape {
  members: string[];
  opaque: string[];
  unresolved: string[];
  memberDocs?: Map<string, string>;
}

export function describeValueShape(
  type: unknown,
  typeDefinitions: ReadonlyMap<string, SpecTypeDefinition>,
  path: string,
  shape: ValueShape = { members: [], opaque: [], unresolved: [] },
  ancestors: Set<string> = new Set()
): ValueShape {
  if (type === null || typeof type !== 'object') return shape;
  const t = type as {
    type?: unknown;
    element?: unknown;
    reference?: { $ref?: unknown };
    types?: unknown;
  };
  if (t.type === 'map' || t.type === 'json') shape.opaque.push(`<${String(t.type)}>@${path}`);
  if (t.element !== undefined) {
    const step = t.type === 'map' ? '{}' : '[]';
    describeValueShape(t.element, typeDefinitions, `${path}${step}`, shape, ancestors);
  }
  if (Array.isArray(t.types)) {
    for (const member of t.types) {
      describeValueShape(member, typeDefinitions, path, shape, ancestors);
    }
  }
  const ref = t.reference?.$ref;
  if (typeof ref === 'string' && !ancestors.has(ref)) {
    const definition = typeDefinitions.get(ref);
    if (!definition) {
      if (!shape.unresolved.includes(ref)) shape.unresolved.push(ref);
      return shape;
    }
    ancestors.add(ref);
    for (const name of objectKeys(definition.properties)) {
      const memberPath = `${path}.${name}`;
      shape.members.push(memberPath);
      const doc = (definition.properties as Record<string, { documentation?: unknown }>)[name]
        ?.documentation;
      if (typeof doc === 'string') (shape.memberDocs ??= new Map()).set(memberPath, doc);
      describeValueShape(
        fieldType(definition.properties, name),
        typeDefinitions,
        memberPath,
        shape,
        ancestors
      );
    }
    ancestors.delete(ref);
  }
  return shape;
}

/**
 * Types must be equal: import records the property-shaped model value, but `Fn::GetAtt` returns
 * the attribute's shape.
 */
export function deriveWritableGetAttAttributes(
  resources: Iterable<SpecResource>,
  options: DeriveOptions
): Map<string, string[]> {
  return deriveGetAttTables(resources, options).certified;
}

export interface GetAttTables {
  certified: Map<string, string[]>;
  /**
   * Import masks these; deploy must keep them, since templates CloudFormation accepts read them
   * (DocDB cluster `Port`).
   */
  shapeMismatched: Map<string, string[]>;
}

/**
 * The secret-name guard must cover both tables: either one puts a value in `state.json` in clear
 * text.
 */
export function deriveGetAttTables(
  resources: Iterable<SpecResource>,
  options: DeriveOptions
): GetAttTables {
  const excluded = options.excluded ?? EXCLUDED;
  const secretNameAllowed = options.secretNameAllowed ?? SECRET_NAME_ALLOWED;
  const typeDefinitions = options.typeDefinitions;
  const usedExcluded = new Set<string>();
  const usedAllowed = new Set<string>();
  const unreviewed: string[] = [];
  const unresolved: string[] = [];
  const changedReviews: string[] = [];
  const table = new Map<string, Set<string>>();
  const mismatched = new Map<string, Set<string>>();
  for (const resource of resources) {
    const type = resource.cloudFormationType;
    if (typeof type !== 'string') continue;
    const properties = new Set(objectKeys(resource.properties));
    for (const attribute of objectKeys(resource.attributes)) {
      if (!properties.has(attribute)) continue;
      const key = `${type}.${attribute}`;
      if (excluded.has(key)) {
        usedExcluded.add(key);
        continue;
      }
      const attributeType = JSON.stringify(
        normalizeSpecType(fieldType(resource.attributes, attribute))
      );
      const propertyType = JSON.stringify(
        normalizeSpecType(fieldType(resource.properties, attribute))
      );
      const shape = describeValueShape(
        fieldType(resource.properties, attribute),
        typeDefinitions,
        attribute
      );
      for (const ref of shape.unresolved) unresolved.push(`${key} ($ref ${ref})`);
      const matched = [
        ...new Set([
          ...[attribute, ...shape.members].filter((path) =>
            SECRET_NAME_PATTERN.test(path.slice(path.lastIndexOf('.') + 1))
          ),
          ...shape.opaque,
        ]),
      ].sort();
      if (matched.length > 0) {
        const review = secretNameAllowed.get(key);
        if (!review) {
          unreviewed.push(`${key} [${matched.join(', ')}]`);
        } else {
          usedAllowed.add(key);
          const reviewed = [...new Set(review.matched)].sort();
          if (reviewed.join('\n') !== matched.join('\n')) {
            changedReviews.push(
              `SECRET_NAME_ALLOWED entry ${key} was reviewed for [${reviewed.join(', ')}] ` +
                `but the spec now yields [${matched.join(', ')}]: review the difference`
            );
          }
        }
      }
      const target = attributeType === propertyType ? table : mismatched;
      let names = target.get(type);
      if (!names) {
        names = new Set();
        target.set(type, names);
      }
      names.add(attribute);
    }
  }
  const problems: string[] = [];
  for (const key of unreviewed.sort()) {
    problems.push(
      `${key} (or a member of its value) reads like a secret, or holds a free-form map / json: ` +
        'add it to EXCLUDED, or to SECRET_NAME_ALLOWED with the matched set and what the value is'
    );
  }
  problems.push(...changedReviews.sort());
  for (const entry of unresolved.sort()) {
    problems.push(`${entry} has no type definition, so its members were not checked`);
  }
  for (const key of [...excluded.keys()].filter((k) => !usedExcluded.has(k)).sort()) {
    problems.push(`EXCLUDED entry ${key} no longer names a writable attribute in the spec`);
  }
  for (const key of [...secretNameAllowed.keys()].filter((k) => !usedAllowed.has(k)).sort()) {
    problems.push(`SECRET_NAME_ALLOWED entry ${key} is no longer in the table`);
  }
  if (problems.length > 0) {
    throw new Error(`gen-getatt-attributes:\n  ${problems.join('\n  ')}`);
  }
  const sort = (from: Map<string, Set<string>>): Map<string, string[]> => {
    const sorted = new Map<string, string[]>();
    for (const type of [...from.keys()].sort()) sorted.set(type, [...from.get(type)!].sort());
    return sorted;
  };
  return { certified: sort(table), shapeMismatched: sort(mismatched) };
}

function quote(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

export function renderGetAttAttributesModule(
  table: ReadonlyMap<string, readonly string[]>,
  specVersion: string,
  shapeMismatched: ReadonlyMap<string, readonly string[]> = new Map()
): string {
  const lines: string[] = [
    `// GENERATED by scripts/gen-getatt-attributes.ts from ${SPEC_PACKAGE} ${specVersion}. Do not edit.`,
    '// Regenerate with `vp run gen:getatt-attributes`.',
    '',
    '/**',
    ' * Per resource type, the undotted `Fn::GetAtt` attribute names that',
    ' * are ALSO writable properties, so the registry schema (`readOnlyProperties`)',
    ' * does not certify them. See `getTopLevelAttributeNames` in',
    ' * `read-only-properties.ts` for the reader and issue #3735 for why.',
    ' */',
    'export const WRITABLE_GETATT_ATTRIBUTES: Readonly<Record<string, readonly string[]>> = {',
  ];
  const entries = (from: ReadonlyMap<string, readonly string[]>): void => {
    for (const [type, names] of from) {
      const single = `  ${quote(type)}: [${names.map(quote).join(', ')}],`;
      if (single.length <= PRINT_WIDTH) {
        lines.push(single);
      } else {
        lines.push(`  ${quote(type)}: [`);
        for (const name of names) lines.push(`    ${quote(name)},`);
        lines.push('  ],');
      }
    }
  };
  entries(table);
  lines.push('};', '');
  // Emit even when empty: the runtime imports this export.
  {
    lines.push(
      '/**',
      ' * Writable `Fn::GetAtt` attributes whose attribute and property value shapes',
      ' * differ. The import masks them; a Cloud Control DEPLOY records them, since a',
      ' * template CloudFormation accepts reads them. See issue #2925.',
      ' */',
      'export const SHAPE_MISMATCHED_GETATT_ATTRIBUTES: Readonly<Record<string, readonly string[]>> = {'
    );
    entries(shapeMismatched);
    lines.push('};', '');
  }
  return lines.join('\n');
}

export function loadSpec(): {
  resources: SpecResource[];
  typeDefinitions: Map<string, SpecTypeDefinition>;
  version: string;
} {
  const require = createRequire(import.meta.url);
  const pkgJsonPath = require.resolve(`${SPEC_PACKAGE}/package.json`);
  const version = (JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { version: string }).version;
  const db = JSON.parse(
    gunzipSync(readFileSync(resolve(dirname(pkgJsonPath), 'db.json.gz'))).toString('utf8')
  ) as {
    schema?: {
      resource?: { entities?: Record<string, SpecResource> };
      typeDefinition?: { entities?: Record<string, SpecTypeDefinition> };
    };
  };
  const entities = db.schema?.resource?.entities;
  if (!entities || typeof entities !== 'object') {
    throw new Error(`${SPEC_PACKAGE} ${version}: db.json.gz has no schema.resource.entities`);
  }
  const resources = Object.values(entities);
  if (resources.length === 0) {
    throw new Error(`${SPEC_PACKAGE} ${version}: no resource entities`);
  }
  const definitionEntities = db.schema?.typeDefinition?.entities;
  if (!definitionEntities || typeof definitionEntities !== 'object') {
    throw new Error(`${SPEC_PACKAGE} ${version}: db.json.gz has no schema.typeDefinition.entities`);
  }
  const typeDefinitions = new Map<string, SpecTypeDefinition>();
  for (const definition of Object.values(definitionEntities)) {
    if (typeof definition.$id === 'string') typeDefinitions.set(definition.$id, definition);
  }
  return { resources, typeDefinitions, version };
}

function main(): void {
  const { resources, typeDefinitions, version } = loadSpec();
  const { certified: table, shapeMismatched } = deriveGetAttTables(resources, { typeDefinitions });
  if (table.size === 0) {
    throw new Error(`${SPEC_PACKAGE} ${version}: derived an empty table`);
  }
  const rendered = renderGetAttAttributesModule(table, version, shapeMismatched);
  if (process.argv.includes('--check')) {
    let committed = '';
    try {
      committed = readFileSync(OUT_FILE, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (committed !== rendered) {
      process.stderr.write(
        `${OUT_FILE} is stale against ${SPEC_PACKAGE} ${version}. ` +
          'Run `vp run gen:getatt-attributes` and commit the result.\n'
      );
      process.exit(1);
    }
    process.stdout.write(`getatt-attributes: up to date (${table.size} types)\n`);
    return;
  }
  const tmp = `${OUT_FILE}.tmp`;
  writeFileSync(tmp, rendered);
  renameSync(tmp, OUT_FILE);
  process.stdout.write(`getatt-attributes: wrote ${table.size} types to ${OUT_FILE}\n`);
}

if (Boolean(process.argv[1]) && resolve(process.argv[1]!) === __filename) {
  main();
}
