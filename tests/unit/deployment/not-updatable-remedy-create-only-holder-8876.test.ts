/**
 * go-to-k/cdkd#8876: a `NotUpdatable` refusal said CloudFormation replaces the resource for a
 * change that touches no create-only member of the template (MSK `EncryptionInfo`, which
 * CloudFormation updates in place). Generated over every type with a nested create-only path.
 */
import { describe, it, expect, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({ cloudFormation: { send: vi.fn() } }),
}));
vi.mock('../../../src/utils/logger.js', () => {
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...log, child: () => log }) };
});

import { notUpdatableRemedy } from '../../../src/deployment/deploy-engine/update-in-place/update-failure-remedy.js';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';

type Bag = Record<string, unknown>;
const REPLACES = 'CloudFormation replaces the resource for such a change';
const IN_PLACE = 'CloudFormation may apply this change in place';

const remedy = (
  resourceType: string,
  properties: Bag,
  desiredProperties: Bag,
  createOnlyPaths: ReadonlyArray<readonly string[]> | undefined
): string =>
  notUpdatableRemedy({
    logicalId: 'R',
    resourceType,
    stackName: 'S',
    changedProperties: new Set(
      [...Object.keys(properties), ...Object.keys(desiredProperties)].filter(
        (key) => JSON.stringify(properties[key]) !== JSON.stringify(desiredProperties[key])
      )
    ),
    createOnlyPaths,
    record: { physicalId: 'p', resourceType, properties } as never,
    desiredProperties,
    updateReplacePolicy: undefined,
    nestedChild: false,
  });

const nested = (path: readonly string[], value: unknown): unknown =>
  path.reduceRight<unknown>((inner, segment) => (segment === '*' ? [inner] : { [segment]: inner }), value);

const population = [...CREATE_ONLY_PATHS_SNAPSHOT].flatMap(([type, paths]) => {
  const whole = new Set(paths.filter((p) => p.length === 1).map((p) => p[0]!));
  return paths
    .filter((p) => p.length > 1 && !whole.has(p[0]!))
    // cdkd's plan replaces on any change under an array path, so no in-place update is refused.
    .filter((p) => !paths.some((q) => q[0] === p[0] && q.includes('*')))
    .map((path) => ({ type, path, name: path.join('.'), paths }));
});

describe('NotUpdatable remedy without evidence of a replacement (go-to-k/cdkd#8876)', () => {
  it('covers a population that is not empty', () => {
    expect(new Set(population.map((p) => p.type)).size).toBeGreaterThanOrEqual(75);
  });

  it.each(population)('$type $name: claims a replacement only when that member changes', ({ type, path, paths }) => {
    const key = path[0]!;
    const old = { [key]: { CdkdWritable: 'a' } };
    const text = remedy(type, old, {}, paths);
    // A type with cdkd's own conditional rule says so in that rule's words.
    if (!text.includes("which cdkd's replacement rule for it applies in place")) {
      expect(text).toContain(IN_PLACE);
    }
    expect(text).not.toContain('CloudFormation replaces');
    expect(text).not.toContain('as CloudFormation does');
    const [, ...rest] = path;
    const changed = remedy(type, { [key]: nested(rest, 'a') }, { [key]: nested(rest, 'b') }, paths);
    expect(changed).toContain(REPLACES);
  });

  it('keeps the replacement wording when the create-only paths are unknown or name no member', () => {
    for (const paths of [undefined, [], [['Other', 'Member']]]) {
      expect(remedy('AWS::MSK::Cluster', { EncryptionInfo: { A: 1 } }, {}, paths)).toContain(REPLACES);
    }
  });
});
