/**
 * go-to-k/cdkd#9856: the write-only removal guard (#8081) refused removals
 * CloudFormation completes, because nobody had measured them.
 *
 * The class half: AWS refuses the two spellings of a read-back-exclusive pair
 * (`CC_READ_BACK_EXCLUSIVE_KEYS`) together, so moving from the write-only
 * spelling to the read-back one must never be refused, nor may undoing that move
 * send both. Generated over that table, so an added pair is covered.
 */
import { describe, expect, it } from 'vite-plus/test';
import { findCcWriteOnlyRemovalRefusals } from '../../../src/provisioning/cc-write-only-removals.js';
import { CC_READ_BACK_EXCLUSIVE_KEYS } from '../../../src/provisioning/cc-read-back-exclusive-keys.js';
import { WRITE_ONLY_PATHS_SNAPSHOT } from '../../../src/provisioning/write-only-snapshot.generated.js';
import { ccWriteOnlyRemovalText } from '../../../src/provisioning/cc-write-only-removals.js';
import { classifyCcRemovals, keepLiveCcRemovals, keepRecordedCcRemovals } from '../../../src/deployment/rollback-executor/replay-cc-removal-keep.js';
import { neverShowsRemoved, showsRemoved } from '../../../src/provisioning/cloud-control/late-apply-settle.js';
import type { ResourceChange, ResourceState } from '../../../src/types/state.js';

type Bag = Record<string, unknown>;

/** The properties the guard refuses for an update from `recorded` to `desired`. */
function refused(type: string, recorded: Bag, desired: Bag): string[] {
  const change = {
    logicalId: 'R',
    changeType: 'UPDATE',
    resourceType: type,
    currentProperties: recorded,
    desiredProperties: desired,
    propertyChanges: [...new Set([...Object.keys(recorded), ...Object.keys(desired)])]
      .filter((path) => recorded[path] !== desired[path])
      .map((path) => ({
        path,
        oldValue: recorded[path],
        newValue: desired[path],
        requiresReplacement: false,
      })),
  } as ResourceChange;
  const record = {
    physicalId: 'p',
    resourceType: type,
    provisionedBy: 'cc-api',
    properties: recorded,
    attributes: {},
    dependencies: [],
  } as ResourceState;
  return findCcWriteOnlyRemovalRefusals({
    changes: new Map([['R', change]]),
    stateResources: { R: record },
    routesToCloudControl: () => true,
  }).map((row) => row.property);
}

const ALIAS = 'AWS::StepFunctions::StateMachineAlias';
const BUS = 'AWS::Events::EventBusPolicy';
const STREAM = 'AWS::KinesisFirehose::DeliveryStream';
const V1 = 'arn:aws:states:us-east-1:123456789012:stateMachine:s:1';
const GRADUAL = { StateMachineVersionArn: V1, Type: 'ALL_AT_ONCE' };
const FIXED = [{ StateMachineVersionArn: V1, Weight: 100 }];

describe('removals CloudFormation completes (go-to-k/cdkd#9856)', () => {
  it.each([
    ['AWS::Amplify::App', ['AutoBranchCreationConfig', 'BasicAuthConfig']],
    ['AWS::Amplify::Branch', ['BasicAuthConfig']],
    ['AWS::CloudFormation::StackSet', ['OperationPreferences']],
    ['AWS::Cognito::ManagedLoginBranding', ['ReturnMergedResources']],
    ['AWS::Location::APIKey', ['ForceUpdate', 'NoExpiry']],
    ['AWS::ServiceCatalog::ServiceAction', ['AcceptLanguage']],
  ])('%s: lets %j go, together and one at a time', (type, properties) => {
    const recorded = { Name: 'n', ...Object.fromEntries(properties.map((p) => [p, { k: 'v' }])) };
    expect(refused(type, recorded, { Name: 'n' })).toEqual([]);
    for (const property of properties) {
      const { [property]: _dropped, ...desired } = recorded as Bag;
      expect(refused(type, recorded, desired), property).toEqual([]);
    }
  });

  it('a revert that drops an Amplify setting says AWS keeps it, naming no value', () => {
    const app = 'AWS::Amplify::App';
    const state = (properties: Bag) =>
      ({ physicalId: 'p', resourceType: app, properties, attributes: {} }) as unknown as ResourceState;
    const warned: string[] = [];
    const revert = (current: Bag) =>
      keepRecordedCcRemovals({
        logicalId: 'R',
        resourceType: app,
        restored: state({ Name: 'n' }),
        current: state(current),
        warn: (line) => warned.push(line),
        viaCloudControl: true,
      });
    const off = { EnableBasicAuth: false, Username: 'marker-user' };
    expect(revert({ Name: 'n', BasicAuthConfig: off }).properties).toEqual({ Name: 'n' });
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('AWS keeps the setting');
    expect(warned[0]).toContain('BasicAuthConfig');
    expect(warned[0]).not.toContain('marker-user');
    revert({ Name: 'n' });
    expect(warned).toHaveLength(1);
  });

  it('a revert of a failed update says AWS may keep it', async () => {
    const type = 'AWS::Amplify::Branch';
    const warned: string[] = [];
    await keepLiveCcRemovals(
      {} as never,
      { logicalId: 'R', resourceType: type, revertVia: 'cc-api' },
      'p',
      { physicalId: 'p', resourceType: type, properties: {}, attributes: {} } as never,
      { removedFrom: { BasicAuthConfig: { EnableBasicAuth: false } }, warn: (l) => warned.push(l) }
    );
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain('AWS may keep the setting');
  });

  it('keeps refusing the unmeasured neighbours', () => {
    expect(refused('AWS::Amplify::App', { Name: 'n', OauthToken: 't' }, { Name: 'n' })).toEqual([
      'OauthToken',
    ]);
    expect(refused('AWS::CloudFormation::StackSet', { CallAs: 'DELEGATED_ADMIN' }, {})).toEqual([
      'CallAs',
    ]);
  });

  it('lets an alias go from a gradual deployment to a fixed version, a new one included', () => {
    const recorded = { Name: 'live', DeploymentPreference: GRADUAL };
    expect(refused(ALIAS, recorded, { Name: 'live', RoutingConfiguration: FIXED })).toEqual([]);
    const unresolved = [{ StateMachineVersionArn: { Ref: 'V2' }, Weight: 100 }];
    expect(refused(ALIAS, recorded, { Name: 'live', RoutingConfiguration: unresolved })).toEqual([]);
    expect(refused(ALIAS, recorded, { Name: 'live' })).toEqual(['DeploymentPreference']);
    expect(ccWriteOnlyRemovalText('A', ALIAS, 'DeploymentPreference').nextStep).toContain(
      'declare RoutingConfiguration in its place'
    );
  });

  it('a revert to the fixed version does not send the gradual deployment beside it', () => {
    const forward = { Name: 'live', DeploymentPreference: GRADUAL };
    const kept = (restored: Bag) => {
      const { keep, secret } = classifyCcRemovals(ALIAS, restored, forward, undefined, [], true);
      return [...keep, ...secret];
    };
    expect(kept({ Name: 'live', RoutingConfiguration: FIXED })).toEqual([]);
    expect(kept({ Name: 'live' })).toContain('DeploymentPreference');
  });

  it('lets a bus policy move from its short form to a Statement, and only then', () => {
    const short = { Action: 'events:PutEvents', Principal: '*', Condition: { Key: 'k' } };
    const Statement = { Effect: 'Allow' };
    expect(refused(BUS, short, { Statement })).toEqual([]);
    // EventBridge refuses a Statement beside what is left of the short form.
    expect(refused(BUS, short, { Statement, Action: short.Action, Principal: '*' })).toEqual([
      'Condition',
    ]);
    // Another short-form key changing beside it carries no condition: still refused.
    const { Condition: _c, ...unconditional } = short;
    expect(refused(BUS, short, { ...unconditional, Action: 'events:*' })).toEqual(['Condition']);
    expect(refused(BUS, { ...short, Statement }, { ...unconditional, Statement })).toEqual([
      'Condition',
    ]);
  });

  it('lets a stream move between its two S3 spellings, and not lose its destination', () => {
    const S3 = { S3DestinationConfiguration: { BufferingHints: 1 } };
    const EXTENDED = { ExtendedS3DestinationConfiguration: { BufferingHints: 2 } };
    expect(refused(STREAM, S3, EXTENDED)).toEqual([]);
    expect(refused(STREAM, EXTENDED, S3)).toEqual([]);
    expect(refused(STREAM, S3, {})).toEqual(['S3DestinationConfiguration']);
  });
});

describe('every read-back-exclusive pair can move back to its read-back spelling', () => {
  const moves = Object.entries(CC_READ_BACK_EXCLUSIVE_KEYS).flatMap(([type, pairs]) => {
    const writeOnly = new Set((WRITE_ONLY_PATHS_SNAPSHOT.get(type) ?? []).map((path) => path[0]!));
    return pairs.flatMap(({ readBack, writtenAs }) =>
      writtenAs.filter((key) => writeOnly.has(key)).map((key) => [type, key, readBack] as const)
    );
  });

  it('reads the table', () => {
    expect(moves.length).toBeGreaterThanOrEqual(8);
    expect(moves).toContainEqual([ALIAS, 'DeploymentPreference', 'RoutingConfiguration']);
  });

  it('refuses none', () => {
    const wrong = moves
      .filter(([type, from, to]) => refused(type, { [from]: 'v' }, { [to]: 'w' }).length > 0)
      .map((move) => move.join(' '));
    expect(wrong).toEqual([]);
  });

  it('refuses a move whose read-back spelling is absent or unchanged', () => {
    // Measured rows that let the removal through on their own.
    const kept = new Set([
      'AWS::DocDB::DBCluster RotateMasterUserPassword MasterUserSecretKmsKeyId',
      'AWS::AppSync::FunctionConfiguration CodeS3Location Code',
    ]);
    const wrong = moves
      .filter((move) => !kept.has(move.join(' ')))
      .filter(
        ([type, from, to]) =>
          refused(type, { [from]: 'v' }, {}).length === 0 ||
          refused(type, { [from]: 'v', [to]: 'w' }, { [to]: 'w' }).length === 0
      )
      .map((move) => move.join(' '));
    expect(wrong).toEqual([]);
  });

  it('undoing a move is confirmed by the observed value, and not waited for without one', () => {
    const context = (observed: Bag) =>
      ({ replayingState: true, restoredObservedProperties: observed }) as never;
    for (const [type, from, to] of moves) {
      const label = `${type} ${from} ${to}`;
      const never = (ctx: never | undefined, desired: Bag = { [from]: 'v' }) =>
        neverShowsRemoved(type, to, desired, ctx);
      expect(never(undefined), label).toBe(true);
      expect(never(context({})), label).toBe(true);
      // Neither spelling declared: AWS does show the removal.
      expect(never(undefined, {}), label).toBe(false);
      // The record observed it: a forward write still landing reads as not yet removed.
      const seen = context({ [to]: ['old'] });
      expect(never(seen), label).toBe(false);
      expect(showsRemoved(type, to, ['old'], seen), label).toBe(true);
      expect(showsRemoved(type, to, ['forward'], seen), label).toBe(false);
    }
  });

  it('undoing a move sends one spelling', () => {
    const wrong = moves
      .filter(([type, from, to]) => {
        // A bus policy's short form is only whole with its Action.
        const restored = { ...(type === BUS && { Action: 'a' }), [from]: 'v' };
        const { keep, secret } = classifyCcRemovals(type, restored, { [to]: 'w' }, undefined, [], true);
        return [...keep, ...secret].includes(to);
      })
      .map((move) => move.join(' '));
    expect(wrong).toEqual([]);
  });
});
