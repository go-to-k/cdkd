# EC2 Instance Example

Minimal EC2 Instance deployment example for cdkd.

## Resources Created

- **VPC** - Single AZ, no NAT gateways (cost saving)
- **Public Subnet** - One public subnet with /24 CIDR
- **Internet Gateway** - For public subnet internet access
- **Route Table** - Public route table with internet gateway route
- **Security Group** - Allows inbound SSH (port 22) from anywhere
- **EC2 Instance** - t3.micro with Amazon Linux 2023
- **KMS Key** - customer managed key for an EBS data volume (issue #5445)
- **IPv6 subnet** - an Amazon-provided IPv6 /56 on the VPC (`AWS::EC2::VPCCidrBlock`) and a subnet
  holding its first /64, with two t3.nano instances (issue #5630)
- **Launch template** - a t3.nano instance launched from an `AWS::EC2::LaunchTemplate`, with two
  1 GiB gp3 `AWS::EC2::Volume`s for its `Volumes` property (issue #5630)
- **Enclave instance** - a c6a.xlarge with Nitro Enclaves enabled (issue #5630); EC2 refuses
  `EnclaveOptions` on t3 types, and c6a.xlarge is the cheapest x86 type with 4 vCPUs that takes it

## Demonstrates

- EC2 Instance creation with VPC networking
- Security Group association
- Amazon Linux 2023 AMI (resolved by CDK)
- Resource dependencies (Instance depends on VPC, Subnet, SecurityGroup)
- `Fn::GetAtt` for outputs (Instance ID, Public IP, Private IP)
- `EC2Provider.isSameResource` for instances (issue #4606): `verify.sh` Phase 1b runs
  `same-resource-probe.mjs` against the live instances, a terminated throwaway and
  an id that never existed
- The same read for VPC / Subnet / SecurityGroup (issue #4606): `verify.sh` Phase 1c runs
  `network-same-resource-probe.mjs` against the stack's resources, a throwaway VPC / subnet /
  security group it creates, the default VPC and never-existed ids, then the settle's delete
  of the throwaways and the reads once they are gone
- `BlockDeviceMappings` Ebs members (issue #5445): the NetworkInterfaces-shaped instance declares a
  gp3 data volume encrypted with a fixture-owned KMS key and 3500 IOPS; `verify.sh` reads the volume
  back with `DescribeVolumes` and asserts the key and the IOPS, then that destroy leaves the key
  pending deletion
- `NetworkInterfaces` drift (issue #8510): `PublicInstance`'s interface declares a description;
  `verify.sh` changes it out of band and expects `cdkd drift` to report `NetworkInterfaces`, the
  `drift --revert` to refuse it (create-only) without a write, and drift to compare clean once the
  description is restored; the IPv6 instances compare clean as launched, and an address assigned out
  of band on the count instance is `Ipv6AddressCount` drift until it is unassigned
- Updating an instance in place (issue #5446): `verify.sh` Phase 1h redeploys with
  `CDKD_TEST_UPDATE_5446=true`, which changes `InstanceType` (t3.micro to t3.small), moves the
  instance to a second security group and adds `UserData`. As in CloudFormation, the same instance
  is stopped, modified and started again. An SSM parameter reading `Fn::GetAtt Instance.PublicIp`
  (added in Phase 1g, `CDKD_TEST_IP_READER=true`) must follow the new public address.
- `AWS::EC2::Instance` launch options (issue #5630): `PrivateDnsNameOptions` on the main instance,
  which Phase 1h changes from `resource-name` hostnames with an A record to `ip-name` without one
  (as in CloudFormation, the same instance, with the stop the `InstanceType` change takes; an SSM
  parameter reading `Fn::GetAtt Instance.PrivateDnsName` must follow the new name). Phase 1i
  (`CDKD_TEST_DNS_5630=flag`) turns the A record on alone, in place with no stop, and Phase 1j
  (`=hostname`) changes only `HostnameType`, which stops and starts the instance on its own. And
  `Ipv6AddressCount` / `Ipv6Addresses` on the two instances in the IPv6 subnet.
- `AvailabilityZoneId` (issue #7768): the `Ipv6AddressCount` instance names its zone by the
  subnet's zone ID (and no zone name, which EC2 refuses beside it); it must stay on the SDK route
  and read back that ID in `Placement.AvailabilityZoneId`.
- `LaunchTemplate` and `Volumes` (issue #5630): the launch-template instance declares no image or
  type of its own and must carry the template's instance tag. The `--no-wait` Phase 0 create attaches
  its volume at `/dev/sdf` (it waits for `running`, which attaching needs), and Phase 1h swaps the
  entry for the second volume at `/dev/sdg`, which, as in CloudFormation, detaches and attaches on
  the same instance. Phase 1i then moves that volume to `/dev/sdh` (a `Device` change: the same
  volume detached and re-attached). Phase 1k removes the `Volumes` property and the second volume in
  one deploy: that volume is detached from the same instance before it is deleted, and neither volume
  remains attached.
- `LicenseSpecifications` and `SsmAssociations` (issue #5630): a sixth instance launches with a
  license configuration and an association of the Amazon-owned `AWS-RunShellScript` document (a
  schema 1.2 document, which the instance-id `CreateAssociation` accepts; it needs the instance
  profile the stack declares). The license configuration is PERMANENT and account-level:
  `verify.sh` looks it up by the name `cdkd-integ-ec2-instance-5630`, creates it only when absent,
  and never deletes it (License Manager keeps counting a terminated instance for an hour or more, so
  a delete right after a run fails). Phase 1l (`CDKD_TEST_SSM_5630=params`) changes the parameter
  (a new association on the same instance), 1m (`=removed`) removes the association, 1n
  (`=readded`) adds one back, and 1o (`=unlicensed`) drops the license, which replaces the instance;
  the replaced instance's association is deleted, and so is the last one on destroy.
- `EnclaveOptions` (issue #5630): the enclave instance must stay on the SDK route and read back
  `EnclaveOptions.Enabled: true`, and no later phase may replace it (the member is create-only).
  The Dedicated Host members (`Affinity`, `HostId`, `HostResourceGroupArn`) and the paravirtual
  `KernelId` / `RamdiskId` have no arm: they need a Dedicated Host allocation or a PV AMI, which
  current instance types cannot launch.
- Removing the in-place security properties (issue #1160). `verify.sh` Phase 1d redeploys with
  `CDKD_TEST_REMOVAL=true`, which drops `MetadataOptions`, `Monitoring` and `CreditSpecification`.
  As in CloudFormation, detailed monitoring is turned off and the other two keep their values.
  Phase 1e also drops `DisableApiTermination`, `InstanceInitiatedShutdownBehavior` and
  `PrivateDnsNameOptions.EnableResourceNameDnsARecord` (`CDKD_TEST_DAT=remove`), with a marker tag
  in the same update. CloudFormation fails that update; cdkd resets each to EC2's default (`false`,
  `stop`, `false`) on the running instance and the tag lands (go-to-k/cdkd#8006). A redeploy of the
  same template must then report no changes. Phase 1f declares `false` and Phase 1g declares `true`
  again; both are applied.
- Removing `BlockDeviceMappings[].Ebs.DeleteOnTermination` (issue #7905). Phase 1g1
  (`CDKD_TEST_DOT_7905=false`) turns `PublicInstance`'s `/dev/sdf` flag off in place. Phase 1g2
  (`=remove`) drops the member and adds a marker tag. CloudFormation fails that update and keeps
  `false`, so cdkd refuses it before any AWS call: no tag lands and the flag stays `false`.
  Phase 1g3 declares `true` again, so the destroy deletes the volume.

## Deploy

```bash
cdkd deploy Ec2InstanceStack
```

## Destroy

```bash
cdkd destroy Ec2InstanceStack
```
