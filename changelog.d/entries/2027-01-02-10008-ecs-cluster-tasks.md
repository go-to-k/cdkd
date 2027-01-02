- **The rollback of a first deploy whose ECS service fails deletes the cluster too** (issue
  [#10008](https://github.com/go-to-k/cdkd/issues/10008)). cdkd deletes a service that did not
  become stable, and its tasks take a while to stop. The rollback deleted the cluster right away,
  AWS refused with `ClusterContainsTasksException`, and the cluster stayed in AWS and in state.
  The delete of a cluster now waits up to 10 minutes for the tasks of deleted services to stop
  and is sent again. A cluster with any other running task is refused at once, as before, and so is
  one whose tasks cdkd may not read (`ecs:ListTasks`, `ecs:DescribeTasks`, `ecs:DescribeServices`).
  Changed: `src/provisioning/providers/ecs/cluster-task-definition.ts`.
  Tests: `tests/unit/provisioning/ecs-provider.test.ts`, `specs/tla/ecs-cluster-tasks/`; integ
  `rollback-failed-update-order`.
