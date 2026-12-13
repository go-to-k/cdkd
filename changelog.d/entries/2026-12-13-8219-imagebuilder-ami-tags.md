- **Image Builder distribution configurations** can now update in place when
  an AMI distribution has no tags. Image Builder returned an empty `AmiTags`
  map and rejected it on unrelated changes such as removing `Description`.
  `drift --revert` also omits three empty lists Image Builder rejects when
  restoring distributions. `cc-read-back-default-paths.ts` preserves populated
  values. The default-path invariants and `imagebuilder-infra-update` exercise
  mixed distributions (#8219, #8040).
