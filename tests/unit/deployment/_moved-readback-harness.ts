/**
 * A real engine over the real Step Functions and Cloud Control providers, with an in-memory AWS
 * that renders a definition the way the services do.
 */
import { StateMachineDoesNotExist } from '@aws-sdk/client-sfn';
import { vi } from 'vite-plus/test';
import { DiffCalculator } from '../../../src/analyzer/diff-calculator.js';
import { DagBuilder } from '../../../src/analyzer/dag-builder.js';
import { clearRecordedSecretExpressions } from '../../../src/deployment/secret-redaction/mask-only.js';
import { DeployEngine } from '../../../src/deployment/deploy-engine.js';
import { StepFunctionsProvider } from '../../../src/provisioning/providers/stepfunctions-provider.js';
import { SSMDocumentProvider } from '../../../src/provisioning/providers/ssm-document-provider.js';
import { documentContent } from '../../../src/provisioning/providers/ssm-document/shape.js';
import type { CloudFormationTemplate } from '../../../src/types/resource.js';
import type { StackState } from '../../../src/types/state.js';
import { rollbackJournalFake } from '../_rollback-journal-fake.js';

type Bag = Record<string, any>;
export const STACK = 's';
/** What a custom resource of a test template returns with `NoEcho`. */
export const CUSTOM_SECRET = 'custom-made-7788';
const ARN = 'arn:aws:states:us-east-1:123456789012:stateMachine:sm';
const ROLE = 'arn:aws:iam::123456789012:role/r';

const filled = (body: string, map: Bag | undefined): string =>
  body.replace(/\$\{([^{}]+)\}/g, (token, name: string) =>
    map && Object.hasOwn(map, name) ? String(map[name]) : token
  );
const textOf = (value: unknown): string =>
  typeof value === 'string' ? value : JSON.stringify(value);

export interface Route {
  type: string;
  provisionedBy: 'sdk' | 'cc-api';
  /** The model the service reads back for the properties it was sent. */
  render?: (sent: Bag) => Bag;
}

/** The object a `DefinitionS3Location` names. */
export const S3_BODY = JSON.stringify({
  StartAt: 'A',
  States: { A: { Type: 'Pass', Result: { token: 'x-${T}-y', plain: 'as-is' }, End: true } },
});

export const ROUTES = {
  sfn: { type: 'AWS::StepFunctions::StateMachine', provisionedBy: 'sdk' },
  flow: {
    type: 'AWS::Bedrock::Flow',
    provisionedBy: 'cc-api',
    render: ({ DefinitionString, Definition, DefinitionSubstitutions, ...rest }) => ({
      ...rest,
      // Measured: only a text body has its placeholders filled.
      Definition:
        Definition ??
        JSON.parse(filled(textOf(DefinitionString ?? S3_BODY), DefinitionSubstitutions)),
    }),
  },
  sfnCc: {
    type: 'AWS::StepFunctions::StateMachine',
    provisionedBy: 'cc-api',
    render: ({ DefinitionString, Definition, DefinitionSubstitutions, ...rest }) => ({
      ...rest,
      DefinitionString: filled(
        textOf(DefinitionString ?? Definition ?? S3_BODY),
        DefinitionSubstitutions
      ),
    }),
  },
  /** Stores the text as sent; the provider parses what it reads. */
  document: { type: 'AWS::SSM::Document', provisionedBy: 'sdk' },
  /** A service that repeats a declared value inside another property. */
  echo: {
    type: 'AWS::Bedrock::Prompt',
    provisionedBy: 'cc-api',
    render: ({ Declared, ...rest }) => ({
      ...rest,
      Declared,
      Other: Declared,
      Within: `Bearer ${textOf(Declared)}`,
      Listed: [{ Text: `x ${textOf(Declared)}` }],
    }),
  },
} satisfies Record<string, Route>;

export interface MovedHarness {
  states: Map<string, StackState>;
  journal: unknown[];
  /** The journal an unfinished deploy left. */
  segments?: unknown[];
  /** What the service holds for `R`, as it reads it back. */
  live: { definition?: string; model?: Bag };
  sent: unknown[];
  refuse: boolean;
  provider: unknown;
  deploy(properties: Bag, options?: { capture?: boolean; other?: string; extra?: Bag }): Promise<void>;
}

export async function movedReadbackHarness(route: Route): Promise<MovedHarness> {
  const h: MovedHarness = {
    states: new Map(),
    journal: [],
    live: {},
    sent: [],
    refuse: false,
    provider: undefined,
    deploy: async () => undefined,
  };
  const refuse = (): void => {
    if (h.refuse) throw Object.assign(new Error('refused'), { name: 'ValidationException' });
  };
  if (route.type === 'AWS::SSM::Document' && route.provisionedBy === 'sdk') {
    const provider = new SSMDocumentProvider() as unknown as Bag;
    let format = 'JSON';
    Object.defineProperty(provider, 'ssmClient', {
      value: {
        config: { region: async () => 'us-east-1' },
        send: async (command: { constructor: { name: string } }) =>
          command.constructor.name === 'GetDocumentCommand'
            ? { Content: h.live.definition, DocumentFormat: format }
            : { Document: { Name: 'd', DocumentType: 'Command', DocumentFormat: format, Tags: [] } },
      },
    });
    const write = (properties: Bag): void => {
      refuse();
      h.sent.push(properties);
      format = properties['DocumentFormat'] ?? 'JSON';
      h.live.definition = documentContent(properties['Content'], format);
    };
    provider['create'] = async (_id: string, _type: string, properties: Bag) => {
      write(properties);
      return { physicalId: 'd', attributes: {} };
    };
    provider['update'] = async (_id: string, physicalId: string, _t: string, properties: Bag) => {
      write(properties);
      return { physicalId, wasReplaced: false, attributes: {} };
    };
    h.provider = provider;
  } else if (route.provisionedBy === 'sdk') {
    const provider = new StepFunctionsProvider();
    vi.spyOn(provider, 'getClient').mockReturnValue({
      config: { region: async () => 'us-east-1' },
      send: async (command: { constructor: { name: string }; input: Bag }) => {
        const { name } = command.constructor;
        if (name === 'DescribeStateMachineCommand') {
          if (h.live.definition === undefined) {
            throw new StateMachineDoesNotExist({ message: 'none', $metadata: {} });
          }
          return {
            stateMachineArn: ARN,
            name: 'sm',
            roleArn: ROLE,
            type: 'STANDARD',
            status: 'ACTIVE',
            definition: h.live.definition,
            loggingConfiguration: { level: 'OFF', includeExecutionData: false },
            tracingConfiguration: { enabled: false },
          };
        }
        if (name.startsWith('List')) return { tags: [], executions: [] };
        refuse();
        h.sent.push(command.input);
        if (command.input['definition'] !== undefined) {
          h.live.definition = command.input['definition'] as string;
        }
        return { stateMachineArn: ARN, creationDate: new Date(0), updateDate: new Date(0) };
      },
    } as never);
    vi.spyOn(provider as unknown as Bag, 'getS3Client').mockReturnValue({
      send: async () => ({ Body: { transformToString: async () => S3_BODY } }),
    });
    h.provider = provider;
  } else {
    const { CloudControlProvider } = (await vi.importActual(
      '../../../src/provisioning/cloud-control-provider.js'
    )) as { CloudControlProvider: new () => Bag };
    const provider = new CloudControlProvider();
    provider['cloudControlClient'] = {
      config: { region: async () => 'us-east-1' },
      send: async (command: { constructor: { name: string }; input: Bag }) => {
        if (command.constructor.name !== 'GetResourceCommand') throw new Error('not modelled');
        return {
          ResourceDescription: { Identifier: 'id-1', Properties: JSON.stringify(h.live.model) },
        };
      },
    };
    const write = (properties: Bag): void => {
      refuse();
      h.sent.push(properties);
      h.live.model = route.render!(structuredClone(properties));
    };
    provider['create'] = async (_id: string, _type: string, properties: Bag) => {
      write(properties);
      return { physicalId: 'id-1', attributes: {} };
    };
    provider['update'] = async (_id: string, physicalId: string, _t: string, properties: Bag) => {
      write(properties);
      return { physicalId, wasReplaced: false, attributes: {} };
    };
    h.provider = provider;
  }
  const beside = {
    create: async () => ({ physicalId: 'z-1', attributes: {} }),
    update: async (_i: string, physicalId: string) => ({ physicalId, wasReplaced: false }),
    delete: async () => undefined,
    getAttribute: async () => undefined,
  };
  const custom = {
    ...beside,
    create: async () => ({
      physicalId: 'c-1',
      attributes: { Secret: CUSTOM_SECRET },
      noEchoAttributes: true,
    }),
  };
  const pick = (type: string): unknown =>
    type === route.type ? h.provider : type.startsWith('Custom::') ? custom : beside;
  const provisionedBy = (type: string): string => (type === route.type ? route.provisionedBy : 'sdk');
  const journal = async (...args: unknown[]): Promise<void> => {
    h.journal.push(JSON.parse(JSON.stringify(args)));
  };
  const backend = {
    getState: async (name: string) => {
      const state = h.states.get(name);
      return state === undefined ? null : { state: structuredClone(state), etag: 'e' };
    },
    saveState: async (name: string, _region: string, next: StackState) => {
      h.states.set(name, JSON.parse(JSON.stringify(next)) as StackState);
      return 'etag';
    },
    ...rollbackJournalFake({
      loadRollbackJournal: async () =>
        h.segments === undefined
          ? null
          : ({ journalVersion: 1, stackName: STACK, region: 'us-east-1', segments: h.segments } as never),
      appendRollbackJournalSegment: async (...args) => journal(...args),
      popRollbackJournalSegment: vi.fn(),
      deleteRollbackJournal: async () => true,
    }),
    loadCreateTokenLedger: async () => null,
    purgeRollbackJournalVersions: async () => undefined,
    rollbackJournalReadAbsent: () => false,
    stackInstanceIdForFirstWrite: async () => '00000000-0000-4000-8000-0000000000aa',
    warmConnections: async () => undefined,
  };
  h.deploy = async (properties, { capture = true, other = 'one', extra = {} } = {}) => {
    clearRecordedSecretExpressions();
    h.sent.length = 0;
    const engine = new DeployEngine(
      backend as never,
      { acquireLockWithRetry: async () => true, releaseLock: async () => undefined } as never,
      new DagBuilder(),
      new DiffCalculator(),
      {
        getProvider: pick,
        getProviderFor: (input: { resourceType: string }) => ({
          provider: pick(input.resourceType),
          provisionedBy: provisionedBy(input.resourceType),
        }),
        getCloudControlProvider: () => h.provider,
        getRegisteredTypes: () => [],
        hasProvider: () => true,
        validateResourceTypes: vi.fn(),
        validateResourceProperties: vi.fn(),
        ccRouteUnavailableReason: () => undefined,
      } as never,
      { captureObservedState: capture, concurrency: 1 } as never,
      'us-east-1',
      {
        updateForStack: async () => undefined,
        prefetch: async () => undefined,
        lookup: async () => null,
        patchEntry: async () => undefined,
      } as never
    );
    const own =
      route.type === 'AWS::StepFunctions::StateMachine'
        ? { StateMachineName: 'sm', RoleArn: ROLE }
        : route.type === 'AWS::SSM::Document'
          ? { Name: 'd', DocumentType: 'Command' }
          : { Name: 'n' };
    const template = {
      ...extra,
      Resources: {
        ...extra['Resources'],
        R: { Type: route.type, Properties: { ...own, ...properties } },
        Z: { Type: 'AWS::SSM::Parameter', DependsOn: 'R', Properties: { Name: '/z', Type: 'String', Value: other } },
      },
    } as unknown as CloudFormationTemplate;
    await engine.deploy(STACK, structuredClone(template));
  };
  return h;
}
