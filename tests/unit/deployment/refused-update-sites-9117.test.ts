/** go-to-k/cdkd#9117: a refusal the plan can foresee is planned, and one it cannot says why. */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vite-plus/test';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { REFUSED_IN_PLACE_UPDATES } from '../../../src/deployment/refused-in-place-update-rows.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { CONTENDED_CASE_TIMEOUT_MS } from '../../contended-case-timeout.js';
import { findRefusalSites, provisioningSources } from './_refusal-sites.js';
import { VERDICTS, type Planned } from './_refusal-verdicts.js';

vi.mock('../../../src/provisioning/describe-type.js', async (original) => ({
  ...(await original<typeof import('../../../src/provisioning/describe-type.js')>()),
  scheduleDescribeType: () => ({
    promise: Promise.reject(new Error('offline')),
    promote: () => undefined,
    cancel: () => false,
  }),
}));

async function replaces(type: string, [property, ...values]: Planned): Promise<boolean> {
  const [before, after] = values.length === 0 ? ['aaaa', 'bbbb'] : values;
  const bag = (value: unknown) => (value === undefined ? { X: 'x' } : { X: 'x', [property]: value });
  const state = {
    version: 19,
    stackName: 'S',
    region: 'us-east-1',
    resources: {
      R: {
        physicalId: 'p',
        resourceType: type,
        properties: bag(before),
        attributes: {},
        dependencies: [],
        provisionedBy: 'sdk',
      },
    },
    outputs: {},
    lastModified: 0,
  } as unknown as StackState;
  const template = {
    Resources: { R: { Type: type, Properties: bag(after) } },
  } as unknown as CloudFormationTemplate;
  const changes = await new DiffCalculator().calculateDiff(state, template, (value: unknown) =>
    Promise.resolve(value)
  );
  return changes.get('R')?.propertyChanges?.some((pc) => pc.requiresReplacement) === true;
}

function schemaProperties(type: string): string[] {
  const file = `tests/fixtures/cfn-schemas/${type.replaceAll('::', '-')}.json`;
  const schema = JSON.parse(readFileSync(file, 'utf8')) as Record<string, string[]>;
  return schema['properties']!.filter((name) => !schema['readOnlyProperties']!.includes(name));
}

describe('refusals of an in-place update (go-to-k/cdkd#9117)', { timeout: CONTENDED_CASE_TIMEOUT_MS }, () => {
  const judge = (files: ReadonlyMap<string, string>) => {
    const found = new Map<string, string[]>();
    for (const { where, text } of findRefusalSites(files)) {
      found.set(where, [...(found.get(where) ?? []), text]);
    }
    const unjudged = [...found]
      .filter(([where, texts]) => VERDICTS[where]?.length !== texts.length)
      .map(([where, texts]) => `${where}: ${VERDICTS[where]?.length ?? 0} verdict(s) for\n  ${texts.join('\n  ')}`);
    return { unjudged, stale: Object.keys(VERDICTS).filter((where) => !found.has(where)) };
  };

  it('has a verdict for every one', () => {
    const { unjudged, stale } = judge(provisioningSources());
    expect(
      unjudged,
      'Add the missing row to refused-in-place-update-rows.ts, or say here why the plan cannot tell.'
    ).toEqual([]);
    expect(stale).toEqual([]);
  });

  it.each([
    [
      'a refusal in a new function',
      'providers/iam-role/update.ts',
      "export function added() { throw new ResourceUpdateNotSupportedError('T', 'L', 'no'); }",
      'providers/iam-role/update.ts#added: 0 verdict(s)',
    ],
    [
      'a new caller of a shared refusing helper',
      'providers/ec2/vpc.ts',
      'export function added() { refuseCcGroupRevertChangingRules(); }',
      'providers/ec2/vpc.ts#added: 0 verdict(s)',
    ],
  ])('fails on %s added to a real source', (_name, file, code, expected) => {
    const files = provisioningSources();
    const source = files.get(file);
    if (source === undefined) throw new Error(`${file} is gone`);
    files.set(file, `${source}\n${code}\n`);
    const { unjudged } = judge(files);
    expect(unjudged).toHaveLength(1);
    expect(unjudged[0]).toContain(expected);
  });

  it('names only rows the table has', () => {
    const table = new Set(
      [...REFUSED_IN_PLACE_UPDATES].flatMap(([type, list]) => list.map(({ property }) => `${type}#${property}`))
    );
    const named = Object.values(VERDICTS)
      .flat()
      .flatMap((verdict) => ('rows' in verdict ? verdict.rows : []));
    expect(named.filter((name) => !table.has(name))).toEqual([]);
  });

  const claims = Object.entries(VERDICTS).flatMap(([where, verdicts]) =>
    verdicts.flatMap((verdict) => {
      const types = 'type' in verdict ? [verdict.type ?? []].flat() : [];
      return types.flatMap((type) => {
        const listed = 'replaced' in verdict ? (verdict.replaced ?? []) : [];
        const except = 'replacedExcept' in verdict ? verdict.replacedExcept : undefined;
        const others = except
          ? schemaProperties(type)
              .filter((name) => !except.includes(name))
              .map((name): Planned => [name])
          : [];
        return [...listed, ...others].map((change) => [where, type, change[0], change] as const);
      });
    })
  );

  it.each(claims)('%s: the diff replaces %s for %s', async (_where, type, _property, change) => {
    expect(await replaces(type, change)).toBe(true);
  });

  it('finds a new refusal, and a new caller of a helper that only refuses', () => {
    const source = (body: string) => new Map([['x.ts', body]]);
    const refusal = "new ResourceUpdateNotSupportedError('T', id, 'no')";
    const count = (body: string) => findRefusalSites(source(body)).length;
    expect(count(`function update() { throw ${refusal}; }`)).toBe(1);
    expect(count(`function update() { if (a) throw ${refusal}; throw ${refusal}; }`)).toBe(2);
    const helper = `const refuse = (): never => { throw ${refusal}; };`;
    expect(count(`function update() { ${helper} refuse(); }`)).toBe(1);
    expect(count(`function update() { ${helper} refuse(); refuse(); }`)).toBe(2);
  });
});
