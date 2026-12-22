import { describe, it, expect, vi, beforeEach, afterEach } from 'vite-plus/test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// No real AWS client: the create-only DescribeType prefetch reads the process-global client
// factory.
vi.mock('../../../src/utils/aws-clients.js', async (importOriginal) =>
  (await import('../deployment/_inert-cloudformation-client.js')).withInertCloudFormationClient(importOriginal)
);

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

/** The fake throws so any secret fetch fails the test instead of asserting against a plaintext. */
const secretSend = vi.hoisted(() => vi.fn());
vi.mock('@aws-sdk/client-secrets-manager', async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  return {
    ...actual,
    SecretsManagerClient: vi.fn(() => ({
      send: secretSend,
      config: { region: () => Promise.resolve('us-east-1') },
      destroy: () => undefined,
    })),
  };
});

import {
  buildDiffTree,
  nodeHasChanges,
  treeHasChanges,
} from '../../../src/cli/commands/diff-recursive.js';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { ResourceState, StackState } from '../../../src/types/state.js';
import type { S3StateBackend } from '../../../src/state/s3-state-backend.js';
import { getLogger } from '../../../src/utils/logger.js';

const NESTED = 'AWS::CloudFormation::Stack';
const PARAM = 'referencetoParentDbPassword';
const SECRET_EXPR = '{{resolve:secretsmanager:prod/db/cred:SecretString:password::}}';
const SECRET_PLAINTEXT = 'diff-recursive-plaintext-1903';

function res(resourceType: string, properties: Record<string, unknown>): ResourceState {
  return { physicalId: 'pid', resourceType, properties, attributes: {}, dependencies: [] };
}

function st(stackName: string, resources: Record<string, ResourceState>): StackState {
  return { stackName, region: 'us-east-1', resources, outputs: {}, version: 6, lastModified: 0 };
}

function fakeBackend(states: Record<string, StackState>): S3StateBackend {
  return {
    getState: async (stackName: string) => {
      const state = states[stackName];
      return state ? { state, etag: 'fake' } : null;
    },
  } as unknown as S3StateBackend;
}

describe('diff --recursive: a secret-bearing nested-stack Parameter (#1903)', () => {
  let dir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    secretSend.mockImplementation(() => {
      throw new Error('cdkd diff must not fetch a secret value at plan time');
    });
    dir = mkdtempSync(join(tmpdir(), 'cdkd-diff-secret-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function writeChildTemplate(): string {
    const childPath = join(dir, 'child.json');
    writeFileSync(
      childPath,
      JSON.stringify({
        Parameters: { [PARAM]: { Type: 'String' } },
        Resources: {
          ChildRes: {
            Type: 'AWS::SSM::Parameter',
            Properties: { Type: 'String', Value: { Ref: PARAM } },
          },
        },
      })
    );
    return childPath;
  }

  function parentTemplate(): CloudFormationTemplate {
    return {
      Resources: {
        Child: {
          Type: NESTED,
          Metadata: { 'aws:asset:path': 'child.json' },
          Properties: { Parameters: { [PARAM]: SECRET_EXPR } },
        },
      },
    };
  }

  function freshStates(): Record<string, StackState> {
    return {
      Parent: st('Parent', { Child: res(NESTED, { Parameters: { [PARAM]: SECRET_EXPR } }) }),
      'Parent~Child': st('Parent~Child', {
        ChildRes: res('AWS::SSM::Parameter', { Type: 'String', Value: SECRET_EXPR }),
      }),
    };
  }

  async function diff(states: Record<string, StackState>) {
    return await buildDiffTree({
      stackName: 'Parent',
      displayName: 'Parent',
      region: 'us-east-1',
      template: parentTemplate(),
      nestedTemplates: { Child: writeChildTemplate() },
      recursive: true,
      stateBackend: fakeBackend(states),
      diffCalculator: new DiffCalculator(),
      isNestedChild: false,
    });
  }

  const PIN_PARAM = 'referencetoParentPin';
  const PIN_EXPR = '{{resolve:secretsmanager:prod/db/cred:SecretString:pin::}}';
  const FRAMED_EXPR = `port:${PIN_EXPR}`;

  function writePinChildTemplate(): string {
    const childPath = join(dir, 'child-pin.json');
    writeFileSync(
      childPath,
      JSON.stringify({
        Parameters: { [PIN_PARAM]: { Type: 'String' } },
        Resources: {
          PinRes: {
            Type: 'AWS::SSM::Parameter',
            Properties: { Type: 'String', Value: { Ref: PIN_PARAM } },
          },
        },
      })
    );
    return childPath;
  }

  async function diffPin(childValue: string) {
    const states: Record<string, StackState> = {
      Parent: st('Parent', {
        Child: res(NESTED, { Parameters: { [PIN_PARAM]: FRAMED_EXPR } }),
      }),
      'Parent~Child': st('Parent~Child', {
        PinRes: res('AWS::SSM::Parameter', { Type: 'String', Value: childValue }),
      }),
    };
    return await buildDiffTree({
      stackName: 'Parent',
      displayName: 'Parent',
      region: 'us-east-1',
      template: {
        Resources: {
          Child: {
            Type: NESTED,
            Metadata: { 'aws:asset:path': 'child-pin.json' },
            Properties: { Parameters: { [PIN_PARAM]: FRAMED_EXPR } },
          },
        },
      },
      nestedTemplates: { Child: writePinChildTemplate() },
      recursive: true,
      stateBackend: fakeBackend(states),
      diffCalculator: new DiffCalculator(),
      isNestedChild: false,
    });
  }

  it('reports NO_CHANGE when the child persisted a sub-floor LITERAL frame as its framed expression (#2745)', async () => {
    const root = await diffPin(FRAMED_EXPR);

    expect(root.changes.get('Child')!.changeType).toBe('NO_CHANGE');
    const child = root.children[0]!;
    expect(child.changes.get('PinRes')!.changeType).toBe('NO_CHANGE');
    expect(treeHasChanges(root)).toBe(false);
    expect(secretSend).not.toHaveBeenCalled();
  });

  it('reports a CHANGE while the child still persists the framed PLAINTEXT — the pre-#2745 record, measured', async () => {
    const root = await diffPin('port:q7');

    const child = root.children[0]!;
    expect(child.changes.get('PinRes')!.changeType).toBe('UPDATE');
    expect(treeHasChanges(root)).toBe(true);
  });

  const PIN_TWIN_PARAM = 'referencetoParentPinTwin';
  const PIN_TWIN_EXPR = '{{resolve:secretsmanager:prod/db/cred:SecretString:pintwin::}}';
  const FRAMED_TWIN_EXPR = `port:${PIN_TWIN_EXPR}`;

  async function diffPinTwin(pinValue: string, twinValue: string) {
    const childPath = join(dir, 'child-pin-twin.json');
    writeFileSync(
      childPath,
      JSON.stringify({
        Parameters: { [PIN_PARAM]: { Type: 'String' }, [PIN_TWIN_PARAM]: { Type: 'String' } },
        Resources: {
          PinRes: {
            Type: 'AWS::SSM::Parameter',
            Properties: { Type: 'String', Value: { Ref: PIN_PARAM } },
          },
          PinTwinRes: {
            Type: 'AWS::SSM::Parameter',
            Properties: { Type: 'String', Value: { Ref: PIN_TWIN_PARAM } },
          },
        },
      })
    );
    const parameters = { [PIN_PARAM]: FRAMED_EXPR, [PIN_TWIN_PARAM]: FRAMED_TWIN_EXPR };
    const states: Record<string, StackState> = {
      Parent: st('Parent', { Child: res(NESTED, { Parameters: parameters }) }),
      'Parent~Child': st('Parent~Child', {
        PinRes: res('AWS::SSM::Parameter', { Type: 'String', Value: pinValue }),
        PinTwinRes: res('AWS::SSM::Parameter', { Type: 'String', Value: twinValue }),
      }),
    };
    return await buildDiffTree({
      stackName: 'Parent',
      displayName: 'Parent',
      region: 'us-east-1',
      template: {
        Resources: {
          Child: {
            Type: NESTED,
            Metadata: { 'aws:asset:path': 'child-pin-twin.json' },
            Properties: { Parameters: parameters },
          },
        },
      },
      nestedTemplates: { Child: childPath },
      recursive: true,
      stateBackend: fakeBackend(states),
      diffCalculator: new DiffCalculator(),
      isNestedChild: false,
    });
  }

  it('reports NO_CHANGE when each twin leaf persisted ITS OWN frame (#3079)', async () => {
    const root = await diffPinTwin(FRAMED_EXPR, FRAMED_TWIN_EXPR);

    const child = root.children[0]!;
    expect(child.changes.get('PinRes')!.changeType).toBe('NO_CHANGE');
    expect(child.changes.get('PinTwinRes')!.changeType).toBe('NO_CHANGE');
    expect(treeHasChanges(root)).toBe(false);
    expect(secretSend).not.toHaveBeenCalled();
  });

  it("reports a CHANGE on the loser while its leaf holds the OTHER token's frame — the pre-#3079 record, measured", async () => {
    const root = await diffPinTwin(FRAMED_EXPR, FRAMED_EXPR);

    const child = root.children[0]!;
    expect(child.changes.get('PinRes')!.changeType).toBe('NO_CHANGE');
    expect(child.changes.get('PinTwinRes')!.changeType).toBe('UPDATE');
    expect(treeHasChanges(root)).toBe(true);
  });

  it('reports NO_CHANGE on a freshly-deployed tree and never fetches the secret', async () => {
    const root = await diff(freshStates());

    expect(root.changes.get('Child')!.changeType).toBe('NO_CHANGE');
    const child = root.children[0]!;
    expect(child.stackName).toBe('Parent~Child');
    expect(child.changes.get('ChildRes')!.changeType).toBe('NO_CHANGE');
    expect(nodeHasChanges(child)).toBe(false);
    expect(treeHasChanges(root)).toBe(false);
    expect(secretSend).not.toHaveBeenCalled();
  });

  it('never puts the plaintext into the rendered child diff — with a secret the fake WOULD hand over', async () => {
    // The fake must return the secret here, or not.toContain(PLAINTEXT) could never fail.
    secretSend.mockResolvedValue({
      SecretString: JSON.stringify({ password: SECRET_PLAINTEXT }),
    });

    const root = await diff(freshStates());

    expect(JSON.stringify(root)).not.toContain(SECRET_PLAINTEXT);
    expect(secretSend).not.toHaveBeenCalled();
  });

  it('still detects a genuine change to the down-passed reference', async () => {
    const states = freshStates();
    states['Parent~Child']!.resources['ChildRes']!.properties['Value'] =
      '{{resolve:secretsmanager:prod/db/cred:SecretString:OLD_KEY::}}';

    const root = await diff(states);

    const child = root.children[0]!;
    expect(child.changes.get('ChildRes')!.changeType).toBe('UPDATE');
    expect(treeHasChanges(root)).toBe(true);
    expect(secretSend).not.toHaveBeenCalled();
  });

  it('does not PRUNE the child by a condition evaluated over the redacted token', async () => {
    const childPath = join(dir, 'child.json');
    writeFileSync(
      childPath,
      JSON.stringify({
        Parameters: { [PARAM]: { Type: 'String' } },
        Conditions: { IsProd: { 'Fn::Equals': [{ Ref: PARAM }, 'diff-recursive-plaintext-1903'] } },
        Resources: {
          ChildRes: {
            Type: 'AWS::SSM::Parameter',
            Condition: 'IsProd',
            Properties: { Type: 'String', Value: { Ref: PARAM } },
          },
        },
      })
    );

    const root = await buildDiffTree({
      stackName: 'Parent',
      displayName: 'Parent',
      region: 'us-east-1',
      template: parentTemplate(),
      nestedTemplates: { Child: childPath },
      recursive: true,
      stateBackend: fakeBackend(freshStates()),
      diffCalculator: new DiffCalculator(),
      isNestedChild: false,
    });

    const child = root.children[0]!;
    expect(child.changes.get('ChildRes')!.changeType).not.toBe('DELETE');
    expect(child.changes.get('ChildRes')!.changeType).toBe('NO_CHANGE');
    expect(secretSend).not.toHaveBeenCalled();
  });

  it('STILL prunes when the child\u2019s conditions reference no token parameter (the narrowed skip)', async () => {
    const childPath = join(dir, 'child.json');
    writeFileSync(
      childPath,
      JSON.stringify({
        Parameters: { [PARAM]: { Type: 'String' }, Stage: { Type: 'String' } },
        Conditions: {
          IsProd: { 'Fn::Equals': [{ Ref: 'Stage' }, 'prod'] },
          IsDev: { 'Fn::Not': [{ Condition: 'IsProd' }] },
        },
        Resources: {
          ChildRes: {
            Type: 'AWS::SSM::Parameter',
            Properties: {
              Type: 'String',
              Value: { 'Fn::If': ['IsProd', 'prod-value', 'dev-value'] },
            },
          },
          DisabledRes: {
            Type: 'AWS::SSM::Parameter',
            Condition: 'IsDev',
            Properties: { Type: 'String', Value: 'never' },
          },
        },
      })
    );

    const root = await buildDiffTree({
      stackName: 'Parent',
      displayName: 'Parent',
      region: 'us-east-1',
      template: {
        Resources: {
          Child: {
            Type: NESTED,
            Metadata: { 'aws:asset:path': 'child.json' },
            Properties: { Parameters: { [PARAM]: SECRET_EXPR, Stage: 'prod' } },
          },
        },
      },
      nestedTemplates: { Child: childPath },
      recursive: true,
      stateBackend: fakeBackend({
        Parent: st('Parent', {
          Child: res(NESTED, { Parameters: { [PARAM]: SECRET_EXPR, Stage: 'prod' } }),
        }),
        'Parent~Child': st('Parent~Child', {
          ChildRes: res('AWS::SSM::Parameter', { Type: 'String', Value: 'prod-value' }),
        }),
      }),
      diffCalculator: new DiffCalculator(),
      isNestedChild: false,
    });

    const child = root.children[0]!;
    expect(child.changes.get('ChildRes')!.changeType).toBe('NO_CHANGE');
    expect(child.changes.get('DisabledRes')).toBeUndefined();
    expect(treeHasChanges(root)).toBe(false);
    expect(secretSend).not.toHaveBeenCalled();
  });

  it('goes back to NOT pruning when the token parameter is reached through a {Condition: X} chain', async () => {
    const childPath = join(dir, 'child.json');
    writeFileSync(
      childPath,
      JSON.stringify({
        Parameters: { [PARAM]: { Type: 'String' } },
        Conditions: {
          IsProd: { 'Fn::Equals': [{ Ref: PARAM }, SECRET_PLAINTEXT] },
          // Keep this polarity: over the token IsProd is false; under Fn::Not both verdicts would
          // keep the resource.
          IsProdChained: {
            'Fn::And': [{ Condition: 'IsProd' }, { 'Fn::Equals': ['always', 'always'] }],
          },
        },
        Resources: {
          ChildRes: {
            Type: 'AWS::SSM::Parameter',
            Condition: 'IsProdChained',
            Properties: { Type: 'String', Value: { Ref: PARAM } },
          },
        },
      })
    );

    const root = await buildDiffTree({
      stackName: 'Parent',
      displayName: 'Parent',
      region: 'us-east-1',
      template: parentTemplate(),
      nestedTemplates: { Child: childPath },
      recursive: true,
      stateBackend: fakeBackend(freshStates()),
      diffCalculator: new DiffCalculator(),
      isNestedChild: false,
    });

    const child = root.children[0]!;
    expect(child.changes.get('ChildRes')!.changeType).not.toBe('DELETE');
    expect(child.changes.get('ChildRes')!.changeType).toBe('NO_CHANGE');
    expect(secretSend).not.toHaveBeenCalled();
  });

  it('keeps a Number-typed child parameter as the token, and WARNS that deploy refuses the shape', async () => {
    const NUM_PARAM = 'referencetoParentPort';
    const childPath = join(dir, 'child.json');
    writeFileSync(
      childPath,
      JSON.stringify({
        Parameters: { [NUM_PARAM]: { Type: 'Number' } },
        Resources: {
          ChildRes: {
            Type: 'AWS::SSM::Parameter',
            Properties: { Type: 'String', Value: { Ref: NUM_PARAM } },
          },
        },
      })
    );

    const root = await buildDiffTree({
      stackName: 'Parent',
      displayName: 'Parent',
      region: 'us-east-1',
      template: {
        Resources: {
          Child: {
            Type: NESTED,
            Metadata: { 'aws:asset:path': 'child.json' },
            Properties: { Parameters: { [NUM_PARAM]: SECRET_EXPR } },
          },
        },
      },
      nestedTemplates: { Child: childPath },
      recursive: true,
      stateBackend: fakeBackend({
        Parent: st('Parent', { Child: res(NESTED, { Parameters: { [NUM_PARAM]: SECRET_EXPR } }) }),
        'Parent~Child': st('Parent~Child', {
          ChildRes: res('AWS::SSM::Parameter', { Type: 'String', Value: SECRET_EXPR }),
        }),
      }),
      diffCalculator: new DiffCalculator(),
      isNestedChild: false,
    });

    const child = root.children[0]!;
    expect(child.changes.get('ChildRes')!.changeType).toBe('NO_CHANGE');
    expect(JSON.stringify(child)).not.toContain('null');
    expect(secretSend).not.toHaveBeenCalled();

    const warned = (getLogger().warn as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((call) => String(call[0]))
      .join('\n');
    expect(warned).toContain(NUM_PARAM);
    expect(warned).toContain('Type: Number');
    expect(warned).not.toContain(SECRET_PLAINTEXT);
  });

  it('binds a CommaDelimitedList child parameter as the token SPLIT BY TYPE, matching the ARRAY state holds (#2327)', async () => {
    const LIST_PARAM = 'referencetoParentList';
    const childPath = join(dir, 'child.json');
    writeFileSync(
      childPath,
      JSON.stringify({
        Parameters: { [LIST_PARAM]: { Type: 'CommaDelimitedList' } },
        Resources: {
          ChildRule: {
            Type: 'AWS::Events::Rule',
            Properties: { EventPattern: { detail: { listA: { Ref: LIST_PARAM } } } },
          },
        },
      })
    );

    const root = await buildDiffTree({
      stackName: 'Parent',
      displayName: 'Parent',
      region: 'us-east-1',
      template: {
        Resources: {
          Child: {
            Type: NESTED,
            Metadata: { 'aws:asset:path': 'child.json' },
            Properties: { Parameters: { [LIST_PARAM]: SECRET_EXPR } },
          },
        },
      },
      nestedTemplates: { Child: childPath },
      recursive: true,
      stateBackend: fakeBackend({
        Parent: st('Parent', { Child: res(NESTED, { Parameters: { [LIST_PARAM]: SECRET_EXPR } }) }),
        'Parent~Child': st('Parent~Child', {
          ChildRule: res('AWS::Events::Rule', {
            EventPattern: { detail: { listA: [SECRET_EXPR] } },
          }),
        }),
      }),
      diffCalculator: new DiffCalculator(),
      isNestedChild: false,
    });

    const child = root.children[0]!;
    expect(child.changes.get('ChildRule')!.changeType).toBe('NO_CHANGE');
    expect(secretSend).not.toHaveBeenCalled();
  });

  it('binds a List<AWS::...> child parameter as the token SPLIT BY TYPE too, now that the coercion widened (#2347)', async () => {
    const LIST_PARAM = 'referencetoParentSubnets';
    const childPath = join(dir, 'child.json');
    writeFileSync(
      childPath,
      JSON.stringify({
        Parameters: { [LIST_PARAM]: { Type: 'List<AWS::EC2::Subnet::Id>' } },
        Resources: {
          ChildRule: {
            Type: 'AWS::Events::Rule',
            Properties: { EventPattern: { detail: { listA: { Ref: LIST_PARAM } } } },
          },
        },
      })
    );

    const root = await buildDiffTree({
      stackName: 'Parent',
      displayName: 'Parent',
      region: 'us-east-1',
      template: {
        Resources: {
          Child: {
            Type: NESTED,
            Metadata: { 'aws:asset:path': 'child.json' },
            Properties: { Parameters: { [LIST_PARAM]: SECRET_EXPR } },
          },
        },
      },
      nestedTemplates: { Child: childPath },
      recursive: true,
      stateBackend: fakeBackend({
        Parent: st('Parent', { Child: res(NESTED, { Parameters: { [LIST_PARAM]: SECRET_EXPR } }) }),
        'Parent~Child': st('Parent~Child', {
          ChildRule: res('AWS::Events::Rule', {
            EventPattern: { detail: { listA: [SECRET_EXPR] } },
          }),
        }),
      }),
      diffCalculator: new DiffCalculator(),
      isNestedChild: false,
    });

    const child = root.children[0]!;
    expect(child.changes.get('ChildRule')!.changeType).toBe('NO_CHANGE');
    expect(secretSend).not.toHaveBeenCalled();
  });

  it('keeps a List<Number>-typed child parameter as the token, not an array of NaN (#2327)', async () => {
    const NUMLIST_PARAM = 'referencetoParentPorts';
    const childPath = join(dir, 'child.json');
    writeFileSync(
      childPath,
      JSON.stringify({
        Parameters: { [NUMLIST_PARAM]: { Type: 'List<Number>' } },
        Resources: {
          ChildRes: {
            Type: 'AWS::SSM::Parameter',
            Properties: { Type: 'String', Value: { Ref: NUMLIST_PARAM } },
          },
        },
      })
    );

    const root = await buildDiffTree({
      stackName: 'Parent',
      displayName: 'Parent',
      region: 'us-east-1',
      template: {
        Resources: {
          Child: {
            Type: NESTED,
            Metadata: { 'aws:asset:path': 'child.json' },
            Properties: { Parameters: { [NUMLIST_PARAM]: SECRET_EXPR } },
          },
        },
      },
      nestedTemplates: { Child: childPath },
      recursive: true,
      stateBackend: fakeBackend({
        Parent: st('Parent', {
          Child: res(NESTED, { Parameters: { [NUMLIST_PARAM]: SECRET_EXPR } }),
        }),
        'Parent~Child': st('Parent~Child', {
          ChildRes: res('AWS::SSM::Parameter', { Type: 'String', Value: SECRET_EXPR }),
        }),
      }),
      diffCalculator: new DiffCalculator(),
      isNestedChild: false,
    });

    const child = root.children[0]!;
    expect(child.changes.get('ChildRes')!.changeType).toBe('NO_CHANGE');
    expect(JSON.stringify(child)).not.toContain('null');
    expect(secretSend).not.toHaveBeenCalled();
  });

  it('still resolves a NON-secret down-passed parameter (scope control)', async () => {
    const childPath = join(dir, 'child.json');
    writeFileSync(
      childPath,
      JSON.stringify({
        Parameters: { Plain: { Type: 'String' } },
        Resources: {
          ChildRes: {
            Type: 'AWS::SSM::Parameter',
            Properties: { Type: 'String', Value: { 'Fn::Join': ['', ['prefix:', { Ref: 'Plain' }]] } },
          },
        },
      })
    );
    const root = await buildDiffTree({
      stackName: 'Parent',
      displayName: 'Parent',
      region: 'us-east-1',
      template: {
        Resources: {
          Child: {
            Type: NESTED,
            Metadata: { 'aws:asset:path': 'child.json' },
            Properties: { Parameters: { Plain: 'public-value' } },
          },
        },
      },
      nestedTemplates: { Child: childPath },
      recursive: true,
      stateBackend: fakeBackend({
        Parent: st('Parent', { Child: res(NESTED, { Parameters: { Plain: 'public-value' } }) }),
        'Parent~Child': st('Parent~Child', {
          ChildRes: res('AWS::SSM::Parameter', { Type: 'String', Value: 'prefix:public-value' }),
        }),
      }),
      diffCalculator: new DiffCalculator(),
      isNestedChild: false,
    });

    expect(root.children[0]!.changes.get('ChildRes')!.changeType).toBe('NO_CHANGE');
    expect(treeHasChanges(root)).toBe(false);
  });
});
