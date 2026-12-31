/** Drives one reader of a masked value through one run of commands, and says what each did. */
import {
  app,
  AUTHORS_MASK,
  LEADS,
  SOURCES,
  TEXTS,
  textsOf,
  type Release,
  type Source,
  type SourceName,
} from './_mask-write-app-9778.js';
import { TwinWorld, type Json, type Result } from './_secret-twin-world.js';

const SECRETS = ['QZXWfirst9778', 'QZXWsecond9778'] as const;
const FIRST: Release = {
  secret: SECRETS[0],
  lead: LEADS[0],
  revision: 'r1',
  sourceRevision: 's1',
  name: 'web',
  added: false,
  attempt: 0,
};

type Scope = 'all' | 'reader' | 'from the middle';
interface Step {
  readonly does: 'deploy' | 'rollback' | 'revert';
  /** What the app holds that AWS does not when the step starts, by its name in `EDITS`. */
  readonly edit: string;
  readonly change?: Partial<Release>;
  /** The stacks in the run: every one, the reader's alone, or all but the one with the parameter. */
  readonly scope?: Scope;
  /** Cloud Control refuses the write of the last service, which waits for every reader. */
  readonly fails?: 'keep' | 'roll back';
}
const EDITS: Readonly<Record<string, Partial<Release>>> = {
  nothing: {},
  'another property': { revision: 'r2' },
  'the text': { lead: LEADS[1] },
  'a new reader': { added: true },
  'the create-only name': { name: 'renamed' },
  "the source's stack too": { revision: 'r2', sourceRevision: 's2' },
  'the secret': { secret: SECRETS[1], sourceRevision: 's2' },
};
const deploy = (edit: string, more: Partial<Step> = {}): Step => ({
  does: 'deploy',
  edit,
  change: EDITS[edit]!,
  ...more,
});
const failing = (edit: string, fails: 'keep' | 'roll back'): Step =>
  deploy(edit, { change: { ...EDITS[edit]!, attempt: 1 }, fails });

const PATHS: Readonly<Record<string, readonly Step[]>> = Object.fromEntries([
  ...Object.keys(EDITS).flatMap((edit) => [
    [`every stack, ${edit}`, [deploy(edit)]],
    [`the reader's stack alone, ${edit}`, [deploy(edit, { scope: 'reader' })]],
  ]),
  ...['nothing', 'another property', 'the text', 'the secret', "the source's stack too"].flatMap(
    (edit) => [
      [`two retries after a failed deploy, ${edit}`, [failing(edit, 'keep'), deploy(edit), deploy(edit)]],
      [`a deploy after a rollback, ${edit}`, [failing(edit, 'roll back'), deploy(edit)]],
      [`cdkd rollback, ${edit}`, [failing(edit, 'keep'), { does: 'rollback', edit }]],
    ]
  ),
  ...['the text', 'the secret'].map((edit) => [
    `the old app after a rollback, ${edit}`,
    [
      failing(edit, 'roll back'),
      deploy('nothing', { change: { ...FIRST, sourceRevision: 's1' } }),
    ],
  ]),
  ['drift --revert', [{ does: 'revert', edit: 'nothing' }]],
  [
    'drift --revert after an update',
    [deploy('another property'), { does: 'revert', edit: 'another property' }],
  ],
]) as never;

/** Only for a source with a stack between the parameter's and the reader's. */
const MIDDLE_PATHS: Readonly<Record<string, readonly Step[]>> = Object.fromEntries(
  ['nothing', 'another property', 'the text', "the source's stack too"].flatMap((edit) => {
    const middle = deploy(edit, { scope: 'from the middle' });
    return [
      [`the middle and the reader's stack, ${edit}`, [middle]],
      [`every stack after the middle and the reader's, ${edit}`, [middle, deploy(edit)]],
    ];
  })
);
export const pathsOf = (source: Source): Readonly<Record<string, readonly Step[]>> => ({
  ...PATHS,
  ...('M' in (source.stacks?.(FIRST) ?? {}) && MIDDLE_PATHS),
});

export const changes = (text: string, edit: string): boolean =>
  edit !== 'nothing' && !(edit === 'the text' && text === 'whole');

const YES = ['--yes'];
// Every reader starts at once, so that one refusal does not keep another reader from its turn.
const WIDE = ['--concurrency', '50'];
const target = (scope: Scope): string[] =>
  scope === 'all' ? ['--all'] : [...(scope === 'reader' ? [] : ['M']), 'R', '--exclusively'];

/** A string with a mask in it, plain or in a base64 piece, that is not the mask alone. */
export function holdsMask(value: string): boolean {
  if (value === '***') return false;
  return (
    value.includes('***') ||
    (value.match(/[A-Za-z0-9+/]{8,}/g) ?? []).some((piece) =>
      Buffer.from(piece, 'base64').toString('utf8').includes('***')
    )
  );
}

interface Sent {
  readonly ServiceName: string;
  readonly Password: string;
  readonly SourceConfiguration: { Variables: Array<{ Name: string; Value: string }> };
}
const valuesOf = (model: Sent): string[] => [
  model.Password,
  model.SourceConfiguration.Variables[0]!.Value,
];

class Run {
  readonly world = new TwinWorld();
  release = FIRST;
  readonly releases: Release[] = [];
  readonly texts: readonly string[];
  constructor(private readonly source: Source) {
    this.texts = textsOf(source);
    this.world.answer = () => ({ Data: { Token: this.release.secret }, NoEcho: true });
  }
  publish(change: Partial<Release>): void {
    this.release = { ...this.release, ...change };
    this.releases.push(this.release);
    const { stacks, files, order } = app(this.source, this.release);
    this.world.writeApp(stacks, files, order);
  }
  textOf(index: number, { secret, lead }: Release): string {
    return TEXTS[this.texts[index]!]!.value(this.source.value(secret), lead);
  }
  /** The values this app has asked for so far, for the service of a name. */
  asked(name: string): Set<string> {
    const index = /^(?:web|renamed|added)-(\d+)$/.exec(name)?.[1];
    if (index !== undefined) {
      return new Set(this.releases.map((release) => this.textOf(Number(index), release)));
    }
    return new Set([name === 'author' ? AUTHORS_MASK : 'public']);
  }
}

const hasEverywhere = (model: Sent | undefined, wanted: string): boolean =>
  model !== undefined && valuesOf(model).every((value) => value === wanted);

interface Started {
  readonly objects: ReadonlyArray<readonly [string, never]>;
  readonly live: ReadonlyArray<readonly [string, Json]>;
  readonly result: Result;
  readonly sent: readonly Sent[];
  readonly stored: readonly string[];
}
const started = new Map<SourceName, Promise<Started>>();
const sentBy = (world: TwinWorld): Sent[] => world.sent.splice(0) as never;

async function create(source: Source): Promise<Started> {
  const run = new Run(source);
  try {
    run.publish({});
    const result = await run.world.run('deploy', [...target('all'), ...YES, ...WIDE]);
    return {
      objects: [...run.world.s3.objects] as never,
      live: [...run.world.live],
      result,
      sent: sentBy(run.world),
      stored: run.world.stored(),
    };
  } finally {
    run.world.dispose();
  }
}

export interface Outcome {
  readonly step: Step;
  readonly exitCode: number;
  /** `cdkd diff` before the deploy shows a change of this reader. */
  readonly planned: boolean;
  /** Writes of this reader that reached AWS. */
  readonly sent: number;
  /** The output names this reader, the mask and where the value comes from. */
  readonly refused: boolean;
  /** The rollback said that AWS keeps the deploy's value. */
  readonly told: boolean;
  /** AWS holds the value the app asks for, everywhere the reader has it. */
  readonly holds: boolean;
  /** AWS holds the value from before the first step. */
  readonly holdsFirst: boolean;
}
const nameOf = (step: Step): string => (step.fails ? 'failed deploy' : step.does);

/** What each step of a path did with each text, and every mask that got out. */
export async function outcomes(sourceName: SourceName, path: string) {
  const source: Source = SOURCES[sourceName];
  if (!started.has(sourceName)) started.set(sourceName, create(source));
  const before = await started.get(sourceName)!;
  const problems: string[] = [];
  const run = new Run(source);
  const { world } = run;
  const byText: Record<string, Outcome[]> = Object.fromEntries(run.texts.map((text) => [text, []]));
  const saved = new Set<string>();
  const check = (at: string, sent: readonly Sent[], stored: readonly string[]): void => {
    for (const model of sent) {
      const asked = run.asked(model.ServiceName);
      for (const value of valuesOf(model)) {
        if (!asked.has(value)) problems.push(`${at}: ${model.ServiceName} was sent ${value}`);
      }
    }
    for (const leaf of stored) {
      const [, key, file, spelled] =
        /^(\S*?(state|exports|rollback-journal)\.json\S*): (".*")$/.exec(leaf) ?? [];
      if (spelled === undefined) continue;
      saved.add(file!);
      const value = JSON.parse(spelled) as string;
      if (value !== AUTHORS_MASK && holdsMask(value)) problems.push(`${at}: ${key!} holds ${value}`);
    }
  };
  const live = (name: string): Sent | undefined =>
    ([...world.live.values()] as unknown as Sent[]).find((model) => model.ServiceName === name);
  const execute = ({ does, scope = 'all', fails }: Step): Promise<Result> => {
    if (does === 'rollback') return world.run('rollback', ['R', ...YES]);
    if (does === 'deploy') {
      if (fails) world.refused.add('last');
      const keep = fails === 'keep' ? ['--no-rollback'] : [];
      return world.run('deploy', [...target(scope), ...YES, ...WIDE, ...keep]);
    }
    for (const model of world.live.values()) {
      (model as unknown as Sent).SourceConfiguration.Variables[1]!.Value = 'by hand';
    }
    return world.run('drift', ['--all', '--revert', ...YES]);
  };
  try {
    run.publish({});
    for (const [key, object] of before.objects) world.s3.objects.set(key, structuredClone(object));
    for (const [key, model] of before.live) world.live.set(key, structuredClone(model));
    check('create', before.sent, before.stored);
    if (before.result.exitCode !== 0) problems.push(`create: ${before.result.lines.join('\n')}`);
    for (const step of pathsOf(source)[path]!) {
      if (step.change) run.publish(step.change);
      const preview =
        step.does === 'deploy' && !step.fails
          ? await world.run('diff', [...target(step.scope ?? 'all'), '--recursive', '--json'])
          : undefined;
      const planned = preview?.lines.join('\n') ?? '';
      if (preview !== undefined && (preview.exitCode !== 0 || !/"logicalId"|"stacks?"/.test(planned))) {
        problems.push(`diff exited ${preview.exitCode}: ${planned}`);
      }
      const { exitCode, lines } = await execute(step);
      world.refused.clear();
      const sent = sentBy(world);
      check(nameOf(step), sent, world.stored());
      if (live('author')?.Password !== AUTHORS_MASK) problems.push('the mask the author wrote is lost');
      run.texts.forEach((text, index) => {
        const reader = new RegExp(`\\b(?:Web|Added)${index}\\b`);
        const wanted = run.textOf(index, run.release);
        const names = [`${run.release.name}-${index}`];
        if (run.release.added) names.push(`added-${index}`);
        byText[text]!.push({
          step,
          exitCode,
          planned: new RegExp(
            `"logicalId": ?"(?:Web|Added)${index}",\\s*"changeType": ?"(?!NO_CHANGE)`
          ).test(planned),
          sent: sent.filter(({ ServiceName }) =>
            [`web-${index}`, `renamed-${index}`, `added-${index}`].includes(ServiceName)
          ).length,
          refused: lines.some(
            (l) => /Failed to|Cannot/.test(l) && reader.test(l) && /\*\*\*|mask/.test(l) && source.named.test(l)
          ),
          told: lines.some((l) => reader.test(l) && /keeps what the failed deploy sent|may keep (?:a NoEcho value|what the failed)/.test(l)),
          holds: names.every((name) => hasEverywhere(live(name), wanted)),
          holdsFirst: hasEverywhere(live(`web-${index}`), run.textOf(index, FIRST)),
        });
      });
    }
    problems.push(
      ...[...world.unexpected, ...world.s3.unexpected]
        .filter((call) => call !== 'CloudFormationClient DescribeTypeCommand')
        .map((call) => `unexpected ${call}`)
    );
  } finally {
    world.dispose();
  }
  return { byText, problems, saved };
}
