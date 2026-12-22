const test = require("node:test");
const assert = require("node:assert/strict");
const { TurnMetrics } = require("../app/performance");

test("turn metrics count completed and cancelled requests, and reject stale callbacks", () => {
  let now = 0;
  const metrics = new TurnMetrics(() => now);
  metrics.begin(1);
  now = 120;
  metrics.text(1);
  now = 400;
  metrics.finish(1, true);
  metrics.finish(1);
  metrics.begin(2);
  now = 450;
  metrics.cancel(2);
  metrics.begin(3);
  now = 500;
  metrics.text(2);
  metrics.usage(2, 100);
  metrics.usage(3, 280);
  now = 650;
  metrics.finish(3, true);
  assert.deepEqual(metrics.snapshot(), {
    completed: 2,
    cancelled: 1,
    lastMs: 200,
    firstTextMs: 200,
    medianMs: 300,
    p95Ms: 400,
    reportedTokens: 280,
  });
});

test("unreported token consumption remains unknown", () => {
  const metrics = new TurnMetrics(() => 0);
  metrics.begin(1);
  metrics.usage(1, -1);
  metrics.usage(1, Infinity);
  metrics.finish(1);
  assert.equal(metrics.snapshot().reportedTokens, null);
});
