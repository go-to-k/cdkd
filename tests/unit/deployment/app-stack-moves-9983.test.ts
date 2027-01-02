import { describe, expect, it } from 'vite-plus/test';
import { AppStackRecords, withAppStackRecords } from '../../../src/deployment/app-stack-records.js';
import { type NestedStackProviderContext, withNestedStackContext } from '../../../src/provisioning/nested-stack-context.js';
import type { ResourceState } from '../../../src/types/state.js';
import { deployOnce } from './_held-reference-harness.js';

const ENTRY = 'AWS::EC2::NetworkAclEntry';
const REGION = 'us-east-1';
type Saved = Record<string, Record<string, ResourceState>>;

const random = (seed: number) => () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};

/** As AWS does: an identical create is answered with the object that exists. */
function slowAws(live: Set<string>, next: () => number) {
  const pause = (ms = 5): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, Math.floor(next() * ms)));
  return {
    create: async (id: string, _type: string, props: Record<string, unknown>) => {
      await pause();
      if (id === 'Bad') throw Object.assign(new Error('refused'), { name: 'ValidationException' });
      const physicalId = `acl-1|${String(props['RuleNumber'])}|false`;
      live.add(physicalId);
      await pause();
      return { physicalId, attributes: {} };
    },
    update: async (_id: string, physicalId: string) => ({ physicalId, wasReplaced: false, attributes: {} }),
    delete: async (_id: string, physicalId: string) => {
      await pause(20);
      live.delete(physicalId);
      await pause();
    },
    getAttribute: async () => undefined,
    readCurrentState: async () => undefined,
  };
}

const template = (rules: readonly number[], bad: boolean) => ({
  Resources: {
    ...Object.fromEntries(
      rules.map((n) => [`R${n}`, { Type: ENTRY, Properties: { NetworkAclId: 'acl-1', RuleNumber: n } }])
    ),
    ...(bad && { Bad: { Type: 'AWS::SQS::Queue', Properties: {} } }),
  },
});

describe('any moves between stacks deployed side by side, whatever finishes first (#9983)', () => {
  it.each(Array.from({ length: 60 }, (_, i) => i + 1))('seed %i: AWS holds what the records name', async (seed) => {
    const plan = random(seed * 7919);
    const live = new Set<string>();
    const saved: Saved = { A: {}, B: {}, C: {} };
    const providers = Object.fromEntries(Object.keys(saved).map((name, i) => [name, slowAws(live, random(seed * 7919 + i + 1))]));
    const history: string[] = [];
    for (let round = 0; round < 4; round++) {
      const app = new AppStackRecords(
        () => Object.keys(saved).map((stackName) => ({ stackName, region: REGION })),
        { getState: async (name: string) => ({ state: { resources: saved[name] }, etag: 'e' }) } as never
      );
      await withAppStackRecords(app, () =>
        Promise.all(
          Object.keys(saved).map(async (stackName) => {
            // Drawn before the first await, so a seed repeats its story.
            const rules = [101, 102, 103, 104].filter(() => plan() < 0.45);
            const bad = plan() < 0.25;
            const start = Math.floor(plan() * 12);
            history.push(`${round}${stackName}:${rules.join()}${bad ? '!' : ''}`);
            await new Promise((resolve) => setTimeout(resolve, start));
            const context = { parentStackName: stackName, parentRegion: REGION, stateBackend: { getState: async () => null } };
            const run = await withNestedStackContext(context as unknown as NestedStackProviderContext, () =>
              deployOnce({ stackName, template: template(rules, bad), resources: saved[stackName]!, provider: providers[stackName] })
            );
            app.finished({ stackName, region: REGION });
            expect(run.thrown !== undefined, history.join(' ')).toBe(bad);
            saved[stackName] = run.after.resources;
          })
        )
      );
      const named = Object.values(saved).flatMap((records) => Object.values(records).map((r) => r.physicalId));
      expect([...live].sort(), history.join(' ')).toEqual([...new Set(named)].sort());
    }
  });
});

/** B creates an entry while A deletes one; `during` runs while the create waits. */
async function createBesideDelete(bad: boolean, during: () => void) {
  const created: string[] = [];
  const live = { add: (id: string) => created.push(id), delete: () => true } as unknown as Set<string>;
  const app = new AppStackRecords(() => [{ stackName: 'B', region: REGION }], { getState: async () => null } as never);
  let waiting!: () => void;
  const waits = new Promise<void>((resolve) => (waiting = resolve));
  const running = app.runningDeletes.bind(app);
  app.runningDeletes = (...args) => {
    const wait = running(...args);
    if (wait !== undefined) waiting();
    return wait;
  };
  let release!: () => void;
  const other = app.whileDeleting({ stackName: 'A', region: REGION }, ENTRY, {}, () => new Promise<void>((r) => (release = r)));
  const aws = slowAws(live, random(1));
  let refused = (): void => undefined;
  const failed = new Promise<void>((resolve) => (refused = resolve));
  const provider = {
    ...aws,
    create: (...args: Parameters<typeof aws.create>) =>
      aws.create(...args).catch((error: unknown) => {
        refused();
        throw error;
      }),
  };
  const deploy = withAppStackRecords(app, () => deployOnce({ stackName: 'B', template: template([101], bad), provider }));
  await waits;
  if (bad) await failed;
  during();
  release();
  const [run] = await Promise.all([deploy, other]);
  return { run, created };
}

it('a create that waited for another stack is not sent after Ctrl-C', async () => {
  const { run, created } = await createBesideDelete(false, () => void process.emit('SIGINT'));
  expect(String(run.thrown)).toContain('interrupted by user');
  expect(created).toEqual([]);
  expect(run.after.resources).toEqual({});
});

it("a create that waited for another stack does not hide a sibling's failure", async () => {
  const { run } = await createBesideDelete(true, () => undefined);
  expect(String(run.thrown)).toContain('Failed to create resource Bad');
  expect(run.after.resources).toEqual({});
});
