/**
 * go-to-k/cdkd#4543, the PREVIEW half: `cdkd diff` compares a masked
 * property's layout-2 fingerprint against the stack's resolved inputs, so a
 * changed parameter behind unchanged template text previews the UPDATE the
 * deploy sends. A nested child does not compare it (its deploy classifies a
 * parent-supplied value by secrets this preview never resolves). Through
 * `computeStackDiff` with the real resolver.
 */
import { describe, expect, it, vi } from 'vite-plus/test';

vi.mock('../../../src/utils/logger.js', () => {
  const fns = {
    setLevel: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => fns,
  };
  return { getLogger: () => fns };
});
vi.mock('@aws-sdk/client-cloudformation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-cloudformation')>();
  return {
    ...actual,
    CloudFormationClient: vi.fn(() => ({
      send: async () => {
        throw Object.assign(new Error('not in this test'), { name: 'TypeNotFoundException' });
      },
    })),
  };
});
// The Secrets Manager lookup is a plain function since the resolver's
// dynamic-reference split, so the P29 case observes it through the module
// rather than a prototype spy (which nothing would call). The real
// implementation runs unless a case replaces it.
vi.mock('../../../src/deployment/intrinsic-resolver/dynamic-ref-lookups.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../../src/deployment/intrinsic-resolver/dynamic-ref-lookups.js')
    >();
  return {
    ...actual,
    resolveSecretsManagerReference: vi.fn(actual.resolveSecretsManagerReference),
  };
});
// `resolveImportValue` is a plain function too, so the G2 case replaces it
// through the module; it forwards to the real one otherwise.
vi.mock('../../../src/deployment/intrinsic-resolver/cross-stack.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/deployment/intrinsic-resolver/cross-stack.js')>();
  return { ...actual, resolveImportValue: vi.fn(actual.resolveImportValue) };
});

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDiffTree, computeStackDiff } from '../../../src/cli/commands/diff-recursive.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import {
  inputFingerprinter,
  maskedInputFingerprint,
  maskedSpelledFingerprintsFor,
  maskedPropertyFingerprint,
  parameterInputsFor,
} from '../../../src/deployment/masked-property-fingerprints.js';
import { childTemplateLoader } from '../../../src/deployment/nested-output-templates.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';

const VALUE = {
  'Fn::Base64': {
    'Fn::Join': ['', ['b=', { Ref: 'P' }, ';pw=', '{{resolve:secretsmanager:app-pw}}']],
  },
};
const templateAt = (value: string): CloudFormationTemplate => ({
  Parameters: { P: { Type: 'String', Default: value } },
  Resources: {
    R: { Type: 'AWS::SSM::Parameter', Properties: { Name: 'n', Type: 'String', Value: VALUE } },
  },
});

async function stateStampedAt(value: string): Promise<StackState> {
  const template = templateAt(value);
  const fingerprint = await maskedInputFingerprint(VALUE, {
    template,
    parameterInput: parameterInputsFor({ template, values: { P: value } }).parameterInput,
    resolve: () => Promise.reject(new Error('no node to resolve')),
  });
  return {
    stackName: 'S',
    region: 'us-east-1',
    resources: {
      R: {
        physicalId: 'n',
        resourceType: 'AWS::SSM::Parameter',
        properties: { Name: 'n', Type: 'String', Value: '***' },
        maskedPropertyFingerprints: { Value: maskedPropertyFingerprint(VALUE) },
        maskedPropertyInputFingerprints: { Value: fingerprint! },
      },
    },
    outputs: {},
    version: 10,
    lastModified: 0,
  };
}

async function changeOf(state: StackState, template: CloudFormationTemplate, preview: boolean) {
  const backend = { getState: async () => null } as unknown as S3StateBackend;
  const result = await computeStackDiff(state, template, 'us-east-1', 'S', backend, new DiffCalculator(), {
    previewMaskedInputs: preview,
  });
  return result.changes.get('R')!;
}

describe('cdkd diff previews a masked property whose parameter moved (go-to-k/cdkd#4543)', () => {
  it('previews the UPDATE for the stack the user named', async () => {
    const change = await changeOf(await stateStampedAt('one'), templateAt('two'), true);
    expect(change.changeType).toBe('UPDATE');
    expect(change.propertyChanges).toEqual([
      expect.objectContaining({ path: 'Value', maskedExpressionChanged: true }),
    ]);
  });

  it('previews nothing for an unchanged parameter (control)', async () => {
    const change = await changeOf(await stateStampedAt('one'), templateAt('one'), true);
    expect(change.changeType).toBe('NO_CHANGE');
  });

  it('does not compare the inputs in a nested child, but still sees a template edit there', async () => {
    const change = await changeOf(await stateStampedAt('one'), templateAt('two'), false);
    expect(change.changeType).toBe('NO_CHANGE');
    const edited = templateAt('one');
    (edited.Resources['R']!.Properties as Record<string, unknown>)['Value'] = {
      'Fn::Base64': {
        'Fn::Join': ['', ['c=', { Ref: 'P' }, ';pw=', '{{resolve:secretsmanager:app-pw}}']],
      },
    };
    const textEdit = await changeOf(await stateStampedAt('one'), edited, false);
    expect(textEdit.changeType).toBe('UPDATE');
  });
});

describe('buildDiffTree compares the inputs for the root only (go-to-k/cdkd#4543)', () => {
  it('previews the root row, and reads the same change in a nested child as unmoved', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-4543-'));
    try {
      const childPath = join(dir, 'child.json');
      // The child reads `P` from its parent row, which now passes `two`.
      writeFileSync(childPath, JSON.stringify(templateAt('one')));
      const parentTemplate = templateAt('two');
      parentTemplate.Resources['Child'] = {
        Type: 'AWS::CloudFormation::Stack',
        Metadata: { 'aws:asset:path': 'child.json' },
        Properties: { Parameters: { P: 'two' } },
      };
      const parentState = await stateStampedAt('one');
      parentState.resources['Child'] = {
        physicalId: 'child',
        resourceType: 'AWS::CloudFormation::Stack',
        properties: { Parameters: { P: 'two' } },
      };
      const childState = { ...(await stateStampedAt('one')), stackName: 'S~Child' };
      const states: Record<string, StackState> = { S: parentState, 'S~Child': childState };
      const root = await buildDiffTree({
        stackName: 'S',
        displayName: 'S',
        region: 'us-east-1',
        template: parentTemplate,
        nestedTemplates: { Child: childPath },
        recursive: true,
        stateBackend: {
          getState: async (name: string) =>
            states[name] ? { state: states[name], etag: 'e' } : null,
        } as unknown as S3StateBackend,
        diffCalculator: new DiffCalculator(),
        isNestedChild: false,
      });
      expect(root.changes.get('R')!.changeType).toBe('UPDATE');
      expect(root.children).toHaveLength(1);
      expect(root.children[0]!.changes.get('R')!.changeType).toBe('NO_CHANGE');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('cdkd diff keeps an input its resolution recorded a secret for as written (go-to-k/cdkd#4543 G2)', () => {
  it('a recovered secret cross-stack value neither moves the preview nor reaches the hash', async () => {
    const crossStack = await import('../../../src/deployment/intrinsic-resolver/cross-stack.js');
    const actualResolveImportValue = (
      await vi.importActual<typeof import('../../../src/deployment/intrinsic-resolver/cross-stack.js')>(
        '../../../src/deployment/intrinsic-resolver/cross-stack.js'
      )
    ).resolveImportValue;
    const { recordMaskOnlyValue } = await import('../../../src/deployment/secret-redaction.js');
    const IMPORT = { 'Fn::ImportValue': 'shared' };
    let plaintext = 'recovered-output-one';
    // A cross-stack read recovered in-process re-registers the plaintext into
    // the bag of the context resolving it (`recoverMaskedOutput`).
    const spy = vi
      .mocked(crossStack.resolveImportValue)
      .mockImplementation((_resolver: unknown, _arg: unknown, context: unknown) => {
        const bag = (context as { recordedSecretValues?: Map<string, string> })
          .recordedSecretValues;
        if (bag) recordMaskOnlyValue(bag, plaintext);
        return Promise.resolve(plaintext);
      });
    spy.mockClear();
    try {
      const value = {
        'Fn::Base64': {
          'Fn::Join': ['', [IMPORT, ';pw=', '{{resolve:secretsmanager:app-pw}}']],
        },
      };
      const template: CloudFormationTemplate = {
        Resources: {
          R: { Type: 'AWS::SSM::Parameter', Properties: { Name: 'n', Type: 'String', Value: value } },
        },
      };
      // Stamped with the input kept as written, as the deploy keeps it.
      const stamped = await maskedInputFingerprint(value, {
        template,
        parameterInput: () => ({ kind: 'unknown' }),
        resolve: () =>
          Promise.resolve({ value: 'x', secrets: new Map([['x', '***']]) }),
      });
      const state: StackState = {
        stackName: 'S',
        region: 'us-east-1',
        resources: {
          R: {
            physicalId: 'n',
            resourceType: 'AWS::SSM::Parameter',
            properties: { Name: 'n', Type: 'String', Value: '***' },
            maskedPropertyFingerprints: { Value: maskedPropertyFingerprint(value) },
            maskedPropertyInputFingerprints: { Value: stamped! },
          },
        },
        outputs: {},
        version: 10,
        lastModified: 0,
      };
      expect((await changeOf(state, template, true)).changeType).toBe('NO_CHANGE');
      // The replacement ran for EACH preview: a resolution that never reached
      // it would leave a preview NO_CHANGE for a reason this case does not test.
      const callsAfterFirst = spy.mock.calls.length;
      expect(callsAfterFirst).toBeGreaterThan(0);
      plaintext = 'recovered-output-two';
      expect((await changeOf(state, template, true)).changeType).toBe('NO_CHANGE');
      expect(spy.mock.calls.length).toBeGreaterThan(callsAfterFirst);
    } finally {
      spy.mockImplementation(actualResolveImportValue);
    }
  });
});

describe('cdkd diff never hashes a physical-id fallback (go-to-k/cdkd#4543 G10)', () => {
  it('an attribute it cannot read is an unknown input: no comparison, no fallback warning', async () => {
    const { getLogger } = await import('../../../src/utils/logger.js');
    const warn = vi.mocked(getLogger().warn);
    warn.mockClear();
    const GETATT = { 'Fn::GetAtt': ['A', 'NotAnAttribute'] };
    const value = {
      'Fn::Base64': { 'Fn::Join': ['', [GETATT, ';pw=', '{{resolve:secretsmanager:app-pw}}']] },
    };
    const template: CloudFormationTemplate = {
      Resources: {
        A: { Type: 'AWS::SNS::Topic', Properties: {} },
        R: { Type: 'AWS::SSM::Parameter', Properties: { Name: 'n', Type: 'String', Value: value } },
      },
    };
    // What the deploy stamped when the attribute DID resolve.
    const stamped = await maskedInputFingerprint(value, {
      template,
      parameterInput: () => ({ kind: 'unknown' }),
      resolve: () => Promise.resolve({ value: 'the-real-attribute' }),
    });
    const state: StackState = {
      stackName: 'S',
      region: 'us-east-1',
      resources: {
        A: {
          physicalId: 'arn:aws:sns:us-east-1:1:a',
          resourceType: 'AWS::SNS::Topic',
          properties: {},
        },
        R: {
          physicalId: 'n',
          resourceType: 'AWS::SSM::Parameter',
          properties: { Name: 'n', Type: 'String', Value: '***' },
          maskedPropertyFingerprints: { Value: maskedPropertyFingerprint(value) },
          maskedPropertyInputFingerprints: { Value: stamped! },
        },
      },
      outputs: {},
      version: 10,
      lastModified: 0,
    };
    const warnsBefore = warn.mock.calls.length;
    const backend = { getState: async () => null } as unknown as S3StateBackend;
    // Only the fingerprint pass is observed: the ordinary diff resolution of
    // the property may still guess and warn as it always did.
    const result = await computeStackDiff(state, template, 'us-east-1', 'S', backend, new DiffCalculator(), {
      previewMaskedInputs: true,
    });
    const row = result.changes.get('R')!;
    expect(row.propertyChanges?.some((pc) => pc.maskedExpressionChanged === true) ?? false).toBe(
      false
    );
    const fallbackWarnings = warn.mock.calls
      .slice(warnsBefore)
      .filter((call) => String(call[0]).includes('NotAnAttribute'));
    // The ordinary resolution warns at most once; the fingerprint pass adds none.
    expect(fallbackWarnings.length).toBeLessThanOrEqual(1);
  });
});

describe('cdkd diff never fetches a secret a masked property input yields (go-to-k/cdkd#4543 P29)', () => {
  it('a cross-stack read yielding a {{resolve:...}} reference is kept as written, never fetched', async () => {
    const { IntrinsicFunctionResolver } = await import(
      '../../../src/deployment/intrinsic-function-resolver.js'
    );
    const lookups = await import(
      '../../../src/deployment/intrinsic-resolver/dynamic-ref-lookups.js'
    );
    const { resolveDynamicReferences } = await import(
      '../../../src/deployment/intrinsic-resolver/dynamic-refs.js'
    );
    let fetched = 0;
    const fetch = vi
      .mocked(lookups.resolveSecretsManagerReference)
      .mockImplementation(() => Promise.resolve(`fetched-plaintext-${++fetched}`));
    // RAN-GUARD: the mocked lookup is the one a resolution really reaches, so
    // the `not.toHaveBeenCalled()` below cannot pass on an unwired stub.
    await resolveDynamicReferences(
      new IntrinsicFunctionResolver('us-east-1'),
      '{{resolve:secretsmanager:ran-guard}}'
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    fetch.mockClear();
    try {
      const IMPORT = { 'Fn::ImportValue': 'shared-pw' };
      const value = {
        'Fn::Base64': { 'Fn::Join': ['', ['b=', { Ref: 'P' }, ';pw=', IMPORT]] },
      };
      const templateAtP = (p: string): CloudFormationTemplate => ({
        Parameters: { P: { Type: 'String', Default: p } },
        Resources: {
          R: { Type: 'AWS::SSM::Parameter', Properties: { Name: 'n', Type: 'String', Value: value } },
        },
      });
      // The producer's state holds its secret output as the expression, as
      // the save writes it; resolving it would fetch the secret.
      const producer: StackState = {
        stackName: 'Producer',
        region: 'us-east-1',
        resources: {},
        outputs: { 'shared-pw': '{{resolve:secretsmanager:app-pw}}' },
        exportNames: ['shared-pw'],
        version: 10,
        lastModified: 0,
      };
      const backend = {
        listStacks: async () => [{ stackName: 'Producer', region: 'us-east-1' }],
        getState: async (name: string) =>
          name === 'Producer' ? { state: producer, etag: 'e' } : null,
      } as unknown as S3StateBackend;
      // What the deploy stamps: the reference stays as written, the parameter
      // enters as its value.
      const template = templateAtP('one');
      const fingerprinter = inputFingerprinter(
        { Value: value },
        {
          template,
          parameterInput: parameterInputsFor({ template, values: { P: 'one' } }).parameterInput,
          resolve: () => Promise.resolve({ value: '{{resolve:secretsmanager:app-pw}}' }),
        }
      );
      const stamped = await fingerprinter('Value');
      expect(stamped).toBeDefined();
      const state: StackState = {
        stackName: 'S',
        region: 'us-east-1',
        resources: {
          R: {
            physicalId: 'n',
            resourceType: 'AWS::SSM::Parameter',
            properties: { Name: 'n', Type: 'String', Value: '***' },
            maskedPropertyFingerprints: { Value: maskedPropertyFingerprint(value) },
            maskedPropertyInputFingerprints: { Value: stamped! },
            maskedPropertySpelledFingerprints: await maskedSpelledFingerprintsFor(
              ['Value'],
              fingerprinter
            ),
          },
        },
        outputs: {},
        version: 10,
        lastModified: 0,
      };
      const rowOf = async (t: CloudFormationTemplate) =>
        (
          await computeStackDiff(state, t, 'us-east-1', 'S', backend, new DiffCalculator(), {
            previewMaskedInputs: true,
          })
        ).changes.get('R')!;
      // Unchanged inputs: no preview, and no secret fetched.
      expect((await rowOf(templateAtP('one'))).changeType).toBe('NO_CHANGE');
      // The comparison did run (control): a moved parameter beside the
      // cross-stack read previews the UPDATE, still without a fetch.
      expect((await rowOf(templateAtP('two'))).changeType).toBe('UPDATE');
      // So does the producer's output pointed at another secret.
      producer.outputs['shared-pw'] = '{{resolve:secretsmanager:other-pw}}';
      expect((await rowOf(templateAtP('one'))).changeType).toBe('UPDATE');
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  });
});

describe('cdkd diff reads a clean nested-stack output as the deploy does (go-to-k/cdkd#4565)', () => {
  const READER = {
    'Fn::Base64': {
      'Fn::Join': [
        '',
        ['t=', { 'Fn::GetAtt': ['Child', 'Outputs.Name'] }, ';pw=', '{{resolve:secretsmanager:app-pw}}'],
      ],
    },
  };
  const CHILD: CloudFormationTemplate = {
    Resources: { Target: { Type: 'AWS::SNS::Topic', Properties: { TopicName: 't' } } },
    Outputs: { Name: { Value: { Ref: 'Target' } } },
  };
  const parentTemplate: CloudFormationTemplate = {
    Resources: {
      Child: {
        Type: 'AWS::CloudFormation::Stack',
        Metadata: { 'aws:asset:path': 'child.json' },
        Properties: { TemplateURL: 'u' },
      },
      R: { Type: 'AWS::SSM::Parameter', Properties: { Name: 'n', Type: 'String', Value: READER } },
    },
  };
  /** The parent's state: Child reports `current`, R was stamped when it read `stamped`. */
  async function parentState(childPath: string, current: string, stamped: string): Promise<StackState> {
    const fingerprint = await maskedInputFingerprint(READER, {
      template: parentTemplate,
      parameterInput: parameterInputsFor({ template: parentTemplate, values: {} }).parameterInput,
      childTemplate: childTemplateLoader({ Child: childPath }),
      resolve: async () => ({ value: stamped }),
    });
    expect(fingerprint).toMatch(/^inputs-sha256:/);
    return {
      stackName: 'S',
      region: 'us-east-1',
      resources: {
        Child: {
          physicalId: 'arn:cdkd-local:us-east-1:123456789012:nested-stack/S/Child',
          resourceType: 'AWS::CloudFormation::Stack',
          properties: { TemplateURL: 'u' },
          attributes: { 'Outputs.Name': current },
        },
        R: {
          physicalId: 'n',
          resourceType: 'AWS::SSM::Parameter',
          properties: { Name: 'n', Type: 'String', Value: '***' },
          maskedPropertyFingerprints: { Value: maskedPropertyFingerprint(READER) },
          maskedPropertyInputFingerprints: { Value: fingerprint! },
        },
      },
      outputs: {},
      version: 10,
      lastModified: 0,
    };
  }
  async function rootChange(state: StackState, childPath: string) {
    const root = await buildDiffTree({
      stackName: 'S',
      displayName: 'S',
      region: 'us-east-1',
      template: parentTemplate,
      nestedTemplates: { Child: childPath },
      recursive: false,
      stateBackend: {
        getState: async (name: string) => (name === 'S' ? { state, etag: 'e' } : null),
      } as unknown as S3StateBackend,
      diffCalculator: new DiffCalculator(),
      isNestedChild: false,
    });
    return root.changes.get('R')!.changeType;
  }

  it('NO_CHANGE for the output the deploy stamped, UPDATE once the recorded output moved', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cdkd-4565-diff-'));
    try {
      const childPath = join(dir, 'child.json');
      writeFileSync(childPath, JSON.stringify(CHILD));
      expect(await rootChange(await parentState(childPath, 'target-one', 'target-one'), childPath)).toBe(
        'NO_CHANGE'
      );
      expect(await rootChange(await parentState(childPath, 'target-two', 'target-one'), childPath)).toBe(
        'UPDATE'
      );
      // A child template that makes the output secret: the preview keeps it as
      // written, the form the deploy would compute, and reports the one flip.
      writeFileSync(
        childPath,
        JSON.stringify({ ...CHILD, Outputs: { Name: { Value: '{{resolve:secretsmanager:x}}' } } })
      );
      const stampedSecret = await parentState(childPath, 'target-two', 'target-two');
      expect(await rootChange(stampedSecret, childPath)).toBe('NO_CHANGE');
      stampedSecret.resources['Child']!.attributes = { 'Outputs.Name': 'target-three' };
      expect(await rootChange(stampedSecret, childPath)).toBe('NO_CHANGE');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
