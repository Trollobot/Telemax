import { createLogger } from '../logger.js';

const logger = createLogger('sleep');

/** How often the watch looks at the clock. */
const TICK_MS = 5_000;
/** A tick this late was not a busy event loop: the process did not run — the computer slept
 *  (a laptop with the Windows build) or the VM was paused. */
const GAP_MS = 60_000;
/** After waking, Wi-Fi and DNS take a while to come back: a drop that starts this soon after a sleep is the sleep's. */
const WAKE_GRACE_MS = 3 * 60_000;
const KEPT_GAPS = 20;

/**
 * Remembers the stretches of wall-clock time this process slept through. A laptop's sleep looked
 * like a MAX outage («MAX unreachable ~59 min: socket-closed») or a hung Telegram poll in the error
 * reports — noise, not something to fix. Pure (time passed in) for tests; the bridge uses `sleepWatch`.
 */
export class SleepWatch {
  private readonly gaps: { from: number; to: number }[] = [];

  constructor(private lastTick: number) {}

  /** One tick at wall-clock time `now`: a gap since the previous one longer than GAP_MS is recorded as sleep. */
  tick(now: number): void {
    if (now - this.lastTick > GAP_MS) {
      this.gaps.push({ from: this.lastTick, to: now });
      if (this.gaps.length > KEPT_GAPS) this.gaps.shift();
      logger.info(`The process did not run for ~${Math.round((now - this.lastTick) / 60_000)} min (the computer slept?)`);
    }
    this.lastTick = now;
  }

  /** Whether a sleep overlapped [from, to] — or ended shortly before `from`, while the network was still coming back. */
  sleptDuring(from: number, to: number): boolean {
    return this.gaps.some((g) => g.from < to && g.to + WAKE_GRACE_MS > from);
  }
}

const watch = new SleepWatch(Date.now());
let timer: NodeJS.Timeout | null = null;

/** Starts the clock watch (once). */
export function startSleepWatch(): void {
  if (timer) return;
  watch.tick(Date.now());
  timer = setInterval(() => watch.tick(Date.now()), TICK_MS);
  timer.unref();
}

/** Whether the computer slept between `from` and `to` (now by default). The last tick counts too:
 *  right after waking, the overdue tick may not have run yet. */
export function sleptDuring(from: number, to: number = Date.now()): boolean {
  if (timer) watch.tick(Date.now());
  return watch.sleptDuring(from, to);
}
