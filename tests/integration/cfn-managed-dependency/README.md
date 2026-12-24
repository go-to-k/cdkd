# A dependency stack CloudFormation manages

One CDK app holds stacks CloudFormation deployed and stacks cdkd deploys.
`cdkd deploy <consumer>` must leave a producer CloudFormation manages alone and
read its values from there (issue #9178).

`verify.sh` creates two producers with `aws cloudformation deploy`, then checks:

1. `cdkd deploy CdkdCfnDepApp` does not deploy `CdkdCfnDepShared`: one line says
   so, cdkd writes no state record for it, and the consumer holds the ARN of
   CloudFormation's queue.
2. `cdkd deploy CdkdCfnDepNamed` names the producer, so cdkd deploys it. Its
   fixed topic name is taken, so the deploy fails and leaves a state record that
   holds nothing. `cdkd deploy CdkdCfnDepNamedApp` then still reads both the
   export and the plain output from CloudFormation (issue #9181).
3. A producer cdkd holds state for is still included, and updated, by
   `cdkd deploy CdkdCfnDepHeldApp`.
4. `cdkd deploy --dry-run` with both stacks named includes the producer.
