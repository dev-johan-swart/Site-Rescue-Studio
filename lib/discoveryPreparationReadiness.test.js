const test = require("node:test");
const assert = require("node:assert/strict");
const { shouldContinueDiscoveryPreparation, isDiscoveryPreparationReady } = require("./discoveryPreparationReadiness");

test("continues discovery when reserve is full but daily qualified target is short", () => {
  assert.equal(shouldContinueDiscoveryPreparation({
    queueDepth: 110,
    queueTarget: 110,
    dailyQualifiedProspects: 47,
    dailyQualifiedTarget: 60
  }), true);
});

test("continues discovery when the daily target is met but queue reserve is short", () => {
  assert.equal(shouldContinueDiscoveryPreparation({
    queueDepth: 85,
    queueTarget: 110,
    dailyQualifiedProspects: 60,
    dailyQualifiedTarget: 60
  }), true);
});

test("stops discovery only when both supply targets are met", () => {
  assert.equal(shouldContinueDiscoveryPreparation({
    queueDepth: 110,
    queueTarget: 110,
    dailyQualifiedProspects: 60,
    dailyQualifiedTarget: 60
  }), false);
});

test("continues when both targets remain short", () => {
  assert.equal(shouldContinueDiscoveryPreparation({
    queueDepth: 88,
    queueTarget: 110,
    dailyQualifiedProspects: 47,
    dailyQualifiedTarget: 60
  }), true);
});

test("strict readiness requires both the full reserve and daily qualified target", () => {
  assert.equal(isDiscoveryPreparationReady({
    queueDepth: 110,
    queueTarget: 110,
    dailyQualifiedProspects: 60,
    dailyQualifiedTarget: 60
  }), true);
  assert.equal(isDiscoveryPreparationReady({
    queueDepth: 110,
    queueTarget: 110,
    dailyQualifiedProspects: 59,
    dailyQualifiedTarget: 60
  }), false);
  assert.equal(isDiscoveryPreparationReady({
    queueDepth: 109,
    queueTarget: 110,
    dailyQualifiedProspects: 60,
    dailyQualifiedTarget: 60
  }), false);
});
