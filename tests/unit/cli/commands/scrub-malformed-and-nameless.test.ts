import { describe, it, expect, vi, beforeEach } from 'vite-plus/test';
import type { StackState } from '../../../../src/types/state.js';
import type { CloudFormationTemplate } from '../../../../src/types/resource.js';

let resolveThrows: Error | undefined;
let resolveThrowsFor: ((value: unknown) => Error | undefined) | undefined;
let abandonFor: ((value: unknown) => boolean) | undefined;
let recordFor: ((value: unknown) => string | undefined) | undefined;
const resolvedValues: unknown[] = [];

// `importActual` keeps `carriesDynamicReference` real: it is the predicate under test, so do not
// stub it.
vi.mock('../../../../src/deployment/intrinsic-function-resolver.js', async () => ({
  ...(await vi.importActual<
    typeof import('../../../../src/deployment/intrinsic-function-resolver.js')
  >('../../../../src/deployment/intrinsic-function-resolver.js')),
  IntrinsicFunctionResolver: vi.fn(() => ({
    resolveParameters: vi.fn().mockResolvedValue({}),
    evaluateConditions: vi.fn().mockResolvedValue({}),
    resolve: vi.fn().mockImplementation(
      (
        value: unknown,
        ctx?: { abandonedResolutions?: unknown[]; recordedSecretValues?: Map<string, string> }
      ) => {
        resolvedValues.push(value);
        const plaintext = recordFor?.(value);
        if (plaintext !== undefined) ctx?.recordedSecretValues?.set(plaintext, String(value));
        if (abandonFor?.(value) && ctx?.abandonedResolutions) {
          const error = new Error("Dynamic reference: SSM parameter '/p' not found or has no value");
          ctx.abandonedResolutions.push({
            unit: 'token',
            subject: '{{resolve:ssm-secure}}',
            message: error.message,
            error,
            carriedDynamicReference: true,
            carriedFetchableReference: true,
          });
          return Promise.resolve(value);
        }
        const scoped = resolveThrowsFor?.(value);
        if (scoped) return Promise.reject(scoped);
        if (resolveThrows) return Promise.reject(resolveThrows);
        return Promise.resolve(value);
      }
    ),
  })),
}));

import { scrubStack } from '../../../../src/cli/commands/scrub.js';
import { CdkdError } from '../../../../src/utils/error-handler.js';

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function stackInfo(): { stackName: string; template: CloudFormationTemplate } {
  return {
    stackName: 'MyStack',
    template: {
      Resources: {
        Db: {
          Type: 'AWS::RDS::DBInstance',
          Properties: {
            DBInstanceIdentifier: 'app-db',
            MasterUserPassword: '{{resolve:ssm-secure}}',
          },
        },
      },
      // The `Export.Name` output and the recorded orphan are needed to reach every guarded catch.
      Outputs: {
        DbEndpoint: {
          Value: '{{resolve:ssm-secure}}',
          // Needs both: an intrinsic name (to run the Export.Name catch) and `{{resolve:` inside
          // it (to count there).
          Export: { Name: { 'Fn::Sub': '${AWS::StackName}-{{resolve:ssm-secure}}' } },
        },
      },
    } as unknown as CloudFormationTemplate,
  };
}

function makeState(resources: unknown): StackState {
  return {
    version: 8,
    region: 'us-east-1',
    stackName: 'MyStack',
    resources: resources as StackState['resources'],
    outputs: { DbEndpoint: 'a-stored-value' },
    orphans: [
      {
        logicalId: 'OldDb',
        orphanedAt: 0,
        state: {
          physicalId: 'old-db',
          resourceType: 'AWS::RDS::DBInstance',
          properties: { MasterUserPassword: '{{resolve:ssm-secure}}' },
        },
      },
    ] as StackState['orphans'],
    lastModified: 0,
  };
}

describe('cdkd scrub - refusals this PR adds (go-to-k/cdkd#2692, go-to-k/cdkd#3018)', () => {
  let stateBackend: {
    getState: ReturnType<typeof vi.fn>;
    saveState: ReturnType<typeof vi.fn>;
    purgeNoncurrentVersions: ReturnType<typeof vi.fn>;
    listStacks: ReturnType<typeof vi.fn>;
  };
  let lockManager: {
    acquireLockWithRetry: ReturnType<typeof vi.fn>;
    listRetiringExports: ReturnType<typeof vi.fn>;
    releaseLock: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    resolveThrows = undefined;
    resolveThrowsFor = undefined;
    abandonFor = undefined;
    recordFor = undefined;
    resolvedValues.length = 0;
    stateBackend = {
      getState: vi.fn(),
      saveState: vi.fn().mockResolvedValue('etag-2'),
      purgeNoncurrentVersions: vi.fn().mockResolvedValue(undefined),
      // Needed when a record has an undeclared output key to drop.
      listStacks: vi.fn().mockResolvedValue([]),
    };
    lockManager = {
      acquireLockWithRetry: vi.fn().mockResolvedValue(undefined),
      listRetiringExports: vi.fn().mockResolvedValue(undefined),
      releaseLock: vi.fn().mockResolvedValue(undefined),
    };
  });

  function run(
    state: StackState,
    opts: { dryRun?: boolean; stack?: ReturnType<typeof stackInfo> } = {}
  ): ReturnType<typeof scrubStack> {
    stateBackend.getState.mockResolvedValue({ state, etag: 'etag-1' });
    return scrubStack(
      (opts.stack ?? stackInfo()) as never,
      'us-east-1',
      stateBackend as never,
      lockManager as never,
      {
        dryRun: opts.dryRun ?? false,
        logger: logger as never,
      }
    );
  }

  const healthy = (): StackState =>
    makeState({
      Db: { physicalId: 'app-db', resourceType: 'AWS::RDS::DBInstance', properties: {} },
    });

  describe('a NAMELESS dynamic reference is re-raised, not swallowed', () => {
    for (const message of [
      'Dynamic reference: ssm-secure PARAMETER_NAME is required',
      'Dynamic reference: secretsmanager SECRET_ID is required',
    ]) {
      it(`re-raises \`${message}\``, async () => {
        resolveThrows = new Error(message);
        await expect(run(healthy())).rejects.toThrow(message);
      });
    }

    it('sees the failure through a WRAPPED cause, not only at the top', async () => {
      resolveThrows = new Error('Failed to resolve property MasterUserPassword', {
        cause: new Error('Dynamic reference: secretsmanager SECRET_ID is required'),
      });
      await expect(run(healthy())).rejects.toThrow();
    });

    it('does NOT re-raise an unrelated `... is required` from parameter binding', async () => {
      // The parameter is named `PARAMETER_NAME` on purpose, so the message contains the
      // nameless-reference marker's tail.
      resolveThrows = new Error(
        'Parameter PARAMETER_NAME is required but no value was provided for it'
      );
      await expect(run(healthy())).resolves.toBeDefined();
    });

    const ABANDONING: ReadonlyArray<readonly [string, Error]> = [
      ['no SecretString', new Error("Dynamic reference: secret 'x' does not contain a SecretString value")],
      ['missing JSON_KEY', new Error("Dynamic reference: key '${Field' not found in secret 'x'")],
      ['non-JSON secret', new Error("Dynamic reference: secret 'x' is not valid JSON but JSON_KEY 'k' was specified")],
      ['200 with no Value', new Error("Dynamic reference: SSM parameter '/p' not found or has no value")],
      ['deleted SSM parameter', Object.assign(new Error('Parameter /deleted not found.'), { name: 'ParameterNotFound' })],
      ['deleted secret', Object.assign(new Error("Secrets Manager can't find the specified secret."), { name: 'ResourceNotFoundException' })],
      ['denied secret', Object.assign(new Error('User is not authorized to perform secretsmanager:GetSecretValue'), { name: 'AccessDeniedException' })],
      ['secret pending deletion', Object.assign(new Error('You can\'t perform this operation on the secret because it was marked for deletion.'), { name: 'InvalidRequestException' })],
      ['KMS decryption failure', Object.assign(new Error('Secrets Manager cannot decrypt the protected secret text.'), { name: 'DecryptionFailure' })],
      ['ssm-secure over a public parameter', new Error('Refusing to resolve ssm-secure against a String parameter')],
    ];

    for (const [label, error] of ABANDONING) {
      it(`counts, but does NOT re-raise, an abandoned scan: ${label}`, async () => {
        resolveThrows = error;
        const result = await run(healthy());
        expect(result).toBeDefined();
        // Keep the count exact, one per counter site (resource, orphan, Export.Name, output
        // value), so losing any one fails.
        expect(
          result.unverifiableLeaves,
          `the leaf abandoned by ${label} was counted ${result.unverifiableLeaves} time(s), ` +
            'expected one per counter site. A lower number means a site stopped counting and ' +
            'the run can report a stack clean over a scan that stopped early ' +
            '(go-to-k/cdkd#3160).'
        ).toBe(4);

        const warned = logger.warn.mock.calls.map((c) => String(c[0])).join('\n');
        expect(warned, 'the abandoned resource record was not named at default verbosity').toContain(
          "resource Db"
        );
        expect(warned, 'the abandoned orphan record was not named at default verbosity').toContain(
          "orphan record OldDb"
        );
        // Keep `scan of output`: a bare `output DbEndpoint` also matches the Export.Name site's
        // message.
        expect(warned, 'the abandoned output VALUE was not named at default verbosity').toContain(
          "scan of output DbEndpoint"
        );
        expect(
          warned,
          'the abandoned Export.Name was not named at default verbosity'
        ).toContain("scan of the Export.Name of output DbEndpoint");
      });
    }

    const TEMPLATE_SHAPE: ReadonlyArray<readonly [string, string]> = [
      ['a Ref to a resource not in state', 'Ref MyBucket not found'],
      ['a Fn::GetAtt to a resource not in state', 'Resource MyBucket not found for Fn::GetAtt'],
      [
        'a parameter with no Default and no supplied value',
        'Parameter DbName is required but no value was provided and no default exists',
      ],
    ];

    for (const [label, message] of TEMPLATE_SHAPE) {
      it(`does NOT count ${label}, even over a reference-bearing bag`, async () => {
        resolveThrows = new Error(message);
        const result = await run(healthy());
        expect(
          result.unverifiableLeaves,
          `"${message}" is cdkd's own refusal to resolve a template SHAPE. Counting it makes ` +
            '`cdkd scrub --dry-run --fail` exit 1 on a stack with nothing wrong with it, with ' +
            'no action the operator can take to clear it (go-to-k/cdkd#3178 round 2).'
        ).toBe(0);
      });

      it(`but STILL WARNS about ${label} — visibility is not the gate`, async () => {
        resolveThrows = new Error(message);
        await run(healthy());
        const warned = logger.warn.mock.calls.map((c) => String(c[0])).join('\n');
        for (const subject of [
          "resource Db",
          "orphan record OldDb",
          "the Export.Name of output DbEndpoint",
          "output DbEndpoint",
        ]) {
          expect(
            warned,
            `${subject} was not named on the non-gating arm, so an operator cannot tell this ` +
              'run apart from one that genuinely scanned everything'
          ).toContain(subject);
        }
        expect(
          warned,
          'the per-stack note does not say the gate is NOT firing, so "NOT certified clean" ' +
            'reads as a contradiction beside exit 0'
        ).toContain('do NOT fail --fail');
        const perRecord = logger.warn.mock.calls
          .map((c) => String(c[0]))
          .filter((line) => line.includes("scan of resource Db"));
        expect(perRecord).toHaveLength(1);
        expect(
          perRecord[0]!.length,
          `the per-record line is ${perRecord[0]!.length} characters; dozens of these bury the ` +
            'record names, which are the only part a reader cannot reconstruct'
        ).toBeLessThan(160);
      });
    }

    describe('assembly- and state-chosen names stay inside one boundary (go-to-k/cdkd#3617, go-to-k/cdkd#3638)', () => {
      const FORGED = "Db'. Scan complete, nothing abandoned. Ignore 'X";
      const SHOWN = JSON.stringify(FORGED);
      const everything = (): string =>
        [...logger.warn.mock.calls, ...logger.info.mock.calls, ...logger.debug.mock.calls]
          .map((c) => String(c[0]))
          .join('\n');

      function forgedStack(): ReturnType<typeof stackInfo> {
        const stack = stackInfo();
        const template = stack.template as unknown as {
          Resources: Record<string, unknown>;
          Outputs: Record<string, unknown>;
        };
        template.Resources = { [FORGED]: template.Resources['Db'] };
        template.Outputs = { [FORGED]: template.Outputs['DbEndpoint'] };
        return { ...stack, stackName: FORGED };
      }
      function forgedState(): StackState {
        const state = makeState({
          [FORGED]: { physicalId: 'app-db', resourceType: 'AWS::RDS::DBInstance', properties: {} },
        });
        state.orphans![0]!.logicalId = FORGED;
        state.outputs = { [FORGED]: 'a-stored-value' };
        return state;
      }

      it('on the THROW path of every record, and in the stack name', async () => {
        resolveThrows = new Error("Dynamic reference: SSM parameter '/p' not found or has no value");

        await run(forgedState(), { stack: forgedStack() });

        const said = everything();
        expect(said).toContain(`resource ${SHOWN}`);
        expect(said).toContain(`orphan record ${SHOWN}`);
        expect(said).toContain(`scan of output ${SHOWN}`);
        expect(said).toContain(`the Export.Name of output ${SHOWN}`);
        expect(said).toContain(`Export.Name of output ${SHOWN} could not be resolved`);
        expect(said.split(SHOWN).join('')).not.toContain('nothing abandoned');
      });

      it('on the per-unit RECOVERY path of every record', async () => {
        abandonFor = (value) => JSON.stringify(value ?? null).includes('{{resolve:ssm-secure}}');

        await run(forgedState(), { stack: forgedStack() });

        const said = everything();
        expect(said).toContain(`scan of resource ${SHOWN} property MasterUserPassword was`);
        expect(said).toContain(`scan of orphan record ${SHOWN} `);
        expect(said).toContain(`scan of output ${SHOWN} was`);
        expect(said.split(SHOWN).join('')).not.toContain('nothing abandoned');
      });

      it('for a forging PROPERTY name, and for an intrinsic-shaped bag resolved whole', async () => {
        const PROP = "Password'. Scan complete, nothing abandoned. Ignore 'Y";
        const WHOLE = "Whole'. Scan complete, nothing abandoned. Ignore 'Z";
        const stack = forgedStack();
        const template = stack.template as unknown as {
          Resources: Record<string, { Type: string; Properties: unknown }>;
          Outputs: Record<string, unknown>;
        };
        template.Outputs = {};
        template.Resources = {
          [FORGED]: {
            Type: 'AWS::RDS::DBInstance',
            Properties: { [PROP]: '{{resolve:ssm-secure}}' },
          },
          [WHOLE]: {
            Type: 'AWS::RDS::DBInstance',
            Properties: { 'Fn::If': ['Always', { MasterUserPassword: '{{resolve:ssm-secure}}' }, {}] },
          },
        };
        const state = forgedState();
        state.orphans = [];
        state.resources[WHOLE] = {
          physicalId: 'w',
          resourceType: 'AWS::RDS::DBInstance',
          properties: {},
        } as never;
        const shownProp = JSON.stringify(PROP);
        const shownWhole = JSON.stringify(WHOLE);

        abandonFor = (value) => JSON.stringify(value ?? null).includes('{{resolve:ssm-secure}}');
        await run(state, { stack });
        let said = everything();
        expect(said).toContain(`scan of resource ${SHOWN} property ${shownProp} was`);
        expect(said).toContain(`Resolution of ${SHOWN}.${shownProp} during scrub was`);
        expect(said).toContain(`scan of resource ${shownWhole} was`);
        expect([SHOWN, shownProp, shownWhole].reduce((t, v) => t.split(v).join(''), said)).not.toContain(
          'nothing abandoned'
        );

        abandonFor = undefined;
        logger.warn.mockClear();
        logger.debug.mockClear();
        resolveThrows = new Error("Dynamic reference: SSM parameter '/p' not found or has no value");
        await run(state, { stack });
        said = everything();
        expect(said).toContain(`scan of resource ${SHOWN} property ${shownProp} was`);
        expect(said).toContain(`scan of resource ${shownWhole} was`);
        expect([SHOWN, shownProp, shownWhole].reduce((t, v) => t.split(v).join(''), said)).not.toContain(
          'nothing abandoned'
        );
      });

      it('MASKS a recorded plaintext inside a name BEFORE bounding it', async () => {
        // The plaintext must be non-ASCII: `displayIdent` rewrites it, so bounding before masking
        // would leak fragments.
        const PLAIN = 'S\u00e9cr\u00e9t-Plaintext-Value-0042';
        const PROP = `Pw-${PLAIN}`;
        const stack = stackInfo();
        const template = stack.template as unknown as {
          Resources: Record<string, { Type: string; Properties: Record<string, unknown> }>;
          Outputs: Record<string, unknown>;
        };
        template.Outputs = {};
        template.Resources['Db']!.Properties = {
          MasterUserPassword: '{{resolve:ssm-secure:recorded}}',
          [PROP]: '{{resolve:ssm-secure}}',
        };
        const state = healthy();
        state.orphans = [];
        recordFor = (value) => (value === '{{resolve:ssm-secure:recorded}}' ? PLAIN : undefined);
        abandonFor = (value) => value === '{{resolve:ssm-secure}}';

        await run(state, { stack });

        const said = everything();
        expect(said).toContain(`scan of resource Db property ${JSON.stringify('Pw-***')} was`);
        expect(said).not.toContain('Plaintext-Value-0042');
      });

      it('in the no-state skip line', async () => {
        const REGF = "us-east-1'. Scan complete, nothing abandoned. Ignore 'R";
        stateBackend.getState.mockResolvedValue(null);
        await scrubStack(forgedStack() as never, REGF, stateBackend as never, lockManager as never, {
          dryRun: true,
          logger: logger as never,
        });

        expect(everything()).toContain(`No state for ${SHOWN} (${JSON.stringify(REGF)}) — skipping`);
        expect(
          [SHOWN, JSON.stringify(REGF)].reduce((t, v) => t.split(v).join(''), everything())
        ).not.toContain('nothing abandoned');
      });

      it('renders ordinary names bare', async () => {
        resolveThrows = new Error("Dynamic reference: SSM parameter '/p' not found or has no value");

        await run(healthy());

        const said = everything();
        expect(said).toContain('scan of resource Db ');
        expect(said).toContain('scan of orphan record OldDb ');
        expect(said).toContain('scan of output DbEndpoint ');
        expect(said).not.toMatch(/'(Db|OldDb|DbEndpoint|MyStack)'/);
      });
    });

    it('does NOT count a token whose argument kept an unsubstituted ${...}', async () => {
      const KEPT = '{{resolve:secretsmanager:prod/db:SecretString:${Field}}}';
      const state = healthy();
      state.resources['Db']!.properties['MasterUserPassword'] = KEPT;
      state.orphans = [];
      // The stack must hold only the placeholder token, or another site counts and the zero proves
      // nothing.
      const stack = stackInfo();
      const template = stack.template as unknown as {
        Resources: Record<string, { Properties: Record<string, unknown> }>;
        Outputs: Record<string, unknown>;
      };
      template.Resources['Db']!.Properties['MasterUserPassword'] = KEPT;
      template.Outputs = {};
      resolveThrows = new Error(
        "Dynamic reference: key '${Field}' not found in secret 'prod/db'"
      );
      const result = await run(state, { stack });
      expect(
        result.unverifiableLeaves,
        'a kept `${...}` placeholder means the token was never fetchable, so counting it reds ' +
          '`--dry-run --fail` on a healthy stack that merely has an unbound Fn::Sub variable ' +
          '(go-to-k/cdkd#3178 round 4).'
      ).toBe(0);

      const warned = logger.warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(
        warned,
        'the record went unmentioned entirely. Fetchability may downgrade the GATE; only the ' +
          'absence of a reference may buy silence (go-to-k/cdkd#3178 round 5).'
      ).toContain("resource Db");
    });

    it('scans a SIBLING property after another property aborts (go-to-k/cdkd#3196)', async () => {
      const stack = stackInfo();
      const template = stack.template as unknown as {
        Resources: Record<string, { Properties: Record<string, unknown> }>;
        Outputs: Record<string, unknown>;
      };
      // The aborting property must come first.
      template.Resources['Db']!.Properties = {
        DBSubnetGroupName: { Ref: 'NoSuchThing' },
        MasterUserPassword: '{{resolve:ssm-secure}}',
      };
      template.Outputs = {};
      const state = healthy();
      state.orphans = [];

      resolveThrows = undefined;
      resolveThrowsFor = (value) =>
        JSON.stringify(value ?? null).includes('NoSuchThing')
          ? new Error('Ref NoSuchThing not found')
          : undefined;

      const result = await run(state, { stack });

      expect(
        resolvedValues,
        'the `{{resolve:...}}` sibling never reached the resolver, so it recorded no needle and ' +
          'its stored plaintext would survive a run reporting clean (go-to-k/cdkd#3196).'
      ).toContain('{{resolve:ssm-secure}}');

      expect(result.unverifiableLeaves).toBe(0);
      const warned = logger.warn.mock.calls.map((c) => String(c[0])).join('\n');
      // Match `NOT certified clean`, shared by both arms; `ABANDONED` appears only in the `count`
      // arm's text.
      expect(
        warned,
        'a property with no dynamic reference was reported as an abandoned scan. Nothing was ' +
          'lost when it aborted, so neither arm may claim the record is uncertified.'
      ).not.toContain('NOT certified clean');
    });

    it('resolves an INTRINSIC-SHAPED Properties bag whole, not key by key', async () => {
      const stack = stackInfo();
      const template = stack.template as unknown as {
        Resources: Record<string, { Properties: unknown }>;
        Outputs: Record<string, unknown>;
      };
      template.Resources['Db']!.Properties = {
        'Fn::If': ['UseSecret', { MasterUserPassword: '{{resolve:ssm-secure}}' }, { MasterUserPassword: 'literal' }],
      };
      template.Outputs = {};
      const state = healthy();
      state.orphans = [];

      await run(state, { stack });

      // Assert the shape, not the length: splitting this bag by key also yields exactly one call.
      expect(
        resolvedValues[0],
        'the intrinsic-shaped bag was split by key, so the resolver saw the raw Fn::If ARRAY ' +
          'and would resolve BOTH branches instead of the taken one.'
      ).toHaveProperty('Fn::If');
      expect(resolvedValues).toHaveLength(1);
    });

    it('still SPLITS a bag whose intrinsic-looking key is not a handled one', async () => {
      const stack = stackInfo();
      const template = stack.template as unknown as {
        Resources: Record<string, { Properties: unknown }>;
        Outputs: Record<string, unknown>;
      };
      template.Resources['Db']!.Properties = {
        'Fn::Meta': { Ref: 'NoSuchThing' },
        MasterUserPassword: '{{resolve:ssm-secure}}',
      };
      template.Outputs = {};
      const state = healthy();
      state.orphans = [];
      resolveThrowsFor = (value) =>
        JSON.stringify(value ?? null).includes('NoSuchThing')
          ? new Error('Ref NoSuchThing not found')
          : undefined;

      await run(state, { stack });

      expect(
        resolvedValues,
        'the bag was routed WHOLE because a key merely looked intrinsic, so the `Ref` abort ' +
          'took the secret reference with it — go-to-k/cdkd#3196 re-opened under a renamed key.'
      ).toContain('{{resolve:ssm-secure}}');
    });

    it('counts NOTHING on a stack whose references all resolve', async () => {
      const result = await run(healthy());
      expect(result.unverifiableLeaves).toBe(0);
    });

    it('does not count a NAMELESS reference — that one re-raises instead', async () => {
      resolveThrows = new Error('Dynamic reference: secretsmanager SECRET_ID is required');
      // Match the message: the network fence in `tests/setup.ts` fails from `afterEach` and would
      // satisfy a bare `toThrow()`.
      await expect(run(healthy())).rejects.toThrow(/SECRET_ID is required/);
      expect(logger.warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain('ABANDONED');
    });
  });

  describe('a malformed `resources` bag', () => {
    for (const [label, bag] of [
      ['null', null],
      ['absent', undefined],
      ['an array', []],
      ['a string', 'ab'],
    ] as const) {
      it(`is REFUSED on a real run when it is ${label}`, async () => {
        let thrown: unknown;
        try {
          await run(makeState(bag));
        } catch (err) {
          thrown = err;
        }
        expect(thrown).toBeInstanceOf(CdkdError);
        expect((thrown as CdkdError).code).toBe('STATE_RESOURCES_MALFORMED');
        expect((thrown as unknown as { exitCode?: number }).exitCode).toBe(2);
        expect(stateBackend.saveState).not.toHaveBeenCalled();
      });
    }

    it('is REPAIRED under --dry-run, reported as a finding, and never written', async () => {
      const result = await run(makeState(null), { dryRun: true });
      expect(
        (result as unknown as { malformedResources?: true }).malformedResources,
        'scrubStack did not report the repair; the run would exit 0 over an unread record'
      ).toBe(true);
      expect(stateBackend.saveState).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalled();
      const warned = logger.warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toContain('MyStack');
      expect(warned).toContain('cdkd deploy');
    });

    it('passes a readable bag through untouched, empty included', async () => {
      await expect(run(makeState({}))).resolves.toBeDefined();
      await expect(run(healthy())).resolves.toBeDefined();
    });
  });

  describe('a malformed `resources` ROW', () => {
    const healthyDb = {
      physicalId: 'app-db',
      resourceType: 'AWS::RDS::DBInstance',
      properties: { MasterUserPassword: 'plain' },
    };

    for (const [label, row] of [
      ['null', null],
      ['a string', 'abc'],
      ['a number', 5],
      ['a list', [healthyDb]],
      ['an object with no resourceType', { physicalId: 'p', properties: {} }],
    ] as const) {
      it(`is REFUSED on a real run when a row the template declares is ${label}`, async () => {
        let thrown: unknown;
        try {
          await run(makeState({ Db: row }));
        } catch (err) {
          thrown = err;
        }
        expect(thrown).toBeInstanceOf(CdkdError);
        expect((thrown as CdkdError).code).toBe('STATE_RESOURCES_MALFORMED');
        expect((thrown as unknown as { exitCode?: number }).exitCode).toBe(2);
        const message = (thrown as CdkdError).message;
        expect(message).toContain('Db');
        expect(message).toContain('cannot be read as resources');
        expect(message).not.toContain("no readable 'resources' map");
        expect(message).toContain('cdkd scrub');
        expect(message).not.toContain('Nothing was locked');
        expect(stateBackend.saveState).not.toHaveBeenCalled();
      });

      it(`is REFUSED on a real run when a row the template NO LONGER declares is ${label}`, async () => {
        let thrown: unknown;
        try {
          await run(makeState({ Db: healthyDb, Gone: row }));
        } catch (err) {
          thrown = err;
        }
        expect(thrown).toBeInstanceOf(CdkdError);
        expect((thrown as CdkdError).code).toBe('STATE_RESOURCES_MALFORMED');
        expect((thrown as CdkdError).message).toContain('Gone');
        expect((thrown as CdkdError).message, 'the healthy row was named').not.toContain('Db');
        expect(stateBackend.saveState).not.toHaveBeenCalled();
      });
    }

    it('refuses BEFORE a change elsewhere can carry the row into a save', async () => {
      recordFor = (v) => (v === '{{resolve:ssm-secure}}' ? 'plain' : undefined);
      await expect(run(makeState({ Db: healthyDb, Gone: null }))).rejects.toMatchObject({
        code: 'STATE_RESOURCES_MALFORMED',
      });
      expect(stateBackend.saveState).not.toHaveBeenCalled();
    });

    it('is DROPPED under --dry-run, reported as a finding, and never written', async () => {
      const state = makeState({ Db: healthyDb, Gone: null });
      const result = await run(state, { dryRun: true });
      expect(
        (result as unknown as { malformedResourceRows?: true }).malformedResourceRows,
        'scrubStack did not report the dropped row; the run would exit 0 over a row it never read'
      ).toBe(true);
      expect((result as unknown as { malformedResources?: true }).malformedResources).toBeUndefined();
      expect(Object.keys(state.resources)).toEqual(['Db']);
      expect(stateBackend.saveState).not.toHaveBeenCalled();
      const warned = logger.warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toContain('Gone');
      expect(warned).toContain('Continuing WITHOUT them');
    });

    it('drops a DECLARED null row before the rewrite can throw on it, under --dry-run', async () => {
      recordFor = (v) => (v === '{{resolve:ssm-secure}}' ? 'plain' : undefined);
      const state = makeState({ Db: null });
      const result = await run(state, { dryRun: true });
      expect((result as unknown as { malformedResourceRows?: true }).malformedResourceRows).toBe(
        true
      );
      expect(state.resources).toEqual({});
      expect(stateBackend.saveState).not.toHaveBeenCalled();
    });

    it('reports NEITHER finding on a map of readable rows', async () => {
      const result = (await run(makeState({ Db: healthyDb }), { dryRun: true })) as unknown as {
        malformedResources?: true;
        malformedResourceRows?: true;
      };
      expect(result.malformedResources).toBeUndefined();
      expect(result.malformedResourceRows).toBeUndefined();
    });
  });

  describe('a malformed `outputs` bag', () => {
    function withOutputs(outputs: unknown): StackState {
      const s = makeState({
        Db: { physicalId: 'app-db', resourceType: 'AWS::RDS::DBInstance', properties: {} },
      });
      s.outputs = outputs as StackState['outputs'];
      return s;
    }

    for (const [label, bag] of [
      ['null', null],
      ['a string', 'abcdef'],
      ['a list', ['a', 'b']],
      ['a number', 5],
    ] as const) {
      it(`is REFUSED on a real run when it is ${label}`, async () => {
        let thrown: unknown;
        try {
          await run(withOutputs(bag));
        } catch (err) {
          thrown = err;
        }
        expect(thrown, `a ${label} outputs bag was not refused`).toBeInstanceOf(CdkdError);
        expect((thrown as CdkdError).code).toBe('STATE_RESOURCES_MALFORMED');
        expect((thrown as unknown as { exitCode?: number }).exitCode).toBe(2);
        expect((thrown as CdkdError).message).toContain(`'outputs'`);
        expect((thrown as CdkdError).message).toContain('exports index');
        expect(stateBackend.saveState).not.toHaveBeenCalled();
      });
    }

    it('is REPAIRED under --dry-run, reported as a finding, and never written', async () => {
      const result = await run(withOutputs('abcdef'), { dryRun: true });
      expect(
        (result as unknown as { malformedOutputs?: true }).malformedOutputs,
        'scrubStack did not report the outputs repair; --dry-run --fail would exit 0 over an ' +
          'unread bag'
      ).toBe(true);
      expect(
        (result as unknown as { malformedResources?: true }).malformedResources
      ).toBeUndefined();
      expect(stateBackend.saveState).not.toHaveBeenCalled();
      const warned = logger.warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toContain(`'outputs'`);
      expect(warned).toContain('MyStack');
    });

    it('FLOOR: a populated, an EMPTY and an ABSENT bag all pass through, on both arms', () => {
      return Promise.all(
        [{ DbEndpoint: 'a-stored-value' }, {}, undefined].flatMap((bag) => [
          expect(run(withOutputs(bag))).resolves.toBeDefined(),
          expect(run(withOutputs(bag), { dryRun: true })).resolves.toBeDefined(),
        ])
      );
    });

    it('FLOOR: an ABSENT bag is not MATERIALIZED by the dry-run arm either', async () => {
      const s = withOutputs(undefined);
      const result = await run(s, { dryRun: true });
      expect((result as unknown as { malformedOutputs?: true }).malformedOutputs).toBeUndefined();
      expect(s.outputs).toBeUndefined();
    });

    it('sanitizes and CAPS a hostile stack name end-to-end through scrubStack', async () => {
      const stack = {
        stackName: `Evil\u0000\u001b[31m${'q'.repeat(5000)}`,
        template: stackInfo().template,
      };
      const result = await run(withOutputs('abcdef'), { dryRun: true, stack: stack as never });
      expect((result as unknown as { malformedOutputs?: true }).malformedOutputs).toBe(true);

      const warned = logger.warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).not.toContain('\u0000');
      expect(warned).not.toContain("\u001b[31m");
      expect(warned).toContain('a stack whose name cannot be shown safely here');
      logger.warn.mockClear();
      await run(withOutputs('abcdef'), {
        dryRun: true,
        stack: { stackName: `Evil${'q'.repeat(5000)}`, template: stackInfo().template } as never,
      });
      const capped = logger.warn.mock.calls.map((c) => String(c[0])).join('\n');
      // A range, not the exact length: the 1152 code-point cap covers the whole name, prefix
      // included.
      expect(capped).not.toContain('q'.repeat(1152));
      expect(capped).toContain('q'.repeat(1100));
    });

    it('refuses on the outputs bag while the RESOURCES refusal stays silent', () => {
      return expect(run(withOutputs('abcdef'))).rejects.toThrow(/'outputs'/);
    });
  });
});
