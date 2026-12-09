export class ProjectQueue {
  readonly #tails = new Map<string, Promise<void>>();

  run<T>(project: string, body: () => Promise<T>): Promise<T> {
    const tail = this.#tails.get(project) ?? Promise.resolve();
    const result = tail.then(body);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    this.#tails.set(project, settled);
    void settled.then(() => {
      if (this.#tails.get(project) === settled) this.#tails.delete(project);
    });
    return result;
  }

  async drain(project?: string): Promise<void> {
    if (project !== undefined) {
      await this.#tails.get(project);
      return;
    }
    await Promise.all([...this.#tails.values()]);
  }

  size(project: string): number {
    return this.#tails.has(project) ? 1 : 0;
  }
}
