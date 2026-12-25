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
3. `cdkd deploy CdkdCfnDepShared` names the producer, so cdkd deploys a second
   copy. `cdkd deploy CdkdCfnDepApp` then includes and updates that copy,
   although CloudFormation has the stack too.
4. The steps in `docs/mixed-estates.md` for a second copy work: destroying it
   with `-e` is refused while the consumer imports from it, a deploy with the
   literal value frees it, the consumer survives, and the next deploy reads CloudFormation's values again.
5. cdkd destroys its stacks and leaves CloudFormation's untouched.

A delete the cleanup could not make is printed and fails the run.
