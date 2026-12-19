/**
 * go-to-k/cdkd#8647: an `AWS::ApiGateway::Stage` `CanarySetting` that omits
 * `DeploymentId` takes the stage's own deployment, as CloudFormation fills it
 * (measured, us-east-1): `CreateStage` refuses a canary without one
 * ("Deployment id must be non-empty"). On update API Gateway fills an added
 * canary's id itself from the stage's deployment when the first
 * `/canarySettings/*` op applies. A block setting nothing creates no canary,
 * as in CloudFormation. The fill reaches only the request, never the record.
 *
 * The invariant cases walk every canary shape through each entry point:
 * create (deploy, replacement, rollback re-create) and update (template,
 * rollback replay, drift revert readback).
 */
import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    apiGateway: { send: mockSend, config: { region: () => Promise.resolve('us-east-1') } },
  }),
}));

vi.mock('@aws-sdk/client-api-gateway', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aws-sdk/client-api-gateway')>()),
  APIGatewayClient: vi.fn(() => ({
    send: (command: unknown) => mockSend(command),
    config: { retryStrategy: () => Promise.resolve(undefined) },
  })),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) {
      return this;
    }),
  };
  return {
    getLogger: () => ({
      child: () => childLogger,
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  };
});

import { ApiGatewayProvider } from '../../../src/provisioning/providers/apigateway-provider.js';
import { calculateResourceDrift } from '../../../src/analyzer/drift-calculator.js';

const STAGE = 'AWS::ApiGateway::Stage';
const BASE = { RestApiId: 'api-1', StageName: 'live', DeploymentId: 'dep-1' };

interface Sent {
  name: string;
  input: Record<string, unknown>;
}
const sent = (): Sent[] =>
  mockSend.mock.calls.map(([command]) => ({
    name: (command as { constructor: { name: string } }).constructor.name,
    input: (command as { input: Record<string, unknown> }).input,
  }));
const createInput = (): Record<string, unknown> =>
  sent().find((command) => command.name === 'CreateStageCommand')!.input;
const updateOps = (): Array<{ op: string; path: string; value?: string }> =>
  sent()
    .filter((command) => command.name === 'UpdateStageCommand')
    .flatMap(
      (command) => command.input['patchOperations'] as Array<{ op: string; path: string; value?: string }>
    );

/** Every canary block shape over the four members: each present or absent. */
function canaryShapes(): Array<Record<string, unknown>> {
  const shapes: Array<Record<string, unknown>> = [];
  for (let mask = 0; mask < 16; mask++) {
    const shape: Record<string, unknown> = {};
    if (mask & 1) shape['PercentTraffic'] = 10;
    if (mask & 2) shape['DeploymentId'] = 'dep-canary';
    if (mask & 4) shape['UseStageCache'] = false;
    if (mask & 8) shape['StageVariableOverrides'] = { flag: 'on' };
    shapes.push(shape);
  }
  // A declared but empty overrides map sets nothing, like an absent one.
  shapes.push({ StageVariableOverrides: {} });
  return shapes;
}
const setsNothing = (shape: Record<string, unknown>): boolean =>
  Object.entries(shape).every(
    ([key, value]) =>
      key === 'StageVariableOverrides' && Object.keys(value as object).length === 0
  );

describe('Stage CanarySetting without DeploymentId (go-to-k/cdkd#8647)', () => {
  let provider: ApiGatewayProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSend.mockResolvedValue({});
    provider = new ApiGatewayProvider();
  });

  describe('create', () => {
    it("fills the canary's DeploymentId with the stage's own, as CloudFormation does", async () => {
      await provider.create('Stage', STAGE, {
        ...BASE,
        CanarySetting: { PercentTraffic: 10, UseStageCache: false },
      });

      expect(createInput()['canarySettings']).toEqual({
        percentTraffic: 10,
        deploymentId: 'dep-1',
        stageVariableOverrides: undefined,
        useStageCache: false,
      });
    });

    it('sends a declared canary DeploymentId as declared', async () => {
      await provider.create('Stage', STAGE, {
        ...BASE,
        CanarySetting: { PercentTraffic: 10, DeploymentId: 'dep-2' },
      });

      expect(createInput()['canarySettings']).toMatchObject({ deploymentId: 'dep-2' });
    });

    it('creates no canary for an empty block, as CloudFormation does', async () => {
      await provider.create('Stage', STAGE, { ...BASE, CanarySetting: {} });

      expect(createInput()['canarySettings']).toBeUndefined();
    });

    it('leaves the properties it was given (the record) as the template declared them', async () => {
      const properties = { ...BASE, CanarySetting: { PercentTraffic: 10 } };
      const before = structuredClone(properties);

      await provider.create('Stage', STAGE, properties);

      expect(properties).toEqual(before);
    });
  });

  describe('update', () => {
    it('adds a canary without DeploymentId through its member ops alone (API Gateway fills the id)', async () => {
      await provider.update(
        'Stage',
        'live',
        STAGE,
        { ...BASE, CanarySetting: { PercentTraffic: 10 } },
        { ...BASE }
      );

      expect(updateOps()).toEqual([
        { op: 'replace', path: '/canarySettings/percentTraffic', value: '10' },
      ]);
    });

    it('moves the stage deployment BEFORE the added canary, so the canary starts on the new one', async () => {
      await provider.update(
        'Stage',
        'live',
        STAGE,
        { ...BASE, DeploymentId: 'dep-2', CanarySetting: { PercentTraffic: 10 } },
        { ...BASE }
      );

      expect(updateOps()).toEqual([
        { op: 'replace', path: '/deploymentId', value: 'dep-2' },
        { op: 'replace', path: '/canarySettings/percentTraffic', value: '10' },
      ]);
    });

    it('a rollback replay re-adding a canary without DeploymentId sends no empty id', async () => {
      await provider.update(
        'Stage',
        'live',
        STAGE,
        { ...BASE, CanarySetting: { PercentTraffic: 10 } },
        { ...BASE },
        { replayingState: true, restoredObservedProperties: { ...BASE } }
      );

      expect(updateOps()).toEqual([
        { op: 'replace', path: '/canarySettings/percentTraffic', value: '10' },
      ]);
    });
  });

  it('a filled canary id the template omits is no drift, against either baseline', () => {
    const declared = { ...BASE, CanarySetting: { PercentTraffic: 10 } };
    const live = {
      ...BASE,
      CanarySetting: { PercentTraffic: 10, DeploymentId: 'dep-1', UseStageCache: false },
    };
    const options = { resourceType: STAGE, declaredProperties: declared };
    // The post-create read baseline holds the filled id too...
    expect(calculateResourceDrift(live, live, options)).toEqual([]);
    // ...and a template-only baseline compares the declared members alone.
    expect(calculateResourceDrift(declared, live, options)).toEqual([]);
  });

  describe('invariant over every canary shape', () => {
    it.each(canaryShapes().map((shape) => [JSON.stringify(shape), shape] as const))(
      'create %s: a canary exactly when the block sets a member, always with a deployment id',
      async (_label, shape) => {
        const properties = { ...BASE, CanarySetting: shape };
        const before = structuredClone(properties);

        await provider.create('Stage', STAGE, properties);

        const canary = createInput()['canarySettings'] as Record<string, unknown> | undefined;
        if (setsNothing(shape)) {
          expect(canary).toBeUndefined();
        } else {
          expect(canary?.['deploymentId']).toBe(shape['DeploymentId'] ?? 'dep-1');
        }
        expect(properties).toEqual(before);
      }
    );

    const modes = [
      ['template', undefined],
      ['replay', { replayingState: true, restoredObservedProperties: { ...BASE } }],
      ['readback', { desiredFromAwsReadback: true }],
    ] as const;
    const prevs: Array<[string, Record<string, unknown> | undefined]> = [
      ['no canary', undefined],
      ['canary with id', { PercentTraffic: 5, DeploymentId: 'dep-old' }],
      ['canary without id', { PercentTraffic: 5 }],
    ];
    const cases = modes.flatMap(([mode, context]) =>
      prevs.flatMap(([prevLabel, prev]) =>
        [false, true].flatMap((switchDeployment) =>
          canaryShapes().map(
            (shape) =>
              [
                `${mode} / ${prevLabel} / ${switchDeployment ? 'deployment moves' : 'same deployment'} / ${JSON.stringify(shape)}`,
                context,
                prev,
                switchDeployment,
                shape,
              ] as const
          )
        )
      )
    );

    it.each(cases)(
      'update %s: no empty canary id, and the stage deployment moves before any canary op',
      async (_label, context, prev, switchDeployment, shape) => {
        const previous = { ...BASE, ...(prev !== undefined && { CanarySetting: prev }) };
        const desired = {
          ...BASE,
          ...(switchDeployment && { DeploymentId: 'dep-2' }),
          CanarySetting: shape,
        };

        await provider.update('Stage', 'live', STAGE, desired, previous, context);

        const ops = updateOps();
        for (const op of ops) {
          if (op.path === '/canarySettings/deploymentId') expect(op.value).toBeTruthy();
        }
        const firstCanary = ops.findIndex(
          (op) => op.op === 'replace' && op.path.startsWith('/canarySettings/')
        );
        const deployment = ops.findIndex((op) => op.path === '/deploymentId');
        if (firstCanary !== -1 && deployment !== -1) {
          expect(deployment).toBeLessThan(firstCanary);
        }
        // A canary added from none: some member op is sent exactly when the
        // block sets a member (an empty block adds none, as in CloudFormation).
        if (prev === undefined) expect(firstCanary !== -1).toBe(!setsNothing(shape));
      }
    );
  });
});
