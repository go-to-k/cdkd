import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as servicediscovery from 'aws-cdk-lib/aws-servicediscovery';

/**
 * AWS Cloud Map (ServiceDiscovery) example stack.
 *
 * Exercises the #609 backfill of `AWS::ServiceDiscovery::Service.ServiceAttributes`:
 * a key->value map applied via the post-create `UpdateServiceAttributes`
 * control-plane call (NOT accepted by `CreateService`). Uses L1 `CfnService`
 * per the #609 fixture convention so the SDK provider path is the one under
 * test.
 *
 * A `PrivateDnsNamespace` requires a VPC, but only the VPC id — no subnets /
 * NAT / IGW are needed, so a bare `CfnVPC` keeps the fixture light and the
 * destroy clean (no ENI / NAT orphan risk).
 *
 * Removal phases, cumulative, selected by `CDKD_TEST_REMOVAL` (`removed` <
 * `combined` < `refused`). They follow CloudFormation's handler as AWS fixed
 * it on 2026-12-10 (go-to-k/cdkd#8559, re-measured live; the #1160 A/Bs
 * recorded the bug):
 * - `removed`: `Service` drops its `Description` on its own; `HcRemovedService`
 *   drops its `HealthCheckConfig` beside a declared, UNCHANGED `Description`;
 *   and `TtlService` drops its `Description` beside a DnsRecords TTL change.
 *   Each removed field is CLEARED (before #8559 cdkd kept all three) and the
 *   TTL applies. `SecretHcRemovedService` drops its `HealthCheckConfig` beside
 *   an UNCHANGED `Description` read from a secret dynamic reference, which
 *   state records as its `{{resolve:...}}` token; `NoEchoHcRemovedService` does
 *   the same beside a `Description` from a `NoEcho` parameter, recorded as
 *   `***`. The health check is cleared and the Description must stay the
 *   resolved value, never the recorded stand-in (go-to-k/cdkd#5112).
 * - `combined`: `HcService` drops its `Description` beside a
 *   `HealthCheckConfig` change (the Description is CLEARED).
 * - `refused`: `RefusedService` drops its `DnsConfig` beside an unchanged
 *   `Description`. AWS refuses a DNS service without its DNS config and
 *   CloudFormation's update fails; cdkd refuses before any call.
 *
 * `HcService` lives in a `PublicDnsNamespace`: a Route 53 `HealthCheckConfig`
 * is only accepted there.
 *
 * go-to-k/cdkd#5373 `removed`: `PinnedDnsService` moves `DnsConfig.NamespaceId` to
 * the public namespace and changes `DnsConfig.RoutingPolicy` MULTIVALUE ->
 * WEIGHTED. `UpdateService` has no member for either, and CloudFormation (CFn
 * A/B on go-to-k/cdkd#5373) completes the update without applying them, so the
 * service keeps its id, namespace and policy; cdkd does the same and warns.
 *
 * go-to-k/cdkd#5348: `NamelessService` declares no `name` (the L2's
 * `@default CloudFormation-generated name`); cdkd used to refuse its create.
 * It is identical in every phase, so each redeploy must keep its generated
 * name.
 */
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

    // Bare VPC purely to host the private DNS namespace.
    const vpc = new ec2.CfnVPC(this, 'Vpc', {
      cidrBlock: '10.0.0.0/16',
    });

    // Private DNS namespace (associates with the VPC via vpc.ref -> DAG edge).
    const namespace = new servicediscovery.CfnPrivateDnsNamespace(this, 'Namespace', {
      name: 'cdkd-svcdisc.local',
      vpc: vpc.ref,
    });

    // go-to-k/cdkd#8667 (verify.sh Phase 4b / 5): an HTTP namespace moved onto
    // Cloud Control; at destroy it still holds a service from outside the
    // stack that drains a minute later, as ECS Service Connect's do.
    new servicediscovery.CfnHttpNamespace(this, 'DrainNamespace', { name: 'cdkd-svcdisc-drain-8667' });

    // Cloud Map service with ServiceAttributes (the #609 backfill prop).
    // namespaceId references the namespace's attrId -> DAG edge so the
    // namespace is created first. serviceAttributes uses custom (non-AWS_-
    // prefixed) keys; they are applied post-create via UpdateServiceAttributes.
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

    // `removed`: Description removed beside a DnsRecords-only change.
    new servicediscovery.CfnService(this, 'TtlService', {
      name: 'cdkd-svcdisc-ttl',
      namespaceId: namespace.attrId,
      ...(removed ? {} : { description: 'cdkd-svcdisc-ttl-description' }),
      dnsConfig: { dnsRecords: [{ type: 'A', ttl: removed ? 150 : 90 }] },
    });

    // `refused`: DnsConfig removed beside an unchanged Description.
    new servicediscovery.CfnService(this, 'RefusedService', {
      name: 'cdkd-svcdisc-refused',
      namespaceId: namespace.attrId,
      description: 'cdkd-svcdisc-refused',
      ...(refused ? {} : { dnsConfig: { dnsRecords: [{ type: 'A', ttl: 90 }] } }),
    });

    // `combined`: Description removed beside a HealthCheckConfig
    // change. Not delegated anywhere: the hosted zone only has to exist.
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

    // `removed`: HealthCheckConfig removed beside an unchanged Description.
    new servicediscovery.CfnService(this, 'HcRemovedService', {
      name: 'cdkd-svcdisc-hc-removed',
      namespaceId: publicNamespace.attrId,
      description: 'cdkd-svcdisc-hc-removed',
      dnsConfig: { dnsRecords: [{ type: 'A', ttl: 60 }], routingPolicy: 'WEIGHTED' },
      ...(removed
        ? {}
        : { healthCheckConfig: { type: 'HTTP', resourcePath: '/health', failureThreshold: 3 } }),
    });

    // go-to-k/cdkd#5112 `removed`: HealthCheckConfig removed beside an
    // unchanged Description that is a secret dynamic reference. The secret's value is
    // generated by AWS, never written in the template.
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

    // go-to-k/cdkd#5112 `removed`: HealthCheckConfig removed beside an
    // unchanged Description from a NoEcho parameter (state records `***`).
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

    // go-to-k/cdkd#5373 `removed`: DnsConfig members UpdateService cannot change.
    new servicediscovery.CfnService(this, 'PinnedDnsService', {
      name: 'cdkd-svcdisc-pinned-dns',
      dnsConfig: {
        namespaceId: removed ? publicNamespace.attrId : namespace.attrId,
        dnsRecords: [{ type: 'A', ttl: 60 }],
        routingPolicy: removed ? 'WEIGHTED' : 'MULTIVALUE',
      },
    });

    // go-to-k/cdkd#5348: no `name`, so cdkd generates one.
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
