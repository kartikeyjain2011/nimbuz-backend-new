/** Work side by side, at most `width` pieces at a time. What has the same name stays in order. */
export class Lanes {
  private readonly last = new Map<string, Promise<void>>();
  private readonly waiting: (() => void)[] = [];
  private busy = 0;

  constructor(private readonly width: number) {}

  /** Resolves as soon as there is room for it, not when it is done: whoever brings more is held up only when all lanes are full. */
  async add(name: string, work: () => Promise<unknown>): Promise<void> {
    if (this.busy >= this.width) await new Promise<void>((free) => this.waiting.push(free));
    else this.busy++;
    const mine = (this.last.get(name) ?? Promise.resolve()).then(work).then(
      () => {},
      () => {}, // whoever gave us the work looks after its failures
    );
    this.last.set(name, mine);
    void mine.then(() => {
      if (this.last.get(name) === mine) this.last.delete(name);
      const next = this.waiting.shift();
      if (next) next();
      else this.busy--;
    });
  }

  /** Everything that was begun is done. */
  async idle() {
    while (this.last.size) await Promise.all(this.last.values());
  }
}
