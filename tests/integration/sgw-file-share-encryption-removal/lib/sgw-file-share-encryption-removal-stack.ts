import {
  CustomResource,
  Duration,
  RemovalPolicy,
  Stack,
  type StackProps,
  aws_ec2 as ec2,
  aws_iam as iam,
  aws_kms as kms,
  aws_lambda as lambda,
  aws_s3 as s3,
  aws_storagegateway as sgw,
} from 'aws-cdk-lib';
import type { Construct } from 'constructs';

/**
 * go-to-k/cdkd#8801: a Storage Gateway file share holds its encryption
 * setting under `EncryptionType`, the deprecated `KMSEncrypted` and `KMSKey`.
 * Both shares (NFS and SMB) start SSE-KMS with all three declared, then
 * `CDKD_TEST_PHASE`:
 *
 * - `encryption-type`: drops `EncryptionType` and `KMSEncrypted` while
 *   `KMSKey` stays (refused: CloudFormation fails it, AWS keeps SSE-KMS)
 * - `kms-encrypted`: drops only `KMSEncrypted` (both engines keep `true`)
 * - `removed`: also drops `EncryptionType` and `KMSKey`, with `KMSEncrypted`
 *   gone since the previous phase. CloudFormation resets the share to SSE-S3;
 *   Cloud Control's read model still holds `KMSEncrypted`, which cdkd must
 *   remove with them.
 * - `reenabled`: declares `EncryptionType: SseKms` and `KMSKey` again, without
 *   `KMSEncrypted`, over the reset read model (which now holds
 *   `KMSEncrypted: false`): the shares must return to SSE-KMS.
 *
 * The file gateway is an EC2 appliance (the public Storage Gateway AMI) with a
 * cache volume. `KeyFetch` (in the VPC) reads its activation key over port 80
 * from the private address; `Activation` (outside it, for the public API)
 * activates it, adds the cache and a guest password for SMB, and deletes the
 * gateway on delete. The file shares read the gateway ARN from it.
 * covers: AWS::StorageGateway::NFSFileShare, AWS::StorageGateway::SMBFileShare
 */
export class SgwFileShareEncryptionRemovalStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props);
    const phase = process.env.CDKD_TEST_PHASE ?? 'base';

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 0,
      subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC }],
      // KeyFetch answers through the presigned S3 response URL, with no NAT.
      gatewayEndpoints: { S3: { service: ec2.GatewayVpcEndpointAwsService.S3 } },
    });
    const fetcherSg = new ec2.SecurityGroup(this, 'FetcherSg', { vpc, allowAllOutbound: true });
    const gatewaySg = new ec2.SecurityGroup(this, 'GatewaySg', { vpc, allowAllOutbound: true });
    gatewaySg.addIngressRule(fetcherSg, ec2.Port.tcp(80), 'activation key read');

    const appliance = new ec2.Instance(this, 'Appliance', {
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      associatePublicIpAddress: true,
      securityGroup: gatewaySg,
      instanceType: new ec2.InstanceType('m5.xlarge'),
      machineImage: ec2.MachineImage.fromSsmParameter('/aws/service/storagegateway/ami/FILE_S3/latest'),
      blockDevices: [
        { deviceName: '/dev/xvda', volume: ec2.BlockDeviceVolume.ebs(80, { volumeType: ec2.EbsDeviceVolumeType.GP3, deleteOnTermination: true }) },
        { deviceName: '/dev/sdf', volume: ec2.BlockDeviceVolume.ebs(150, { volumeType: ec2.EbsDeviceVolumeType.GP3, deleteOnTermination: true }) },
      ],
    });

    const fetcher = new lambda.Function(this, 'KeyFetchFn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      timeout: Duration.minutes(15),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      allowPublicSubnet: true,
      securityGroups: [fetcherSg],
      code: lambda.Code.fromInline(`
const http = require('http');
const https = require('https');
${RESPOND}
const get = (url) => new Promise((resolve, reject) => {
  const req = http.get(url, { timeout: 10000 }, (res) => {
    let body = '';
    res.on('data', (c) => (body += c));
    res.on('end', () => resolve({ status: res.statusCode, body }));
  });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', reject);
});
exports.handler = async (event, context) => {
  if (event.RequestType === 'Delete') return respond(event, 'SUCCESS', {}, event.PhysicalResourceId);
  const p = event.ResourceProperties;
  const url = 'http://' + p.Ip + '/?gatewayType=FILE_S3&activationRegion=' + p.Region + '&no_redirect';
  let last = '';
  while (context.getRemainingTimeInMillis() > 60000) {
    try {
      const r = await get(url);
      if (r.status === 200 && /^[A-Z0-9-]{20,}$/.test(r.body.trim())) {
        return respond(event, 'SUCCESS', { ActivationKey: r.body.trim() }, 'key-' + p.Ip);
      }
      last = 'HTTP ' + r.status;
    } catch (e) { last = String(e && e.message); }
    await new Promise((s) => setTimeout(s, 15000));
  }
  return respond(event, 'FAILED', {}, 'key-' + p.Ip, 'no activation key from the appliance: ' + last);
};`),
    });
    // Not NoEcho: cdkd skips the Delete of a custom resource whose recorded
    // properties hold a NoEcho mask, which would leave the gateway. The key
    // is single-use (spent by Activation) and expires within 30 minutes.
    const keyFetch = new CustomResource(this, 'KeyFetch', {
      serviceToken: fetcher.functionArn,
      properties: { Ip: appliance.instancePrivateIp, Region: this.region },
    });
    // Its Delete answers through the S3 endpoint too: keep the VPC (endpoint,
    // routes) until KeyFetch is gone. CloudFormation deleted the endpoint
    // first and never heard back.
    keyFetch.node.addDependency(vpc);

    const activator = new lambda.Function(this, 'ActivationFn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      timeout: Duration.minutes(15),
      code: lambda.Code.fromInline(`
const https = require('https');
const sg = require('@aws-sdk/client-storage-gateway');
${RESPOND}
const client = new sg.StorageGatewayClient({});
const sleep = (ms) => new Promise((s) => setTimeout(s, ms));
async function until(context, what, check) {
  while (context.getRemainingTimeInMillis() > 60000) {
    try { const v = await check(); if (v) return v; } catch (e) { /* not ready yet */ }
    await sleep(10000);
  }
  throw new Error('timed out waiting for ' + what);
}
exports.handler = async (event, context) => {
  const p = event.ResourceProperties;
  try {
    if (event.RequestType === 'Delete') {
      if (event.PhysicalResourceId.startsWith('arn:')) {
        await client.send(new sg.DeleteGatewayCommand({ GatewayARN: event.PhysicalResourceId })).catch((e) => {
          if (!(e && e.error && e.error.errorCode === 'GatewayNotFound')) throw e;
        });
      }
      return respond(event, 'SUCCESS', {}, event.PhysicalResourceId);
    }
    if (event.RequestType === 'Update') {
      return respond(event, 'SUCCESS', { GatewayARN: event.PhysicalResourceId }, event.PhysicalResourceId);
    }
    const { GatewayARN } = await client.send(new sg.ActivateGatewayCommand({
      ActivationKey: p.ActivationKey, GatewayName: p.Name, GatewayTimezone: 'GMT',
      GatewayRegion: p.Region, GatewayType: 'FILE_S3',
    }));
    try {
      await until(context, 'the gateway to run', async () =>
        (await client.send(new sg.DescribeGatewayInformationCommand({ GatewayARN }))).GatewayState === 'RUNNING');
      const disks = await until(context, 'a local disk', async () => {
        const all = (await client.send(new sg.ListLocalDisksCommand({ GatewayARN }))).Disks || [];
        const free = all.filter((d) => d.DiskAllocationType === 'AVAILABLE');
        return free.length > 0 ? free : undefined;
      });
      await client.send(new sg.AddCacheCommand({ GatewayARN, DiskIds: disks.map((d) => d.DiskId) }));
      await until(context, 'the cache', async () =>
        ((await client.send(new sg.DescribeCacheCommand({ GatewayARN }))).DiskIds || []).length > 0);
      await client.send(new sg.SetSMBGuestPasswordCommand({ GatewayARN, Password: p.GuestPassword }));
    } catch (e) {
      await client.send(new sg.DeleteGatewayCommand({ GatewayARN })).catch(() => undefined);
      throw e;
    }
    return respond(event, 'SUCCESS', { GatewayARN }, GatewayARN);
  } catch (e) {
    return respond(event, 'FAILED', {}, event.PhysicalResourceId || 'activation-failed', String(e && e.message));
  }
};`),
    });
    activator.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          'storagegateway:ActivateGateway',
          'storagegateway:DescribeGatewayInformation',
          'storagegateway:ListLocalDisks',
          'storagegateway:AddCache',
          'storagegateway:DescribeCache',
          'storagegateway:SetSMBGuestPassword',
          'storagegateway:DeleteGateway',
        ],
        resources: ['*'],
      })
    );
    const activation = new CustomResource(this, 'Activation', {
      serviceToken: activator.functionArn,
      properties: {
        ActivationKey: keyFetch.getAttString('ActivationKey'),
        Name: this.stackName,
        Region: this.region,
        GuestPassword: 'cdkd-integ-guest',
      },
    });
    const gatewayArn = activation.getAttString('GatewayARN');

    const key = new kms.Key(this, 'Key', { removalPolicy: RemovalPolicy.DESTROY, pendingWindow: Duration.days(7) });
    const role = new iam.Role(this, 'ShareRole', {
      assumedBy: new iam.ServicePrincipal('storagegateway.amazonaws.com'),
    });
    key.grantEncryptDecrypt(role);

    // Each phase's encryption keys: a later phase drops more, `reenabled` adds two back.
    const encryption = (): Record<string, unknown> => {
      if (phase === 'removed') return {};
      const kept: Record<string, unknown> = { kmsKey: key.keyArn };
      if (phase !== 'encryption-type') kept['encryptionType'] = 'SseKms';
      if (phase === 'reenabled') return kept;
      if (phase === 'base') kept['kmsEncrypted'] = true;
      return kept;
    };
    for (const [id, share] of [['Nfs', 'nfs'], ['Smb', 'smb']] as const) {
      const bucket = new s3.Bucket(this, `${id}Bucket`, {
        removalPolicy: RemovalPolicy.DESTROY,
        autoDeleteObjects: true,
      });
      bucket.grantReadWrite(role);
      const common = { gatewayArn, locationArn: bucket.bucketArn, role: role.roleArn, ...encryption() };
      const resource =
        share === 'nfs'
          ? new sgw.CfnNFSFileShare(this, id, { ...common, clientList: ['10.0.0.0/8'] })
          : new sgw.CfnSMBFileShare(this, id, { ...common, authentication: 'GuestAccess' });
      resource.node.addDependency(role);
    }
  }
}

/** A custom resource response, sent to the presigned URL the request names. */
const RESPOND = `
function respond(event, status, data, physicalId, reason) {
  const body = JSON.stringify({
    Status: status, Reason: reason || status, PhysicalResourceId: physicalId,
    StackId: event.StackId, RequestId: event.RequestId, LogicalResourceId: event.LogicalResourceId, Data: data,
  });
  const u = new URL(event.ResponseURL);
  return new Promise((resolve, reject) => {
    const req = https.request({ hostname: u.hostname, path: u.pathname + u.search, method: 'PUT',
      headers: { 'content-type': '', 'content-length': Buffer.byteLength(body) }, timeout: 30000 }, (res) => {
      res.resume();
      res.on('end', () => (res.statusCode >= 200 && res.statusCode < 300 ? resolve() : reject(new Error('response PUT ' + res.statusCode))));
    });
    req.on('timeout', () => req.destroy(new Error('response PUT timed out')));
    req.on('error', reject);
    req.end(body);
  });
}`;
