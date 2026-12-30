import {
  CloudControlClient,
  GetResourceCommand,
  ListResourcesCommand,
  type ResourceDescription,
} from '@aws-sdk/client-cloudcontrol';
import type { ContextProvider, ContextProviderAwsConfig } from './index.js';
import { getLogger } from '../../utils/logger.js';
import { displayIdent, safeMsg } from '../../utils/display-safe.js';
import {
  describeJsonParseFailure,
  parseFailureDebugDetail,
  utf8ByteLength,
} from '../../utils/json-parse-failure.js';
import { lookupClientConfig, type LookupCredentials } from './lookup-client.js';

/**
 * V8's SyntaxError quotes the model, which can hold plaintext values: never echo it or attach it
 * as a cause.
 */
function parseResourceModel(body: string, typeName: string): ResourceModel {
  try {
    return JSON.parse(body) as ResourceModel;
  } catch (err) {
    getLogger().debug(
      safeMsg`Cloud Control resource model for ${displayIdent(typeName)} failed to parse: ${parseFailureDebugDetail(err)}`
    );
    throw new Error(
      `Cloud Control returned a resource model for ${displayIdent(typeName)} that is not ` +
        `valid JSON: ${describeJsonParseFailure(err, utf8ByteLength(body))}`
    );
  }
}

const CC_API_CONTEXT_KEY_PREFIX = 'cc-api-provider:';

/**
 * The CDK CLI stores only arrays for `cc-api-provider` keys; drop non-arrays so they are looked up
 * again. Must not mutate `context`.
 */
export function withoutStaleCcApiContext(
  context: Record<string, unknown>
): Record<string, unknown> {
  const stale = Object.keys(context).filter(
    (key) => key.startsWith(CC_API_CONTEXT_KEY_PREFIX) && !Array.isArray(context[key])
  );
  if (stale.length === 0) return context;
  getLogger()
    .child('CcApiContextProvider')
    .debug(`Re-resolving ${stale.length} cc-api-provider context value(s) stored as an object`);
  const kept: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of Object.entries(context)) {
    if (!stale.includes(key)) kept[key] = value;
  }
  return kept;
}

/** Only this miss may return `dummyValue` under `ignoreErrorOnMissingContext`. */
class NoResultsFoundError extends Error {}

/**
 * The value is always an array, even for one match: aws-cdk-lib `fromLookup` reads `response[0]` /
 * `response.length`.
 */
export class CcApiContextProvider implements ContextProvider {
  private logger = getLogger().child('CcApiContextProvider');
  private awsConfig: ContextProviderAwsConfig | undefined;

  constructor(awsConfig?: ContextProviderAwsConfig) {
    this.awsConfig = awsConfig;
  }

  async resolve(props: Record<string, unknown>, credentials?: LookupCredentials): Promise<unknown> {
    const region = (props['region'] as string) || this.awsConfig?.region;
    const typeName = props['typeName'] as string;
    const exactIdentifier = props['exactIdentifier'] as string | undefined;
    const propertiesToReturn = (props['propertiesToReturn'] as string[]) || [];
    const propertyMatch = props['propertyMatch'] as Record<string, unknown> | undefined;
    const expectedMatchCount = props['expectedMatchCount'] as string | undefined;
    const resourceModel = props['resourceModel'] as Record<string, unknown> | undefined;
    const dummyValue = props['dummyValue'];
    const ignoreErrorOnMissingContext = props['ignoreErrorOnMissingContext'] as boolean | undefined;

    if (!typeName) {
      throw new Error('CC API context provider requires typeName property');
    }
    if (exactIdentifier && propertyMatch) {
      throw new Error(
        'CC API context provider: specify either exactIdentifier or propertyMatch, but not both'
      );
    }
    if (!exactIdentifier && !propertyMatch) {
      throw new Error(
        'CC API context provider: neither exactIdentifier nor propertyMatch is specified'
      );
    }
    if (ignoreErrorOnMissingContext && dummyValue === undefined) {
      throw new Error(
        'CC API context provider: if ignoreErrorOnMissingContext is set, a dummyValue must be supplied'
      );
    }
    if (
      dummyValue !== undefined &&
      (!Array.isArray(dummyValue) || !dummyValue.every((v) => isPlainObject(v)))
    ) {
      throw new Error('CC API context provider: dummyValue must be an array of objects');
    }

    this.logger.debug(
      `CC API lookup: ${typeName}${exactIdentifier ? ` (id: ${exactIdentifier})` : ''} (region: ${region})`
    );

    const client = new CloudControlClient({
      ...lookupClientConfig(props, this.awsConfig, credentials),
    });

    try {
      const resources = exactIdentifier
        ? await this.getResource(client, typeName, exactIdentifier)
        : await this.listResources(
            client,
            typeName,
            propertyMatch!,
            expectedMatchCount,
            resourceModel
          );

      return resources.map((r) =>
        this.extractProperties(r.properties, r.identifier, propertiesToReturn)
      );
    } catch (error) {
      if (error instanceof NoResultsFoundError && ignoreErrorOnMissingContext) {
        this.logger.debug(`No resources found, returning dummy value`);
        return dummyValue;
      }
      throw error;
    } finally {
      client.destroy();
    }
  }

  private async getResource(
    client: CloudControlClient,
    typeName: string,
    identifier: string
  ): Promise<FoundResource[]> {
    let response;
    try {
      response = await client.send(
        new GetResourceCommand({
          TypeName: typeName,
          Identifier: identifier,
        })
      );
    } catch (error) {
      const err = error as { name?: string };
      if (err.name === 'ResourceNotFoundException') {
        throw new NoResultsFoundError(
          `No ${typeName} resource found with identifier ${identifier}`
        );
      }
      throw error;
    }

    if (!response.ResourceDescription) {
      throw new Error(
        `Cloud Control returned an empty response for ${typeName} resource ${identifier}`
      );
    }

    return [this.foundResource(response.ResourceDescription, identifier, typeName)];
  }

  private async listResources(
    client: CloudControlClient,
    typeName: string,
    propertyMatch: Record<string, unknown>,
    expectedMatchCount: string | undefined,
    resourceModel: Record<string, unknown> | undefined
  ): Promise<FoundResource[]> {
    const found: FoundResource[] = [];
    let nextToken: string | undefined;

    do {
      const response = await client.send(
        new ListResourcesCommand({
          TypeName: typeName,
          ...(resourceModel && { ResourceModel: JSON.stringify(resourceModel) }),
          MaxResults: 100,
          ...(nextToken && { NextToken: nextToken }),
        })
      );

      for (const desc of response.ResourceDescriptions ?? []) {
        const resource = this.foundResource(desc, '*MISSING*', typeName);
        if (this.matchesProperties(resource.properties, propertyMatch)) {
          found.push(resource);
        }
      }

      nextToken = response.NextToken;

      if (
        (expectedMatchCount === 'at-most-one' || expectedMatchCount === 'exactly-one') &&
        found.length > 1
      ) {
        throw new Error(
          `Expected ${expectedMatchCountText(expectedMatchCount)} ${typeName}, found ` +
            `${nextToken ? 'at least ' : ''}${found.length}`
        );
      }
    } while (nextToken);

    if (
      (expectedMatchCount === 'at-least-one' || expectedMatchCount === 'exactly-one') &&
      found.length === 0
    ) {
      throw new NoResultsFoundError(
        `Expected ${expectedMatchCountText(expectedMatchCount)} ${typeName}, found none`
      );
    }

    return found;
  }

  private foundResource(
    desc: ResourceDescription,
    fallbackIdentifier: string,
    typeName: string
  ): FoundResource {
    return {
      identifier: desc.Identifier ?? fallbackIdentifier,
      properties: parseResourceModel(desc.Properties ?? '{}', typeName),
    };
  }

  /** Strict equality, as in the CDK CLI: object or array filter values never match. */
  private matchesProperties(
    resource: ResourceModel,
    propertyMatch: Record<string, unknown>
  ): boolean {
    for (const [key, expectedValue] of Object.entries(propertyMatch)) {
      if (this.getNestedProperty(resource, key) !== expectedValue) {
        return false;
      }
    }
    return true;
  }

  private getNestedProperty(obj: Record<string, unknown>, path: string): unknown {
    const parts = path.split('.');
    let current: unknown = obj;
    for (const part of parts) {
      if (current === null || current === undefined) {
        return undefined;
      }
      current = (current as Record<string, unknown>)[part];
    }
    return current;
  }

  private extractProperties(
    resource: ResourceModel,
    identifier: string,
    propertiesToReturn: string[]
  ): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const prop of propertiesToReturn) {
      const value = this.getNestedProperty(resource, prop);
      if (value === undefined) {
        throw new Error(
          `Resource '${identifier}' has no property '${prop}', which the lookup asks for`
        );
      }
      result[prop] = value;
    }
    result['Identifier'] = identifier;
    return result;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function expectedMatchCountText(expectedMatchCount: string): string {
  switch (expectedMatchCount) {
    case 'at-least-one':
      return 'at least one';
    case 'at-most-one':
      return 'at most one';
    case 'exactly-one':
      return 'exactly one';
    default:
      return expectedMatchCount;
  }
}

type ResourceModel = Record<string, unknown>;

interface FoundResource {
  readonly identifier: string;
  readonly properties: ResourceModel;
}
