/** Release dependent resources in reverse acquisition order, including after partial setup. */
export class FixtureCleanup {
  private steps: Array<() => void | Promise<void>> = [];

  defer(step: () => void | Promise<void>) {
    this.steps.push(step);
  }

  async close() {
    const errors: unknown[] = [];
    for (const step of this.steps.splice(0).reverse()) {
      try { await step(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Fixture cleanup failed');
  }
}
