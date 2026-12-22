// A small in-memory timing window. Never keep a request, response or frame.
class TurnMetrics {
  constructor(clock = () => performance.now()) {
    this.clock = clock;
    this.samples = [];
    this.completed = 0;
    this.cancelled = 0;
    this.reportedTokens = null;
  }

  begin(id) {
    if (this.active?.id !== id) {
      this.active = { id, start: this.clock(), first: null };
    }
  }

  text(id) {
    if (this.active?.id === id && this.active.first === null)
      this.active.first = this.clock() - this.active.start;
  }

  usage(id, tokens) {
    if (this.active?.id === id && Number.isSafeInteger(tokens) && tokens >= 0)
      this.reportedTokens = (this.reportedTokens ?? 0) + tokens;
  }

  finish(id, hasText = false) {
    if (this.active?.id !== id) return;
    if (hasText) this.text(id);
    const elapsed = Math.round(this.clock() - this.active.start);
    this.samples.push(elapsed);
    if (this.samples.length > 100) this.samples.shift();
    this.firstTextMs =
      this.active.first === null ? null : Math.round(this.active.first);
    this.completed++;
    this.active = undefined;
  }

  cancel(id) {
    if (this.active?.id !== id) return;
    this.cancelled++;
    this.active = undefined;
  }

  snapshot() {
    const sorted = [...this.samples].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    const median = sorted.length
      ? Math.round(
          (sorted[middle] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2,
        )
      : null;
    return {
      completed: this.completed,
      cancelled: this.cancelled,
      lastMs: this.samples.at(-1) ?? null,
      firstTextMs: this.firstTextMs ?? null,
      medianMs: median,
      p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1] ?? null,
      reportedTokens: this.reportedTokens,
    };
  }
}

module.exports = { TurnMetrics };
