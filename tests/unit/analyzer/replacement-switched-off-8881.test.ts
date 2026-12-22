/**
 * go-to-k/cdkd#8881 (recurrence of #8875): CloudFormation replaces a domain when an encryption
 * setting goes from true to false. Generated over every switch-off rule and every spelling of both
 * sides; the diff and the deploy's re-check of a value it resolved must give one verdict.
 */
import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const noop = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...noop, child: () => noop }) };
});

vi.mock('../../../src/provisioning/create-only-properties.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/provisioning/create-only-properties.js')>();
  const { CREATE_ONLY_PATHS_SNAPSHOT } = await import(
    '../../../src/provisioning/create-only-snapshot.generated.js'
  );
  return {
    ...actual,
    getCreateOnlyPropertyPaths: async (type: string) =>
      actual.withSpecReplacementPaths(type, CREATE_ONLY_PATHS_SNAPSHOT.get(type) ?? []),
  };
});

import { isCertainReplacement } from '../../../src/analyzer/replacement-certainty.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { resolvedCreateOnlyMove } from '../../../src/analyzer/diff-calculator/resolved-create-only-move.js';
import { ReplacementRulesRegistry } from '../../../src/analyzer/replacement-rules.js';
import { MEASURED_REMOVAL_REPLACEMENTS } from '../../../src/analyzer/replacement-rules/removal-arm.js';
import { raiseResolvedCreateOnlyReplacements } from '../../../src/deployment/deploy-engine/update/create-only-moves.js';
import { refuseStatefulPropertyReplacement } from '../../../src/deployment/deploy-engine/update-replace/preflight.js';
import { getCreateOnlyPropertyPaths } from '../../../src/provisioning/create-only-properties.js';
import type { ResourceChange, ResourceState, StackState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;

const rules = new ReplacementRulesRegistry();
const ES = 'AWS::Elasticsearch::Domain';
const OS = 'AWS::OpenSearchService::Domain';
const N2N = 'NodeToNodeEncryptionOptions';
const REST = 'EncryptionAtRestOptions';

const RULES = [...MEASURED_REMOVAL_REPLACEMENTS]
  .filter(([, row]) => row.switchedOff !== undefined)
  .map(([key, row]) => {
    const [type, block] = key.split('#') as [string, string];
    return { type, block, member: row.onlyWhenSet as string };
  });

async function diff(
  type: string,
  before: Bag,
  after: Bag,
  parameters?: Bag
): Promise<ResourceChange> {
  const state: StackState = {
    version: 1,
    stackName: 'Off8881',
    resources: { R: { physicalId: 'p-1', resourceType: type, properties: before, attributes: {} } },
    outputs: {},
    lastModified: 0,
  };
  const resolve = (value: unknown): Promise<unknown> => {
    const walk = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(walk);
      if (v === null || typeof v !== 'object') return v;
      const ref = (v as Bag)['Ref'];
      if (typeof ref === 'string') {
        if (parameters && Object.hasOwn(parameters, ref)) return parameters[ref];
        throw new Error('unresolvable until deploy');
      }
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    };
    return Promise.resolve().then(() => walk(value));
  };
  const changes = await new DiffCalculator().calculateDiff(
    state,
    { Resources: { R: { Type: type, Properties: after } } },
    parameters && resolve
  );
  return changes.get('R')!;
}

const replaces = (change: ResourceChange, key: string): boolean =>
  change.propertyChanges?.find((c) => c.path === key)?.requiresReplacement ?? false;

async function resolvedVerdict(type: string, key: string, before: unknown, after: unknown) {
  return resolvedCreateOnlyMove({
    rules,
    resourceType: type,
    key,
    current: before,
    desired: after,
    siblings: { oldProperties: { [key]: before }, newProperties: { [key]: after } },
    createOnlyPaths: await getCreateOnlyPropertyPaths(type),
    updatePolicy: undefined,
  });
}

const ABSENT = Symbol('absent');
const UNRESOLVED = { 'Fn::GetAtt': ['X', 'Y'] };
const ON = [true, 'true', 'True'];
const OFF = [false, 'false', 'False'];
const UNKNOWN = [UNRESOLVED, '***', null];

describe('switching an encryption setting off replaces the domain (go-to-k/cdkd#8881)', () => {
  it('covers both settings of both domain types, on blocks no hand rule decides', () => {
    expect(RULES.map((r) => `${r.type}#${r.block}.${r.member}`).sort()).toEqual(
      [ES, OS].flatMap((t) => [REST, N2N].map((b) => `${t}#${b}.Enabled`)).sort()
    );
    // A classified property never reaches the switch-off check.
    for (const { type, block } of RULES) expect(rules.isClassified(type, block)).toBe(false);
  });

  it.each(RULES)('$type $block: only a known on to a known off replaces', async ({ type, block, member }) => {
    const bag = (value: unknown): Bag => (value === ABSENT ? {} : { [member]: value });
    const all = [...ON, ...OFF, ...UNKNOWN, ABSENT];
    let replaced = 0;
    for (const from of all) {
      for (const to of all) {
        const expected = ON.includes(from as never) && OFF.includes(to as never);
        const [before, after] = [bag(from), bag(to)];
        const label = `${String(JSON.stringify(before))} -> ${String(JSON.stringify(after))}`;
        const change = await diff(type, { [block]: before }, { [block]: after });
        expect(replaces(change, block), label).toBe(expected);
        expect((await resolvedVerdict(type, block, before, after)).verdict === 'replace', label).toBe(
          expected
        );
        if (expected) replaced++;
      }
    }
    expect(replaced).toBe(ON.length * OFF.length);
  });

  it('the KMS key keeps its own verdict beside the switch', async () => {
    const rest = (Enabled: boolean, KmsKeyId?: string): Bag => ({
      [REST]: { Enabled, ...(KmsKeyId !== undefined && { KmsKeyId }) },
    });
    for (const [from, to, es, os] of [
      [rest(true, 'k1'), rest(true, 'k2'), true, false],
      [rest(true), rest(true, 'k1'), true, false],
      [rest(false), rest(true), false, false],
      [rest(true, 'k1'), rest(false, 'k1'), true, true],
      [rest(true, 'k1'), rest(false), true, true],
    ] as const) {
      const label = `${JSON.stringify(from)} -> ${JSON.stringify(to)}`;
      expect(replaces(await diff(ES, from, to), REST), `${ES} ${label}`).toBe(es);
      expect(replaces(await diff(OS, from, to), REST), `${OS} ${label}`).toBe(os);
    }
  });

  it('a known off beside a member only the deploy can resolve is still planned', async () => {
    const change = await diff(
      OS,
      { [REST]: { Enabled: true, KmsKeyId: 'k1' } },
      { [REST]: { Enabled: false, KmsKeyId: { Ref: 'NewKey' } } },
      {}
    );
    expect(replaces(change, REST)).toBe(true);
  });

  it.each([ES, OS])('%s: a parameter that resolves to "false" is planned as a replacement', async (type) => {
    const change = await diff(
      type,
      { [N2N]: { Enabled: 'true' } },
      { [N2N]: { Enabled: { Ref: 'Encrypt' } } },
      { Encrypt: 'false' }
    );
    expect(replaces(change, N2N)).toBe(true);
  });

  it.each([ES, OS])('%s: a value only the deploy resolves asks for approval before the update', async (type) => {
    const before = { [N2N]: { Enabled: true } };
    const template = { [N2N]: { Enabled: { Ref: 'Flag' } } };
    const run = async (resolved: unknown) => {
      const change = await diff(type, before, template, {});
      expect(replaces(change, N2N)).toBe(false);
      const approve = vi.fn().mockResolvedValue(true);
      await raiseResolvedCreateOnlyReplacements({
        engine: {
          diffCalculator: new DiffCalculator(),
          logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
          replacementRun: { replacedFromInPlaceRow: new Set<string>() },
        } as never,
        logicalId: 'R',
        resourceType: type,
        template: undefined,
        current: before,
        desired: { [N2N]: { Enabled: resolved } },
        change,
        templateProperties: template,
        judged: () => false,
        approve,
        declinedWhy: () => 'declined',
      });
      return { asked: approve.mock.calls.length, replaced: replaces(change, N2N) };
    };
    expect(await run('false')).toEqual({ asked: 1, replaced: true });
    expect(await run('true')).toEqual({ asked: 0, replaced: false });
  });

  it.each(RULES)('$type $block: an off read from a sibling this deploy updates waits for the deploy', async ({ type, block, member }) => {
    const child = 'AWS::CloudFormation::Stack';
    const run = async (value: unknown, stale: string) => {
      const state: StackState = {
        version: 1,
        stackName: 'Off8881',
        resources: {
          Child: {
            physicalId: 'c-1',
            resourceType: child,
            properties: { TemplateURL: 'old' },
            attributes: { 'Outputs.Flag': stale },
          },
          R: { physicalId: 'p-1', resourceType: type, properties: { [block]: { [member]: true } }, attributes: {} },
        },
        outputs: {},
        lastModified: 0,
      };
      const resolve = async (v: unknown): Promise<unknown> =>
        JSON.parse(
          JSON.stringify(v).replaceAll(
            JSON.stringify({ 'Fn::GetAtt': ['Child', 'Outputs.Flag'] }),
            JSON.stringify(stale)
          )
        );
      const changes = await new DiffCalculator().calculateDiff(
        state,
        {
          Resources: {
            Child: { Type: child, Properties: { TemplateURL: 'new' } },
            R: { Type: type, Properties: { [block]: { [member]: value, Note: { 'Fn::GetAtt': ['Child', 'Outputs.Flag'] } } } },
          },
        },
        resolve
      );
      return changes.get('R')!.propertyChanges!.find((pc) => pc.path === block)!;
    };
    const read = { 'Fn::GetAtt': ['Child', 'Outputs.Flag'] };
    const waiting = await run(read, 'false');
    expect(waiting.newValueKnownAfterDeploy).toBe(true);
    expect(waiting.requiresReplacement).toBe(false);
    expect(isCertainReplacement(waiting)).toBe(false);
    // The template states the off itself; only another member waits.
    const stated = await run(false, 'x');
    expect(stated.newValueKnownAfterDeploy).toBe(true);
    expect(stated.requiresReplacement).toBe(true);
  });

  it.each(RULES)('$type $block: refused without --force-stateful-recreation, as its removal is', async ({ type, block, member }) => {
    const before = { [block]: { [member]: true } };
    const attempt = async (after: Bag, forceStatefulRecreation: boolean) => {
      const change = await diff(type, before, after);
      try {
        refuseStatefulPropertyReplacement(
          { forceStatefulRecreation, replace: false, stackRegion: 'us-east-1' },
          {
            change,
            currentProps: before,
            currentResource: {
              physicalId: 'p-1',
              resourceType: type,
              properties: before,
              attributes: {},
            } as ResourceState,
            logicalId: 'R',
            oldResourceType: type,
            resourceType: type,
            typeChanged: false,
          }
        );
        return undefined;
      } catch (error) {
        return (error as Error).message;
      }
    };
    const off = { [block]: { [member]: false } };
    const refusal = await attempt(off, false);
    expect(refusal).toContain(`immutable property changed: ${block}`);
    expect(refusal).toContain('--force-stateful-recreation');
    expect(refusal).toBe(await attempt({}, false));
    expect(await attempt(off, true)).toBeUndefined();
  });
});
