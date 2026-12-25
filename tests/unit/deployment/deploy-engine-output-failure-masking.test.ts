import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { STATE_SCHEMA_VERSION_CURRENT } from '../../../src/types/state.js';

const warnSpy = vi.hoisted(() => vi.fn());
const debugSpy = vi.hoisted(() => vi.fn());
const infoSpy = vi.hoisted(() => vi.fn());
const errorSpy = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('./_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: debugSpy,
    info: infoSpy,
    warn: warnSpy,
    error: errorSpy,
    child: () => fns,
  };
  return { getLogger: () => fns };
});

vi.mock('../../../src/provisioning/cloud-control-provider.js', () => ({
  CloudControlProvider: { isSupportedResourceType: vi.fn(() => true) },
}));
vi.mock('p-limit', () => ({ default: vi.fn(() => <T>(fn: () => T) => fn()) }));

const SECRET_ID = 'cdkd-test-dynref-secret';
const PASSWORD = 'cdkd-known-pw-123';
const { secretIds, throttledIds } = vi.hoisted(() => ({
  secretIds: [] as string[],
  throttledIds: new Set<string>(),
}));
vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  class FakeSecretsManagerClient {
    readonly config = { region: () => Promise.resolve('us-east-1') };
    constructor(_config?: unknown) {}
    async send(command: { input?: { SecretId?: string }; constructor: { name: string } }): Promise<unknown> {
      if (command.constructor.name !== 'GetSecretValueCommand') {
        throw new Error(`unexpected Secrets Manager command ${command.constructor.name}`);
      }
      const id = command.input?.SecretId;
      secretIds.push(String(id));
      if (id !== undefined && throttledIds.delete(id)) {
        const throttle = new Error('Rate exceeded');
        throttle.name = 'ThrottlingException';
        throw throttle;
      }
      if (id !== SECRET_ID) {
        const notFound = new Error("Secrets Manager can't find the specified secret.");
        notFound.name = 'ResourceNotFoundException';
        throw notFound;
      }
      return { SecretString: JSON.stringify({ username: 'cdkd-user', password: PASSWORD }) };
    }
    destroy(): void {}
  }
  return { ...actual, SecretsManagerClient: FakeSecretsManagerClient };
});
const { ssmNames, throttledParams, unknownTypeParams } = vi.hoisted(() => ({
  ssmNames: [] as string[],
  throttledParams: new Set<string>(),
  unknownTypeParams: new Set<string>(),
}));
vi.mock('@aws-sdk/client-ssm', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  class FakeSSMClient {
    readonly config = { region: () => Promise.resolve('us-east-1') };
    constructor(_config?: unknown) {}
    async send(command: { input?: { Name?: string }; constructor: { name: string } }): Promise<unknown> {
      const name = command.input?.Name;
      if (command.constructor.name !== 'GetParameterCommand') {
        throw new Error(`unexpected SSM command ${command.constructor.name}`);
      }
      ssmNames.push(String(name));
      if (name !== undefined && throttledParams.delete(name)) {
        const throttle = new Error('Rate exceeded');
        throttle.name = 'ThrottlingException';
        throw throttle;
      }
      if (name !== undefined && unknownTypeParams.has(name)) {
        return { Parameter: { Name: name, Value: 'unknown-type-value', Type: 'Weird' } };
      }
      // The real SDK's message omits the name; the fake includes it so the engine warn has
      // something to mask.
      const error = new Error(`ParameterNotFound: parameter '${name}' not found`);
      error.name = 'ParameterNotFound';
      throw error;
    }
    destroy(): void {}
  }
  return { ...actual, SSMClient: FakeSSMClient };
});

const LEAKED = 'resolved-secret-plaintext-value';
const UNRECORDED = 'never-recorded-value';
const INHERITED = 'parent-decrypted-parameter-plaintext';
const resolverMode = vi.hoisted(() => ({ real: false }));
const lastThrown = vi.hoisted(() => ({ value: undefined as unknown }));
vi.mock('../../../src/deployment/intrinsic-function-resolver.js', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('../../../src/deployment/intrinsic-function-resolver.js');
  const { markNonRetryable } = await import('../../../src/deployment/retryable-errors.js');
  class MockResolver {
    getPhysicalIdFallbackCount = vi.fn(() => 0);
    resetPhysicalIdFallbackCount = vi.fn();
    resolveParameters = vi.fn().mockResolvedValue({});
    evaluateConditions = vi.fn().mockResolvedValue({});
    resolve = vi.fn(
      async (value: unknown, context: { recordedSecretValues?: Map<string, string> }): Promise<unknown> => {
        const sub = (value as { 'Fn::Sub'?: unknown } | null)?.['Fn::Sub'];
        if (typeof sub === 'string') value = sub;
        if (value === '__leak__') {
          context.recordedSecretValues?.set(LEAKED, '{{resolve:secretsmanager:s:SecretString:password}}');
          lastThrown.value = markNonRetryable(
            new Error(`Dynamic reference: key '${LEAKED}' not found in secret 's'`)
          );
          throw lastThrown.value;
        }
        if (value === '__leak_raw__') {
          context.recordedSecretValues?.set(LEAKED, '{{resolve:secretsmanager:s:SecretString:password}}');
          throw `raw failure mentioning ${LEAKED}`;
        }
        if (value === '__unrecorded__') {
          throw new Error(`Dynamic reference: key '${UNRECORDED}' not found in secret 's'`);
        }
        if (value === '__inherited__') {
          throw new Error(`Dynamic reference: key '${INHERITED}' not found in secret 's'`);
        }
        if (value === '__both__') {
          context.recordedSecretValues?.set(LEAKED, '{{resolve:secretsmanager:s:SecretString:password}}');
          lastThrown.value = markNonRetryable(
            new Error(`Dynamic reference: key '${LEAKED}' not found in secret '${INHERITED}'`)
          );
          throw lastThrown.value;
        }
        if (value === '__leak_object__') {
          context.recordedSecretValues?.set(LEAKED, '{{resolve:secretsmanager:s:SecretString:password}}');
          throw { code: 'NotAnError', detail: LEAKED };
        }
        if (value === '__nameless__') {
          const empty = new Error('');
          empty.name = 'ResourceNotFoundException';
          throw empty;
        }
        return value;
      }
    );
  }
  function realResolver(args: unknown[]): InstanceType<typeof actual.IntrinsicFunctionResolver> {
    const resolver = new actual.IntrinsicFunctionResolver(...(args as [string, never]));
    const resolve = resolver.resolve.bind(resolver);
    resolver.resolve = (async (...resolveArgs: Parameters<typeof resolve>) => {
      try {
        return await resolve(...resolveArgs);
      } catch (error) {
        lastThrown.value = error;
        throw error;
      }
    }) as typeof resolver.resolve;
    return resolver;
  }
  return {
    ...actual,
    IntrinsicFunctionResolver: vi.fn((...args: unknown[]) =>
      resolverMode.real ? realResolver(args) : new MockResolver()
    ),
  };
});

import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { dynamicReferenceRetryDelays } from '../../../src/deployment/intrinsic-function-resolver.js';
import { isMarkedNonRetryable } from '../../../src/deployment/retryable-errors.js';
import { CdkdError, IntrinsicResolutionRefusalError, formatError } from '../../../src/utils/error-handler.js';

function makeState(stackName: string): StackState {
  return {
    version: STATE_SCHEMA_VERSION_CURRENT,
    stackName,
    region: 'us-east-1',
    resources: {
      ParamA: {
        physicalId: 'phys-param-a',
        resourceType: 'AWS::SSM::Parameter',
        properties: { Value: 'x' },
        observedProperties: { Value: 'x' },
        attributes: {},
        dependencies: [],
      },
    },
    outputs: {},
    lastModified: 0,
  };
}

function templateWith(outputs: CloudFormationTemplate['Outputs']): CloudFormationTemplate {
  return {
    Resources: { ParamA: { Type: 'AWS::SSM::Parameter', Properties: { Value: 'x' } } },
    Outputs: outputs,
  };
}

describe('DeployEngine - an output resolution failure is reported MASKED (issue #2728)', () => {
  const stackName = 'output-failure-mask-stack';
  let mockStateBackend: { getState: ReturnType<typeof vi.fn>; saveState: ReturnType<typeof vi.fn> };
  let engineDeps: unknown[];

  beforeEach(() => {
    vi.clearAllMocks();
    resolverMode.real = false;
    secretIds.length = 0;
    ssmNames.length = 0;
    throttledIds.clear();
    throttledParams.clear();
    unknownTypeParams.clear();
    delete dynamicReferenceRetryDelays.sleep;
    lastThrown.value = undefined;
    mockStateBackend = {
      getState: vi.fn().mockResolvedValue({ state: makeState(stackName), etag: 'etag-1' }),
      saveState: vi.fn().mockResolvedValue('etag-2'),
    };
    const mockLockManager = {
      acquireLockWithRetry: vi.fn().mockResolvedValue(true),
      listRetiringExports: vi.fn().mockResolvedValue(undefined),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    };
    const mockDagBuilder = {
      buildGraph: vi.fn().mockReturnValue({}),
      getExecutionLevels: vi.fn().mockReturnValue([]),
      getDirectDependencies: vi.fn().mockReturnValue([]),
    };
    const mockDiffCalculator = {
      calculateDiff: vi.fn().mockReturnValue([]),
      hasChanges: vi.fn().mockReturnValue(false),
      filterByType: vi.fn().mockReturnValue([]),
    };
    const mockProviderRegistry = {
      getProvider: vi.fn(),
      getProviderFor: vi.fn(),
      getRegisteredTypes: vi.fn().mockReturnValue(['AWS::SSM::Parameter']),
      validateResourceTypes: vi.fn().mockReturnValue({ unsupported: [], custom: [] }),
      validateResourceProperties: vi.fn().mockReturnValue([]),
    };
    engineDeps = [mockStateBackend, mockLockManager, mockDagBuilder, mockDiffCalculator, mockProviderRegistry];
  });

  function makeEngine(strictGetAtt?: boolean, inheritedSecrets?: Map<string, string>): DeployEngine {
    return new DeployEngine(
      ...(engineDeps as [never, never, never, never, never]),
      {
        dryRun: false,
        ...(strictGetAtt !== undefined && { strictGetAtt }),
        ...(inheritedSecrets && { inheritedSecrets }),
      },
      'us-east-1'
    );
  }

  function outputFailureWarn(): string | undefined {
    return warnSpy.mock.calls
      .map((c) => String(c[0]))
      .find((line) => line.includes('Failed to resolve output'));
  }

  it('default arm: the warn carries the mask, not the plaintext the failed resolution recorded', async () => {
    await makeEngine().deploy(stackName, templateWith({ Leak: { Value: '__leak__' } }));

    const warn = outputFailureWarn();
    expect(warn).toBe("Failed to resolve output Leak: Dynamic reference: key '***' not found in secret 's'");
  });

  it('strict arm: the thrown message carries the mask, and its cause is a masked clone that keeps the marker', async () => {
    const engine = makeEngine(true);
    let thrown: unknown;
    try {
      await engine.deploy(stackName, templateWith({ Leak: { Value: '__leak__' } }));
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    const error = thrown as Error & { cause?: unknown };
    expect(error.message).toMatch(/Failed to resolve output Leak \(--strict-getatt promotes.*\): /s);
    expect(error.message).toContain('***');
    expect(error.message).not.toContain(LEAKED);
    expect(error.cause).toBeInstanceOf(Error);
    expect(error.cause).not.toBe(error);
    expect((error.cause as Error).message).toBe("Dynamic reference: key '***' not found in secret 's'");
    expect(isMarkedNonRetryable(error.cause)).toBe(true);
    expect(isMarkedNonRetryable(error)).toBe(true);
    expect((lastThrown.value as Error).message).toContain(LEAKED);
    expect(isMarkedNonRetryable(lastThrown.value)).toBe(true);
  });

  it('a plaintext known only to the INHERITED bag is masked too (a nested-stack child before its parameter recorded)', async () => {
    const inherited = new Map([[INHERITED, '{{resolve:secretsmanager:parent:SecretString:password}}']]);
    await makeEngine(undefined, inherited).deploy(stackName, templateWith({ Leak: { Value: '__inherited__' } }));

    expect(outputFailureWarn()).toBe("Failed to resolve output Leak: Dynamic reference: key '***' not found in secret 's'");
  });

  it('alias pass, inherited bag: a failed Export.Name resolution is masked against the inherited bag too', async () => {
    const inherited = new Map([[INHERITED, '{{resolve:secretsmanager:parent:SecretString:password}}']]);
    await makeEngine(undefined, inherited).deploy(
      stackName,
      templateWith({ Pub: { Value: 'public-value', Export: { Name: { 'Fn::Sub': '__inherited__' } as never } } })
    );

    expect(outputFailureWarn()).toBe("Failed to resolve output Pub: Dynamic reference: key '***' not found in secret 's'");
  });

  it('both bags matching one error: the second pass masks a clone of the first, marker intact', async () => {
    const inherited = new Map([[INHERITED, '{{resolve:secretsmanager:parent:SecretString:password}}']]);
    let thrown: unknown;
    try {
      await makeEngine(true, inherited).deploy(stackName, templateWith({ Leak: { Value: '__both__' } }));
    } catch (error) {
      thrown = error;
    }
    const error = thrown as Error & { cause?: unknown };
    expect(error.message).toContain("Dynamic reference: key '***' not found in secret '***'");
    expect(error.message).not.toContain(LEAKED);
    expect(error.message).not.toContain(INHERITED);
    expect((error.cause as Error).message).toBe("Dynamic reference: key '***' not found in secret '***'");
    expect(isMarkedNonRetryable(error.cause)).toBe(true);
    expect(isMarkedNonRetryable(error)).toBe(true);
  });

  it('strict arm with a thrown OBJECT (neither Error nor string): the message is masked and NO cause is threaded', async () => {
    let thrown: unknown;
    try {
      await makeEngine(true).deploy(stackName, templateWith({ Leak: { Value: '__leak_object__' } }));
    } catch (error) {
      thrown = error;
    }
    const error = thrown as Error & { cause?: unknown };
    expect(error.message).toMatch(/^Failed to resolve output Leak \(--strict-getatt[^)]*\): \[object Object\]$/);
    expect(error).not.toHaveProperty('cause');
    expect(error.message).not.toContain(LEAKED);
  });

  it('strict arm on the ALIAS call site: a failed Export.Name resolution aborts the deploy, masked, with the marker', async () => {
    let thrown: unknown;
    try {
      await makeEngine(true).deploy(
        stackName,
        templateWith({ Pub: { Value: 'public-value', Export: { Name: { 'Fn::Sub': '__leak__' } as never } } })
      );
    } catch (error) {
      thrown = error;
    }
    const error = thrown as Error & { cause?: unknown };
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/^Failed to resolve output Pub \(--strict-getatt[^)]*\): Dynamic reference: key '\*\*\*' not found in secret 's'$/);
    expect(error.message).not.toContain(LEAKED);
    expect((error.cause as Error).message).toBe("Dynamic reference: key '***' not found in secret 's'");
    expect(isMarkedNonRetryable(error)).toBe(true);
  });

  it('strict arm, inherited bag: the cause is masked against it as well', async () => {
    const inherited = new Map([[INHERITED, '{{resolve:secretsmanager:parent:SecretString:password}}']]);
    let thrown: unknown;
    try {
      await makeEngine(true, inherited).deploy(stackName, templateWith({ Leak: { Value: '__inherited__' } }));
    } catch (error) {
      thrown = error;
    }
    const error = thrown as Error & { cause?: unknown };
    expect(error.message).not.toContain(INHERITED);
    expect(error.message).toContain('***');
    expect((error.cause as Error).message).toBe("Dynamic reference: key '***' not found in secret 's'");
  });

  it('alias pass: a failed Export.Name resolution is masked against the entries its own resolution recorded', async () => {
    await makeEngine().deploy(
      stackName,
      templateWith({ Pub: { Value: 'public-value', Export: { Name: { 'Fn::Sub': '__leak__' } as never } } })
    );

    const warn = outputFailureWarn();
    expect(warn).toBeDefined();
    expect(warn).toContain('Failed to resolve output Pub');
    expect(warn).toContain('***');
    expect(warn).not.toContain(LEAKED);
  });

  it('a non-Error thrown value is masked the same way', async () => {
    await makeEngine().deploy(stackName, templateWith({ Leak: { Value: '__leak_raw__' } }));

    expect(outputFailureWarn()).toBe('Failed to resolve output Leak: raw failure mentioning ***');
  });

  it('strict arm with a non-Error thrown value: the message is masked and the thrown string is the cause, masked as text', async () => {
    let thrown: unknown;
    try {
      await makeEngine(true).deploy(stackName, templateWith({ Leak: { Value: '__leak_raw__' } }));
    } catch (error) {
      thrown = error;
    }
    const error = thrown as Error & { cause?: unknown };
    expect(error.message).toMatch(/^Failed to resolve output Leak \(--strict-getatt[^)]*\): raw failure mentioning \*\*\*$/);
    expect(error.message).not.toContain(LEAKED);
    expect(error.cause).toBe('raw failure mentioning ***');
    expect(lastThrown.value).toBeUndefined();
  });

  it('an empty message falls back to the error NAME, which is where an SDK error keeps its code', async () => {
    await makeEngine().deploy(stackName, templateWith({ Leak: { Value: '__nameless__' } }));

    expect(outputFailureWarn()).toBe('Failed to resolve output Leak: ResourceNotFoundException');
  });

  it('control: a value nothing recorded is printed as is — the mask is a needle set, not a blanket', async () => {
    await makeEngine().deploy(stackName, templateWith({ Bad: { Value: '__unrecorded__' } }));

    const warn = outputFailureWarn();
    expect(warn).toBeDefined();
    expect(warn).toContain(UNRECORDED);
    expect(warn).not.toContain('***');
  });

  describe('reachability with the REAL resolver over a faked Secrets Manager', () => {
    // Build fresh per case: `resolveSub` resolves the variable map in place.
    const assembled = () => ({
      'Fn::Sub': [
        `{{resolve:secretsmanager:${SECRET_ID}:SecretString:\${Pw}}}`,
        { Pw: `{{resolve:secretsmanager:${SECRET_ID}:SecretString:password}}` },
      ],
    });

    const assembledRefusal = (tokenLogText: string): string =>
      `Refusing to resolve ${tokenLogText}: the reference was assembled from a secret value and ` +
      'resolves to a secret, so recording it would write that value into state inside the ' +
      'reference. Build the reference name from non-secret values.';
    const ASSEMBLED_REFUSAL = assembledRefusal(`{{resolve:secretsmanager:${SECRET_ID}:SecretString:***}}`);

    beforeEach(() => {
      resolverMode.real = true;
    });

    it('the resolver reaches this throw and masks it AT THE THROW — premise, restated by issues #2827 and #4266', async () => {
      await makeEngine().deploy(stackName, templateWith({ Leak: { Value: assembled() } }));

      const thrown = lastThrown.value as Error;
      expect(thrown).toBeInstanceOf(IntrinsicResolutionRefusalError);
      expect(thrown.message).toBe(ASSEMBLED_REFUSAL);
      expect(thrown.message).not.toContain(PASSWORD);
      expect(isMarkedNonRetryable(thrown)).toBe(true);
      expect(secretIds).toEqual([SECRET_ID]);
      expect(outputFailureWarn()).toBe(`Failed to resolve output Leak: ${ASSEMBLED_REFUSAL}`);
    });

    it('default arm: the warn is masked', async () => {
      await makeEngine().deploy(stackName, templateWith({ Leak: { Value: assembled() } }));

      const warn = outputFailureWarn();
      expect(warn).toBeDefined();
      expect(warn).toContain('Failed to resolve output Leak');
      expect(warn).toContain('***');
      expect(warn).not.toContain(PASSWORD);
    });

    it('no log line at ANY level carries the password on that path — the assembled reference is refused before it is echoed', async () => {
      await makeEngine().deploy(stackName, templateWith({ Leak: { Value: assembled() } }));

      const lines = [debugSpy, infoSpy, warnSpy, errorSpy].flatMap((spy) =>
        spy.mock.calls.map((c) => String(c[0]))
      );
      const echoes = lines.filter((l) => l.includes('Resolving dynamic reference: secretsmanager:'));
      expect(echoes).toHaveLength(1);
      expect(echoes[0]).toContain(`secretsmanager:${SECRET_ID}:SecretString:password:`);
      expect(lines.filter((l) => l.includes('SecretString:***'))).toEqual([
        `Failed to resolve output Leak: ${ASSEMBLED_REFUSAL}`,
      ]);
      for (const line of lines) expect(line).not.toContain(PASSWORD);
    });

    it('strict arm: the thrown message and its cause are both masked', async () => {
      let thrown: unknown;
      try {
        await makeEngine(true).deploy(stackName, templateWith({ Leak: { Value: assembled() } }));
      } catch (error) {
        thrown = error;
      }
      const error = thrown as Error & { cause?: unknown };
      expect(error.message).toContain('***');
      expect(error.message).not.toContain(PASSWORD);
      expect(error.message).toBe(
        'Failed to resolve output Leak ' +
          '(--strict-getatt promotes output resolution failures to deploy errors; drop the flag to skip the output instead): ' +
          ASSEMBLED_REFUSAL
      );
      expect(secretIds).toEqual([SECRET_ID]);
      expect((error.cause as Error).message).toBe(ASSEMBLED_REFUSAL);
      expect((error.cause as Error).message).not.toContain(PASSWORD);
      expect(isMarkedNonRetryable(error.cause)).toBe(true);
      expect((lastThrown.value as Error).message).not.toContain(PASSWORD);
      expect((lastThrown.value as Error).message).toContain('***');
      const rendered = formatError(error);
      expect(rendered).toContain('***');
      expect(rendered).not.toContain(PASSWORD);
      const wrapped = formatError(new CdkdError('Nested stack child deploy failed', 'NESTED_STACK_FAILED', error));
      expect(wrapped).toContain('Caused by: Failed to resolve output Leak (--strict-getatt promotes');
      expect(wrapped).toContain('***');
      expect(wrapped).not.toContain(PASSWORD);
    });

    describe('a resolved value landing in the SERVICE position is REFUSED (issue #2743)', () => {
      const serviceAssembled = {
        'Fn::Sub': ['{{resolve:${Pw}}}', { Pw: `{{resolve:secretsmanager:${SECRET_ID}:SecretString:password}}` }],
      };
      const REFUSAL =
        'Refusing to resolve {{resolve:***}}: its service is not one cdkd resolves ' +
        '(secretsmanager, ssm, ssm-secure), and the reference was assembled from a secret value, ' +
        'so leaving it as written would send that value to AWS and record it in state in the clear.';
      const allLines = (): string[] =>
        [debugSpy, infoSpy, warnSpy, errorSpy].flatMap((spy) => spy.mock.calls.map((c) => String(c[0])));

      it('default arm: the output is skipped under a masked warn, and nothing persisted, returned or logged carries the password', async () => {
        const result = await makeEngine().deploy(stackName, templateWith({ Leak: { Value: serviceAssembled } }));

        expect(outputFailureWarn()).toBe(`Failed to resolve output Leak: ${REFUSAL}`);
        const lines = allLines();
        expect(lines.filter((l) => l.includes('Unsupported dynamic reference service:'))).toEqual([]);
        for (const line of lines) expect(line).not.toContain(PASSWORD);
        const thrown = lastThrown.value as Error;
        expect(thrown).toBeInstanceOf(IntrinsicResolutionRefusalError);
        expect(thrown.message).toBe(REFUSAL);
        expect(isMarkedNonRetryable(thrown)).toBe(true);
        const summary = Object.entries(result.outputs ?? {}).map(([k, v]) => `${k} = ${String(v)}`);
        expect(summary.join('\n')).not.toContain(PASSWORD);
        expect(result.outputs ?? {}).not.toHaveProperty('Leak');
        expect(mockStateBackend.saveState).toHaveBeenCalled();
        const saved = JSON.stringify(mockStateBackend.saveState.mock.calls.map((c) => c.slice(1)));
        expect(saved).not.toContain(PASSWORD);
        expect(saved).not.toContain('{{resolve:***');
      });

      it('strict arm: the thrown message and its cause carry the mask only', async () => {
        let thrown: unknown;
        try {
          await makeEngine(true).deploy(stackName, templateWith({ Leak: { Value: serviceAssembled } }));
        } catch (error) {
          thrown = error;
        }
        const error = thrown as Error & { cause?: unknown };
        expect(error).toBeInstanceOf(Error);
        expect(error.message).toContain('{{resolve:***}}');
        expect(error.message).not.toContain(PASSWORD);
        expect((error.cause as Error).message).toBe(REFUSAL);
        expect(formatError(error)).not.toContain(PASSWORD);
        for (const line of allLines()) expect(line).not.toContain(PASSWORD);
      });
    });

    // An assembled `ssm-secure` name is refused before lookup, so that shape carries the password
    // as literal text instead.
    const pwRef = `{{resolve:secretsmanager:${SECRET_ID}:SecretString:password}}`;
    const ssmShapes = [
      {
        service: 'ssm',
        shape: 'assembled from',
        value: (): unknown => ({ 'Fn::Sub': ['{{resolve:ssm:/probe/${Pw}}}', { Pw: pwRef }] }),
        unknownTypeFailure: `Failed to resolve output Leak: ${assembledRefusal('{{resolve:ssm:/probe/***}}')}`,
      },
      {
        service: 'ssm-secure',
        shape: 'carrying',
        value: (): unknown => `${pwRef}|{{resolve:ssm-secure:/probe/${PASSWORD}}}`,
        unknownTypeFailure: undefined,
      },
    ] as const;
    for (const { service, shape, value, unknownTypeFailure } of ssmShapes) {
      it(`an ${service} name ${shape} the password is echoed masked too, before its lookup fails`, async () => {
        await makeEngine().deploy(stackName, templateWith({ Leak: { Value: value() } }));

        expect(ssmNames).toEqual([`/probe/${PASSWORD}`]);
        const lines = [debugSpy, infoSpy, warnSpy, errorSpy].flatMap((spy) =>
          spy.mock.calls.map((c) => String(c[0]))
        );
        const echoes = lines.filter((l) => l.includes(`Resolving dynamic reference: ${service}:`));
        expect(echoes).toHaveLength(1);
        expect(echoes[0]).toContain(`${service}:/probe/***`);
        for (const line of lines) expect(line).not.toContain(PASSWORD);
        expect(outputFailureWarn()).toBe(
          "Failed to resolve output Leak: Dynamic reference: SSM parameter '/probe/***' is missing " +
            `in region us-east-1. Create it there, or fix the {{resolve:${service}:...}} reference.`
        );
      });

      it(`...and in the ${service} unrecognized-Type warn, when the lookup SUCCEEDS with a Type cdkd does not know`, async () => {
        unknownTypeParams.add(`/probe/${PASSWORD}`);
        await makeEngine().deploy(stackName, templateWith({ Leak: { Value: value() } }));

        expect(ssmNames).toEqual([`/probe/${PASSWORD}`]);
        const lines = [debugSpy, infoSpy, warnSpy, errorSpy].flatMap((spy) =>
          spy.mock.calls.map((c) => String(c[0]))
        );
        const typeWarns = lines.filter((l) => l.includes('reported an unrecognized Type'));
        expect(typeWarns).toHaveLength(1);
        expect(typeWarns[0]).toContain(`SSM parameter '/probe/***' reported an unrecognized Type 'Weird'`);
        for (const line of lines) expect(line).not.toContain(PASSWORD);
        expect(outputFailureWarn()).toBe(unknownTypeFailure);
      });

      it(`...and in the ${service} throttle-retry label`, async () => {
        dynamicReferenceRetryDelays.sleep = async () => {};
        throttledParams.add(`/probe/${PASSWORD}`);
        await makeEngine().deploy(stackName, templateWith({ Leak: { Value: value() } }));

        expect(ssmNames).toEqual([`/probe/${PASSWORD}`, `/probe/${PASSWORD}`]);
        const lines = [debugSpy, infoSpy, warnSpy, errorSpy].flatMap((spy) =>
          spy.mock.calls.map((c) => String(c[0]))
        );
        const retries = lines.filter((l) => l.includes(`Retrying ${service}:`));
        expect(retries).toHaveLength(1);
        expect(retries[0]).toContain(`Retrying ${service}:/probe/***`);
        for (const line of lines) expect(line).not.toContain(PASSWORD);
      });
    }

    it('an ssm-secure name ASSEMBLED from the password is refused before its lookup (issue #4266): no echo, no send, a masked refusal', async () => {
      await makeEngine().deploy(
        stackName,
        templateWith({ Leak: { Value: { 'Fn::Sub': ['{{resolve:ssm-secure:/probe/${Pw}}}', { Pw: pwRef }] } } })
      );

      expect(ssmNames).toEqual([]);
      expect(secretIds).toEqual([SECRET_ID]);
      const lines = [debugSpy, infoSpy, warnSpy, errorSpy].flatMap((spy) =>
        spy.mock.calls.map((c) => String(c[0]))
      );
      expect(lines.filter((l) => l.includes('Resolving dynamic reference: ssm-secure:'))).toEqual([]);
      expect(lines.filter((l) => l.includes('Retrying ssm-secure:'))).toEqual([]);
      for (const line of lines) expect(line).not.toContain(PASSWORD);
      expect(outputFailureWarn()).toBe(
        `Failed to resolve output Leak: ${assembledRefusal('{{resolve:ssm-secure:/probe/***}}')}`
      );
    });

    it('a secret ID assembled from the password is refused before its lookup, so no retry label is ever printed (issue #4266)', async () => {
      dynamicReferenceRetryDelays.sleep = async () => {};
      throttledIds.add(PASSWORD);
      const idAssembled = {
        'Fn::Sub': ['{{resolve:secretsmanager:${Pw}:SecretString:password}}', { Pw: pwRef }],
      };
      await makeEngine().deploy(stackName, templateWith({ Leak: { Value: idAssembled } }));

      expect(secretIds).toEqual([SECRET_ID]);
      expect(throttledIds.has(PASSWORD)).toBe(true);
      const lines = [debugSpy, infoSpy, warnSpy, errorSpy].flatMap((spy) =>
        spy.mock.calls.map((c) => String(c[0]))
      );
      expect(lines.filter((l) => l.includes('Retrying secretsmanager:'))).toEqual([]);
      for (const line of lines) expect(line).not.toContain(PASSWORD);
      expect(outputFailureWarn()).toBe(
        `Failed to resolve output Leak: ${assembledRefusal('{{resolve:secretsmanager:***:SecretString:password}}')}`
      );
    });

    it('a secret ID CARRYING the password is masked in the throttle-retry label', async () => {
      dynamicReferenceRetryDelays.sleep = async () => {};
      throttledIds.add(PASSWORD);
      const idCarrying = `${pwRef}|{{resolve:secretsmanager:${PASSWORD}:SecretString:password}}`;
      await makeEngine().deploy(stackName, templateWith({ Leak: { Value: idCarrying } }));

      expect(secretIds).toEqual([SECRET_ID, PASSWORD, PASSWORD]);
      const lines = [debugSpy, infoSpy, warnSpy, errorSpy].flatMap((spy) =>
        spy.mock.calls.map((c) => String(c[0]))
      );
      const retries = lines.filter((l) => l.includes('Retrying secretsmanager:'));
      expect(retries).toHaveLength(1);
      expect(retries[0]).toContain('Retrying secretsmanager:***');
      for (const line of lines) expect(line).not.toContain(PASSWORD);
      expect(outputFailureWarn()).toBe(
        "Failed to resolve output Leak: Dynamic reference: secret '***', or the version the " +
          'reference asks for, is missing in region us-east-1. Create it there, or fix the ' +
          "{{resolve:secretsmanager:...}} reference. AWS answered: Secrets Manager can't find the specified secret."
      );
    });

    it('Fn::Join, the other re-entry seam: the warn is masked (no throttle — the label cases above are the throttle probes)', async () => {
      const joined = {
        'Fn::Join': [
          '',
          [
            `{{resolve:secretsmanager:${SECRET_ID}:SecretString:`,
            { 'Fn::Join': ['', [`{{resolve:secretsmanager:${SECRET_ID}:SecretString:password}}`]] },
            '}}',
          ],
        ],
      };
      await makeEngine().deploy(stackName, templateWith({ Leak: { Value: joined } }));

      const warn = outputFailureWarn();
      expect(warn).toBeDefined();
      expect(warn).toContain('***');
      expect(warn).not.toContain(PASSWORD);
      expect(warn).toBe(`Failed to resolve output Leak: ${ASSEMBLED_REFUSAL}`);
      expect(secretIds).toEqual([SECRET_ID]);
    });
  });
});
