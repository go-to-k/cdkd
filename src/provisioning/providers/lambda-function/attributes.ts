import type { FunctionConfiguration } from '@aws-sdk/client-lambda';
import { definedAttributes } from '../../attribute-map.js';

/**
 * `attributes` REPLACES the record on update, so create, update and import() must all build it
 * here.
 */
export function functionAttributes(
  configuration: FunctionConfiguration | undefined
): Record<string, unknown> {
  const snapStart = configuration?.SnapStart;
  const snapStartResponse =
    snapStart === undefined
      ? undefined
      : definedAttributes({
          ApplyOn: snapStart.ApplyOn,
          OptimizationStatus: snapStart.OptimizationStatus,
        });
  return definedAttributes({
    Arn: configuration?.FunctionArn,
    FunctionName: configuration?.FunctionName,
    SnapStartResponse:
      snapStartResponse && Object.keys(snapStartResponse).length > 0
        ? snapStartResponse
        : undefined,
  });
}
