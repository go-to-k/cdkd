# Objects that move between a stack and its nested stacks

AWS answers some creates with an object that exists, so moving a construct
between a stack and its nested stack leaves a record in each until the old one
is deleted. That delete must leave the object
([#9720](https://github.com/go-to-k/cdkd/issues/9720)).

`AWS::EC2::SubnetRouteTableAssociation`, `AWS::EC2::NetworkAclEntry`,
`AWS::EC2::VPCDHCPOptionsAssociation`, `AWS::IAM::UserToGroupAddition`,
`AWS::SQS::QueuePolicy`, a Route 53 record with `deleteExisting`, and two types
that Cloud Control creates (`AWS::ApiGateway::GatewayResponse` and
`AWS::EC2::SecurityGroupEgress`) move together.

## What it verifies

After every phase AWS holds all eight objects, and one stack records them.

1. The parent declares them, beside two nested stacks.
2. They move into the first nested stack.
3. They move back beside a queue whose create fails: the rollback deletes the
   parent's new records and leaves the objects.
4. They move to the second nested stack.
5. They move back to the parent as both nested stacks are removed.
6. They move into a new nested stack beside the failing queue: the rollback
   destroys that nested stack and leaves the objects.
7. The same deploy with `--no-rollback` stops half-way; the next deploy finds
   the nested stack unchanged and deletes only the parent's old records.
8. An inline policy moves from an `AWS::IAM::Policy` in the nested stack into the
   role's own `Policies`, and stays on the role. The nested stack takes over the
   parent's topic subscription and a Route 53 record while the parent's own ones
   name another queue and another record: both queues stay subscribed, and both
   records exist. The same deploy first fails beside the refused queue, and its
   rollback leaves the policy, the subscription and the record
   ([#9727](https://github.com/go-to-k/cdkd/issues/9727)).
9. Destroy leaves nothing.
