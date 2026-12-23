import { readFileSync } from 'node:fs';
import type * as cdk from 'aws-cdk-lib';

/** Fails on every queue without an explicit visibility timeout. */
export class QueueTimeoutPlugin implements cdk.IPolicyValidationPluginBeta1 {
  public readonly name = 'QueueTimeoutPlugin';

  public validate(
    context: cdk.IPolicyValidationContextBeta1
  ): cdk.PolicyValidationPluginReportBeta1 {
    const violations = context.templatePaths.flatMap((templatePath) => {
      const template = JSON.parse(readFileSync(templatePath, 'utf-8')) as {
        Resources?: Record<string, { Type: string; Properties?: Record<string, unknown> }>;
      };
      return Object.entries(template.Resources ?? {})
        .filter(
          ([, resource]) =>
            resource.Type === 'AWS::SQS::Queue' &&
            resource.Properties?.['VisibilityTimeout'] === undefined
        )
        .map(([resourceLogicalId]) => ({
          ruleName: 'queue-needs-timeout',
          description: 'CDKD_PLUGIN_MARKER the queue has no VisibilityTimeout',
          fix: 'Set visibilityTimeout',
          violatingResources: [{ resourceLogicalId, templatePath, locations: [] }],
        }));
    });
    return { success: violations.length === 0, violations };
  }
}
