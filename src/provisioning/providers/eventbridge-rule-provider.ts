import {
  EventBridgeClient,
  DescribeRuleCommand,
  ListTargetsByRuleCommand,
  ListTagsForResourceCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-eventbridge';
import { readAbsenceInRegion } from '../resource-absence.js';
import { arnInRegion, isResourceNotFound } from './orphan-absence-ids.js';
import { getLogger, type ConsoleLogger } from '../../utils/logger.js';
import { describeAwsFailure } from '../../utils/aws-failure-text.js';
import { getAwsClients } from '../../utils/aws-clients.js';
import { ProvisioningError } from '../../utils/error-handler.js';
import { type DeleteContext } from '../region-check.js';
import { generatedNameFor } from '../resource-name.js';
import { lookupEachName } from '../name-lookup.js';
import { isPlainImportValue, normalizeAwsTagsToCfn, VALUE_NOT_SHOWN } from '../import-helpers.js';
import type {
  ResourceProvider,
  ResourceCreateResult,
  ResourceUpdateResult,
  UpdateContext,
  ResourceImportInput,
  ResourceImportResult,
  CreateContext,
  ResourceNotFound,
} from '../../types/resource.js';
import { RESOURCE_NOT_FOUND } from '../../types/resource.js';
import { type MaskerFn } from '../masked-retry-logger.js';
import {
  markRedactedCause,
  relayedNameCollision,
  wrapMaskedAwsError,
} from '../../deployment/retryable-errors.js';
import { create, createPreflight } from './eventbridge-rule/create.js';
import { update } from './eventbridge-rule/update.js';
import { deleteImpl } from './eventbridge-rule/delete.js';

export interface RuleTarget {
  Id: string;
  Arn: string;
  Input?: string;
  InputPath?: string;
  InputTransformer?: {
    InputPathsMap?: Record<string, string>;
    InputTemplate: string;
  };
  RoleArn?: string;
  [key: string]: unknown;
}

const EVENTBRIDGE_RULE_READBACK_KEYS: readonly string[] = [
  'Description',
  'EventBusName',
  'EventPattern',
  'Name',
  'RoleArn',
  'ScheduleExpression',
  'State',
  'Tags',
  'Targets',
];

export class EventBridgeRuleProvider implements ResourceProvider {
  eventBridgeClient: EventBridgeClient;
  logger: ConsoleLogger = getLogger().child('EventBridgeRuleProvider');

  handledProperties = new Map<string, ReadonlySet<string>>([
    [
      'AWS::Events::Rule',
      new Set([
        'Name',
        'Description',
        'EventBusName',
        'EventPattern',
        'State',
        'ScheduleExpression',
        'RoleArn',
        'Targets',
        'Tags',
      ]),
    ],
  ]);

  constructor() {
    const awsClients = getAwsClients();
    this.eventBridgeClient = awsClients.eventBridge;
  }

  /** The SDK silently drops CFn-spelled EcsParameters keys, so convert them. */
  toSdkTargets(targets: RuleTarget[]): RuleTarget[] {
    return targets.map((target) => {
      const ecs = target['EcsParameters'] as Record<string, unknown> | undefined;
      if (!ecs) return target;
      return { ...target, EcsParameters: this.toSdkEcsParameters(ecs) };
    });
  }

  private toSdkEcsParameters(ecs: Record<string, unknown>): Record<string, unknown> {
    const result: Record<string, unknown> = { ...ecs };
    const network = result['NetworkConfiguration'] as Record<string, unknown> | undefined;
    if (network && network['AwsVpcConfiguration'] !== undefined) {
      const { AwsVpcConfiguration, ...restNetwork } = network;
      result['NetworkConfiguration'] = {
        ...restNetwork,
        awsvpcConfiguration: AwsVpcConfiguration,
      };
    }
    if (result['TagList'] !== undefined) {
      result['Tags'] = result['TagList'];
      delete result['TagList'];
    }
    if (Array.isArray(result['PlacementStrategies'])) {
      result['PlacementStrategy'] = (
        result['PlacementStrategies'] as Record<string, unknown>[]
      ).map((item) => this.lowerCaseItemKeys(item, ['Type', 'Field']));
      delete result['PlacementStrategies'];
    }
    if (Array.isArray(result['PlacementConstraints'])) {
      result['PlacementConstraints'] = (
        result['PlacementConstraints'] as Record<string, unknown>[]
      ).map((item) => this.lowerCaseItemKeys(item, ['Type', 'Expression']));
    }
    if (Array.isArray(result['CapacityProviderStrategy'])) {
      result['CapacityProviderStrategy'] = (
        result['CapacityProviderStrategy'] as Record<string, unknown>[]
      ).map((item) => this.lowerCaseItemKeys(item, ['CapacityProvider', 'Weight', 'Base']));
    }
    return result;
  }

  /** Map SDK spellings back to CFn, or drift reports phantom changes. */
  private toCfnTargets(targets: RuleTarget[]): RuleTarget[] {
    return targets.map((target) => {
      const ecs = target['EcsParameters'] as Record<string, unknown> | undefined;
      if (!ecs) return target;
      return { ...target, EcsParameters: this.toCfnEcsParameters(ecs) };
    });
  }

  private toCfnEcsParameters(ecs: Record<string, unknown>): Record<string, unknown> {
    const result: Record<string, unknown> = { ...ecs };
    const network = result['NetworkConfiguration'] as Record<string, unknown> | undefined;
    if (network && network['awsvpcConfiguration'] !== undefined) {
      const { awsvpcConfiguration, ...restNetwork } = network;
      result['NetworkConfiguration'] = {
        ...restNetwork,
        AwsVpcConfiguration: awsvpcConfiguration,
      };
    }
    if (result['Tags'] !== undefined) {
      result['TagList'] = result['Tags'];
      delete result['Tags'];
    }
    if (Array.isArray(result['PlacementStrategy'])) {
      result['PlacementStrategies'] = (
        result['PlacementStrategy'] as Record<string, unknown>[]
      ).map((item) => this.renameItemKeys(item, ['type', 'field'], 'upper'));
      delete result['PlacementStrategy'];
    }
    if (Array.isArray(result['PlacementConstraints'])) {
      result['PlacementConstraints'] = (
        result['PlacementConstraints'] as Record<string, unknown>[]
      ).map((item) => this.renameItemKeys(item, ['type', 'expression'], 'upper'));
    }
    if (Array.isArray(result['CapacityProviderStrategy'])) {
      result['CapacityProviderStrategy'] = (
        result['CapacityProviderStrategy'] as Record<string, unknown>[]
      ).map((item) => this.renameItemKeys(item, ['capacityProvider', 'weight', 'base'], 'upper'));
    }
    return result;
  }

  private lowerCaseItemKeys(
    item: Record<string, unknown>,
    keys: string[]
  ): Record<string, unknown> {
    return this.renameItemKeys(item, keys, 'lower');
  }

  private renameItemKeys(
    item: Record<string, unknown>,
    keys: string[],
    direction: 'lower' | 'upper'
  ): Record<string, unknown> {
    const result: Record<string, unknown> = { ...item };
    for (const key of keys) {
      if (result[key] !== undefined) {
        const flipped =
          direction === 'lower'
            ? key.charAt(0).toLowerCase() + key.slice(1)
            : key.charAt(0).toUpperCase() + key.slice(1);
        result[flipped] = result[key];
        delete result[key];
      }
    }
    return result;
  }

  create(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): Promise<ResourceCreateResult> {
    return create.call(this, logicalId, resourceType, properties, context);
  }

  refuseCreate(
    logicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    context?: CreateContext
  ): ReturnType<typeof createPreflight> {
    return createPreflight.call(this, logicalId, resourceType, properties, context);
  }

  update(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    properties: Record<string, unknown>,
    previousProperties: Record<string, unknown>,
    context?: UpdateContext
  ): Promise<ResourceUpdateResult> {
    return update.call(
      this,
      logicalId,
      physicalId,
      resourceType,
      properties,
      previousProperties,
      context
    );
  }

  delete(
    logicalId: string,
    physicalId: string,
    resourceType: string,
    _properties?: Record<string, unknown>,
    context?: DeleteContext
  ): Promise<void> {
    return deleteImpl.call(this, logicalId, physicalId, resourceType, _properties, context);
  }

  async getAttribute(
    physicalId: string,
    _resourceType: string,
    attributeName: string
  ): Promise<unknown> {
    const ruleName = this.extractRuleNameFromArn(physicalId);

    if (attributeName === 'Arn') {
      const response = await this.eventBridgeClient.send(
        new DescribeRuleCommand({
          Name: ruleName,
          ...this.busParamFromArn(physicalId),
        })
      );
      return response.Arn;
    }

    throw new Error(`Unsupported attribute: ${attributeName} for AWS::Events::Rule`);
  }

  getDriftReadbackKeys(_resourceType: string): readonly string[] {
    return EVENTBRIDGE_RULE_READBACK_KEYS;
  }

  async readCurrentState(
    physicalId: string,
    _logicalId: string,
    _resourceType: string
  ): Promise<Record<string, unknown> | ResourceNotFound | undefined> {
    const ruleName = this.extractRuleNameFromArn(physicalId);
    const busParam = this.busParamFromArn(physicalId);

    let resp: {
      Name?: string;
      Description?: string;
      EventBusName?: string;
      EventPattern?: string;
      ScheduleExpression?: string;
      State?: string;
      RoleArn?: string;
    };
    try {
      resp = (await this.eventBridgeClient.send(
        new DescribeRuleCommand({
          Name: ruleName,
          ...busParam,
        })
      )) as unknown as typeof resp;
    } catch (err) {
      if (err instanceof ResourceNotFoundException) return RESOURCE_NOT_FOUND;
      throw err;
    }

    const result: Record<string, unknown> = {};
    if (resp.Name !== undefined) result['Name'] = resp.Name;
    result['Description'] = resp.Description ?? '';
    if (resp.EventBusName !== undefined && resp.EventBusName !== 'default') {
      result['EventBusName'] = resp.EventBusName;
    }
    if (resp.EventPattern !== undefined) {
      try {
        result['EventPattern'] = JSON.parse(resp.EventPattern) as unknown;
      } catch {
        result['EventPattern'] = resp.EventPattern;
      }
    }
    if (resp.ScheduleExpression !== undefined) {
      result['ScheduleExpression'] = resp.ScheduleExpression;
    }
    if (resp.State !== undefined) result['State'] = resp.State;
    if (resp.RoleArn !== undefined) result['RoleArn'] = resp.RoleArn;

    try {
      const targetsResp = await this.eventBridgeClient.send(
        new ListTargetsByRuleCommand({
          Rule: ruleName,
          ...busParam,
        })
      );
      result['Targets'] = this.toCfnTargets((targetsResp.Targets ?? []) as RuleTarget[]);
    } catch (err) {
      if (!(err instanceof ResourceNotFoundException)) {
        throw err;
      }
    }

    try {
      const tagsResp = await this.eventBridgeClient.send(
        new ListTagsForResourceCommand({ ResourceARN: physicalId })
      );
      const tags = normalizeAwsTagsToCfn(tagsResp.Tags);
      result['Tags'] = tags;
    } catch (err) {
      if (!(err instanceof ResourceNotFoundException)) {
        throw err;
      }
    }

    return result;
  }

  generatedCreateName(
    _resourceType: string,
    logicalId: string,
    properties: Record<string, unknown>
  ): string | undefined {
    if (properties['Name']) return undefined;
    return generatedNameFor('AWS::Events::Rule', logicalId);
  }

  lookupNeedsResolvedProperties(
    _resourceType: string,
    properties: Record<string, unknown>
  ): boolean {
    const bus = properties['EventBusName'];
    return bus !== undefined && bus !== null && bus !== '' && typeof bus !== 'string';
  }

  /**
   * Use DescribeRule, never ListRules: the listing is eventually consistent and can omit a new
   * rule.
   */
  async lookupNames(
    _resourceType: string,
    names: readonly string[],
    context: { propertiesByName: ReadonlyMap<string, Record<string, unknown>> }
  ): Promise<Map<string, string>> {
    const busOf = (name: string): string | undefined => {
      const bus = context.propertiesByName.get(name)?.['EventBusName'];
      if (bus === undefined || bus === null || bus === '') return undefined;
      // Never fall back to the default bus for an unresolved one.
      if (typeof bus !== 'string') throw new Error(`EventBusName of rule ${name} is not resolved`);
      return bus;
    };
    const byBus = new Map<string | undefined, string[]>();
    for (const name of names) {
      const bus = busOf(name);
      byBus.set(bus, [...(byBus.get(bus) ?? []), name]);
    }
    const found = new Map<string, string>();
    await Promise.all(
      [...byBus].map(async ([bus, group]) => {
        const each = await lookupEachName(group, 'events:DescribeRule', 5, async (name) => {
          try {
            const resp = await this.eventBridgeClient.send(
              new DescribeRuleCommand({
                Name: name,
                ...(bus !== undefined && { EventBusName: bus }),
              })
            );
            return resp.Arn;
          } catch (err) {
            if (err instanceof ResourceNotFoundException) return undefined;
            throw err;
          }
        });
        for (const [name, arn] of each) found.set(name, arn);
      })
    );
    return found;
  }

  async import(input: ResourceImportInput): Promise<ResourceImportResult | null> {
    const eventBusName = input.properties['EventBusName'] as string | undefined;
    if (input.knownPhysicalId) {
      this.refuseRuleOnAnotherBus(input.knownPhysicalId, input.properties['EventBusName']);
      try {
        const ruleName = this.extractRuleNameFromArn(input.knownPhysicalId);
        // Take the bus from an ARN override: the template property may still be an unresolved
        // intrinsic.
        const arnBusParam = this.busParamFromArn(input.knownPhysicalId);
        const busParam =
          'EventBusName' in arnBusParam
            ? arnBusParam
            : typeof eventBusName === 'string' && eventBusName
              ? { EventBusName: eventBusName }
              : {};
        const resp = await this.eventBridgeClient.send(
          new DescribeRuleCommand({
            Name: ruleName,
            ...busParam,
          })
        );
        return { physicalId: resp.Arn ?? input.knownPhysicalId, attributes: {} };
      } catch (err) {
        if (err instanceof ResourceNotFoundException) return null;
        throw err;
      }
    }

    const templateName = input.properties['Name'] as string | undefined;
    if (templateName) {
      try {
        const resp = await this.eventBridgeClient.send(
          new DescribeRuleCommand({
            Name: templateName,
            ...(eventBusName && { EventBusName: eventBusName }),
          })
        );
        if (resp.Arn) return { physicalId: resp.Arn, attributes: {} };
        return null;
      } catch (err) {
        if (err instanceof ResourceNotFoundException) return null;
        throw err;
      }
    }

    // No `aws:cdk:path` tag walk: AWS rejects `aws:` tag writes.
    return null;
  }

  /**
   * Thrown messages are persisted: withhold AWS text. `build` runs twice and must pass `error` as
   * `cause`.
   */
  wrapCaughtError(
    mask: MaskerFn,
    error: unknown,
    build: (text: string) => ProvisioningError
  ): ProvisioningError {
    const failure = describeAwsFailure(error);
    if (!failure.redacted) return wrapMaskedAwsError(mask, error, build);
    this.logger.debug(mask(build(mask(failure.detail)).message));
    const wrapped = build(`${mask(failure.summary)}${relayedNameCollision(failure.detail)}`);
    return error instanceof Error ? markRedactedCause(wrapped) : wrapped;
  }

  async readResourceAbsence(
    physicalId: string,
    resourceType: string,
    context: { expectedRegion: string }
  ): Promise<boolean | undefined> {
    if (resourceType !== 'AWS::Events::Rule') return undefined;
    if (!arnInRegion(physicalId, 'events', context.expectedRegion, /^rule\/[^/]+(?:\/[^/]+)*$/)) {
      return undefined;
    }
    const client = this.eventBridgeClient;
    const probe = async (): Promise<boolean | undefined> => {
      const resp = await client.send(
        new DescribeRuleCommand({
          Name: this.extractRuleNameFromArn(physicalId),
          ...this.busParamFromArn(physicalId),
        })
      );
      return resp.Arn === physicalId ? false : undefined;
    };
    return readAbsenceInRegion(client, context.expectedRegion, probe, isResourceNotFound);
  }

  /** A later update addresses the template's bus, so it would write a second rule there. */
  private refuseRuleOnAnotherBus(physicalId: string, declared: unknown): void {
    const actual = this.extractBusNameFromArn(physicalId);
    // An unresolved intrinsic names no bus to compare with.
    if (actual === undefined || (declared !== undefined && typeof declared !== 'string')) return;
    const bus = !declared
      ? 'default'
      : declared.startsWith('arn:')
        ? declared.slice(declared.indexOf('/') + 1)
        : declared;
    if (bus === actual) return;
    const shown = (name: string): string => (isPlainImportValue(name) ? name : VALUE_NOT_SHOWN);
    throw new Error(
      `the ARN names a rule on event bus ${shown(actual)}, but the template declares this rule on ` +
        `event bus ${shown(bus)}, so a deploy would create or overwrite a rule there and leave the ` +
        `named one behind. Declare the rule's event bus in the CDK code (eventBus), or pass the ` +
        `ARN of the rule on the bus the template names.`
    );
  }

  extractRuleNameFromArn(arn: string): string {
    if (!arn.startsWith('arn:')) {
      return arn;
    }

    const parts = arn.split('/');
    return parts[parts.length - 1] ?? arn;
  }

  busParamFromArn(arn: string): { EventBusName?: string } {
    const eventBusName = this.extractBusNameFromArn(arn);
    return eventBusName && eventBusName !== 'default' ? { EventBusName: eventBusName } : {};
  }

  private extractBusNameFromArn(arn: string): string | undefined {
    if (!arn.startsWith('arn:')) return undefined;
    const parts = arn.split('/');
    // Partner-bus names contain slashes and rule names cannot: the bus is every segment between
    // the first and last.
    if (parts.length >= 3) return parts.slice(1, -1).join('/');
    return 'default';
  }
}
