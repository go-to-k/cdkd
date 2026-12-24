/**
 * go-to-k/cdkd#7602: the generated invariant over the keep-on-removal class.
 *
 * A key the template removes may keep its live value in AWS: every #7538
 * keep fix, and every removed key the update caller warns is "left at its
 * current AWS value". The fix is in the shared persist path and reads no
 * per-type list, so a new keep fix cannot bypass it — this file pins that by
 * walking EVERY removal-aware key every registered SDK provider declares
 * (`removalHandledInUpdate`, `removalDefaults`), plus the #7538 keep set named
 * below and a key no provider declares (the warned "left at its live value"
 * arm, and the Cloud Control route), x the secret forms a previous record
 * holds at that key x the writers that persist a readback:
 *
 * - the deploy's save (`redactStateForPersist`) after an in-place update;
 * - the same save when the removal deploy took NO readback, then the next one;
 * - a later deploy's save of the carried record;
 * - `cdkd state refresh-observed` (`maskOffTemplateEchoes` with `previous`);
 * - the rollback's observed refresh after a revert to a record lacking the key.
 *
 * Each asserts the plaintext reaches no persisted byte and the masked
 * position is named in `observedMaskedLeaves`.
 */
import { describe, it, expect, vi } from 'vite-plus/test';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import {
  markSameGenerationBag,
  maskOffTemplateEchoes,
  observedMaskedLeavesOf,
} from '../../../src/deployment/secret-redaction.js';
import { withRefreshedObservedBaseline } from '../../../src/deployment/rollback-executor/replay-observed-refresh.js';
import type { ResourceProvider } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';

vi.mock('../../../src/utils/logger.js', () => {
  const child = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...child, child: () => child }) };
});
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

/** The #7538 keep fixes on main, each a (type, top-level key) its provider keeps on removal. */
const KEEP_SET: ReadonlyArray<readonly [string, string]> = [
  ['AWS::Lambda::Function', 'Handler'],
  ['AWS::Lambda::EventInvokeConfig', 'DestinationConfig'],
  ['AWS::Lambda::EventInvokeConfig', 'MaximumEventAgeInSeconds'],
  ['AWS::Lambda::EventInvokeConfig', 'MaximumRetryAttempts'],
  ['AWS::Lambda::EventSourceMapping', 'KmsKeyArn'],
  ['AWS::ECR::Repository', 'ImageScanningConfiguration'],
  ['AWS::ECR::Repository', 'ImageTagMutability'],
  ['AWS::Kinesis::Stream', 'RetentionPeriodHours'],
  ['AWS::Kinesis::Stream', 'DesiredShardLevelMetrics'],
  ['AWS::S3::Bucket', 'AccelerateConfiguration'],
  ['AWS::IAM::User', 'Path'],
  ['AWS::IAM::Group', 'Path'],
  ['AWS::EC2::VPCEndpoint', 'PrivateDnsEnabled'],
  ['AWS::RDS::DBProxyEndpoint', 'VpcSecurityGroupIds'],
  ['AWS::StepFunctions::StateMachine', 'EncryptionConfiguration'],
  ['AWS::StepFunctions::StateMachine', 'LoggingConfiguration'],
  ['AWS::StepFunctions::StateMachine', 'TracingConfiguration'],
  ['AWS::ApiGateway::Authorizer', 'AuthorizerCredentials'],
  ['AWS::ApiGateway::Stage', 'AccessLogSetting'],
  ['AWS::EMR::Cluster', 'VisibleToAllUsers'],
  ['AWS::ECS::Cluster', 'ClusterSettings'],
  ['AWS::ECS::Cluster', 'ServiceConnectDefaults'],
  ['AWS::ECS::Service', 'PlatformVersion'],
  ['AWS::EC2::Subnet', 'MapPublicIpOnLaunch'],
];
/** A key no provider declares: the warned "left at its live value" arm, and the Cloud Control route. */
const UNDECLARED_KEY = 'UndeclaredKept7602';

async function removalPopulation(): Promise<Array<readonly [string, string]>> {
  const { ProviderRegistry } = await import('../../../src/provisioning/provider-registry.js');
  const { loadProviderClasses, registerAllProviders } = await import(
    '../../../src/provisioning/register-providers.js'
  );
  const registry = new ProviderRegistry();
  registerAllProviders(registry, await loadProviderClasses());
  const pairs = new Map<string, readonly [string, string]>();
  const add = (type: string, key: string): void => {
    pairs.set(`${type}\u0000${key}`, [type, key]);
  };
  for (const type of registry.getRegisteredTypes()) {
    const provider = registry.getProvider(type);
    for (const key of provider.removalHandledInUpdate?.get(type) ?? []) add(type, key);
    for (const key of provider.removalDefaults?.get(type)?.keys() ?? []) add(type, key);
    add(type, UNDECLARED_KEY);
  }
  registeredTypes = new Set(registry.getRegisteredTypes());
  declaredCount = pairs.size;
  for (const [type, key] of KEEP_SET) add(type, key);
  return [...pairs.values()];
}
/** Read off the registry before the keep set is added (the floors below). */
let registeredTypes = new Set<string>();
let declaredCount = 0;

const PLAINTEXT = 'kept-pl41ntext-7602';

/** A secret the previous record held at the removed key, and what AWS reads back there. */
interface Form {
  readonly name: string;
  readonly recorded: unknown;
  readonly live: unknown;
  readonly noEchoLeaves?: (string | number)[][];
}
const formsFor = (key: string): readonly Form[] => [
  { name: 'secretsmanager', recorded: '{{resolve:secretsmanager:app/7602:SecretString:k}}', live: PLAINTEXT },
  { name: 'ssm-secure embedded', recorded: 'pre-{{resolve:ssm-secure:/app/7602}}-post', live: `pre-${PLAINTEXT}-post` },
  { name: 'NoEcho', recorded: '***', live: PLAINTEXT, noEchoLeaves: [[key]] },
  { name: 'nested member', recorded: { Inner: '{{resolve:ssm-secure:/app/7602/n}}' }, live: { Inner: PLAINTEXT } },
];

const ID = 'R';

function persisted(record: ResourceState, prior: ResourceState | undefined): ResourceState {
  const engine = new DeployEngine({} as never, {} as never, {} as never, {} as never, {} as never, { dryRun: false }, 'us-east-1');
  if (prior !== undefined) engine.secretsRun.priorRecords.set(ID, prior);
  const state: StackState = {
    version: 18,
    stackName: 'Stack7602',
    region: 'us-east-1',
    resources: { [ID]: record },
    outputs: {},
    lastModified: 0,
  };
  return (engine as unknown as { redactStateForPersist(s: StackState): StackState }).redactStateForPersist(state)
    .resources[ID]!;
}

describe('a secret at a removed key is never persisted from a readback (go-to-k/cdkd#7602)', () => {
  it('the population: every removal-aware key of every SDK provider, the keep set, and an undeclared key', async () => {
    await removalPopulation();
    // Floors, not counts, over what the REGISTRY declares (before the keep
    // set and the undeclared key are added): a provider gaining a removal key
    // only grows them; an empty registry reads 0.
    expect(declaredCount - registeredTypes.size).toBeGreaterThan(300);
    // Every keep fix names a type an SDK provider serves.
    for (const [type] of KEEP_SET) expect(registeredTypes.has(type), type).toBe(true);
  }, 120_000);

  it('every (type, key) x form x writer: no plaintext, the position named', async () => {
    const pairs = await removalPopulation();
    let cases = 0;
    for (const [type, key] of pairs) {
      for (const form of formsFor(key)) {
        cases++;
        const label = `${type} ${key} (${form.name})`;
        const priorRecord: ResourceState = {
          physicalId: 'phys-7602',
          resourceType: type,
          properties: { Fixture7602: 'kept-7602', [key]: form.recorded },
          observedProperties: { Fixture7602: 'kept-7602', [key]: form.recorded },
          ...(form.noEchoLeaves && { noEchoLeaves: form.noEchoLeaves }),
        };
        const live = { Fixture7602: 'kept-7602', [key]: structuredClone(form.live) };
        // The in-place update's new record: the template removed the key.
        const removal = persisted(
          {
            physicalId: 'phys-7602',
            resourceType: type,
            properties: { Fixture7602: 'kept-7602' },
            observedProperties: markSameGenerationBag(structuredClone(live)),
          },
          priorRecord
        );
        expect(JSON.stringify(removal), `${label}: removal deploy`).not.toContain(PLAINTEXT);
        expect(observedMaskedLeavesOf(removal), `${label}: named`).toEqual([[key]]);

        // A later in-place update re-reads it: its new record carries none of
        // the stored one's fields; the stored removal record is its prior.
        const later = persisted(
          {
            physicalId: 'phys-7602',
            resourceType: type,
            properties: { Fixture7602: 'kept-7602', Other: 'x' },
            observedProperties: markSameGenerationBag({ ...structuredClone(live), Other: 'x' }),
          },
          removal
        );
        expect(JSON.stringify(later), `${label}: later deploy`).not.toContain(PLAINTEXT);
        expect(observedMaskedLeavesOf(later), `${label}: carried`).toEqual([[key]]);

        // The removal deploy took no readback; the next one does.
        const unread = persisted(
          { physicalId: 'phys-7602', resourceType: type, properties: { Fixture7602: 'kept-7602' } },
          priorRecord
        );
        expect(observedMaskedLeavesOf(unread), `${label}: kept without a readback`).toEqual([[key]]);
        const reread = persisted(
          {
            physicalId: 'phys-7602',
            resourceType: type,
            properties: { Fixture7602: 'kept-7602', Other: 'x' },
            observedProperties: markSameGenerationBag({ ...structuredClone(live), Other: 'x' }),
          },
          unread
        );
        expect(JSON.stringify(reread), `${label}: read after an unread removal`).not.toContain(PLAINTEXT);

        // `cdkd state refresh-observed` on the stored removal record.
        const refreshed = maskOffTemplateEchoes({
          bag: structuredClone(live),
          readback: structuredClone(live),
          properties: removal.properties,
          physicalId: removal.physicalId,
          previous: removal.observedMaskedLeaves,
        });
        expect(JSON.stringify(refreshed.bag), `${label}: refresh-observed`).not.toContain(PLAINTEXT);
      }
    }
    expect(cases).toBe(pairs.length * 4);
  }, 120_000);

  it('a key that read a NoEcho parameter, masked by the value scan, is named from a template bag spelling only the Ref', () => {
    // The automatic rollback of a deploy that ADDED it: the template bag holds
    // `{ Ref: <NoEcho parameter> }`, the bag the mask-only needle masked.
    const out = maskOffTemplateEchoes({
      bag: { Fixture7602: 'kept-7602', Description: '***' },
      readback: { Fixture7602: 'kept-7602', Description: PLAINTEXT },
      properties: { Fixture7602: 'kept-7602' },
      physicalId: 'phys-7602',
      prior: [{ properties: { Fixture7602: 'kept-7602', Description: { Ref: 'SecretParam' } } }],
    });
    expect(JSON.stringify(out.bag)).not.toContain(PLAINTEXT);
    expect(out.leaves).toEqual([['Description']]);
  });

  describe('the rollback observed refresh after a revert to a record lacking the key', () => {
    const restored: ResourceState = {
      physicalId: 'phys-7602',
      resourceType: 'AWS::StepFunctions::StateMachine',
      properties: { Fixture7602: 'kept-7602' },
      observedProperties: { Fixture7602: 'kept-7602' },
    };
    const forward: ResourceState = {
      ...restored,
      properties: { Fixture7602: 'kept-7602', Description: '{{resolve:secretsmanager:app/7602:SecretString:k}}' },
    };
    const run = (
      stateResources: Record<string, ResourceState>,
      op: Record<string, unknown> = {}
    ): Promise<ResourceState> =>
      withRefreshedObservedBaseline(restored, {
        provider: {
          readCurrentState: vi.fn(async () => ({ Fixture7602: 'kept-7602', Description: PLAINTEXT })),
        } as unknown as ResourceProvider,
        op: { logicalId: ID, resourceType: restored.resourceType, ...op },
        desiredProps: { Fixture7602: 'kept-7602' },
        restored,
        stateResources,
        // `cdkd rollback`: the replay resolved only the restored record, which names no secret.
        secrets: new Map(),
        noEcho: { substituted: [] },
        mask: (text) => text,
        logger: { debug: vi.fn() },
        inScope: (fn) => fn(),
        capture: undefined,
        publicTokens: new Set(['us-east-1', 'Stack7602']),
      });

    it('the forward record the replay holds names the secret', async () => {
      const out = await run({ [ID]: forward });
      expect(JSON.stringify(out)).not.toContain(PLAINTEXT);
      expect(out.observedMaskedLeaves).toEqual([['Description']]);
    });

    it("a failed forward update's journaled attemptedProperties name it", async () => {
      const out = await run({ [ID]: restored }, { attemptedProperties: forward.properties });
      expect(JSON.stringify(out)).not.toContain(PLAINTEXT);
    });

    it("a completed forward's journaled template bag alone names it", async () => {
      const out = await run({}, { properties: forward.properties });
      expect(JSON.stringify(out)).not.toContain(PLAINTEXT);
      expect(out.observedMaskedLeaves).toEqual([['Description']]);
    });

    it("a failed forward's attemptedProperties, journaled with the mask at the position, name it", async () => {
      const out = await run({}, { attemptedProperties: { Fixture7602: 'kept-7602', Description: '***' } });
      expect(JSON.stringify(out)).not.toContain(PLAINTEXT);
      expect(out.observedMaskedLeaves).toEqual([['Description']]);
    });

    it('a forward record holding RESOLVED values names the key its scrub proved secret', async () => {
      // The automatic rollback's in-memory forward record spells no reference;
      // the op's resolved bag rewrites the readback leaf into its reference.
      const secrets = new Map([[PLAINTEXT, '{{resolve:secretsmanager:app/7602:SecretString:k}}']]);
      const warn = vi.fn();
      const out = await withRefreshedObservedBaseline(restored, {
        provider: {
          readCurrentState: vi.fn(async () => ({ Fixture7602: 'kept-7602', Description: PLAINTEXT })),
        } as unknown as ResourceProvider,
        op: { logicalId: ID, resourceType: restored.resourceType },
        desiredProps: { Fixture7602: 'kept-7602' },
        restored,
        stateResources: { [ID]: { ...restored, properties: { Fixture7602: 'kept-7602', Description: PLAINTEXT } } },
        secrets,
        noEcho: { substituted: [] },
        mask: (text) => text,
        logger: { debug: vi.fn(), warn },
        inScope: (fn) => fn(),
        capture: undefined,
        publicTokens: new Set(['us-east-1', 'Stack7602']),
      });
      expect(JSON.stringify(out)).not.toContain(PLAINTEXT);
      expect(out.observedMaskedLeaves).toEqual([['Description']]);
      expect(warn.mock.calls.flat().join()).toMatch(/at Description, .*It holds a secret/);
      expect(warn.mock.calls.flat().join()).not.toContain(PLAINTEXT);
    });

    it('a refresh that takes no readback (capture off) still names the key, and the next readback masks it', async () => {
      const out = await withRefreshedObservedBaseline(restored, {
        provider: { readCurrentState: vi.fn() } as unknown as ResourceProvider,
        op: { logicalId: ID, resourceType: restored.resourceType },
        desiredProps: { Fixture7602: 'kept-7602' },
        restored,
        stateResources: { [ID]: forward },
        secrets: new Map(),
        noEcho: { substituted: [] },
        mask: (text) => text,
        logger: { debug: vi.fn() },
        inScope: (fn) => fn(),
        capture: false,
        publicTokens: new Set(['us-east-1', 'Stack7602']),
      });
      expect(out.observedProperties).toEqual(restored.observedProperties);
      expect(out.observedMaskedLeaves).toEqual([['Description']]);
      // The next deploy re-reads the resource; its prior is this record.
      const next = persisted(
        {
          physicalId: restored.physicalId,
          resourceType: restored.resourceType,
          properties: { Fixture7602: 'kept-7602', Other: 'x' },
          observedProperties: markSameGenerationBag({ Fixture7602: 'kept-7602', Other: 'x', Description: PLAINTEXT }),
        },
        out
      );
      expect(JSON.stringify(next)).not.toContain(PLAINTEXT);
    });

    it("the restored record's own named position is carried", async () => {
      const named: ResourceState = { ...restored, observedMaskedLeaves: [['Description']] };
      const out = await withRefreshedObservedBaseline(named, {
        provider: {
          readCurrentState: vi.fn(async () => ({ Fixture7602: 'kept-7602', Description: PLAINTEXT })),
        } as unknown as ResourceProvider,
        op: { logicalId: ID, resourceType: restored.resourceType },
        desiredProps: { Fixture7602: 'kept-7602' },
        restored: named,
        stateResources: {},
        secrets: new Map(),
        noEcho: { substituted: [] },
        mask: (text) => text,
        logger: { debug: vi.fn() },
        inScope: (fn) => fn(),
        capture: undefined,
        publicTokens: new Set(['us-east-1', 'Stack7602']),
      });
      expect(JSON.stringify(out)).not.toContain(PLAINTEXT);
    });

    it('control: a forward that never held a secret there leaves the readback as is', async () => {
      const out = await run({ [ID]: { ...forward, properties: { Fixture7602: 'kept-7602', Description: 'public' } } });
      expect(out.observedProperties).toEqual({ Fixture7602: 'kept-7602', Description: PLAINTEXT });
      expect(out.observedMaskedLeaves).toBeUndefined();
    });
  });
});
