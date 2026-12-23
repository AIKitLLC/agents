import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Lifecycle } from "../../lifecycle";
import { TestJobs } from "./test-jobs";

/** Bind native methods so the wrappers below can call them. */
function bound<T extends object>(target: T, overrides: Partial<T>): T {
  return new Proxy(target, {
    get(object, key) {
      if (key in overrides) return overrides[key as keyof T];
      const value = Reflect.get(object, key, object);
      return typeof value === "function" ? value.bind(object) : value;
    }
  });
}

/**
 * Each `setAlarm()` and `deleteAlarm()` is billed as a row written. Count
 * them through a storage wrapper around the real storage.
 */
function countingAlarmWrites(state: DurableObjectState) {
  const writes: string[] = [];
  const storage = bound(state.storage, {
    setAlarm: (time: number | Date) => {
      writes.push(`set:${Number(time)}`);
      return state.storage.setAlarm(time);
    },
    deleteAlarm: () => {
      writes.push("delete");
      return state.storage.deleteAlarm();
    }
  });
  const ctx = bound(state, { storage });
  return { writes, ctx };
}

describe("Lifecycle alarm writes", () => {
  it("writes the alarm only when its time changes", async () => {
    const stub = env.CapabilityHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance, state) => {
      const storage = state.storage;
      const { writes, ctx } = countingAlarmWrites(state);
      const host = Object.create(instance, { ctx: { value: ctx } });
      const jobs = new TestJobs("alarm-writes-probe");
      const lifecycle = new Lifecycle(host).use(jobs);
      await lifecycle.start();

      const first = Date.now() + 60_000;
      await jobs.push({ id: "a", fn: "tick", time: first });
      // Later jobs leave the earliest wake where it is.
      await jobs.push({ id: "b", fn: "tick", time: first + 1_000 });
      await jobs.push({ id: "c", fn: "tick", time: first + 2_000 });
      await jobs.cancel("c");
      await lifecycle.rearmAlarm();

      expect(writes).toEqual([`set:${first}`]);
      expect(await state.storage.getAlarm()).toBe(first);

      // An alarm that runs the first job leaves the second one's wake.
      storage.sql.exec(
        "UPDATE cf_agents_jobs SET time = ? WHERE id = 'a'",
        Date.now() - 1
      );
      await lifecycle.alarm();
      expect(await storage.getAlarm()).toBe(first + 1_000);

      // Emptying the queue deletes the alarm once.
      writes.length = 0;
      await jobs.cancel("b");
      await lifecycle.rearmAlarm();
      expect(writes).toEqual(["delete"]);
      expect(await storage.getAlarm()).toBeNull();
    });
  });

  it("does not read or write the alarm to cancel a job that is not there", async () => {
    const stub = env.CapabilityHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance, state) => {
      const reads: number[] = [];
      const { writes, ctx } = countingAlarmWrites(state);
      const storage = bound(ctx.storage, {
        getAlarm: (options?: DurableObjectGetAlarmOptions) => {
          reads.push(Date.now());
          return state.storage.getAlarm(options);
        }
      });
      const host = Object.create(instance, {
        ctx: { value: bound(ctx, { storage }) }
      });
      const jobs = new TestJobs("alarm-writes-probe");
      const lifecycle = new Lifecycle(host).use(jobs);
      await lifecycle.start();
      reads.length = 0;
      writes.length = 0;

      expect(await jobs.cancel("missing")).toBe(false);

      expect(reads).toEqual([]);
      expect(writes).toEqual([]);
    });
  });

  it("writes setAlarm at most once on a warm alarm pass with fallback skew and zero times when idle", async () => {
    const stub = env.CapabilityHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance, state) => {
      const { writes, ctx } = countingAlarmWrites(state);
      const host = Object.create(instance, { ctx: { value: ctx } });
      let nextWakeTime = 0;
      let pendingReschedule: Promise<unknown> | undefined;
      const jobs = new TestJobs("alarm-writes-probe", {
        onJob: () => {
          // Simulate a live job re-arming +5s after a few ms of SQLite work.
          if (nextWakeTime > 0) {
            pendingReschedule = jobs.push({
              id: "tick",
              fn: "tick",
              time: nextWakeTime
            });
          }
        }
      });
      const lifecycle = new Lifecycle(host).use(jobs);
      await lifecycle.start();

      // Case 1: warm alarm with 0 due jobs and a future job writes 0 alarms
      // (previously wrote +30s armStartupFallback then restored the future wake).
      const future = Date.now() + 60_000;
      await jobs.push({ id: "later", fn: "tick", time: future });
      writes.length = 0;
      await lifecycle.alarm();
      expect(writes).toEqual([]);
      expect(await state.storage.getAlarm()).toBe(future);

      // Case 2: warm alarm with a due job that re-arms at +5s + 25ms skew
      // writes setAlarm only once (previously wrote +30s, +5s, then +5.025s).
      const now = Date.now();
      nextWakeTime = now + 5_025;
      await jobs.push({ id: "due", fn: "tick", time: now - 1 });
      writes.length = 0;
      await lifecycle.alarm();
      await pendingReschedule;
      expect(writes).toHaveLength(1);
      const armed = await state.storage.getAlarm();
      expect(armed).not.toBeNull();
      expect(armed!).toBeGreaterThanOrEqual(now + 5_000);
      expect(armed!).toBeLessThanOrEqual(nextWakeTime);
    });
  });

  it("still arms the startup fallback on a cold alarm before lifecycle startup finishes", async () => {
    const stub = env.CapabilityHarnessObject.getByName(crypto.randomUUID());
    await runInDurableObject(stub, async (instance, state) => {
      const { writes, ctx } = countingAlarmWrites(state);
      const host = Object.create(instance, { ctx: { value: ctx } });
      const jobs = new TestJobs("alarm-writes-probe");
      const firstLifecycle = new Lifecycle(host).use(jobs);
      await firstLifecycle.start();

      const future = Date.now() + 60_000;
      await jobs.push({ id: "pending", fn: "tick", time: future });
      await state.storage.deleteAlarm();

      // Fresh cold Lifecycle on the same storage: isStarted() is false when
      // alarm() enters, so armStartupFallback() runs before startup completes.
      const coldLifecycle = new Lifecycle(host).use(
        new TestJobs("alarm-writes-probe")
      );
      writes.length = 0;
      await coldLifecycle.alarm();
      expect(writes).toEqual([`set:${future}`]);
      expect(await state.storage.getAlarm()).toBe(future);
    });
  });
});
