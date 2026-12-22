import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';

/**
 * `example.test` is not a real DNS zone, so the cert never reaches ISSUED; deploy with
 * `CDKD_NO_WAIT=true`.
 */
export class AcmCertificateStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const domain = `cdkd-integ-${this.stackName.toLowerCase()}.example.test`;

    // Escape hatch, not `CertificateValidation.fromEmail()`: that also emits
    // DomainValidationOptions, so ValidationMethod would not be the only change tested.
    const updateMode = process.env['CDKD_TEST_UPDATE'] ?? '';
    const cert = new acm.Certificate(this, 'TestCertificate', {
      domainName: domain,
      validation: acm.CertificateValidation.fromDns(),
    });
    if (updateMode.includes('validation')) {
      const cfnCert = cert.node.defaultChild as acm.CfnCertificate;
      cfnCert.validationMethod = 'EMAIL';
      cfnCert.domainValidationOptions = undefined;
    }

    // L1, so the template carries only DomainName, ValidationMethod and Tags.
    const secretName = process.env['CDKD_TEST_SECRET_NAME'];
    if (secretName !== undefined && secretName !== '') {
      new acm.CfnCertificate(this, 'SecretCertificate', {
        domainName: cdk.SecretValue.secretsManager(secretName, {
          jsonField: 'domain',
        }).unsafeUnwrap(),
        validationMethod: 'DNS',
        tags: [{ key: 'phase', value: process.env['CDKD_TEST_SECRET_CERT_TAG'] ?? 'v1' }],
      });
    }

    // `CfnResource`: `CfnCertificate` models neither N2 property. N2 requires DNS validation. The
    // domain must match the trap's `cdkd-integ-<stack>` sweep.
    if (process.env['CDKD_TEST_N2'] === '1') {
      new cdk.CfnResource(this, 'N2Certificate', {
        type: 'AWS::CertificateManager::Certificate',
        properties: {
          DomainName: `n2.${domain}`,
          ValidationMethod: 'DNS',
          RootHierarchyType: 'N2_AMAZON_MANAGED',
          CertificateUsage: 'CLIENT_AUTH_ONLY',
        },
      });
    }

    // Omit HostedZoneId and ValidationDomain: the entry is then not sent to ACM, yet drift
    // compares it. The leak sweep needs `cdkd-integ-<stack>` in the domain.
    if (process.env['CDKD_TEST_DVO'] === '1') {
      new acm.CfnCertificate(this, 'DvoCertificate', {
        domainName: `dvo.${domain}`,
        validationMethod: 'DNS',
        domainValidationOptions: [{ domainName: `dvo.${domain}` }],
      });
    }

    new cdk.CfnOutput(this, 'CertificateArn', {
      value: cert.certificateArn,
      description: 'ARN of the test ACM certificate (PENDING_VALIDATION — synthetic domain)',
    });
  }
}
