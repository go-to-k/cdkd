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
 * - `removed` again resets the shares, then `kms-encrypted-on` declares the
 *   deprecated `KMSEncrypted: true` and `KMSKey` without `EncryptionType`, over
 *   a read model holding `EncryptionType: SseS3`: SSE-KMS again, as under
 *   CloudFormation.
 *
 * The file gateway is an EC2 appliance (the public Storage Gateway AMI) with a
 * cache volume. `Activation` (a custom resource outside the VPC, for the
 * public API) invokes `KeyFetchFn` (in the VPC), which reads the activation
 * key over port 80 from the private address; it activates the gateway tagged
 * with the stack name and adds the cache and a random SMB guest password.
 * `GatewayRemoval` deletes the gateway on delete; its role can delete only a
 * gateway carrying that tag and cannot tag one. The file shares read the
 * gateway ARN from it, so they go first.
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

    // Not a custom resource: Activation invokes it and spends the key, so the
    // key never reaches a custom resource response, property or record.
    const fetcher = new lambda.Function(this, 'KeyFetchFn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      timeout: Duration.minutes(10),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      allowPublicSubnet: true,
      securityGroups: [fetcherSg],
      code: lambda.Code.fromInline(`
const http = require('http');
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
  const url = 'http://' + event.Ip + '/?gatewayType=FILE_S3&activationRegion=' + event.Region + '&no_redirect';
  let last = '';
  while (context.getRemainingTimeInMillis() > 30000) {
    try {
      const r = await get(url);
      if (r.status === 200 && /^[A-Z0-9-]{20,}$/.test(r.body.trim())) return { key: r.body.trim() };
      last = 'HTTP ' + r.status;
    } catch (e) { last = String(e && e.message); }
    await new Promise((s) => setTimeout(s, 15000));
  }
  throw new Error('no activation key from the appliance: ' + last);
};`),
    });

    const runTag = 'cdkd-integ-run';
    // SMB guest access needs a password; nobody connects, so ActivationFn
    // sets a random one.
    const activator = new lambda.Function(this, 'ActivationFn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      timeout: Duration.minutes(15),
      code: lambda.Code.fromInline(`
const https = require('https');
const crypto = require('crypto');
const sg = require('@aws-sdk/client-storage-gateway');
const lam = require('@aws-sdk/client-lambda');
${RESPOND}
const client = new sg.StorageGatewayClient({});
const sleep = (ms) => new Promise((s) => setTimeout(s, ms));
async function until(context, what, check) {
  while (context.getRemainingTimeInMillis() > 60000) {
    try { const v = await check(); if (v) return v; } catch (e) {}
    await sleep(10000);
  }
  throw new Error('timed out waiting for ' + what);
}
async function activationKey(p) {
  const out = await new lam.LambdaClient({}).send(new lam.InvokeCommand({
    FunctionName: p.FetchFn, Payload: JSON.stringify({ Ip: p.Ip, Region: p.Region }),
  }));
  const body = JSON.parse(Buffer.from(out.Payload || []).toString() || '{}');
  if (out.FunctionError || !body.key) throw new Error('key fetch failed: ' + (body.errorMessage || out.FunctionError));
  return body.key;
}
exports.handler = async (event, context) => {
  const p = event.ResourceProperties;
  try {
    if (event.RequestType === 'Delete') return respond(event, 'SUCCESS', {}, event.PhysicalResourceId);
    if (event.RequestType === 'Update') {
      return respond(event, 'SUCCESS', { GatewayARN: event.PhysicalResourceId }, event.PhysicalResourceId);
    }
    const { GatewayARN } = await client.send(new sg.ActivateGatewayCommand({
      ActivationKey: await activationKey(p), GatewayName: p.Name, GatewayTimezone: 'GMT',
      GatewayRegion: p.Region, GatewayType: 'FILE_S3', Tags: [{ Key: p.TagKey, Value: p.Name }],
    }));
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
    const Password = 'G' + crypto.randomBytes(12).toString('hex');
    await client.send(new sg.SetSMBGuestPasswordCommand({ GatewayARN, Password }));
    return respond(event, 'SUCCESS', { GatewayARN }, GatewayARN);
  } catch (e) {
    return respond(event, 'FAILED', {}, event.PhysicalResourceId || 'activation-failed', String(e && e.message));
  }
};`),
    });
    fetcher.grantInvoke(activator);
    // Activation only with this run's tag. AWS authorizes a tag at activation
    // as AddTagsToResource on `gateway/*`, so that action is allowed too, but
    // only to set this one tag to this run's value (the handler never tags a
    // gateway it did not activate).
    activator.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['storagegateway:ActivateGateway', 'storagegateway:AddTagsToResource'],
        resources: ['*'],
        conditions: {
          StringEquals: { [`aws:RequestTag/${runTag}`]: this.stackName },
          'ForAllValues:StringEquals': { 'aws:TagKeys': [runTag] },
        },
      })
    );
    // Every call on a gateway only on this run's. No DeleteGateway: the role
    // that can tag a gateway cannot delete one (GatewayRemoval's can, and
    // cannot tag). A failed activation's gateway is swept by verify.sh.
    activator.addToRolePolicy(
      new iam.PolicyStatement({
        actions: [
          'storagegateway:DescribeGatewayInformation',
          'storagegateway:ListLocalDisks',
          'storagegateway:AddCache',
          'storagegateway:DescribeCache',
          'storagegateway:SetSMBGuestPassword',
        ],
        resources: ['*'],
        conditions: { StringEquals: { [`aws:ResourceTag/${runTag}`]: this.stackName } },
      })
    );
    const activation = new CustomResource(this, 'Activation', {
      serviceToken: activator.functionArn,
      properties: {
        FetchFn: fetcher.functionName,
        Ip: appliance.instancePrivateIp,
        Name: this.stackName,
        Region: this.region,
        TagKey: runTag,
      },
    });
    // The fetcher reaches the appliance through the VPC's routes.
    activation.node.addDependency(vpc);

    // Deletes the activated gateway, after the file shares that read its ARN
    // from here. A gateway already gone is refused (no tag): accepted only
    // when the gateway listing no longer holds it.
    const remover = new lambda.Function(this, 'GatewayRemovalFn', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'index.handler',
      timeout: Duration.minutes(2),
      code: lambda.Code.fromInline(`
const https = require('https');
const sg = require('@aws-sdk/client-storage-gateway');
${RESPOND}
const client = new sg.StorageGatewayClient({});
async function listed(arn) {
  let marker;
  do {
    const out = await client.send(new sg.ListGatewaysCommand({ Marker: marker }));
    if ((out.Gateways || []).some((g) => g.GatewayARN === arn)) return true;
    marker = out.Marker;
  } while (marker);
  return false;
}
exports.handler = async (event) => {
  const arn = event.RequestType === 'Create' ? event.ResourceProperties.GatewayARN : event.PhysicalResourceId;
  try {
    if (event.RequestType === 'Delete' && arn.startsWith('arn:')) {
      await client.send(new sg.DeleteGatewayCommand({ GatewayARN: arn })).catch(async (e) => {
        if (e && e.error && e.error.errorCode === 'GatewayNotFound') return;
        if (e && e.name === 'AccessDeniedException' && !(await listed(arn))) return;
        throw e;
      });
    }
    return respond(event, 'SUCCESS', { GatewayARN: arn }, arn);
  } catch (e) {
    return respond(event, 'FAILED', {}, arn || 'removal-failed', String(e && e.message));
  }
};`),
    });
    remover.addToRolePolicy(
      new iam.PolicyStatement({ actions: ['storagegateway:ListGateways'], resources: ['*'] })
    );
    remover.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['storagegateway:DeleteGateway'],
        resources: ['*'],
        conditions: { StringEquals: { [`aws:ResourceTag/${runTag}`]: this.stackName } },
      })
    );
    const removal = new CustomResource(this, 'GatewayRemoval', {
      serviceToken: remover.functionArn,
      properties: { GatewayARN: activation.getAttString('GatewayARN') },
    });
    const gatewayArn = removal.getAttString('GatewayARN');

    const key = new kms.Key(this, 'Key', { removalPolicy: RemovalPolicy.DESTROY, pendingWindow: Duration.days(7) });
    const role = new iam.Role(this, 'ShareRole', {
      assumedBy: new iam.ServicePrincipal('storagegateway.amazonaws.com'),
    });
    key.grantEncryptDecrypt(role);

    // Each phase's encryption keys (see the phase list above).
    const encryption = (): Record<string, unknown> => {
      if (phase === 'removed') return {};
      const kept: Record<string, unknown> = { kmsKey: key.keyArn };
      if (phase === 'kms-encrypted-on') return { ...kept, kmsEncrypted: true };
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
