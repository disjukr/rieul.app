import { bunja } from "bunja";

type Usage = "visible" | "background" | "unused";
const delays = {
  visible: [500, 1000, 3000, 10000, 30000],
  background: [1000, 3000, 10000, 30000, 60000],
  unused: [3000, 10000, 30000, 60000, 180000],
};
interface Retry {
  timer: ReturnType<typeof setTimeout>;
  launch: () => void;
  queued?: number;
  hint?: boolean;
}

// Own only the time before a retry starts. Session ownership, authentication
// and cancellation of in-flight transports stay with the machine controller.
export class ConnectionCoordinator {
  private usage?: Map<string, Usage>;
  private pending = new Map<string, Retry>();
  private restarts = new Map<string, number>();
  private spacing?: ReturnType<typeof setTimeout>;
  private selected?: string;

  layout(
    panes: readonly {
      activeTabId: string;
      tabs: readonly { id: string; machineId: string }[];
    }[],
    selected?: string,
  ) {
    const usage = new Map<string, Usage>();
    for (const pane of panes) {
      for (const tab of pane.tabs) {
        if (tab.id === pane.activeTabId) usage.set(tab.machineId, "visible");
        else if (!usage.has(tab.machineId))
          usage.set(tab.machineId, "background");
        if (tab.id === selected && selected !== this.selected)
          this.expedite(tab.machineId);
      }
    }
    this.usage = usage;
    this.selected = selected;
  }

  restart(id: string, expected: boolean) {
    if (expected) this.restarts.set(id, Date.now() + 90000);
    else this.restarts.delete(id);
  }

  restarting(id: string) {
    return (this.restarts.get(id) ?? 0) > Date.now();
  }

  private usageOf(id: string) {
    return this.usage ? (this.usage.get(id) ?? "unused") : "visible";
  }

  schedule(id: string, attempt: number, launch: () => void) {
    const steps = delays[this.restarting(id) ? "visible" : this.usageOf(id)];
    const delay =
      steps[Math.min(attempt - 1, steps.length - 1)] *
      (0.5 + Math.random() * 0.5);
    const retry: Retry = {
      timer: setTimeout(() => this.expedite(id), delay),
      launch,
    };
    this.pending.set(id, retry);
    return {
      retryAt: Date.now() + delay,
      cancel: () => {
        clearTimeout(retry.timer);
        if (this.pending.get(id) === retry) this.pending.delete(id);
      },
    };
  }

  expedite(id: string, hint = false) {
    const retry = this.pending.get(id);
    if (!retry) return false;
    clearTimeout(retry.timer);
    retry.queued ??= Date.now();
    retry.hint ||= hint;
    // Batch online/visibility events across machines before choosing one.
    queueMicrotask(() => this.pump());
    return true;
  }

  private pump() {
    if (this.spacing !== undefined) return;
    let best = Infinity;
    let next: string | undefined;
    for (const [id, retry] of this.pending) {
      if (retry.queued === undefined) continue;
      const rank = retry.hint
        ? 0
        : this.restarting(id)
          ? 1
          : { visible: 2, background: 3, unused: 4 }[this.usageOf(id)];
      // Older queued work eventually outranks even new hints.
      const score = retry.queued + rank * 1000;
      if (score < best) {
        best = score;
        next = id;
      }
    }
    if (next === undefined) return;
    const retry = this.pending.get(next)!;
    this.pending.delete(next);
    this.spacing = setTimeout(() => {
      this.spacing = undefined;
      this.pump();
    }, 150);
    retry.launch();
  }
}

export const connectionCoordinatorBunja = bunja(
  () => new ConnectionCoordinator(),
);
