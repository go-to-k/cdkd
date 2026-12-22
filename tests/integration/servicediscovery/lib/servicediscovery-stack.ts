import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';

/** A Route 53 `HealthCheckConfig` is accepted only in a public DNS namespace. */
export class ServiceDiscoveryStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const phase = ['', 'removed', 'combined', 'refused'].indexOf(process.env.CDKD_TEST_REMOVAL ?? '');
    if (phase < 0) throw new Error(`unknown CDKD_TEST_REMOVAL: ${process.env.CDKD_TEST_REMOVAL}`);
    const removed = phase >= 1;
    const combined = phase >= 2;
    const refused = phase >= 3;

    cdk.Tags.of(this).add('Project', 'cdkd');
    cdk.Tags.of(this).add('Example', 'servicediscovery');

    const vpc = new ec2.CfnVPC(this, 'Vpc', {
      cidrBlock: '10.0.0.0/16',
    });

    const namespace = new servicediscovery.CfnPrivateDnsNamespace(this, 'Namespace', {
      name: 'cdkd-svcdisc.local',
      vpc: vpc.ref,
    });

    new servicediscovery.CfnHttpNamespace(this, 'DrainNamespace', { name: 'cdkd-svcdisc-drain-8667' });

    // Attribute keys must stay custom (not `AWS_`-prefixed).
    new servicediscovery.CfnService(this, 'Service', {
      name: 'cdkd-svcdisc-service',
      namespaceId: namespace.attrId,
      ...(removed ? {} : { description: 'cdkd-svcdisc-service-description' }),
      dnsConfig: { dnsRecords: [{ type: 'A', ttl: 60 }], routingPolicy: 'WEIGHTED' },
      serviceAttributes: {
        team: 'cdkd',
        tier: 'backend',
      },
    });

    new servicediscovery.CfnService(this, 'TtlService', {
      name: 'cdkd-svcdisc-ttl',
      namespaceId: namespace.attrId,
      ...(removed ? {} : { description: 'cdkd-svcdisc-ttl-description' }),
      dnsConfig: { dnsRecords: [{ type: 'A', ttl: removed ? 150 : 90 }] },
    });

    new servicediscovery.CfnService(this, 'RefusedService', {
      name: 'cdkd-svcdisc-refused',
      namespaceId: namespace.attrId,
      description: 'cdkd-svcdisc-refused',
      ...(refused ? {} : { dnsConfig: { dnsRecords: [{ type: 'A', ttl: 90 }] } }),
    });

    const publicNamespace = new servicediscovery.CfnPublicDnsNamespace(this, 'PublicNamespace', {
      name: 'cdkd-svcdisc-hc.cdkd-integ-test.com',
    });
    new servicediscovery.CfnService(this, 'HcService', {
      name: 'cdkd-svcdisc-hc',
      namespaceId: publicNamespace.attrId,
      ...(combined ? {} : { description: 'cdkd-svcdisc-hc-description' }),
      dnsConfig: { dnsRecords: [{ type: 'A', ttl: 60 }], routingPolicy: 'WEIGHTED' },
      healthCheckConfig: { type: 'HTTP', resourcePath: '/health', failureThreshold: combined ? 2 : 3 },
    });

    new servicediscovery.CfnService(this, 'HcRemovedService', {
      name: 'cdkd-svcdisc-hc-removed',
      namespaceId: publicNamespace.attrId,
      description: 'cdkd-svcdisc-hc-removed',
      dnsConfig: { dnsRecords: [{ type: 'A', ttl: 60 }], routingPolicy: 'WEIGHTED' },
      ...(removed
        ? {}
        : { healthCheckConfig: { type: 'HTTP', resourcePath: '/health', failureThreshold: 3 } }),
    });

    const descriptionSecret = new secretsmanager.CfnSecret(this, 'DescriptionSecret', {
      name: 'cdkd-svcdisc-desc-secret',
      generateSecretString: { passwordLength: 16, excludePunctuation: true },
    });
    new servicediscovery.CfnService(this, 'SecretHcRemovedService', {
      name: 'cdkd-svcdisc-secret-hc-removed',
      namespaceId: publicNamespace.attrId,
      description: cdk.Fn.join('', [
        '{{resolve:secretsmanager:',
        descriptionSecret.ref,
        ':SecretString:::}}',
      ]),
      dnsConfig: { dnsRecords: [{ type: 'A', ttl: 60 }], routingPolicy: 'WEIGHTED' },
      ...(removed
        ? {}
        : { healthCheckConfig: { type: 'HTTP', resourcePath: '/health', failureThreshold: 3 } }),
    });

    const noEchoDescription = new cdk.CfnParameter(this, 'SvcNoEchoDescription', {
      type: 'String',
      noEcho: true,
      default: 'cdkd-svcdisc-noecho-description',
    });
    new servicediscovery.CfnService(this, 'NoEchoHcRemovedService', {
      name: 'cdkd-svcdisc-noecho-hc-removed',
      namespaceId: publicNamespace.attrId,
      description: noEchoDescription.valueAsString,
      dnsConfig: { dnsRecords: [{ type: 'A', ttl: 60 }], routingPolicy: 'WEIGHTED' },
      ...(removed
        ? {}
        : { healthCheckConfig: { type: 'HTTP', resourcePath: '/health', failureThreshold: 3 } }),
    });

    new servicediscovery.CfnService(this, 'PinnedDnsService', {
      name: 'cdkd-svcdisc-pinned-dns',
      dnsConfig: {
        namespaceId: removed ? publicNamespace.attrId : namespace.attrId,
        dnsRecords: [{ type: 'A', ttl: 60 }],
        routingPolicy: removed ? 'WEIGHTED' : 'MULTIVALUE',
      },
    });

    // Deliberately no `name`: cdkd generates one.
    const namelessService = new servicediscovery.CfnService(this, 'NamelessService', {
      namespaceId: namespace.attrId,
      dnsConfig: { dnsRecords: [{ type: 'A', ttl: 60 }] },
    });
    new cdk.CfnOutput(this, 'NamelessServiceName', {
      value: namelessService.attrName,
      description: 'Generated name of the nameless Cloud Map service',
    });

    new cdk.CfnOutput(this, 'NamespaceId', {
      value: namespace.attrId,
      description: 'Cloud Map PrivateDnsNamespace Id',
    });
  }
}
