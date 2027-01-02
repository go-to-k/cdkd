import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { revertedPropertiesOf } from '../../../src/deployment/masked-property-fingerprints/spelled-references.js';
import { runStacksForMaskedReads } from '../../../src/deployment/masked-read-runs.js';
import { maskedUpdatesOf, withMaskedAttemptLeft, withMaskedValuesLeft } from '../../../src/deployment/rollback-executor/masked-values-left.js';
import { classifyRollbackOp } from '../../../src/deployment/rollback-executor.js';
import { app, SOURCES, type SourceName } from './_mask-write-app-9778.js';
import { SERVICE, TwinWorld } from './_secret-twin-world.js';

const FIRST = {
  secret: 'QZXWfirst9784',
  lead: 'db://app:',
  revision: 'r1',
  sourceRevision: 's1',
  name: 'web',
  added: false,
  attempt: 0,
};
type Release = typeof FIRST;
type Json = Record<string, unknown>;
const OLD = 'db://app:QZXWfirst9784@host';
const NEW = 'db://new:QZXWfirst9784@host';
const ALL = ['--all', '--yes', '--concurrency', '50'];

/** One app's life: `Web1` reads the value inside a text, `Last` can fail a deploy. */
class Story {
  readonly world = new TwinWorld();
  private release: Release = FIRST;
  /** Whether the custom resource says its answer is a secret. */
  noEcho = true;

  constructor(private readonly source: SourceName) {
    this.world.answer = () => ({ Data: { Token: this.release.secret }, NoEcho: this.noEcho });
  }

  publish(change: Partial<Release>, edit?: (properties: Json, web1: Json, resources: Json) => void): void {
    this.release = { ...FIRST, ...change };
    const { stacks, files, order } = app(SOURCES[this.source], this.release);
    if (edit) {
      const { Resources } = stacks['R'] as { Resources: Record<string, { Properties: Json }> };
      const web1 = Resources['Web1']!;
      edit(web1.Properties, web1, Resources);
    }
    this.world.writeApp(stacks, files, order as never);
  }

  async run(command: 'deploy' | 'rollback' | 'drift', args: string[], refused: string[] = []) {
    refused.forEach((name) => this.world.refused.add(name));
    const { exitCode, lines } = await this.world.run(command, args);
    this.world.refused.clear();
    const told = lines.filter((line) => /Rollback: Web1 (?:keeps what|may keep)/.test(line));
    return { exitCode, told, output: lines.join('\n') };
  }

  get web1(): { Password: string; SourceConfiguration: { Variables: Array<{ Value: string }> } } {
    return [...this.world.live.values()].find((m) => m['ServiceName'] === 'web-1') as never;
  }

  state(): { resources: Record<string, { unsettledProperties?: string[] }>; nestedStackTags?: Json } {
    return JSON.parse(this.world.s3.body('cdkd/R/us-east-1/state.json')!) as never;
  }
}

let story: Story;
async function begin(source: SourceName): Promise<Story> {
  story = new Story(source);
  story.publish({});
  expect((await story.run('deploy', ALL)).exitCode).toBe(0);
  return story;
}
afterEach(() => story?.world.dispose());

const TIMEOUT = { timeout: 120_000 };

describe('a rollback marks only what it left in AWS (go-to-k/cdkd#9784)', () => {
  it.each(['nested stack output', 'resource attribute'] as const)(
    'a public member beside the value moved: %s',
    TIMEOUT,
    async (source) => {
      const s = await begin(source);
      s.publish({ revision: 'r2', sourceRevision: 's2', attempt: 1 });
      expect((await s.run('deploy', ALL, ['last'])).exitCode).toBe(1);
      expect(s.state().resources['Web1']!.unsettledProperties).toBeUndefined();
      s.publish({ sourceRevision: 's1' });
      expect((await s.run('deploy', ALL)).exitCode).toBe(0);
      expect(s.web1).toMatchObject({ Password: OLD, SourceConfiguration: { Variables: [{ Value: OLD }, { Value: 'r1' }] } });
    }
  );

  it("a public member moved, then the reader's stack alone", TIMEOUT, async () => {
    const s = await begin('Fn::ImportValue');
    s.publish({ revision: 'r2', attempt: 1 });
    const failed = await s.run('deploy', ALL, ['last']);
    expect(failed.told.join()).toMatch(/Web1 may keep .* SourceConfiguration: .*Check it in AWS/);
    s.publish({});
    expect((await s.run('deploy', ['R', '--exclusively', '--yes'])).exitCode).toBe(0);
    expect(s.web1.Password).toBe(OLD);
  });

  type Entries = { Variables: Array<{ Name: string; Value: unknown }> };
  const alone = ['R', '--exclusively', '--yes'];

  it.each([
    ['an entry before it', (list: Entries['Variables']) => [{ Name: 'added', Value: 'pub' }, ...list]],
    ['another order', (list: Entries['Variables']) => [...list].reverse()],
  ])('the list that holds the value got %s', TIMEOUT, async (_, edit) => {
    const s = await begin('Fn::ImportValue');
    s.publish({ attempt: 1 }, (web1) => {
      const source = web1['SourceConfiguration'] as Entries;
      source.Variables = edit(source.Variables);
    });
    expect((await s.run('deploy', ALL, ['last'])).exitCode).toBe(1);
    expect(s.state().resources['Web1']!.unsettledProperties).toBeUndefined();
    s.publish({});
    expect((await s.run('deploy', alone)).exitCode).toBe(0);
    expect(s.web1.SourceConfiguration.Variables).toMatchObject([{ Value: OLD }, { Value: 'r1' }]);
  });

  it.each([true, false])(
    'a failed update of a public member landed, rolled back at once: %s',
    TIMEOUT,
    async (atOnce) => {
      const s = await begin('Fn::ImportValue');
      s.publish({ revision: 'r2', attempt: 1 });
      s.world.failedAfterWrite.add('web-1');
      const { exitCode, told: first } = await s.run('deploy', atOnce ? ALL : [...ALL, '--no-rollback']);
      expect(exitCode).toBe(1);
      const { told } = atOnce ? { told: first } : await s.run('rollback', ['R', '--revert-failed', '--yes']);
      expect(told.join()).toMatch(/Web1 may keep .* Password, SourceConfiguration: .*Check it in AWS/);
      s.publish({});
      expect((await s.run('deploy', alone)).exitCode).toBe(0);
      expect(s.web1).toMatchObject({ Password: OLD, SourceConfiguration: { Variables: [{ Value: OLD }, { Value: 'r1' }] } });
    }
  );

  it('a source whose answer was no secret in the failed deploy', TIMEOUT, async () => {
    const s = await begin('resource attribute');
    s.noEcho = false;
    s.publish({ lead: 'db://new:', sourceRevision: 's2', attempt: 1 });
    expect((await s.run('deploy', ALL, ['last'])).told.join()).toMatch(/may keep .*updates Issuer/);
    s.noEcho = true;
    s.publish({});
    expect((await s.run('deploy', ALL)).exitCode).toBe(0);
  });

  it.each(['a public member', 'only DeletionPolicy'])('nothing of a value moved: %s', TIMEOUT, async (what) => {
    const own = what === 'a public member';
    const s = await begin(own ? 'NoEcho parameter' : 'Fn::ImportValue');
    if (own) s.publish({ revision: 'r2', attempt: 1 });
    else s.publish({ attempt: 1 }, (_, web1) => (web1['DeletionPolicy'] = 'Retain'));
    const { told, output } = await s.run('deploy', ALL, ['last']);
    expect(output).toMatch(/Rollback: Last|Rollback failed|Rolling back|Rollback: Web1/);
    expect(told).toEqual([]);
  });

  it("only another stack's value moved", TIMEOUT, async () => {
    const s = await begin('Fn::ImportValue');
    s.publish({ secret: 'QZXWsecond9784', sourceRevision: 's2', attempt: 1 });
    const { told, output } = await s.run('deploy', ALL, ['last']);
    expect(told.join()).toMatch(/Web1 may keep .* Password, SourceConfiguration: .*Check it in AWS/);
    expect(output).not.toContain('QZXWsecond9784');
    s.publish({ sourceRevision: 's3' });
    expect((await s.run('deploy', ALL)).exitCode).toBe(0);
    expect(s.web1.Password).toBe(OLD);
  });

  it('the text and the value of a source in the same stack moved', TIMEOUT, async () => {
    const s = await begin('resource attribute');
    s.publish({ lead: 'db://new:', secret: 'QZXWsecond9784', sourceRevision: 's2', attempt: 1 });
    const { told } = await s.run('deploy', ALL, ['last']);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatch(/may keep .* Password, SourceConfiguration: .*A deploy that updates Issuer sends/);
    s.publish({});
    expect((await s.run('deploy', [...ALL, '--tags', 'team=a'])).exitCode).toBe(0);
    // `Web10` was not sent, so its new tag was not either.
    expect(Object.keys(s.state().nestedStackTags ?? {})).not.toContain('Web10');
  });
});

describe("the reader's stack alone lacks the other stack's value (go-to-k/cdkd#9784)", () => {
  type Edit = Parameters<Story['publish']>[1];
  const ALONE = ['R', '--exclusively', '--yes'];
  /** Reads `Web1`, and the value of the other stack itself. */
  const withDependent: Edit = (web1, _, resources) => {
    resources['Dependent'] = {
      Type: SERVICE,
      Properties: {
        ServiceName: { 'Fn::GetAtt': ['Web1', 'ServiceUrl'] },
        Password: web1['Password'],
        SourceConfiguration: {},
      },
    };
  };
  async function left(source: SourceName, base?: Edit): Promise<Story> {
    story = new Story(source);
    story.publish({}, base);
    expect((await story.run('deploy', ALL)).exitCode).toBe(0);
    story.publish({ lead: 'db://new:', attempt: 1 }, base);
    expect((await story.run('deploy', ALL, ['last'])).exitCode).toBe(1);
    expect(story.web1.Password).toBe(NEW);
    expect(story.state().resources['Web1']!.unsettledProperties).toContain('Password');
    story.world.sent.splice(0);
    return story;
  }

  it.each<[string, SourceName, Edit]>([
    ['nothing else changed', 'Fn::ImportValue', undefined],
    ['nothing else changed', 'Fn::GetStackOutput', undefined],
    ['a resource that reads it', 'Fn::ImportValue', withDependent],
  ])('is deployed and says so each time until both are: %s, %s', TIMEOUT, async (_, source, base) => {
    const s = await left(source, base);
    s.publish({}, base);
    for (const _again of [1, 2]) {
      const { exitCode, output } = await s.run('deploy', ALONE);
      expect(exitCode).toBe(0);
      expect(output).toMatch(/Web1: Password may still hold .*A deploy of that stack together with this one sends it/);
      expect(s.web1.Password).toBe(NEW);
      expect(s.state().resources['Web1']!.unsettledProperties).toContain('Password');
      expect(s.world.sent.filter((model) => model['ServiceName'] !== 'last')).toEqual([]);
    }
    expect((await s.run('deploy', ALL)).exitCode).toBe(0);
    expect(s.web1.Password).toBe(OLD);
    expect(s.state().resources['Web1']!.unsettledProperties).toBeUndefined();
    const settled = await s.run('deploy', ALONE);
    expect(settled.exitCode).toBe(0);
    expect(settled.output).not.toContain('may still hold');
  });

  it('is refused after a failed update that no rollback took back', TIMEOUT, async () => {
    const s = await begin('Fn::ImportValue');
    s.publish({ lead: 'db://new:', attempt: 1 });
    s.world.failedAfterWrite.add('web-1');
    expect((await s.run('deploy', [...ALL, '--no-rollback'])).exitCode).toBe(1);
    expect(s.web1.Password).toBe(NEW);
    s.world.sent.splice(0);
    s.publish({});
    expect((await s.run('deploy', ALONE)).exitCode).toBe(1);
    expect(s.world.sent).toEqual([]);
    expect(s.world.s3.body('cdkd/R/us-east-1/rollback-journal.json')).toContain('"failedOperations"');
  });

  it('is refused where the resource changed, too', TIMEOUT, async () => {
    const s = await left('Fn::ImportValue');
    s.publish({ revision: 'r2' });
    const { exitCode } = await s.run('deploy', ALONE);
    expect(exitCode).toBe(1);
    expect(s.world.sent).toEqual([]);
    expect(s.state().resources['Web1']!.unsettledProperties).toContain('Password');
  });
});

describe('the next deploy sends the old text again (go-to-k/cdkd#9784)', () => {
  const redeploys = async (s: Story): Promise<void> => {
    expect(s.web1.Password).not.toBe(OLD);
    s.publish({});
    expect((await s.run('deploy', ALL)).exitCode).toBe(0);
    expect(s.web1.Password).toBe(OLD);
    expect(s.state().resources['Web1']!.unsettledProperties).toBeUndefined();
  };

  it('after a rollback that ran twice', TIMEOUT, async () => {
    const s = await begin('Fn::ImportValue');
    s.publish({ lead: 'db://new:', revision: 'r2', attempt: 1 });
    await s.run('deploy', [...ALL, '--no-rollback'], ['last']);
    const first = await s.run('rollback', ['R', '--yes'], ['author']);
    expect(first.exitCode).toBe(2);
    expect(first.output).toContain('Rollback: Web1 restored successfully');
    const second = await s.run('rollback', ['R', '--yes']);
    expect(second.exitCode).toBe(0);
    expect(second.output).not.toContain('Web1 restored');
    expect(second.told).toEqual([]);
    expect(s.web1.Password).toBe(NEW);
    await redeploys(s);
  });

  it("after the deploy's own rollback stopped and cdkd rollback finished it", TIMEOUT, async () => {
    const s = await begin('Fn::ImportValue');
    s.publish({ lead: 'db://new:', revision: 'r2', attempt: 1 });
    const deploy = await s.run('deploy', ALL, ['last', 'author']);
    expect(deploy.output).toContain('Rollback: Web1 restored successfully');
    const resumed = await s.run('rollback', ['R', '--yes']);
    expect(resumed.exitCode).toBe(0);
    expect(resumed.output).not.toContain('Web1 restored');
    expect(resumed.told).toEqual([]);
    await redeploys(s);
  });

  it('after a rollback of two failed deploys', TIMEOUT, async () => {
    const s = await begin('Fn::ImportValue');
    s.publish({ revision: 'r2', attempt: 1 });
    await s.run('deploy', [...ALL, '--no-rollback'], ['last']);
    s.publish({ lead: 'db://new:', revision: 'r2', attempt: 2 });
    await s.run('deploy', [...ALL, '--no-rollback'], ['last']);
    expect((await s.run('rollback', ['R', '--yes'])).exitCode).toBe(0);
    await redeploys(s);
  });

  it('after two failed deploys, the newer of which Last took in', TIMEOUT, async () => {
    const s = await begin('Fn::ImportValue');
    s.publish({ revision: 'r2', attempt: 1 });
    await s.run('deploy', [...ALL, '--no-rollback'], ['last']);
    s.publish({ lead: 'db://new:', revision: 'r2', attempt: 2 });
    s.world.failedAfterWrite.add('last');
    await s.run('deploy', [...ALL, '--no-rollback']);
    const rollback = await s.run('rollback', ['R', '--yes']);
    expect(rollback.exitCode).toBe(2);
    expect(rollback.output).toMatch(/touches Last .*a read of AWS shows it holds what the newer deploy's failed update sent there/);
    await redeploys(s);
  });

  it("after two failed deploys whose Last sends a masked value", TIMEOUT, async () => {
    // Last sends the secret Web1 reads, which cdkd records masked.
    const masked = (web1: Json, _w: Json, resources: Json): void => {
      const last = resources['Last'] as { Properties: { Password: unknown } };
      last.Properties.Password = web1['Password'];
    };
    story = new Story('Fn::ImportValue');
    const s = story;
    s.publish({}, masked);
    expect((await s.run('deploy', ALL)).exitCode).toBe(0);
    s.publish({ revision: 'r2', attempt: 1 }, masked);
    await s.run('deploy', [...ALL, '--no-rollback'], ['last']);
    s.publish({ lead: 'db://new:', revision: 'r2', attempt: 2 }, masked);
    await s.run('deploy', [...ALL, '--no-rollback'], ['last']);
    expect(JSON.stringify(s.state().resources['Last'])).toContain('***');
    // No read can show a masked value landed: the rollback goes on as without the guard, and says so.
    const rollback = await s.run('rollback', ['R', '--yes']);
    expect(rollback.exitCode).toBe(0);
    expect(rollback.output).toMatch(/Last \(AWS::AppRunner::Service\) may still hold part of a newer deploy's failed update, which cdkd cannot check/);
    expect(rollback.output).not.toContain('The rollback did not change');
  });

  it('after the failed deploy put a plain value there', TIMEOUT, async () => {
    const s = await begin('Fn::ImportValue');
    s.publish({ attempt: 1 }, (web1) => (web1['Password'] = 'maintenance'));
    const { told, output } = await s.run('deploy', ALL, ['last']);
    expect(told.join()).toMatch(/Web1 keeps .* Password:/);
    expect(output).toMatch(/Rollback: Web1 restored successfully, except what the warning above names/);
    expect(s.web1.Password).toBe('maintenance');
    await redeploys(s);
  });

  it('after a drift --revert of another member', TIMEOUT, async () => {
    const s = await begin('Fn::ImportValue');
    s.publish({ lead: 'db://new:', attempt: 1 });
    await s.run('deploy', ALL, ['last']);
    s.web1.SourceConfiguration.Variables[1]!.Value = 'by hand';
    expect((await s.run('drift', ['--all', '--revert', '--yes'])).exitCode).toBe(0);
    await redeploys(s);
  });
});

it("another stack's value moved, and so did an attribute AWS answers", () => {
  const record = (Status: string) =>
    ({ resourceType: 'T', properties: { Value: '***' }, attributes: { Status } }) as never;
  const op = { logicalId: 'Reader', changeType: 'UPDATE', previousState: record('OLD') } as never;
  const { unexplained } = maskedUpdatesOf([op], { Reader: record('NEW') });
  expect([...unexplained]).toEqual([['Reader', ['Value']]]);
});

it.each([
  ['nothing', {}, 1],
  // A save that never landed looks the same as a revert by the record alone.
  ['other values journaled', { properties: { Value: '***', Size: 2 } }, 1],
  ['a revert that landed', { maskedValuesLeft: [] }, 0],
])('names an update the records do not explain, given %s', (_what, op, count) => {
  const record = { resourceType: 'T', properties: { Value: '***', Size: 1 } } as never;
  const { unexplained } = maskedUpdatesOf(
    [{ logicalId: 'Reader', changeType: 'UPDATE', previousState: record, ...op }] as never,
    { Reader: record }
  );
  expect(unexplained.size).toBe(count);
});

it.each([
  ['no mark', undefined, [{ coordinate: ['Value'] }], ['Value'], 'skip-already-done'],
  ["its own send's mark", ['Value'], [{ coordinate: ['Value'] }], [], 'revert'],
  ['a value it did not have to send', undefined, [], [], 'skip-already-done'],
])('a landed revert says what it left, given %s', (_what, unsettledProperties, substituted, left, rerun) => {
  const record = (text: string, marks?: string[]) =>
    ({
      physicalId: 'r-1',
      resourceType: 'T',
      properties: { Value: '***' },
      attributes: {},
      dependencies: [],
      noEchoLeaves: [['Value']],
      maskedPropertyFingerprints: { Value: `sha256:${text}` },
      ...(marks && { unsettledProperties: marks }),
    }) as never;
  const op = {
    logicalId: 'Reader',
    changeType: 'UPDATE',
    resourceType: 'T',
    physicalId: 'r-1',
    wasReplaced: false,
    previousState: record('old'),
  } as never;
  const reverted = withMaskedValuesLeft(record('old', unsettledProperties), {
    op,
    current: record('new'),
    noEcho: { substituted: substituted as never },
    stateResources: {},
    stackName: 'S',
    ctx: { logger: { warn: () => undefined } } as never,
  });
  expect((op as Json)['maskedValuesLeft']).toEqual(left);
  expect(classifyRollbackOp(op, { Reader: reverted }, new Set())).toBe(rerun);
});

describe('a reverted failed update (go-to-k/cdkd#9784)', () => {
  const attempt = (
    sentAsChanged: string[] | undefined,
    unsettledProperties?: string[],
    sent: Json = { attemptedProperties: { Value: 'plain in memory' } }
  ) => {
    const warnings: string[] = [];
    const record = {
      physicalId: 'p',
      resourceType: 'AWS::SSM::Parameter',
      properties: { Value: '***' },
      ...(unsettledProperties && { unsettledProperties }),
    } as never;
    const out = withMaskedAttemptLeft({ ...(record as object), unsettledProperties: undefined } as never, {
      op: {
        logicalId: 'Reader',
        changeType: 'UPDATE',
        previousState: record,
        ...sent,
        sentAsChanged,
      },
      noEcho: { substituted: [{ coordinate: ['Value'], value: 'live' }] },
      stateResources: {},
      stackName: 'R',
      ctx: { logger: { warn: (text: string) => warnings.push(text) } },
    } as never);
    return { marks: out.unsettledProperties, warnings: warnings.join('\n') };
  };

  it('keeps a mark from before the update', () => {
    const { marks, warnings } = attempt(['Value'], ['Value']);
    expect(marks).toEqual(['Value']);
    expect(warnings).toContain('Reader may keep what a failed deploy sent for Value');
    expect(warnings).toContain('The next `cdkd deploy R` sends');
  });

  it.each([[['Value']], [undefined]])('only warns without one: %j', (sent) => {
    const { marks, warnings } = attempt(sent);
    expect(marks).toBeUndefined();
    expect(warnings).toContain('Reader may keep what the failed deploy sent for Value');
    expect(warnings).not.toContain('plain in memory');
  });

  it('says nothing of an update refused before it sent anything', () => {
    expect(attempt(undefined, undefined, {})).toEqual({ marks: undefined, warnings: '' });
  });

  it('says nothing of a property the update did not send', () => {
    expect(attempt(['Tags'])).toEqual({ marks: undefined, warnings: '' });
  });
});

it.each([
  ['nothing planned', { changeType: 'NO_CHANGE' }],
  ['a move no audit settled', { changeType: 'UPDATE', propertyChanges: [{ path: 'ServiceName', unmeasuredMove: 'row' }] }],
])('a failed read of the other stack drops no mark, and is named: %s', async (_, planned) => {
  const digest = 'spelled-sha256:reverted';
  const input = `inputs-sha256:${'a'.repeat(64)}+sha256:${'b'.repeat(64)}`;
  const record = {
    physicalId: 'web',
    resourceType: SERVICE,
    properties: { Password: '***' },
    maskedPropertyFingerprints: { Password: `sha256:${'b'.repeat(64)}` },
    maskedPropertyInputFingerprints: { Password: input },
    maskedPropertySpelledFingerprints: { Password: `${digest}+${input}` },
  };
  const change = { logicalId: 'Web', resourceType: SERVICE, ...planned };
  const onUnsendable = vi.fn();
  const onHeldBack = vi.fn();
  expect(revertedPropertiesOf(record)).toEqual(['Password']);
  await runStacksForMaskedReads(
    new Map([['Web', change]]) as never,
    {
      stackName: 'R',
      template: { Resources: { Web: { Type: SERVICE, Properties: { Password: { 'Fn::ImportValue': 'k' } } } } },
      resources: { Web: record },
      childTemplate: undefined,
      stateOf: async () => undefined,
      lacksOwnImport: async () => undefined,
    } as never,
    { conditions: {}, nestedChild: false, onUnsendable, onHeldBack }
  );
  expect(onUnsendable).not.toHaveBeenCalled();
  expect(onHeldBack).toHaveBeenCalledOnce();
});
