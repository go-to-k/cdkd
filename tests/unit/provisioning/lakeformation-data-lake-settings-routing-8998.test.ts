import { describe, expect, it, vi } from 'vite-plus/test';
import { CloudControlProvider } from '../../../src/provisioning/cloud-control-provider.js';
import {
  isFreshRoleRefusalError,
  isIamPropagationError,
  isRetryableTransientError,
} from '../../../src/deployment/retryable-errors.js';
import { ProviderRegistry } from '../../../src/provisioning/provider-registry.js';
import * as classes from '../../../src/provisioning/provider-classes.js';
import { registerAllProviders } from '../../../src/provisioning/register-providers.js';
import { IntrinsicFunctionResolver } from '../../../src/deployment/intrinsic-function-resolver.js';
import { validateRecreateTargets } from '../../../src/deployment/recreate-targets.js';
import { replacesDeleteFirst } from '../../../src/deployment/delete-first-replacement-types.js';
import { AttributeFetcher } from '../../../src/analyzer/orphan-rewriter/attribute-fetcher.js';
import { replayCreateBags } from '../../../src/provisioning/cloud-control/shared-data-lake-settings.js';
import { replayRollback } from '../../../src/deployment/rollback-executor.js';
import { replayReplacedDeleted } from '../../../src/deployment/rollback-executor/replay-failed-replaced-deleted.js';
import type { StackState } from '../../../src/types/state.js';

const TYPE = 'AWS::LakeFormation::DataLakeSettings';
const REPLACE = { MutationType: 'REPLACE' };
const registry = new ProviderRegistry();
registerAllProviders(registry, classes);

describe('AWS::LakeFormation::DataLakeSettings routing (#8998)', () => {
  it.each([
    ['the CDK default, no MutationType', {}, undefined, undefined, 'sdk'],
    ['APPEND', { MutationType: 'APPEND' }, undefined, undefined, 'sdk'],
    ['REPLACE', REPLACE, undefined, undefined, 'cc-api'],
    ['a member newer than the schema snapshot', { NewerMember: 1 }, undefined, undefined, 'sdk'],
    ['REPLACE recorded on Cloud Control', REPLACE, REPLACE, 'cc-api', 'cc-api'],
    ['REPLACE to APPEND stays where the record is', {}, REPLACE, 'cc-api', 'cc-api'],
    ['APPEND to REPLACE stays on the provider that refuses it', REPLACE, {}, 'sdk', 'sdk'],
    ['an imported APPEND record returns from Cloud Control', {}, { Admins: [] }, 'cc-api', 'sdk'],
    ['the same with only Parameters', REPLACE, { Parameters: { A: 'b' } }, 'sdk', 'sdk'],
    ['REPLACE where the logical id was another type', REPLACE, { RoleName: 'r' }, undefined, 'cc-api'],
  ] as const)('%s', (_name, properties, previousProperties, provisionedBy, expected) => {
    const decision = registry.getProviderFor({
      resourceType: TYPE,
      properties,
      previousProperties,
      provisionedBy,
      quiet: true,
    });
    expect(decision.provisionedBy).toBe(expected);
  });

  it('--recreate-via-cc-api refuses APPEND, which Cloud Control could not create again', () => {
    const blocked = (properties: Record<string, unknown>) =>
      validateRecreateTargets({
        template: { Resources: { R: { Type: TYPE, Properties: properties } } },
        state: {
          version: 18,
          stackName: 'S',
          resources: {
            R: { resourceType: TYPE, physicalId: '1|main', properties: {}, provisionedBy: 'sdk' },
          },
          outputs: {},
          lastModified: 0,
        } as unknown as StackState,
        recreateViaCcApi: ['R'],
        allowUnsupportedProperties: new Set(),
        forceStatefulRecreation: false,
      }).blockedNoCcRoute.map((target) => target.reason);
    expect(blocked({})).toEqual(['Cloud Control only accepts it with MutationType REPLACE']);
    expect(blocked(REPLACE)).toEqual([]);
  });

  it('Fn::GetAtt serves the CloudFormation attributes, never the ownership record', async () => {
    const context = {
      template: { Resources: { R: { Type: TYPE, Properties: {} } } },
      resources: {
        R: {
          physicalId: '123456789012|main',
          resourceType: TYPE,
          properties: {},
          attributes: { UniqueId: 'main', 'cdkd:AddedSettings': '{"all":{"Admins":["x"]}}', 'cdkd:LastWriteSettings': '{"added":{"Admins":["x"]}}' },
          dependencies: [],
        },
      },
    } as never;
    const get = (name: string) =>
      new IntrinsicFunctionResolver().resolve({ 'Fn::GetAtt': ['R', name] }, context);
    expect(await get('UniqueId')).toBe('main');
    for (const key of ['cdkd:AddedSettings', 'cdkd:LastWriteSettings']) {
      const read = await get(key).catch((error: Error) => error.message);
      expect(String(read), key).not.toContain('Admins');
    }
  });

  it('another type keeps an attribute whose name starts with cdkd:', async () => {
    const attributes = { 'cdkd:x': 'v', 'cdkd:AddedSettings': 'w' };
    const custom = {
      physicalId: 'p',
      resourceType: 'Custom::Thing',
      properties: {},
      attributes,
      dependencies: [],
    };
    const context = {
      template: { Resources: { R: { Type: 'Custom::Thing', Properties: {} } } },
      resources: { R: custom },
    } as never;
    const none = { getProviderFor: () => ({ provider: {} }) } as never;
    // A custom resource's Data is never spliced, so another type stands in for the orphan.
    const other = { ...custom, resourceType: 'AWS::SSM::Parameter' };
    const fetcher = new AttributeFetcher({ R: other } as never, none, { force: true });
    for (const [name, value] of Object.entries(attributes)) {
      expect(
        await new IntrinsicFunctionResolver().resolve({ 'Fn::GetAtt': ['R', name] }, context)
      ).toBe(value);
      expect(await fetcher.getAtt('R', name)).toMatchObject({ ok: true, value });
    }
  });

  it('Cloud Control hands the delete of an APPEND record over, and keeps a REPLACE one', async () => {
    const cloudControl = new CloudControlProvider();
    vi.spyOn(cloudControl, 'assertRecordedRegionAgainstClient').mockResolvedValue(undefined as never);
    vi.spyOn(cloudControl, 'confirmDeleteTargetIdentity').mockResolvedValue(undefined);
    const own = vi
      .spyOn(classes.LakeFormationDataLakeSettingsProvider.prototype, 'delete')
      .mockResolvedValue(undefined);
    const remove = (properties: Record<string, unknown>) =>
      cloudControl.delete('R', '1|main', TYPE, properties, { deletionPolicy: 'Delete' });
    await remove({ Admins: [] });
    expect(own).toHaveBeenCalledTimes(1);
    await remove(REPLACE).catch(() => undefined);
    expect(own).toHaveBeenCalledTimes(1);
    await cloudControl.delete('R', '1|main', TYPE, { Admins: [] }, { deletionPolicy: 'Retain' });
    expect(own).toHaveBeenCalledTimes(2);
    // Without a property bag the mode is unknown, so neither provider may run.
    expect(await cloudControl.delete('R', '1|main', TYPE, undefined, {})).toMatchObject({
      outcome: 'skipped',
    });
    expect(own).toHaveBeenCalledTimes(2);
    own.mockRestore();
  });

  it.each([
    ['APPEND, with or without a pinned route', {}, {}, 1],
    ['a change to REPLACE, which it refuses', REPLACE, {}, 1],
    ['a change from REPLACE, which it refuses', {}, REPLACE, 1],
    ['REPLACE on both sides stays on Cloud Control', REPLACE, REPLACE, 0],
    ['a drift revert of REPLACE, whose readback has no mode, stays too', REPLACE, {}, 0, true],
    ['a drift revert of APPEND', {}, {}, 1, true],
  ] as Array<[string, Record<string, unknown>, Record<string, unknown>, number, true?]>)('Cloud Control hands an update over: %s', async (_name, desired, previous, calls, drift) => {
    const own = vi
      .spyOn(classes.LakeFormationDataLakeSettingsProvider.prototype, 'update')
      .mockResolvedValue({ physicalId: '1|main', wasReplaced: false });
    const context = {
      recordedAttributes: { UniqueId: 'main' },
      ...(drift && { desiredFromAwsReadback: drift }),
    };
    const cloudControl = new CloudControlProvider();
    vi.spyOn(cloudControl, 'updateInIdLogScope').mockResolvedValue({
      physicalId: '1|main',
      wasReplaced: false,
    });
    await cloudControl.update('R', '1|main', TYPE, desired, previous, context);
    expect(own).toHaveBeenCalledTimes(calls);
    if (calls > 0) expect(own).toHaveBeenCalledWith('R', '1|main', TYPE, desired, previous, context);
    own.mockRestore();
  });

  it('retries a role Lake Formation cannot see yet, but replays no custom resource for it', () => {
    const text = 'Invalid principal, arn: arn:aws:iam::123456789012:role/new';
    expect(isRetryableTransientError(new Error(text), text)).toBe(true);
    expect(isFreshRoleRefusalError(text)).toBe(true);
    expect(isIamPropagationError(text)).toBe(false);
    expect(isRetryableTransientError(new Error('x'), 'Invalid principal, arn is malformed')).toBe(false);
  });

  it.each([
    ['APPEND', { Admins: [] }, 'sdk'],
    ['REPLACE', REPLACE, 'cc-api'],
  ])('a replayed create of a Cloud Control record goes where %s can be created', async (_mode, properties, route) => {
    const create = vi.fn().mockResolvedValue({ physicalId: '1|main' });
    const routes: unknown[] = [];
    const providerRegistry = {
      getProviderFor: (input: Parameters<typeof registry.getProviderFor>[0]) => {
        const { provisionedBy } = registry.getProviderFor(input);
        routes.push(provisionedBy);
        return { provider: { create, delete: vi.fn() }, provisionedBy };
      },
    };
    const logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn(), child: () => logger };
    const old = {
      physicalId: '1|main',
      resourceType: TYPE,
      properties,
      attributes: {},
      dependencies: [],
      provisionedBy: 'cc-api',
    };
    const op = {
      logicalId: 'R',
      changeType: 'UPDATE',
      resourceType: TYPE,
      physicalId: '1|main',
      oldDeletedBeforeCreate: true,
      previousState: old,
    };
    const ctx = { logger, recordEvent: vi.fn(), providerRegistry, region: 'us-east-1' };
    const failed = { R: { ...old } };
    await replayReplacedDeleted('recreate-failed-replaced-deleted', {
      op,
      stateResources: failed,
      stackName: 'S',
      ctx,
      result: { failures: 0, warnings: 0, skipped: 0 },
      mask: (text: string) => text,
      secrets: new Map(),
      resolver: {},
      options: {},
    } as never).catch(() => undefined);
    expect(create).toHaveBeenCalledTimes(1);
    expect(routes[0]).toBe(route);
    expect(failed.R.provisionedBy).toBe(route);

    routes.length = 0;
    const state = { R: { ...old, physicalId: '1|new', provisionedBy: 'sdk' } };
    const reversed = { ...op, physicalId: '1|new', provisionedBy: 'sdk', oldResourceRetained: false };
    await replayRollback([reversed] as never, state as never, 'S', ctx as never);
    expect(create).toHaveBeenCalledTimes(2);
    expect(state.R.provisionedBy).toBe(route);
  });

  it('a replayed create of another type keeps the recorded route', () => {
    expect(replayCreateBags('AWS::SNS::Topic', { DisplayName: 'x' })).toEqual({});
  });

  it('a replayed REPLACE create stays on Cloud Control under --prefer-sdk-route', () => {
    const preferring = new ProviderRegistry();
    registerAllProviders(preferring, classes);
    preferring.allowUnsupportedProperties([`${TYPE}:MutationType`]);
    const route = (bags: object) =>
      preferring.getProviderFor({ resourceType: TYPE, provisionedBy: 'cc-api', quiet: true, ...bags })
        .provisionedBy;
    // Control: with the previous side too, the override moves the record.
    expect(route({ properties: REPLACE, previousProperties: REPLACE })).toBe('sdk');
    expect(route(replayCreateBags(TYPE, REPLACE))).toBe('cc-api');
  });

  it('state orphan --force does not splice the ownership record into another resource', async () => {
    const orphan = {
      physicalId: '1|main',
      resourceType: TYPE,
      properties: {},
      attributes: { UniqueId: 'main', 'cdkd:AddedSettings': '{"all":{}}' },
    };
    const none = { getProviderFor: () => ({ provider: {} }) } as never;
    const fetcher = new AttributeFetcher({ R: orphan } as never, none, { force: true });
    expect(await fetcher.getAtt('R', 'UniqueId')).toMatchObject({ ok: true, value: 'main' });
    expect(await fetcher.getAtt('R', 'cdkd:AddedSettings')).toMatchObject({ ok: false });
  });

  it('a replacement deletes first, or the old copy would take out what the new one declares', () => {
    expect(replacesDeleteFirst(TYPE, TYPE, { recorded: {}, desired: {} })).toBe(true);
  });
});
