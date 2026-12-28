# Drift cross-stack writers

Exercises members that one cdkd stack writes into a resource of another stack
of the same state bucket and region (Refs #8605). Before the fix, `cdkd drift`
on the producer reported them as drift and `cdkd drift --revert` deleted the
consumer's inline policy, detached its managed policy, revoked its ingress
rules, or wrote back an older document of its policy.

- Stack `CdkdDriftCrossStackWritersProd`: an IAM role, a one-AZ public VPC and
  a security group with one inline CIDR ingress rule.
- Stack `CdkdDriftCrossStackWritersQueue`: an SQS queue alone, a stack
  holding no type a sibling resource writes into (#9522), and a plain queue
  whose name the consumer holds only inside a longer one (#9569).
- Stack `CdkdDriftCrossStackWritersCons`: an `AwsCustomResource` that sets the
  shared queue's `ReceiveMessageWaitTimeSeconds` and `RedriveAllowPolicy`, an SQS queue whose consume grant goes
  to the producer's role imported with `Role.fromRoleArn` (an
  `AWS::IAM::Policy` here), an `AWS::IAM::ManagedPolicy` attached to that role,
  a client security group, and two `AWS::EC2::SecurityGroupIngress` rules on
  the producer's group (one from the client group, one from a CIDR).

`CDKD_TEST_UPDATE` tokens: `prod` changes the producer's role and group so
its deploy re-captures their drift baselines with the consumer's members
inside; `cons` adds a send grant to the consumer's policy and drops its CIDR
rule; `secret` adds a consumer rule on the producer's group whose address comes
from a Secrets Manager secret the script creates; `prod2` changes the
producer's group again.

`verify.sh` deploys the stacks and requires the producer to read clean. It
changes the shared queue's `VisibilityTimeout` out of band and requires
`drift --revert` of the queue's stack to refuse the queue (exit 2), naming both
attributes the custom resource set, and to leave AWS as it was (#9522, #9523),
while the plain queue's out-of-band `RedriveAllowPolicy` is reset (#9569). It
re-deploys the producer under `prod` (still clean), then the consumer under
`prod,cons`, and requires the producer to stay clean although its baselines
hold the consumer's old policy document and dropped rule. It then adds an
ingress rule and an inline policy to the producer out of band: `drift` must
name the role and the group, and `drift --revert --yes` must remove exactly
those two, keep the consumer's policy (with its new document), attachment and
rule, and not re-authorize the dropped rule. Both stacks then read clean.
Last, the consumer adds the secret rule (`secret`) and the producer updates its
group (`prod2`): the producer's state and output must not hold the address
(#8941; the script never prints it), its new baseline must leave the rule out,
and `drift` must read clean. No object version of either
stack's state or journals may hold the address, before and after the destroy.
It destroys the stacks, checks that the role, the group, the queue and every state record
are gone, and purges the object versions.
