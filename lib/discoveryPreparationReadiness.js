function shouldContinueDiscoveryPreparation({
  queueDepth,
  queueTarget,
  dailyQualifiedProspects,
  dailyQualifiedTarget
} = {}) {
  const currentQueueDepth = Number(queueDepth);
  const requiredQueueDepth = Number(queueTarget);
  const currentQualifiedProspects = Number(dailyQualifiedProspects);
  const requiredQualifiedProspects = Number(dailyQualifiedTarget);

  const queueTargetReached = Number.isFinite(currentQueueDepth) &&
    Number.isFinite(requiredQueueDepth) &&
    currentQueueDepth >= requiredQueueDepth;
  const dailyQualifiedTargetReached = Number.isFinite(currentQualifiedProspects) &&
    Number.isFinite(requiredQualifiedProspects) &&
    currentQualifiedProspects >= requiredQualifiedProspects;

  return !queueTargetReached || !dailyQualifiedTargetReached;
}

function isDiscoveryPreparationReady(options = {}) {
  return !shouldContinueDiscoveryPreparation(options);
}

module.exports = { shouldContinueDiscoveryPreparation, isDiscoveryPreparationReady };
