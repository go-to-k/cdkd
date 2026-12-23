- **An `AWS::EMR::Cluster` that omits `Instances.KeepJobFlowAliveWhenNoSteps`
  now stays alive, as under CloudFormation** (issue
  [#9002](https://github.com/go-to-k/cdkd/issues/9002)). cdkd left the omitted
  member out of `RunJobFlow`, whose own default ends a cluster that has no steps
  left, so a cluster without steps terminated during the create (`entered
  terminal state TERMINATED during creation: ALL_STEPS_COMPLETED`) and one with
  steps ended after the last of them. cdkd now sends `true`, as CloudFormation
  does. A declared value is sent unchanged, and a cluster created earlier without
  the member is not reported as drift. Changed:
  `src/provisioning/providers/emr-cluster/create.ts`.
