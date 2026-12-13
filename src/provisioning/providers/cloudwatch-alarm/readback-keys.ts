// Left out: EvaluationCriteria / EvaluationInterval (PromQL-only) and EvaluationWindow (default omitted).
const ALARM_READBACK_KEYS = [
  'ActionConfiguration',
  'ActionsEnabled',
  'AlarmActions',
  'AlarmDescription',
  'AlarmName',
  'ComparisonOperator',
  'DatapointsToAlarm',
  'Dimensions',
  'EvaluateLowSampleCountPercentile',
  'EvaluationPeriods',
  'ExtendedStatistic',
  'InsufficientDataActions',
  'MetricName',
  'Metrics',
  'Namespace',
  'OKActions',
  'Period',
  'Statistic',
  'Tags',
  'Threshold',
  'ThresholdMetricId',
  'TreatMissingData',
  'Unit',
  'WarmUpConfiguration',
] as const;

/** go-to-k/cdkd#8234: the keys readCurrentState reports whenever set (see ResourceProvider.getDriftReadbackKeys). */
export function alarmReadbackKeys(resourceType: string): string[] {
  return resourceType === 'AWS::CloudWatch::Alarm' ? [...ALARM_READBACK_KEYS] : [];
}
