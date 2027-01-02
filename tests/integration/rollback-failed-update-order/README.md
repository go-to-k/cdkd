# rollback-failed-update-order

Two rollbacks of a failed ECS service, in two stacks that run at the same time.

- `CdkdRollbackFailedUpdateOrder`: an update moves the target group's health
  check to a page the web server does not serve and releases a new task
  definition. The service never becomes stable, so the deploy fails. The rollback
  must restore the target group before the service, or the restored service keeps
  failing its health check.
- `CdkdRollbackFirstServiceDeploy`: the first deploy of a service whose task
  is not healthy in time and takes two minutes to stop. The rollback must wait for them and delete the
  cluster.

Run it with `/run-integ rollback-failed-update-order`.
