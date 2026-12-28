/**
 * A resource whose tags its provider sends as a difference: one holds a secret, one is edited by hand
 * and the deploy changes a third. Each test file mocks the logger and the AWS clients itself.
 */
import { planTagDiff } from '../../../src/provisioning/tag-list.js';
import { planningTagsOf, tagHolderAt } from '../../../src/provisioning/tag-sends.js';
import { type Bag, UnsentSecretWorld } from './_unsent-secret-harness-9626.js';

export type Tags = Record<string, unknown>;
export const PW = '{{resolve:secretsmanager:s:SecretString:pw}}';
export const [FIRST, SECOND] = ['first-password-1', 'second-password-2'];

const toList = (tags: Tags): Bag[] =>
  Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));
const fromList = (value: unknown): Tags =>
  Object.fromEntries(((value ?? []) as Bag[]).map((tag) => [tag['Key'], tag['Value']]));

export interface Shape {
  type: string;
  key: string;
  /** The property that holds `tags`. */
  hold: (tags: Tags) => unknown;
  /** The tags in it, or whatever stands in their place. */
  tags: (held: unknown) => unknown;
  holder?: string;
}
export const replica = (value: unknown): Bag => (value as Bag[])[0]!;
export const SHAPES: Readonly<Record<string, Shape>> = {
  'a list': { type: 'AWS::SQS::Queue', key: 'Tags', hold: toList, tags: (held) => held },
  'a map': { type: 'AWS::SSM::Parameter', key: 'Tags', hold: (tags) => tags, tags: (held) => held },
  'the list of a replica': {
    type: 'AWS::DynamoDB::GlobalTable',
    key: 'Replicas',
    hold: (tags) => [{ Region: 'us-east-1', Tags: toList(tags) }],
    tags: (held) => (Array.isArray(held) ? replica(held)['Tags'] : held),
    holder: tagHolderAt(['Replicas', 'us-east-1']),
  },
};
export const mapOf = (value: unknown): Tags =>
  Array.isArray(value) ? fromList(value) : ((value ?? {}) as Tags);

const reversed = (tags: Tags): Tags => Object.fromEntries(Object.entries(tags).reverse());

export const HANDS: Readonly<Record<string, (live: Tags) => void>> = {
  edited: (live) => void (live['team'] = 'hand'),
  removed: (live) => void delete live['team'],
  'left alone': () => undefined,
};

export class TagWorld extends UnsentSecretWorld {
  /** The tags each update set or removed. */
  readonly plans: unknown[] = [];
  /** Whether the template has a secret in a tag. */
  hasSecret = true;
  /** What that tag holds in its place. */
  token = 'plain';
  /** Whether the template lists its tags the other way round. */
  isReversed = false;
  /** Whether AWS answers them in the opposite order. */
  isAnsweredReversed = false;
  /** Whether AWS still answers the secret of before the rotation. */
  isStale = false;

  constructor(readonly shape: Shape) {
    super(shape.type);
    const whole = this.provider.update;
    /** Sends the difference of the tags, like most services take it, and says so. */
    this.provider.update = async (id, physicalId, type, props, previous, context) => {
      if (type !== this.type) return whole(id, physicalId, type, props, previous, context);
      const { key, tags, holder } = shape;
      const [next, was] = [props, previous].map((bag) => toList(mapOf(tags(bag[key]))));
      const plan = () => planTagDiff(was, next);
      const { set, remove } = holder === undefined ? plan() : planningTagsOf([holder], plan);
      this.plans.push([[...set], remove]);
      this.edit((live) => {
        for (const name of remove) delete live[name];
        for (const [name, value] of set) live[name] = value;
      });
      return { physicalId, wasReplaced: false };
    };
  }

  override render = (live: Bag): Bag => {
    const { key, tags, hold } = this.shape;
    const held = { ...mapOf(tags(live[key])) };
    if (this.isStale && 'token' in held) held['token'] = `a ${FIRST}`;
    return { ...live, [key]: hold(this.isAnsweredReversed ? reversed(held) : held) };
  };

  edit(change: (tags: Tags) => void): void {
    const tags = mapOf(this.shape.tags(this.live[this.shape.key]));
    change(tags);
    this.live[this.shape.key] = this.shape.hold(tags);
  }

  get liveTags(): Tags {
    return mapOf(this.shape.tags(this.live[this.shape.key]));
  }

  get baseline(): Bag {
    return this.state.resources['R']!.observedProperties!;
  }

  get stored(): Tags {
    return mapOf(this.shape.tags(this.baseline[this.shape.key]));
  }

  /** Without a color the template has no such tag. */
  template(color: string | undefined): unknown {
    const { type, key, hold } = this.shape;
    const own = { ...(color !== undefined && { color }), team: 'core', token: this.hasSecret ? `a ${PW}` : this.token };
    const tags = this.isReversed ? reversed(own) : own;
    return {
      Resources: {
        R: { Type: type, Properties: { [key]: hold(tags) } },
        Later: {
          Type: 'AWS::SNS::Topic',
          Properties: { DisplayName: color ?? 'none' },
          DependsOn: 'R',
        },
      },
    };
  }
}

/** What an earlier deploy that was not certain can have stored, and what it accepted. */
export const EARLIER: Readonly<Record<string, (world: TagWorld) => void>> = {
  'as the first deploy stored it': () => undefined,
  'with a mask for all of it': (world) => void (world.baseline[world.shape.key] = '***'),
  'with a mask for the tags': (world) => {
    const { key, holder } = world.shape;
    if (holder === undefined) world.baseline[key] = '***';
    else replica(world.baseline[key])['Tags'] = '***';
  },
  'with a mask for that tag': (world) => {
    world.baseline[world.shape.key] = world.shape.hold({ ...world.stored, team: '***' });
  },
  'with a mask for its place': (world) => {
    const held = world.shape.tags(world.baseline[world.shape.key]);
    if (Array.isArray(held)) held[1] = '***';
    else world.baseline[world.shape.key] = '***';
  },
};
