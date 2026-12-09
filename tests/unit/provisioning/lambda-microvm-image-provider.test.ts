import { describe, it, expect, beforeEach, afterEach, vi } from 'vite-plus/test';
import {
  CreateMicrovmImageCommand,
  GetMicrovmImageCommand,
  UpdateMicrovmImageCommand,
  DeleteMicrovmImageCommand,
  TagResourceCommand,
  UntagResourceCommand,
  ListTagsCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-lambda-microvms';

const mockSend = vi.fn();

vi.mock('../../../src/utils/aws-clients.js', () => ({
  getAwsClients: () => ({
    lambdaMicrovms: {
      send: mockSend,
      config: { region: () => Promise.resolve('us-east-1') },
    },
  }),
}));

vi.mock('../../../src/utils/logger.js', () => {
  const childLogger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(function (this: unknown) { return this; }),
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

import { LambdaMicrovmImageProvider } from '../../../src/provisioning/providers/lambda-microvm-image-provider.js';
import { RESOURCE_NOT_FOUND, type ResourceNotFound } from '../../../src/types/resource.js';

/** Narrow a `readCurrentState` result to its property bag; fails on `RESOURCE_NOT_FOUND`. */
function bagOf(
  r: Record<string, unknown> | ResourceNotFound | undefined
): Record<string, unknown> | undefined {
  expect(r).not.toBe(RESOURCE_NOT_FOUND);
  return r as Record<string, unknown> | undefined;
}
import {
  PASTE_PAYLOADS,
  expectNoCommandBesideDisplay,
  spansThatRun,
  withPasteDir,
} from '../utils/paste-harness.js';

const TYPE = 'AWS::Lambda::MicrovmImage';
const ARN = 'arn:aws:lambda:us-east-1:123456789012:microvm-image:my-image';
const BASE = 'arn:aws:lambda:us-east-1:aws:microvm-image:al2023-1';
const ROLE = 'arn:aws:iam::123456789012:role/MicrovmBuildRole';
const KMS_KEY = 'arn:aws:kms:us-east-1:123456789012:key/11111111-2222-3333-4444-555555555555';
const OTHER_KMS_KEY = 'arn:aws:kms:us-east-1:123456789012:alias/other';

function callsOfType(klass: { new (...args: any[]): any }): any[] {
  return mockSend.mock.calls
    .filter((call) => call[0].constructor.name === klass.name)
    .map((call) => call[0]);
}

function notFound(): ResourceNotFoundException {
  return new ResourceNotFoundException({ message: 'not found', $metadata: {} });
}

function minimalProps(): Record<string, unknown> {
  return {
    Name: 'my-image',
    BaseImageArn: BASE,
    BuildRoleArn: ROLE,
    CodeArtifact: { Uri: 's3://my-bucket/app.zip' },
  };
}

describe('LambdaMicrovmImageProvider', () => {
  let provider: LambdaMicrovmImageProvider;
  let originalNoWait: string | undefined;

  beforeEach(() => {
    mockSend.mockReset();
    originalNoWait = process.env['CDKD_NO_WAIT'];
    delete process.env['CDKD_NO_WAIT'];
    // Fast polling for tests.
    process.env['CDKD_MICROVM_IMAGE_POLL_INTERVAL_MS'] = '1';
    process.env['CDKD_MICROVM_IMAGE_POLL_ATTEMPTS'] = '10';
    provider = new LambdaMicrovmImageProvider();
  });

  afterEach(() => {
    if (originalNoWait === undefined) delete process.env['CDKD_NO_WAIT'];
    else process.env['CDKD_NO_WAIT'] = originalNoWait;
    delete process.env['CDKD_MICROVM_IMAGE_POLL_INTERVAL_MS'];
    delete process.env['CDKD_MICROVM_IMAGE_POLL_ATTEMPTS'];
  });

  describe('create', () => {
    it('creates with the minimal property set and returns the ARN as physicalId', async () => {
      mockSend.mockResolvedValueOnce({ imageArn: ARN, state: 'CREATING' }); // Create
      mockSend.mockResolvedValueOnce({ state: 'CREATED' }); // Get poll

      const result = await provider.create('MyImage', TYPE, minimalProps());

      expect(result.physicalId).toBe(ARN);
      expect(result.attributes).toMatchObject({ ImageArn: ARN, State: 'CREATED' });

      const req = callsOfType(CreateMicrovmImageCommand)[0].input;
      expect(req.name).toBe('my-image');
      expect(req.baseImageArn).toBe(BASE);
      expect(req.buildRoleArn).toBe(ROLE);
      expect(req.codeArtifact).toEqual({ uri: 's3://my-bucket/app.zip' });
      // No optional fields on a minimal create.
      expect(req.tags).toBeUndefined();
      expect(req.logging).toBeUndefined();
    });

    it('translates every CFn-shaped optional property to the SDK shape', async () => {
      mockSend.mockResolvedValueOnce({ imageArn: ARN, state: 'CREATING' });
      mockSend.mockResolvedValueOnce({ state: 'CREATED' });

      await provider.create('MyImage', TYPE, {
        ...minimalProps(),
        BaseImageVersion: '1.0',
        Description: 'my image',
        Logging: { CloudWatch: { LogGroup: '/my/lg', LogStream: 'build' } },
        EgressNetworkConnectors: ['connector-a'],
        CpuConfigurations: [{ Architecture: 'ARM_64' }],
        Resources: [{ MinimumMemoryInMiB: 4096 }],
        AdditionalOsCapabilities: ['ALL'],
        Hooks: {
          Port: 8080,
          MicrovmImageHooks: { Ready: 'ENABLED', ReadyTimeoutInSeconds: 120 },
        },
        EnvironmentVariables: [{ Key: 'FOO', Value: 'bar' }],
        Tags: [{ Key: 'team', Value: 'infra' }],
      });

      const req = callsOfType(CreateMicrovmImageCommand)[0].input;
      expect(req.baseImageVersion).toBe('1.0');
      expect(req.description).toBe('my image');
      expect(req.logging).toEqual({ cloudWatch: { logGroup: '/my/lg', logStream: 'build' } });
      expect(req.egressNetworkConnectors).toEqual(['connector-a']);
      expect(req.cpuConfigurations).toEqual([{ architecture: 'ARM_64' }]);
      expect(req.resources).toEqual([{ minimumMemoryInMiB: 4096 }]);
      expect(req.additionalOsCapabilities).toEqual(['ALL']);
      expect(req.hooks).toEqual({
        port: 8080,
        microvmImageHooks: { ready: 'ENABLED', readyTimeoutInSeconds: 120 },
      });
      expect(req.environmentVariables).toEqual({ FOO: 'bar' });
      expect(req.tags).toEqual({ team: 'infra' });
    });

    it('maps a partial Logging.CloudWatch (LogGroup only) without a LogStream', async () => {
      mockSend.mockResolvedValueOnce({ imageArn: ARN, state: 'CREATING' });
      mockSend.mockResolvedValueOnce({ state: 'CREATED' });

      await provider.create('MyImage', TYPE, {
        ...minimalProps(),
        Logging: { CloudWatch: { LogGroup: '/only/group' } },
      });

      expect(callsOfType(CreateMicrovmImageCommand)[0].input.logging).toEqual({
        cloudWatch: { logGroup: '/only/group' },
      });
    });

    it('drops a Resources entry missing a numeric MinimumMemoryInMiB on a state replay only', async () => {
      // go-to-k/cdkd#7946: a template create refuses it (CloudFormation does);
      // a replayed record cannot be edited, so it warns and drops the entry
      // rather than sending NaN.
      await expect(
        provider.create('MyImage', TYPE, {
          ...minimalProps(),
          Resources: [{ MinimumMemoryInMiB: 4096 }, { NotMemory: 1 }],
        })
      ).rejects.toThrow(/Resources\[1\] must be an object with a numeric MinimumMemoryInMiB/);
      expect(mockSend).not.toHaveBeenCalled();

      mockSend.mockResolvedValueOnce({ imageArn: ARN, state: 'CREATING' });
      mockSend.mockResolvedValueOnce({ state: 'CREATED' });
      await provider.create(
        'MyImage',
        TYPE,
        { ...minimalProps(), Resources: [{ MinimumMemoryInMiB: 4096 }, { NotMemory: 1 }] },
        { replayingState: true }
      );
      expect(callsOfType(CreateMicrovmImageCommand)[0].input.resources).toEqual([
        { minimumMemoryInMiB: 4096 },
      ]);
    });

    it('maps Logging { Disabled: true } to the tagged-union { disabled: {} }', async () => {
      mockSend.mockResolvedValueOnce({ imageArn: ARN, state: 'CREATING' });
      mockSend.mockResolvedValueOnce({ state: 'CREATED' });

      await provider.create('MyImage', TYPE, { ...minimalProps(), Logging: { Disabled: true } });

      expect(callsOfType(CreateMicrovmImageCommand)[0].input.logging).toEqual({ disabled: {} });
    });

    it('throws when a required property is missing', async () => {
      const { Name, ...rest } = minimalProps();
      void Name;
      await expect(provider.create('MyImage', TYPE, rest)).rejects.toThrow(/Name is required/);
      expect(callsOfType(CreateMicrovmImageCommand)).toHaveLength(0);
    });

    it('polls GetMicrovmImage until CREATED', async () => {
      mockSend.mockResolvedValueOnce({ imageArn: ARN, state: 'CREATING' }); // Create
      mockSend.mockResolvedValueOnce({ state: 'CREATING' }); // poll 1
      mockSend.mockResolvedValueOnce({ state: 'CREATED' }); // poll 2

      const result = await provider.create('MyImage', TYPE, minimalProps());

      expect(result.physicalId).toBe(ARN);
      expect(callsOfType(GetMicrovmImageCommand)).toHaveLength(2);
    });

    it('throws on CREATE_FAILED', async () => {
      mockSend.mockResolvedValueOnce({ imageArn: ARN, state: 'CREATING' });
      mockSend.mockResolvedValueOnce({ state: 'CREATE_FAILED' });

      await expect(provider.create('MyImage', TYPE, minimalProps())).rejects.toThrow(
        /CREATE_FAILED/
      );
    });

    it('names no payload logical id or ARN beside --resource-timeout on the poll-cap refusal, and quotes its hole (go-to-k/cdkd#4295)', async () => {
      const refusal = async (logicalId: string, arn: string): Promise<string> => {
        mockSend.mockReset();
        mockSend.mockResolvedValueOnce({ imageArn: arn, state: 'CREATING' });
        mockSend.mockResolvedValue({ state: 'CREATING' });
        const err: unknown = await provider.create(logicalId, TYPE, minimalProps()).then(
          () => undefined,
          (e: unknown) => e
        );
        expect(err, `${logicalId} ${arn}`).toBeInstanceOf(Error);
        const message = (err as Error).message;
        expect(message).toContain(
          "Increase --resource-timeout AWS::Lambda::MicrovmImage='<duration>' or set CDKD_NO_WAIT=true."
        );
        return message;
      };
      for (const { value } of PASTE_PAYLOADS) {
        const byId = await refusal(value, ARN);
        const byArn = await refusal('MyImage', `${ARN}${value}`);
        expect(byId, value).toContain(`MicroVM image a logical id that is not a plain identifier (${ARN})`);
        expect(byArn, value).toContain('MicroVM image MyImage (not shown: it is not a plain identifier) did not');
        withPasteDir((dir) => {
          for (const message of [byId, byArn]) {
            expectNoCommandBesideDisplay(message, value);
            expect(spansThatRun(message, dir), `${value}: ${message}`).toEqual([]);
          }
        });
      }
    }, 120_000);

    it('sends KmsKeyIdentifier as kmsKeyIdentifier (go-to-k/cdkd#5825)', async () => {
      mockSend.mockResolvedValueOnce({ imageArn: ARN, state: 'CREATING' });
      mockSend.mockResolvedValueOnce({ state: 'CREATED' });

      await provider.create('MyImage', TYPE, { ...minimalProps(), KmsKeyIdentifier: KMS_KEY });

      expect(callsOfType(CreateMicrovmImageCommand)[0].input.kmsKeyIdentifier).toBe(KMS_KEY);
    });

    it('omits kmsKeyIdentifier when KmsKeyIdentifier is absent (AWS owned key)', async () => {
      mockSend.mockResolvedValueOnce({ imageArn: ARN, state: 'CREATING' });
      mockSend.mockResolvedValueOnce({ state: 'CREATED' });

      await provider.create('MyImage', TYPE, minimalProps());

      expect('kmsKeyIdentifier' in callsOfType(CreateMicrovmImageCommand)[0].input).toBe(false);
    });

    it('skips the poll when CDKD_NO_WAIT=true', async () => {
      process.env['CDKD_NO_WAIT'] = 'true';
      mockSend.mockResolvedValueOnce({ imageArn: ARN, state: 'CREATING' });

      const result = await provider.create('MyImage', TYPE, minimalProps());

      expect(result.physicalId).toBe(ARN);
      expect(callsOfType(GetMicrovmImageCommand)).toHaveLength(0);
    });
  });

  describe('update', () => {
    it('issues UpdateMicrovmImage on a build-affecting change and polls until UPDATED', async () => {
      mockSend.mockResolvedValueOnce({}); // Update
      mockSend.mockResolvedValueOnce({ state: 'UPDATING' }); // poll 1
      mockSend.mockResolvedValueOnce({ state: 'UPDATED' }); // poll 2

      const prev = minimalProps();
      const next = { ...minimalProps(), Description: 'changed' };
      const result = await provider.update('MyImage', ARN, TYPE, next, prev);

      expect(result.wasReplaced).toBe(false);
      expect(result.physicalId).toBe(ARN);
      const req = callsOfType(UpdateMicrovmImageCommand)[0].input;
      expect(req.imageIdentifier).toBe(ARN);
      expect(req.name).toBeUndefined(); // update input has no name field
      expect(req.description).toBe('changed');
      // Always sends environmentVariables so removal is applied, not dropped.
      expect(req.environmentVariables).toEqual({});
    });

    it('reconciles a tags-only change via Tag/UntagResource WITHOUT an image rebuild', async () => {
      mockSend.mockResolvedValueOnce({}); // UntagResource
      mockSend.mockResolvedValueOnce({}); // TagResource
      mockSend.mockResolvedValueOnce({ state: 'CREATED' }); // GetMicrovmImage (no rebuild)

      const prev = { ...minimalProps(), Tags: [{ Key: 'env', Value: 'dev' }, { Key: 'old', Value: 'x' }] };
      const next = { ...minimalProps(), Tags: [{ Key: 'env', Value: 'prod' }] };
      const result = await provider.update('MyImage', ARN, TYPE, next, prev);

      expect(result.wasReplaced).toBe(false);
      expect(callsOfType(UpdateMicrovmImageCommand)).toHaveLength(0); // no rebuild
      const untag = callsOfType(UntagResourceCommand)[0].input;
      expect(untag.Resource).toBe(ARN);
      expect(untag.TagKeys).toEqual(['old']);
      const tag = callsOfType(TagResourceCommand)[0].input;
      expect(tag.Tags).toEqual({ env: 'prod' });
    });

    it('untags a removed tag whose Key is an Object.prototype name (constructor)', async () => {
      // #3515 reconcileTags: `k in newMap` answered true for `constructor`
      // through the prototype chain, so no UntagResource was sent.
      mockSend.mockImplementation(async (cmd: unknown) =>
        cmd instanceof GetMicrovmImageCommand ? { state: 'CREATED' } : {}
      );

      const prev = {
        ...minimalProps(),
        Tags: [
          { Key: 'keep', Value: 'k' },
          { Key: 'constructor', Value: 'old' },
        ],
      };
      const next = { ...minimalProps(), Tags: [{ Key: 'keep', Value: 'k' }] };
      await provider.update('MyImage', ARN, TYPE, next, prev);

      expect(callsOfType(UntagResourceCommand).map((c) => c.input.TagKeys)).toEqual([
        ['constructor'],
      ]);
    });

    it('clears environmentVariables when the last one is removed (sends {})', async () => {
      mockSend.mockResolvedValueOnce({}); // Update
      mockSend.mockResolvedValueOnce({ state: 'UPDATED' }); // poll

      const prev = { ...minimalProps(), EnvironmentVariables: [{ Key: 'FOO', Value: 'bar' }] };
      const next = { ...minimalProps(), EnvironmentVariables: [] };
      await provider.update('MyImage', ARN, TYPE, next, prev);

      expect(callsOfType(UpdateMicrovmImageCommand)[0].input.environmentVariables).toEqual({});
    });

    it('rebuilds with the new key when only KmsKeyIdentifier changes (go-to-k/cdkd#5825)', async () => {
      mockSend.mockResolvedValueOnce({}); // Update
      mockSend.mockResolvedValueOnce({ state: 'UPDATED' }); // poll

      const prev = { ...minimalProps(), KmsKeyIdentifier: KMS_KEY };
      const next = { ...minimalProps(), KmsKeyIdentifier: OTHER_KMS_KEY };
      await provider.update('MyImage', ARN, TYPE, next, prev);

      const updates = callsOfType(UpdateMicrovmImageCommand);
      expect(updates).toHaveLength(1);
      expect(updates[0].input.kmsKeyIdentifier).toBe(OTHER_KMS_KEY);
    });

    it('rebuilds with the key when KmsKeyIdentifier is added', async () => {
      mockSend.mockResolvedValueOnce({}); // Update
      mockSend.mockResolvedValueOnce({ state: 'UPDATED' }); // poll

      const next = { ...minimalProps(), KmsKeyIdentifier: KMS_KEY };
      await provider.update('MyImage', ARN, TYPE, next, minimalProps());

      const updates = callsOfType(UpdateMicrovmImageCommand);
      expect(updates).toHaveLength(1);
      expect(updates[0].input.kmsKeyIdentifier).toBe(KMS_KEY);
    });

    it('rebuilds without a key when KmsKeyIdentifier is removed (the new version takes an AWS owned key)', async () => {
      mockSend.mockResolvedValueOnce({}); // Update
      mockSend.mockResolvedValueOnce({ state: 'UPDATED' }); // poll

      const prev = { ...minimalProps(), KmsKeyIdentifier: KMS_KEY };
      await provider.update('MyImage', ARN, TYPE, minimalProps(), prev);

      const updates = callsOfType(UpdateMicrovmImageCommand);
      expect(updates).toHaveLength(1);
      expect('kmsKeyIdentifier' in updates[0].input).toBe(false);
    });

    it('re-sends an unchanged KmsKeyIdentifier on another build change', async () => {
      mockSend.mockResolvedValueOnce({}); // Update
      mockSend.mockResolvedValueOnce({ state: 'UPDATED' }); // poll

      const prev = { ...minimalProps(), KmsKeyIdentifier: KMS_KEY };
      const next = { ...prev, Description: 'changed' };
      await provider.update('MyImage', ARN, TYPE, next, prev);

      expect(callsOfType(UpdateMicrovmImageCommand)[0].input.kmsKeyIdentifier).toBe(KMS_KEY);
    });

    it('refuses a create-only Name change in place', async () => {
      const prev = minimalProps();
      const next = { ...minimalProps(), Name: 'renamed' };
      await expect(provider.update('MyImage', ARN, TYPE, next, prev)).rejects.toThrow(
        /create-only/
      );
      expect(callsOfType(UpdateMicrovmImageCommand)).toHaveLength(0);
    });

    it('throws when a required build property is missing on a build-affecting update', async () => {
      const prev = minimalProps();
      const next: Record<string, unknown> = { ...minimalProps(), Description: 'changed' };
      delete next['BaseImageArn'];
      await expect(provider.update('MyImage', ARN, TYPE, next, prev)).rejects.toThrow(
        /BaseImageArn.*required/
      );
    });
  });

  describe('delete', () => {
    it('deletes then polls until the image is gone', async () => {
      mockSend.mockResolvedValueOnce({ imageIdentifier: ARN, state: 'DELETING' }); // Delete
      mockSend.mockResolvedValueOnce({ state: 'DELETING' }); // poll 1
      mockSend.mockRejectedValueOnce(notFound()); // poll 2 -> gone

      await provider.delete('MyImage', ARN, TYPE, undefined, { expectedRegion: 'us-east-1' });

      expect(callsOfType(DeleteMicrovmImageCommand)).toHaveLength(1);
      expect(callsOfType(GetMicrovmImageCommand).length).toBeGreaterThanOrEqual(1);
    });

    it('treats NotFound on the delete call as idempotent success', async () => {
      mockSend.mockRejectedValueOnce(notFound());

      await expect(
        provider.delete('MyImage', ARN, TYPE, undefined, { expectedRegion: 'us-east-1' })
      ).resolves.toBeUndefined();
      expect(callsOfType(GetMicrovmImageCommand)).toHaveLength(0);
    });

    it('throws on DELETE_FAILED', async () => {
      mockSend.mockResolvedValueOnce({ imageIdentifier: ARN, state: 'DELETING' });
      mockSend.mockResolvedValueOnce({ state: 'DELETE_FAILED' });

      await expect(provider.delete('MyImage', ARN, TYPE)).rejects.toThrow(/DELETE_FAILED/);
    });

    it('refuses to treat NotFound as success when the client region does not match', async () => {
      mockSend.mockRejectedValueOnce(notFound()); // Delete -> NotFound
      // client region is us-east-1 (mock), expectedRegion is eu-west-1 -> mismatch
      await expect(
        provider.delete('MyImage', ARN, TYPE, undefined, { expectedRegion: 'eu-west-1' })
      ).rejects.toThrow();
    });
  });

  describe('getAttribute', () => {
    it('returns ImageArn from the physicalId without an API call', async () => {
      expect(await provider.getAttribute(ARN, TYPE, 'ImageArn')).toBe(ARN);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('reads State and version attributes via GetMicrovmImage', async () => {
      mockSend.mockResolvedValue({
        state: 'CREATED',
        latestActiveImageVersion: '1.0',
      });
      expect(await provider.getAttribute(ARN, TYPE, 'State')).toBe('CREATED');
      expect(await provider.getAttribute(ARN, TYPE, 'LatestActiveImageVersion')).toBe('1.0');
    });

    it('serializes CreatedAt / UpdatedAt Date attributes to ISO strings', async () => {
      const created = new Date('2026-07-22T00:00:00.000Z');
      mockSend.mockResolvedValue({ state: 'CREATED', createdAt: created, updatedAt: created });
      expect(await provider.getAttribute(ARN, TYPE, 'CreatedAt')).toBe('2026-07-22T00:00:00.000Z');
      expect(await provider.getAttribute(ARN, TYPE, 'UpdatedAt')).toBe('2026-07-22T00:00:00.000Z');
    });

    it('returns undefined for an unknown attribute', async () => {
      mockSend.mockResolvedValue({ state: 'CREATED' });
      expect(await provider.getAttribute(ARN, TYPE, 'Nope')).toBeUndefined();
    });
  });

  describe('import', () => {
    function importInput(knownPhysicalId?: string): any {
      return {
        logicalId: 'MyImage',
        resourceType: TYPE,
        stackName: 'Stack',
        region: 'us-east-1',
        properties: {},
        knownPhysicalId,
      };
    }

    it('adopts an existing image by ARN via --resource and confirms it exists', async () => {
      mockSend.mockResolvedValueOnce({ imageArn: ARN, state: 'CREATED' }); // GetMicrovmImage
      const result = await provider.import(importInput(ARN));
      expect(result).toEqual({ physicalId: ARN, attributes: { ImageArn: ARN } });
      expect(callsOfType(GetMicrovmImageCommand)[0].input.imageIdentifier).toBe(ARN);
    });

    it('returns null when the image ARN does not exist', async () => {
      mockSend.mockRejectedValueOnce(notFound());
      expect(await provider.import(importInput(ARN))).toBeNull();
    });

    it('returns null (override-only) when no physical id is supplied', async () => {
      expect(await provider.import(importInput(undefined))).toBeNull();
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('rejects a non-ARN physical id override', async () => {
      await expect(provider.import(importInput('my-image'))).rejects.toThrow(/must be a MicroVM image ARN/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('shows no payload logical id or supplied id beside the --resource flag (go-to-k/cdkd#4273)', async () => {
      // Pre-fix the refusal printed the logical id raw and the supplied id
      // inside cdkd's own `'...'` on the line naming `--resource`.
      for (const { value } of PASTE_PAYLOADS) {
        const messages: string[] = [];
        for (const input of [
          { ...importInput('my-image'), logicalId: value },
          importInput(value),
        ]) {
          const err: unknown = await provider.import(input).then(
            () => undefined,
            (e: unknown) => e
          );
          expect(err, value).toBeInstanceOf(Error);
          messages.push((err as Error).message);
        }
        expect(messages[0], value).toContain(
          "--resource override for a logical id that is not a plain identifier must be a MicroVM image ARN (got 'my-image')."
        );
        expect(messages[1], value).toContain('(got (not shown: it is not a plain identifier)).');
        withPasteDir((dir) => {
          for (const message of messages) {
            expectNoCommandBesideDisplay(message, value);
            expect(spansThatRun(message, dir), `${value}: ${message}`).toEqual([]);
          }
        });
      }
    }, 120_000);
  });

  describe('readCurrentState (drift)', () => {
    it('reads Name + Tags (the only readable managed properties)', async () => {
      mockSend.mockResolvedValueOnce({ imageArn: ARN, name: 'my-image', state: 'CREATED' }); // Get
      mockSend.mockResolvedValueOnce({ Tags: { env: 'prod', team: 'infra' } }); // ListTags

      const state = await provider.readCurrentState(ARN, 'MyImage', TYPE);

      expect(state).toEqual({
        Name: 'my-image',
        Tags: [
          { Key: 'env', Value: 'prod' },
          { Key: 'team', Value: 'infra' },
        ],
      });
      expect(callsOfType(ListTagsCommand)[0].input.Resource).toBe(ARN);
    });

    it('strips aws:-prefixed tags (never user-managed)', async () => {
      mockSend.mockResolvedValueOnce({ name: 'my-image', state: 'CREATED' });
      mockSend.mockResolvedValueOnce({ Tags: { 'aws:cloudformation:stack': 'x', env: 'dev' } });

      const state = bagOf(await provider.readCurrentState(ARN, 'MyImage', TYPE));
      expect(state?.['Tags']).toEqual([{ Key: 'env', Value: 'dev' }]);
    });

    it('returns RESOURCE_NOT_FOUND when the image is gone', async () => {
      mockSend.mockRejectedValueOnce(notFound());
      expect(await provider.readCurrentState(ARN, 'MyImage', TYPE)).toBe(RESOURCE_NOT_FOUND);
    });

    it('returns RESOURCE_NOT_FOUND when the image vanishes before ListTags', async () => {
      mockSend.mockResolvedValueOnce({ imageArn: ARN, name: 'my-image', state: 'CREATED' }); // Get
      mockSend.mockRejectedValueOnce(notFound()); // ListTags
      expect(await provider.readCurrentState(ARN, 'MyImage', TYPE)).toBe(RESOURCE_NOT_FOUND);
      expect(callsOfType(ListTagsCommand)).toHaveLength(1);
    });

    it('rethrows a non-not-found ListTags failure (not reported as gone)', async () => {
      mockSend.mockResolvedValueOnce({ imageArn: ARN, name: 'my-image', state: 'CREATED' }); // Get
      mockSend.mockRejectedValueOnce(
        Object.assign(new Error('denied'), { name: 'AccessDeniedException' })
      );
      await expect(provider.readCurrentState(ARN, 'MyImage', TYPE)).rejects.toThrow('denied');
    });

    it('omits Name when GetMicrovmImage returns no name', async () => {
      mockSend.mockResolvedValueOnce({ state: 'CREATED' }); // Get without name
      mockSend.mockResolvedValueOnce({ Tags: { env: 'dev' } });
      const state = await provider.readCurrentState(ARN, 'MyImage', TYPE);
      expect(state).toEqual({ Tags: [{ Key: 'env', Value: 'dev' }] });
    });

    it('declares every writeOnly build property as drift-unknown (not Name/Tags)', () => {
      const paths = provider.getDriftUnknownPaths(TYPE);
      expect(paths).toContain('BaseImageArn');
      expect(paths).toContain('CodeArtifact');
      expect(paths).toContain('Logging');
      expect(paths).toContain('EnvironmentVariables');
      // Write-only in the CloudFormation schema (go-to-k/cdkd#5825).
      expect(paths).toContain('KmsKeyIdentifier');
      // Name + Tags ARE read back, so they must NOT be declared unknown.
      expect(paths).not.toContain('Name');
      expect(paths).not.toContain('Tags');
    });
  });

  describe('poll-config env guard', () => {
    it('falls back to defaults on a non-numeric POLL_ATTEMPTS (no spurious immediate timeout)', async () => {
      process.env['CDKD_MICROVM_IMAGE_POLL_ATTEMPTS'] = 'garbage';
      const guarded = new LambdaMicrovmImageProvider();
      mockSend.mockResolvedValueOnce({ imageArn: ARN, state: 'CREATING' }); // Create
      mockSend.mockResolvedValueOnce({ state: 'CREATED' }); // poll (would never run if attempts were NaN)

      const result = await guarded.create('MyImage', TYPE, minimalProps());
      expect(result.physicalId).toBe(ARN);
    });

    it('falls back to defaults on a non-positive POLL_ATTEMPTS', async () => {
      process.env['CDKD_MICROVM_IMAGE_POLL_ATTEMPTS'] = '0';
      const guarded = new LambdaMicrovmImageProvider();
      mockSend.mockResolvedValueOnce({ imageArn: ARN, state: 'CREATING' });
      mockSend.mockResolvedValueOnce({ state: 'CREATED' }); // would never run if attempts were 0

      const result = await guarded.create('MyImage', TYPE, minimalProps());
      expect(result.physicalId).toBe(ARN);
    });
  });
});
