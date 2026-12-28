/**
 * Generated over every scalar member the registry types model inside a list
 * element: a member AWS filled in settles, and the same member settles nothing
 * where the record or the failed update named it, where the element's sent part
 * differs, or where the key is not one the schema names.
 */
import { describe, it, expect } from 'vite-plus/test';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';
import { filledListNames } from '../../../src/provisioning/cloud-control/filled-list-members.js';
import { showsDesired } from '../../../src/provisioning/cloud-control/unapplied-update.js';
import { scalarTypeTreeFor, type ScalarTypeTree } from '../../../src/provisioning/schema-scalar-coerce.js';
import { PROPERTY_SCALAR_TYPES } from '../../../src/provisioning/property-scalar-types.generated.js';
import { namedSchemaTree } from '../_named-schema-tree.js';

type Bag = Record<string, unknown>;
const VALUE = { s: 'v', i: 1, n: 1, b: true } as const;
const FILLED = { s: 'aws', i: 7, n: 7, b: false } as const;

interface Site {
  top: string;
  /** Wraps an element in the containers between the top-level key and the list. */
  wrap: (element: Bag) => unknown;
  element: Bag;
  extra: string;
  filled: unknown;
}

/** One site per list element object that models two scalars: one is sent, the other is filled. */
function sitesOf(tree: ScalarTypeTree): Site[] {
  const out: Site[] = [];
  const walk = (node: ScalarTypeTree, top: string, wrap: (v: unknown) => unknown): void => {
    for (const [key, child] of Object.entries(node)) {
      if (typeof child !== 'object') continue;
      if (key !== '[]') {
        walk(child, top || key, top ? (v) => wrap({ [key === '{}' ? 'mine' : key]: v }) : wrap);
        continue;
      }
      const scalars = Object.entries(child).filter(
        (entry): entry is [string, keyof typeof VALUE] =>
          entry[0] !== '[]' && typeof entry[1] === 'string'
      );
      if (scalars.length >= 2) {
        const [sent, extra] = scalars as [(typeof scalars)[0], (typeof scalars)[0]];
        out.push({
          top,
          wrap: (element) => wrap([element]),
          element: { [sent[0]]: VALUE[sent[1]] },
          extra: extra[0],
          filled: FILLED[extra[1]],
        });
      }
      walk(child, top, (v) => wrap([v]));
    }
  };
  walk(tree, '', (v) => v);
  return out.filter((site) => site.top !== '');
}

const settled = async (
  type: string,
  site: Site,
  live: unknown,
  sides: { recorded?: unknown; forward?: unknown; known?: boolean } = {}
): Promise<boolean> => {
  const desired = { [site.top]: site.wrap(site.element) };
  const names = await filledListNames(type, [site.top], desired, { [site.top]: live }, {
    ...(sides.known !== false && { attemptsKnown: new Set([site.top]) }),
    unsettledRecordedValues: { [site.top]: 'recorded' in sides ? sides.recorded : desired[site.top] },
    ...('forward' in sides && { unsettledForwardValues: { [site.top]: sides.forward } }),
  });
  return names.includes(site.top);
};

describe('a member AWS fills inside a list element (#9303)', () => {
  it('covers every list element with two scalar members', async () => {
    let sites = 0;
    let folded = 0;
    const wrong: string[] = [];
    for (const type of PROPERTY_SCALAR_TYPES.keys()) {
      const tree = namedSchemaTree((await scalarTypeTreeFor(type))!);
      for (const site of sitesOf(tree)) {
        sites++;
        const at = `${type} ${site.top} ${site.extra}`;
        const filled = site.wrap({ ...site.element, [site.extra]: site.filled });
        const named = site.wrap({ ...site.element, [site.extra]: 'attempted' });
        const other = site.wrap({ [Object.keys(site.element)[0]!]: 'other', [site.extra]: site.filled });
        const unknown = site.wrap({ ...site.element, 'not in the schema': 'x' });
        if (!(await settled(type, site, filled))) wrong.push(`${at}: filled`);
        if (!(await settled(type, site, filled, { forward: undefined }))) wrong.push(`${at}: added`);
        if (await settled(type, site, filled, { known: false })) wrong.push(`${at}: deploy`);
        if (await settled(type, site, other)) wrong.push(`${at}: other value`);
        if (await settled(type, site, unknown)) wrong.push(`${at}: free-form key`);
        // A measured default the drift comparison already leaves out settles by itself.
        const known =
          calculateResourceDrift(
            { [site.top]: site.wrap(site.element) },
            { [site.top]: filled },
            { resourceType: type }
          ).length === 0;
        if (known) {
          folded++;
          continue;
        }
        if (await settled(type, site, filled, { forward: named })) wrong.push(`${at}: forward`);
        if (await settled(type, site, filled, { recorded: named })) wrong.push(`${at}: recorded`);
        if (await settled(type, site, filled, { forward: 'opaque' })) wrong.push(`${at}: opaque`);
      }
    }
    expect(wrong.slice(0, 20)).toEqual([]);
    expect(sites - folded).toBeGreaterThan(1000);
    expect(folded).toBeLessThan(sites / 10);
  });

  const EMR = 'AWS::EMRServerless::Application';
  const worker = (key: string, count: number, disk?: string): Bag => ({
    Key: key,
    Value: {
      WorkerCount: count,
      WorkerConfiguration: { Cpu: '2 vCPU', Memory: '4 GB', ...(disk !== undefined && { Disk: disk }) },
    },
  });
  const emr = (sent: Bag[], live: Bag[], forward?: Bag[]): Promise<string[]> =>
    filledListNames(EMR, ['InitialCapacity'], { InitialCapacity: sent }, { InitialCapacity: live }, {
      attemptsKnown: new Set(['InitialCapacity']),
      unsettledRecordedValues: { InitialCapacity: sent },
      ...(forward !== undefined && { unsettledForwardValues: { InitialCapacity: forward } }),
    });

  it('settles the measured EMR Serverless read-back, which the wait already takes as held', async () => {
    const [sent, live] = [[worker('Driver', 2)], [worker('Driver', 2, '20 GB')]];
    expect(showsDesired(sent, live)).toBe(true);
    expect(await emr(sent, live)).toEqual(['InitialCapacity']);
  });

  it('settles one element while another names the member itself, in any order AWS returns', async () => {
    const sent = [worker('Driver', 1), worker('Executor', 2, '50 GB')];
    const live = [worker('Executor', 2, '50 GB'), worker('Driver', 1, '20 GB')];
    expect(await emr(sent, live, sent)).toEqual(['InitialCapacity']);
  });

  it('keeps what the failed update set and AWS still holds', async () => {
    const sent = [worker('Driver', 2)];
    const live = [worker('Driver', 2, '50 GB')];
    expect(await emr(sent, live, [worker('Driver', 3, '50 GB')])).toEqual([]);
  });

  it('keeps a leftover equal to another sent element', async () => {
    const [plain, set] = [worker('Driver', 1), worker('Driver', 1, '50 GB')];
    expect(await emr([plain, set], [set, set], [set, set])).toEqual([]);
    expect(await emr([plain, set], [worker('Driver', 1, '20 GB'), set], [plain, set])).toEqual(['InitialCapacity']);
  });

  it('gives each live element its own sent one', async () => {
    const plain = worker('Driver', 1);
    const filled = worker('Driver', 1, '20 GB');
    expect(await emr([plain, plain], [filled, filled])).toEqual(['InitialCapacity']);
    expect(await emr([plain, worker('Executor', 1)], [filled, filled])).toEqual([]);
  });

  it('keeps an element that lacks a member the template sets', async () => {
    const sent = [worker('Driver', 1, '50 GB')];
    expect(await emr(sent, [worker('Driver', 1)])).toEqual([]);
  });

  it('settles nothing on a secret reference or an element masked whole', async () => {
    const [sent, live] = [[worker('Driver', 1)], [worker('Driver', 1, '20 GB')]];
    const reference = '{{resolve:secretsmanager:s:SecretString}}';
    expect(await emr(sent, live, [worker(reference, 1)])).toEqual([]);
    expect(await emr(sent, live, ['***' as unknown as Bag])).toEqual([]);
    const name = 'InitialCapacity';
    const onlySent = await filledListNames(EMR, [name], { [name]: [worker(reference, 1)] }, { [name]: [worker(reference, 1, '20 GB')] }, { attemptsKnown: new Set([name]) });
    expect(onlySent).toEqual([]);
  });

  it('keeps a list that holds one element more or less', async () => {
    const sent = [worker('Driver', 2)];
    expect(await emr(sent, [worker('Driver', 2, '20 GB'), worker('Executor', 1)])).toEqual([]);
    expect(await emr([...sent, worker('Executor', 1)], [worker('Driver', 2, '20 GB')])).toEqual([]);
  });

  it('keeps a map key nobody sent, which is a change made outside cdkd (#9604)', async () => {
    const type = 'AWS::ECS::TaskDefinition';
    const bag = (labels: Bag): Bag => ({ ContainerDefinitions: [{ Name: 'c', DockerLabels: labels }] });
    const names = (live: Bag): Promise<string[]> => {
      const sent = bag({ A: '1' });
      const known = { ContainerDefinitions: sent['ContainerDefinitions'] };
      return filledListNames(type, ['ContainerDefinitions'], sent, live, {
        attemptsKnown: new Set(['ContainerDefinitions']),
        unsettledRecordedValues: known,
        unsettledForwardValues: known,
      });
    };
    expect(await names(bag({ A: '1', B: '2' }))).toEqual([]);
    const filled = bag({ A: '1' });
    (filled['ContainerDefinitions'] as Bag[])[0]!['Hostname'] = 'aws';
    expect(await names(filled)).toEqual(['ContainerDefinitions']);
  });
});
