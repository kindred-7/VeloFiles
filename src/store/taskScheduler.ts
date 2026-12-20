export type TaskPriority = "foreground" | "scan" | "maintenance";

interface Ticket {
  priority: TaskPriority;
  start: () => void;
}

export const MIN_TASKS = 1;
export const MAX_TASKS = 6;
export const DEFAULT_TASKS = 3;

export function createTaskScheduler() {
  let limit = DEFAULT_TASKS;
  const running = new Set<Ticket>();
  const queues: Record<TaskPriority, Ticket[]> = { foreground: [], scan: [], maintenance: [] };
  let stopped = false;

  function drain() {
    if (stopped) return;
    while (running.size < limit) {
      // Leave one slot for interactive operations. A single-slot configuration
      // still runs scans when idle. Lowering the limit never aborts live writes.
      const background = Array.from(running).filter((t) => t.priority !== "foreground").length;
      const next =
        queues.foreground.shift() ??
        (background < Math.max(1, limit - 1)
          ? (queues.scan.shift() ?? queues.maintenance.shift())
          : undefined);
      if (!next) return;
      running.add(next);
      next.start();
    }
  }

  function enqueue(priority: TaskPriority, start: () => void) {
    const ticket = { priority, start };
    const queue = queues[priority];
    queue.push(ticket);
    drain();
    return () => {
      if (!running.delete(ticket)) {
        const index = queue.indexOf(ticket);
        if (index < 0) return;
        queue.splice(index, 1);
      }
      drain();
    };
  }

  function setLimit(next: number) {
    if (!Number.isInteger(next) || next < MIN_TASKS || next > MAX_TASKS) return;
    limit = next;
    drain();
  }

  function suspend() {
    stopped = true;
  }
  function resume() {
    stopped = false;
    drain();
  }
  return { enqueue, setLimit, suspend, resume };
}
