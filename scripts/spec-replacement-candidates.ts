/**
 * The spec's replacement flag is not authoritative (many such rows update in place), so each
 * candidate needs a verdict.
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSpec, type SpecResource, type SpecTypeDefinition } from './gen-getatt-attributes.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SNAPSHOT = resolve(repoRoot, 'tests/fixtures/cfn-registry-create-only-paths.json');
const DOCS_SNAPSHOT = resolve(repoRoot, 'tests/fixtures/cfn-docs-updates-not-supported.json');

const MAX_DEPTH = 6;

export const SKIP_REASONS = {
  'sam-transform':
    'an AWS::Serverless type: the SAM transform expands it before any deploy, so cdkd never sees it',
  'no-registry-schema':
    'no public registry schema bundle the refresh reads (us-east-1 and its fallback regions) carries it; ' +
    'a retired service, or one the bundles do not publish',
} as const;

export const SPEC_TYPES_WITHOUT_REGISTRY_SCHEMA: ReadonlyMap<string, keyof typeof SKIP_REASONS> =
  new Map([
  ['AWS::Serverless::Api', 'sam-transform'],
  ['AWS::Serverless::Application', 'sam-transform'],
  ['AWS::Serverless::Function', 'sam-transform'],
  ['AWS::Serverless::HttpApi', 'sam-transform'],
  ['AWS::Serverless::LayerVersion', 'sam-transform'],
  ['AWS::Serverless::SimpleTable', 'sam-transform'],
  ['AWS::Serverless::StateMachine', 'sam-transform'],
  ['AWS::AuditManager::AssessmentFramework', 'no-registry-schema'],
  ['AWS::CDK::Metadata', 'no-registry-schema'],
  ['AWS::EC2::SecondaryNetwork', 'no-registry-schema'],
  ['AWS::IoTEvents::AlarmModel', 'no-registry-schema'],
  ['AWS::IoTEvents::DetectorModel', 'no-registry-schema'],
  ['AWS::IoTEvents::Input', 'no-registry-schema'],
  ['AWS::IoTFleetHub::Application', 'no-registry-schema'],
  ['AWS::LicenseManagerUserSubscriptions::LicenseServerEndpoint', 'no-registry-schema'],
  ['AWS::LookoutMetrics::Alert', 'no-registry-schema'],
  ['AWS::LookoutMetrics::AnomalyDetector', 'no-registry-schema'],
  ['AWS::LookoutVision::Project', 'no-registry-schema'],
  ['AWS::NimbleStudio::LaunchProfile', 'no-registry-schema'],
  ['AWS::NimbleStudio::StreamingImage', 'no-registry-schema'],
  ['AWS::NimbleStudio::StudioComponent', 'no-registry-schema'],
  ['AWS::OpsWorks::App', 'no-registry-schema'],
  ['AWS::OpsWorks::ElasticLoadBalancerAttachment', 'no-registry-schema'],
  ['AWS::OpsWorks::Instance', 'no-registry-schema'],
  ['AWS::OpsWorks::Layer', 'no-registry-schema'],
  ['AWS::OpsWorks::Stack', 'no-registry-schema'],
  ['AWS::OpsWorks::UserProfile', 'no-registry-schema'],
  ['AWS::OpsWorks::Volume', 'no-registry-schema'],
  ['AWS::OpsWorksCM::Server', 'no-registry-schema'],
  ]);

export interface SpecReplacementCandidate {
  readonly type: string;
  readonly path: readonly string[];
  readonly spec: 'yes' | 'maybe' | 'not-supported';
  readonly flag?: true;
}

export type DocsNotSupported = (type: string, struct: string | undefined, property: string) => boolean;

export function docsPageSlug(type: string, struct: string | undefined): string {
  const [, service, resource] = type.split('::');
  const base = `${service}-${resource}`.toLowerCase();
  return struct === undefined
    ? `aws-resource-${base}`
    : `aws-properties-${base}-${struct.toLowerCase()}`;
}

export function readDocsNotSupportedSnapshot(): ReadonlyMap<string, ReadonlySet<string>> {
  const parsed = JSON.parse(readFileSync(DOCS_SNAPSHOT, 'utf8')) as {
    pages?: Record<string, string[]>;
  };
  if (!parsed.pages || Object.keys(parsed.pages).length === 0) {
    throw new Error(`${DOCS_SNAPSHOT}: no pages`);
  }
  return new Map(Object.entries(parsed.pages).map(([slug, names]) => [slug, new Set(names)]));
}

export function docsNotSupportedFrom(
  pages: ReadonlyMap<string, ReadonlySet<string>>
): DocsNotSupported {
  return (type, struct, property) => pages.get(docsPageSlug(type, struct))?.has(property) ?? false;
}

export function candidateKey(type: string, path: readonly string[]): string {
  return `${type}#${path.join('.')}`;
}

export function readRegistryCreateOnlySnapshot(): ReadonlyMap<string, readonly (readonly string[])[]> {
  const parsed = JSON.parse(readFileSync(SNAPSHOT, 'utf8')) as {
    types?: Record<string, string[][]>;
  };
  if (!parsed.types || Object.keys(parsed.types).length === 0) {
    throw new Error(`${SNAPSHOT}: no types`);
  }
  return new Map(Object.entries(parsed.types));
}

interface SpecTypeDefinitionNamed extends SpecTypeDefinition {
  name?: unknown;
}

interface SpecType {
  type?: unknown;
  reference?: { $ref?: unknown };
  element?: SpecType;
}

interface SpecProperty {
  causesReplacement?: unknown;
  type?: SpecType;
}

function memberRef(type: SpecType | undefined): { ref: unknown; through: boolean } {
  if (type?.type === 'ref') return { ref: type.reference?.$ref, through: false };
  if ((type?.type === 'array' || type?.type === 'map') && type.element?.type === 'ref') {
    return { ref: type.element.reference?.$ref, through: true };
  }
  return { ref: undefined, through: false };
}

export function deriveCandidates(
  resources: Iterable<SpecResource>,
  typeDefinitions: ReadonlyMap<string, SpecTypeDefinition>,
  createOnly: ReadonlyMap<string, readonly (readonly string[])[]>,
  docsNotSupported: DocsNotSupported = () => false
): SpecReplacementCandidate[] {
  const out: SpecReplacementCandidate[] = [];
  const seen = new Set<string>();
  for (const resource of resources) {
    const type = resource.cloudFormationType;
    if (typeof type !== 'string' || seen.has(type)) continue;
    seen.add(type);
    const schemaPaths = createOnly.get(type);
    if (schemaPaths === undefined) continue;
    const covered = (path: readonly string[]): boolean =>
      schemaPaths.some(
        (co) => co.length <= path.length && co.every((segment, i) => segment === path[i])
      );
    const walk = (
      properties: unknown,
      prefix: readonly string[],
      struct: string | undefined
    ): void => {
      if (properties === null || typeof properties !== 'object') return;
      for (const name of Object.keys(properties).sort()) {
        const property = (properties as Record<string, SpecProperty>)[name]!;
        const path = [...prefix, name];
        if (covered(path)) continue;
        const causes = property.causesReplacement;
        const spec =
          causes === 'yes' || causes === 'maybe'
            ? causes
            : docsNotSupported(type, struct, name)
              ? 'not-supported'
              : undefined;
        if (spec !== undefined) {
          out.push({ type, path, spec, ...(property.type?.type === 'boolean' && { flag: true }) });
        }
        if (spec === 'yes' || path.length >= MAX_DEPTH) continue;
        // Array and map rows cannot be compared per element, so they may never be `replace`.
        const { ref, through } = memberRef(property.type);
        const definition: SpecTypeDefinitionNamed | undefined =
          typeof ref === 'string' ? typeDefinitions.get(ref) : undefined;
        if (definition) {
          walk(
            definition.properties,
            through ? [...path, '*'] : path,
            typeof definition.name === 'string' ? definition.name : undefined
          );
        }
      }
    };
    walk(resource.properties, [], undefined);
  }
  return out.sort((a, b) =>
    candidateKey(a.type, a.path) < candidateKey(b.type, b.path) ? -1 : 1
  );
}

export function docsPageSlugsOfSpec(
  resources: Iterable<SpecResource>,
  typeDefinitions: ReadonlyMap<string, SpecTypeDefinition>
): Set<string> {
  const out = new Set<string>();
  for (const resource of resources) {
    const type = resource.cloudFormationType;
    if (typeof type !== 'string') continue;
    out.add(docsPageSlug(type, undefined));
    const visited = new Set<string>();
    const walk = (properties: unknown): void => {
      if (properties === null || typeof properties !== 'object') return;
      for (const property of Object.values(properties as Record<string, SpecProperty>)) {
        const { ref } = memberRef(property.type);
        if (typeof ref !== 'string' || visited.has(ref)) continue;
        visited.add(ref);
        const definition: SpecTypeDefinitionNamed | undefined = typeDefinitions.get(ref);
        if (typeof definition?.name === 'string') out.add(docsPageSlug(type, definition.name));
        walk(definition?.properties);
      }
    };
    walk(resource.properties);
  }
  return out;
}

export function loadSpecReplacementCandidates(): {
  candidates: SpecReplacementCandidate[];
  specVersion: string;
  typesWithoutSchema: string[];
} {
  const { resources, typeDefinitions, version } = loadSpec();
  const snapshot = readRegistryCreateOnlySnapshot();
  const specTypes = new Set(
    resources.map((r) => r.cloudFormationType).filter((t): t is string => typeof t === 'string')
  );
  return {
    candidates: deriveCandidates(
      resources,
      typeDefinitions,
      snapshot,
      docsNotSupportedFrom(readDocsNotSupportedSnapshot())
    ),
    specVersion: version,
    typesWithoutSchema: [...specTypes].filter((t) => !snapshot.has(t)).sort(),
  };
}
