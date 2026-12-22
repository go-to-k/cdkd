import {
  createMaskedLogSinks,
  withDerivedNameMasks,
  type MaskedLogSinks,
} from '../../masked-retry-logger.js';
import type { CreateContext, UpdateContext } from '../../../types/resource.js';
import { AmbiguousCreateLatch, RecentIdSet } from '../ambiguous-create.js';

/** Module-scoped: a provider instance is per registry, and one process can build several. */
export const createApiLatch = new AmbiguousCreateLatch('apigatewayv2:CreateApi');

export const createIntegrationLatch = new AmbiguousCreateLatch('apigatewayv2:CreateIntegration');

export const createAuthorizerLatch = new AmbiguousCreateLatch('apigatewayv2:CreateAuthorizer');

export const apisCreatedByThisProcess = new RecentIdSet();

export const integrationsCreatedByThisProcess = new RecentIdSet();

export const authorizersCreatedByThisProcess = new RecentIdSet();

export const ORPHAN_LIST_PAGE_SIZE = '100';

export function resetApiGatewayV2CreateRetryStateForTests(): void {
  createApiLatch.resetForTests();
  createIntegrationLatch.resetForTests();
  createAuthorizerLatch.resetForTests();
  apisCreatedByThisProcess.resetForTests();
  integrationsCreatedByThisProcess.resetForTests();
  authorizersCreatedByThisProcess.resetForTests();
}

export const API_ID_ADDRESSED_TYPES: ReadonlySet<string> = new Set([
  'AWS::ApiGatewayV2::Stage',
  'AWS::ApiGatewayV2::Integration',
  'AWS::ApiGatewayV2::Route',
  'AWS::ApiGatewayV2::Authorizer',
]);

/**
 * Mask a secret-derived StageName: state may hold only `{{resolve:` or `***` while the old
 * plaintext stays the physical id.
 */
export function stageSinks(
  logger: { debug(message: string): void; warn(message: string): void },
  context: CreateContext | UpdateContext | undefined,
  pairs: ReadonlyArray<readonly [raw: unknown, name: string | undefined]>
): MaskedLogSinks {
  return withDerivedNameMasks(logger, createMaskedLogSinks(logger, context?.maskSecrets), pairs);
}

export interface TagChange {
  set: Record<string, string>;
  remove: string[];
  changed: boolean;
}

export function stageTagPath(apiId: string, stageName: string): string {
  return `/apis/${apiId}/stages/${stageName}`;
}
