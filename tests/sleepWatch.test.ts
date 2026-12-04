import { describe, expect, it } from 'vitest';
import { SleepWatch } from '../src/bridge/sleepWatch.js';

const MIN = 60_000;

describe('SleepWatch', () => {
  it('regular ticks are no sleep', () => {
    const w = new SleepWatch(0);
    for (let t = 5_000; t <= 10 * MIN; t += 5_000) w.tick(t);
    expect(w.sleptDuring(0, 10 * MIN)).toBe(false);
  });

  it('a tick an hour late is a sleep, seen by an outage across it', () => {
    const w = new SleepWatch(0);
    w.tick(5_000);
    w.tick(5_000 + 59 * MIN); // woke up
    expect(w.sleptDuring(2 * MIN, 60 * MIN)).toBe(true);
  });

  it('a drop that starts right after waking belongs to the sleep; one well after does not', () => {
    const w = new SleepWatch(0);
    for (let t = 5_000; t <= 10 * MIN; t += 5_000) w.tick(t);
    w.tick(70 * MIN); // slept 10 → 70 min
    expect(w.sleptDuring(71 * MIN, 73 * MIN)).toBe(true); // Wi-Fi coming back
    expect(w.sleptDuring(80 * MIN, 85 * MIN)).toBe(false);
    expect(w.sleptDuring(0, 5 * MIN)).toBe(false); // before the sleep
  });

  it('a tick less than a minute late (a busy event loop) is not a sleep', () => {
    const w = new SleepWatch(0);
    w.tick(55_000);
    expect(w.sleptDuring(0, 55_000)).toBe(false);
  });
});
