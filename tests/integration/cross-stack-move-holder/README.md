# Objects that move between two top-level stacks

AWS answers some creates with an object that exists, so moving a construct from
one stack of an app to another leaves a record in both until the old one is
deleted. That delete must leave the object, as CloudFormation does
([#9983](https://github.com/go-to-k/cdkd/issues/9983)).

`AWS::EC2::SubnetRouteTableAssociation`, `AWS::EC2::NetworkAclEntry`,
`AWS::EC2::SecurityGroupEgress` (through Cloud Control),
`AWS::IAM::UserToGroupAddition`, `AWS::SQS::QueuePolicy`, `AWS::SNS::TopicPolicy`,
`AWS::SNS::Subscription` and `AWS::Lambda::EventInvokeConfig` move together. What
they belong to stays in a third stack.

## What it verifies

After every phase AWS holds all eight objects, and the expected stacks record
them.

1. Stack One declares them.
2. They move to stack Two in one deploy of both stacks.
3. They move back and forth the same way: the two stacks run at the same time.
4. Stack Two takes them over in a deploy of its own that fails afterwards: the
   rollback leaves them to stack One.
5. Stack Two deploys alone, then stack One: its deletes leave them.
6. Stack One takes them over again, and stack Two is destroyed.
7. The destroy of stack One, their last owner, deletes them.
8. Both stacks take them over again, and one `cdkd destroy` of the two stacks
   deletes them.
9. Destroy leaves nothing.
