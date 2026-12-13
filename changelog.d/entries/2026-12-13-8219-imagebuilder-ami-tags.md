- **Image Builder distribution configurations** can now update in place when
  an AMI distribution has no tags. Image Builder returned an empty `AmiTags`
  map and rejected it on unrelated changes such as removing `Description`.
  `cc-read-back-default-paths.ts` omits that placeholder and preserves populated
  maps. The default-path invariants and `imagebuilder-infra-update` exercise
  mixed distributions (#8219, #8040).
