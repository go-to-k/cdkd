- **A resource moved to another stack of the app stays in AWS** (issue
  [#9983](https://github.com/go-to-k/cdkd/issues/9983)). Some creates are
  answered with the object that exists. When such a construct moved from one
  top-level stack to another, the new stack recorded the object and the old
  stack's delete then removed it from AWS, while the deploy ended with exit 0.
  It happened to network ACL entries, route table associations, security group
  egress rules, queue and topic policies, topic subscriptions, group
  memberships, Lambda event invoke configs and other types of that kind. The
  delete now leaves an object another stack of the app records. This holds when the stacks deploy together, one at a
  time, in a rollback, and when the former owner is destroyed. The states of the
  other stacks are read once per run, and only when a resource of such a type or
  one made through Cloud Control is deleted.
  Changed: `src/deployment/{app-stack-records,stack-tree-records,same-id-holder,shared-id-types}.ts`,
  `src/deployment/deploy-engine/{execute,execute/provision-node}.ts`,
  `src/cli/commands/{deploy/command,deploy/stack-deploy,destroy/command,rollback/command,state/destroy}.ts`.
  Tests: `tests/unit/deployment/app-stack-records-9983.test.ts`,
  `specs/tla/shared-create/`; integ `cross-stack-move-holder`.
