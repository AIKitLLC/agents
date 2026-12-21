import { describe, expect, it } from "vitest";
import { Streams } from "../../streams";
import { withCapabilityHarness } from "../shared/capability-harness";

const CHAT_BATCH = { maxChunks: 10, maxBytes: 512_000, fillBlocks: true };

function instrumentBlockSelects(storage: DurableObjectStorage) {
  const sql = storage.sql;
  const origExec = sql.exec.bind(sql);
  const stats = {
    selectCount: 0,
    bytesRead: 0,
    reset() {
      stats.selectCount = 0;
      stats.bytesRead = 0;
    }
  };
  sql.exec = ((query: string, ...params: SqlStorageValue[]) => {
    const cursor = origExec(query, ...params);
    if (
      /SELECT\s+block,\s*seq_from,\s*seq_to,\s*body/i.test(query) &&
      /cf_agents_stream_blocks/i.test(query)
    ) {
      stats.selectCount += 1;
      const origToArray = cursor.toArray.bind(cursor);
      cursor.toArray = () => {
        const rows = origToArray();
        for (const row of rows as Array<{ body?: string }>) {
          if (typeof row.body === "string") stats.bytesRead += row.body.length;
        }
        return rows;
      };
    }
    return cursor;
  }) as typeof sql.exec;

  return {
    stats,
    restore() {
      sql.exec = origExec;
    }
  };
}

describe("Streams live in-isolate fanout (#4052)", () => {
  it("delivers flushed fillBlocks chunks in memory with zero live block SELECTs", async () => {
    await withCapabilityHarness(async ({ install, storage }) => {
      const { lifecycle, capability: streams } = install(new Streams());
      await lifecycle.start();
      const sync = streams.__DO_NOT_USE_WILL_BREAK__sync();
      const writer = await streams.open("live-fanout");

      let caughtUp = () => {};
      const ready = new Promise<void>((resolve) => {
        caughtUp = resolve;
      });

      const received: Array<{ seq: number; text: string }> = [];
      const reading = (async () => {
        for await (const batch of streams.readBatches("live-fanout", {
          onUpToDate: caughtUp
        })) {
          for (const item of batch) {
            received.push({
              seq: item.seq,
              text: (item.chunk as { text: string }).text
            });
          }
        }
      })();

      await ready;

      const probe = instrumentBlockSelects(storage);
      try {
        // 300 chunks across 30 flushes of 10 chunks into the same growing block.
        const total = 300;
        for (let i = 0; i < total; i++) {
          const json = JSON.stringify({ text: `chunk-${i}-${"x".repeat(40)}` });
          sync.appendJson("live-fanout", json, json.length, CHAT_BATCH);
          if ((i + 1) % 10 === 0) {
            await Promise.resolve();
          }
        }
        writer.close();
        await reading;

        expect(received).toHaveLength(total);
        for (let i = 0; i < total; i++) {
          expect(received[i].seq).toBe(i);
          expect(received[i].text).toBe(`chunk-${i}-${"x".repeat(40)}`);
        }
        // Caught-up live reader must skip SQLite block re-reads entirely
        // (baseline on add0fdd performed ~90 block SELECTs and re-read >400 KB).
        expect(probe.stats.selectCount).toBe(0);
        expect(probe.stats.bytesRead).toBe(0);
      } finally {
        probe.restore();
      }
    });
  });

  it("transitions seamlessly from SQLite replay to zero-SELECT live fanout", async () => {
    await withCapabilityHarness(async ({ install, storage }) => {
      const { lifecycle, capability: streams } = install(new Streams());
      await lifecycle.start();
      const sync = streams.__DO_NOT_USE_WILL_BREAK__sync();
      const writer = await streams.open("replay-then-live");

      for (let i = 0; i < 25; i++) {
        const json = JSON.stringify({ i });
        sync.appendJson("replay-then-live", json, json.length, CHAT_BATCH);
      }
      sync.flush("replay-then-live");

      let caughtUp = () => {};
      const ready = new Promise<void>((resolve) => {
        caughtUp = resolve;
      });
      const seqs: number[] = [];
      const reading = (async () => {
        for await (const batch of streams.readBatches("replay-then-live", {
          onUpToDate: caughtUp
        })) {
          for (const item of batch) seqs.push(item.seq);
        }
      })();

      await ready;

      const probe = instrumentBlockSelects(storage);
      try {
        for (let i = 25; i < 50; i++) {
          const json = JSON.stringify({ i });
          sync.appendJson("replay-then-live", json, json.length, CHAT_BATCH);
          if ((i + 1) % 10 === 0) await Promise.resolve();
        }
        writer.close();
        await reading;

        expect(seqs).toEqual(Array.from({ length: 50 }, (_, i) => i));
        expect(probe.stats.selectCount).toBe(0);
        expect(probe.stats.bytesRead).toBe(0);
      } finally {
        probe.restore();
      }
    });
  });

  it("serves concurrent caught-up and cold readers without drops or duplicates", async () => {
    await withCapabilityHarness(async ({ install }) => {
      const { lifecycle, capability: streams } = install(new Streams());
      await lifecycle.start();
      const sync = streams.__DO_NOT_USE_WILL_BREAK__sync();
      const writer = await streams.open("multi-reader");

      let liveReady = () => {};
      const liveUp = new Promise<void>((resolve) => {
        liveReady = resolve;
      });
      const liveSeqs: number[] = [];
      const liveReader = (async () => {
        for await (const batch of streams.readBatches("multi-reader", {
          onUpToDate: liveReady
        })) {
          for (const item of batch) liveSeqs.push(item.seq);
        }
      })();
      await liveUp;

      for (let i = 0; i < 40; i++) {
        const json = JSON.stringify({ i });
        sync.appendJson("multi-reader", json, json.length, CHAT_BATCH);
      }

      const coldSeqs: number[] = [];
      const coldReader = (async () => {
        for await (const batch of streams.readBatches("multi-reader", {
          from: 0,
          batchSize: 15
        })) {
          for (const item of batch) coldSeqs.push(item.seq);
        }
      })();

      for (let i = 40; i < 80; i++) {
        const json = JSON.stringify({ i });
        sync.appendJson("multi-reader", json, json.length, CHAT_BATCH);
      }
      writer.close();

      await Promise.all([liveReader, coldReader]);
      const expected = Array.from({ length: 80 }, (_, i) => i);
      expect(liveSeqs).toEqual(expected);
      expect(coldSeqs).toEqual(expected);
    });
  });

  it("falls back to SQLite replay when live queue overflows", async () => {
    await withCapabilityHarness(async ({ install }) => {
      const { lifecycle, capability: streams } = install(new Streams());
      await lifecycle.start();
      const sync = streams.__DO_NOT_USE_WILL_BREAK__sync();
      const writer = await streams.open("overflow-reader");

      let caughtUp = () => {};
      const ready = new Promise<void>((resolve) => {
        caughtUp = resolve;
      });
      let releaseHold = () => {};
      const hold = new Promise<void>((resolve) => {
        releaseHold = resolve;
      });
      let firstBatch = () => {};
      const gotFirst = new Promise<void>((resolve) => {
        firstBatch = resolve;
      });

      const seqs: number[] = [];
      const reading = (async () => {
        for await (const batch of streams.readBatches("overflow-reader", {
          batchSize: 50,
          onUpToDate: caughtUp
        })) {
          for (const item of batch) seqs.push(item.seq);
          if (seqs.length === 1) {
            firstBatch();
            await hold;
          }
        }
      })();

      await ready;
      writer.append({ i: 0 });
      await gotFirst;

      // Exceed MAX_LIVE_QUEUE_CHUNKS (1024) while live reader is paused at yield.
      const total = 1_150;
      for (let i = 1; i < total; i++) {
        const json = JSON.stringify({ i });
        sync.appendJson("overflow-reader", json, json.length, CHAT_BATCH);
      }
      writer.close();
      releaseHold();
      await reading;

      expect(seqs).toEqual(Array.from({ length: total }, (_, i) => i));
    });
  });

  it("drains chunks appended while consumer pauses on a short replay batch", async () => {
    await withCapabilityHarness(async ({ install }) => {
      const { lifecycle, capability: streams } = install(new Streams());
      await lifecycle.start();
      const sync = streams.__DO_NOT_USE_WILL_BREAK__sync();
      const writer = await streams.open("short-replay-pause");
      writer.append({ i: 0 });

      let releaseHold = () => {};
      const hold = new Promise<void>((resolve) => {
        releaseHold = resolve;
      });
      let firstBatch = () => {};
      const gotFirst = new Promise<void>((resolve) => {
        firstBatch = resolve;
      });

      const seqs: number[] = [];
      const reading = (async () => {
        for await (const batch of streams.readBatches("short-replay-pause", {
          batchSize: 50
        })) {
          for (const item of batch) seqs.push(item.seq);
          if (seqs.length === 1) {
            firstBatch();
            await hold;
          }
        }
      })();

      await gotFirst;
      for (let i = 1; i < 30; i++) {
        const json = JSON.stringify({ i });
        sync.appendJson("short-replay-pause", json, json.length, CHAT_BATCH);
      }
      writer.close();
      releaseHold();
      await reading;

      expect(seqs).toEqual(Array.from({ length: 30 }, (_, i) => i));
    });
  });

  it("keeps live reader open when a transactional close rolls back", async () => {
    await withCapabilityHarness(async ({ install }) => {
      const { lifecycle, capability: streams } = install(new Streams());
      await lifecycle.start();
      const writer = await streams.open("rollback-live");

      let caughtUp = () => {};
      const ready = new Promise<void>((resolve) => {
        caughtUp = resolve;
      });
      const seqs: number[] = [];
      const reading = (async () => {
        for await (const batch of streams.readBatches("rollback-live", {
          onUpToDate: caughtUp
        })) {
          for (const item of batch) seqs.push(item.seq);
        }
      })();
      await ready;

      writer.append({ i: 0 });
      expect(() =>
        writer.close({
          discard: true,
          commit: () => {
            throw new Error("rollback");
          }
        })
      ).toThrow("rollback");
      writer.append({ i: 1 });
      writer.close();
      await reading;

      expect(seqs).toEqual([0, 1]);
    });
  });
});
