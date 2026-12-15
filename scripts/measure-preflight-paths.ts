/**
 * Recheck one type's supplemental CREATE change sets (#8310, #8330).
 * Prints the selected field of tests/fixtures/cfn-preflight-paths-measured.json.
 * See docs/schema-refresh-runbook.md. No change set is executed.
 */
import {
  CloudFormationClient,
  DeleteStackCommand,
  DescribeStacksCommand,
  waitUntilStackDeleteComplete,
  type OperationEvent,
} from '@aws-sdk/client-cloudformation';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { refusesKind, wrongKindProperties } from './measure-property-shape.ts';
import {
  buildProperties,
  CHUNK_BUDGET,
  foldEvents,
  planChunks,
  PROBE_KEY,
  runChangeSet,
  send,
  type TypeSites,
} from './measure-undeclared-and-nested-required.ts';

type Lists = Record<string, string[]>;
type Kind = 'array' | 'object';
type Probe = (properties: Record<string, unknown>) => Promise<readonly OperationEvent[]>;

function capture<T>(name: string, type: string): T {
  const path = new URL(`../tests/fixtures/cfn-${name}.json`, import.meta.url);
  const rows = (JSON.parse(readFileSync(path, 'utf8')) as { types: Record<string, T> }).types;
  if (!Object.hasOwn(rows, type)) throw new Error(`${name} has no row for ${type}`);
  return rows[type]!;
}

/** One verdict covers the exact sorted inputs only if every answer agrees. */
export function fingerprint(inputs: readonly unknown[]): { count: number; digest: string } {
  if (!inputs.length) throw new Error('No supplemental probes');
  return {
    count: inputs.length,
    digest: createHash('sha256').update(JSON.stringify(inputs)).digest('hex'),
  };
}

export async function measureShapes(
  shapes: Record<string, string>,
  original: { path: string; refused: boolean },
  probe: Probe
) {
  const rows = Object.entries(shapes)
    .filter(
      (row): row is [string, Kind] =>
        row[0] !== original.path && (row[1] === 'array' || row[1] === 'object')
    )
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [path, kind] of rows) {
    const events = await probe(wrongKindProperties(path, kind));
    const refused = refusesKind(events, path, kind);
    const failed = events.some(
      (e) => e.EventType === 'VALIDATION_ERROR' && e.ValidationFailureMode !== 'WARN'
    );
    if (refused !== original.refused || (!refused && failed)) {
      throw new Error(
        `${path}: unexpected validation result, review the type's property-shape verdict`
      );
    }
  }
  return { ...fingerprint(rows), refused: original.refused };
}

export async function measureSites(
  schema: Record<string, unknown>,
  sites: TypeSites,
  probe: Probe
) {
  // The first change set was already sent by measure-undeclared-and-nested-required.
  const [, ...rest] = planChunks(sites);
  for (const chunk of rest) {
    const { properties, unbuilt } = buildProperties(schema, sites, chunk);
    if (unbuilt.length) throw new Error(`Unbuilt sites: ${unbuilt.join(', ')}`);
    if (foldEvents(await probe(properties)).count !== 0) {
      throw new Error(`Validation failed at a previously unsent site: ${chunk.join(', ')}`);
    }
  }
  return {
    ...fingerprint(
      rest
        .flat()
        .sort()
        .map((path) => [path, [...(sites.required[path] ?? [])].sort(), sites.closed.has(path)])
    ),
    errors: 0,
  };
}

export async function measureCombinators(
  schema: Record<string, unknown>,
  paths: Lists,
  probe: Probe
) {
  const results: Record<string, { required: string[]; refused: boolean }> = {};
  const top = new Set(Array.isArray(schema['required']) ? schema['required'] : []);
  for (const [path, names] of Object.entries(paths)) {
    const { properties, unbuilt } = buildProperties(
      schema,
      { required: {}, closed: new Set(), topRequired: [] },
      [path]
    );
    if (unbuilt.length || !names.length) throw new Error(`Cannot probe ${path}`);
    delete properties[PROBE_KEY];
    const { count, required, other, unsupported } = foldEvents(await probe(properties));
    const refused = names.every((name) => required.get(path)?.has(name));
    // Keep the exact empty-block template. Some types report the omitted
    // top-level properties even when they name no missing member here.
    // Ignore only those known root errors, never a partial or truncated list.
    const rootOnly =
      count < CHUNK_BUDGET &&
      !other.size &&
      !unsupported.size &&
      required.size === 1 &&
      required.has('') &&
      [...required.get('')!].every((key) => top.has(key));
    if (!refused && count > 0 && !rootOnly) throw new Error(`No unambiguous verdict for ${path}`);
    results[path] = { required: [...names].sort(), refused };
  }
  if (!Object.keys(results).length) throw new Error('No combinator paths');
  return results;
}

async function readStack(cfn: CloudFormationClient, name: string) {
  try {
    const result = await cfn.send(new DescribeStacksCommand({ StackName: name }));
    return result.Stacks?.[0];
  } catch (error) {
    if (
      error instanceof Error &&
      error.name === 'ValidationError' &&
      error.message.includes('does not exist')
    ) {
      return undefined;
    }
    throw error;
  }
}

async function main(): Promise<void> {
  const [check, type] = process.argv.slice(2);
  if (!type || !check || !['shapes', 'sites', 'combinators'].includes(check)) {
    throw new Error('Pass shapes, sites or combinators followed by one registry type');
  }
  const cfn = new CloudFormationClient({ region: 'us-east-1', maxAttempts: 12 });
  const stack = `cdkd-measure-paths-${randomUUID()}`;
  let n = 0;
  let stopped = false;
  const stop = (): void => {
    stopped = true;
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const probe: Probe = async (properties) => {
    if (stopped) throw new Error('Measurement interrupted');
    if (n === 0 && (await readStack(cfn, stack))) throw new Error(`Occupied stack name ${stack}`);
    const events = await runChangeSet(cfn, stack, `probe${n++}`, type, properties);
    if (events === 'unrecognized') throw new Error(`Unrecognized type ${type}`);
    return events;
  };
  let result;
  try {
    if (check === 'shapes') {
      result = await measureShapes(
        capture('registry-property-shapes', type),
        capture('property-shape-measured', type),
        probe
      );
    } else {
      const { downloadSchemaBundle, readSchemaBundle } = await import('./refresh-cfn-schemas.mjs');
      const bundle = await downloadSchemaBundle(
        'https://schema.cloudformation.us-east-1.amazonaws.com/CloudformationSchema.zip'
      );
      const schema = [...readSchemaBundle(bundle).values()]
        .map((json) => JSON.parse(json) as Record<string, unknown>)
        .find((row) => row['typeName'] === type);
      if (!schema) throw new Error(`No schema for ${type}`);
      result =
        check === 'sites'
          ? await measureSites(
              schema,
              {
                required: capture<Lists | null>('registry-nested-required', type) ?? {},
                closed: new Set(Object.keys(capture<Lists>('registry-closed-objects', type))),
                topRequired: capture<string[][]>('registry-top-level-required', type).map(
                  (p) => p[0]!
                ),
              },
              probe
            )
          : await measureCombinators(
              schema,
              capture<{ combinator: Lists }>('registry-unreached-nested-required', type).combinator,
              probe
            );
    }
  } finally {
    const shell = n > 0 && (await readStack(cfn, stack));
    if (shell) {
      if (shell.StackStatus !== 'REVIEW_IN_PROGRESS' || !shell.StackId) {
        throw new Error(`Unexpected status for ${stack}: ${shell.StackStatus}`);
      }
      await send(cfn, new DeleteStackCommand({ StackName: shell.StackId }));
      await waitUntilStackDeleteComplete(
        { client: cfn, minDelay: 3, maxDelay: 10, maxWaitTime: 180 },
        { StackName: stack }
      );
    }
  }
  process.stdout.write(`${JSON.stringify({ type, [check]: result })}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
