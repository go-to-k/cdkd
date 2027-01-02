- **`cdkd drift` reads several resources at once**
  (issue [#10020](https://github.com/go-to-k/cdkd/issues/10020)) — it read a
  stack one resource at a time, so a stack of 240 resources took 151 seconds,
  where CloudFormation's drift detection takes 50. It now takes about 35. Up to
  10 reads run at once; the report, its order, the warnings and the exit codes
  are the same. When a service throttles the faster reads, cdkd sends them again
  and slows down for that service, so no resource is left out because of the
  speed.
  `--accept` and `--revert` start with the same reading and gain the same time.
