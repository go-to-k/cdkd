import { describe, expect, it } from 'vite-plus/test';
import { CREATE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/create-only-snapshot.generated.js';
import {
  applyDefaultNameForFallback,
  fallbackNameRuleTypes,
  generatedNameFor,
  withStackScope,
} from '../../../src/provisioning/resource-name.js';

/**
 * go-to-k/cdkd#8063: VPC Lattice's Cloud Control handlers name an un-named
 * resource `random-<uuid>` on EACH invocation. Where the create re-invokes the
 * handler (a target group or a service, whose create settles asynchronously),
 * the second invocation re-sends the create under the same client token with
 * another name, and VPC Lattice refuses it: the create fails on every stack.
 * cdkd names those itself (`FALLBACK_NAME_RULES`).
 *
 * Every VPC Lattice type whose `Name` is create-only is classified below, so a
 * type the registry adds fails here until someone measures its un-named
 * Cloud Control create (`aws cloudcontrol create-resource` without `Name`).
 */
const NAMED_BY_CDKD = ['AWS::VpcLattice::Service', 'AWS::VpcLattice::TargetGroup'];
/** Measured 2026-12-11 (ap-northeast-1): the create succeeds under the handler's `random-<uuid>`. */
const NAMED_BY_HANDLER = [
  'AWS::VpcLattice::Listener',
  'AWS::VpcLattice::Rule',
  'AWS::VpcLattice::ServiceNetwork',
];
/** The schema requires `Name`: no create goes without one. */
const NAME_REQUIRED = ['AWS::VpcLattice::ResourceGateway'];

const latticeTypesWithCreateOnlyName = [...CREATE_ONLY_PATHS_SNAPSHOT.entries()]
  .filter(
    ([type, paths]) =>
      type.startsWith('AWS::VpcLattice::') &&
      paths.some((p) => p.length === 1 && p[0] === 'Name')
  )
  .map(([type]) => type)
  .sort();

const ID = '3f2c1d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
const scoped = <T>(stackName: string, fn: () => T): T =>
  withStackScope({ stackName, stackInstanceId: ID, nameGenerations: new Map() }, fn);

describe('VPC Lattice un-named creates (#8063)', () => {
  it('classifies every VPC Lattice type whose Name is create-only', () => {
    expect(latticeTypesWithCreateOnlyName).toEqual(
      [...NAMED_BY_CDKD, ...NAMED_BY_HANDLER, ...NAME_REQUIRED].sort()
    );
  });

  it('names exactly the types whose handler cannot', () => {
    const rules = fallbackNameRuleTypes().filter((t) => t.startsWith('AWS::VpcLattice::'));
    expect(rules.sort()).toEqual(NAMED_BY_CDKD);
  });

  // The schema's pattern refuses an upper-case letter, a leading, trailing or
  // doubled `-`, and the type's id prefix.
  it.each([
    ['AWS::VpcLattice::TargetGroup', 'tg-', 128],
    ['AWS::VpcLattice::Service', 'svc-', 40],
  ])('%s: the Cloud Control create fills a name its schema accepts', (type, refused, max) => {
    const pattern = new RegExp(
      `^(?!${refused})(?![-])(?!.*[-]$)(?!.*[-]{2})[a-z0-9-]{3,${max}}$`
    );
    for (const stackName of ['MyStack', 'My--Stack', 'tg-app', 'TG-App', 'svc-app', 'Svc-App', `S${'a'.repeat(127)}`]) {
      for (const logicalId of ['TargetGroup', 'Service', `Resource${'X'.repeat(200)}`]) {
        const filled = scoped(stackName, () => applyDefaultNameForFallback(logicalId, type, {}));
        const name = filled['Name'];
        expect(name, `${stackName}/${logicalId}`).toMatch(pattern);
        expect(name).toBe(scoped(stackName, () => generatedNameFor(type, logicalId)));
      }
    }
  });

  it('a declared name is kept as declared', () => {
    const filled = scoped('MyStack', () =>
      applyDefaultNameForFallback('TargetGroup', 'AWS::VpcLattice::TargetGroup', { Name: 'web-tg' })
    );
    expect(filled['Name']).toBe('web-tg');
  });
});
