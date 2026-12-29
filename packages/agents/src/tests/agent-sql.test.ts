import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { getAgentByName } from "..";
import { SqlError } from "../sql-error";
import type { TestAlarmInitAgent } from "./agents/schedule";

describe("Agent.sql", () => {
  it("reuses the placeholder query for repeated tagged template calls", async () => {
    const stub = await getAgentByName(
      env.TestAlarmInitAgent,
      crypto.randomUUID()
    );
    await runInDurableObject(stub, async (agent: TestAlarmInitAgent, state) => {
      const sql = state.storage.sql;
      const origExec = sql.exec.bind(sql);
      const queries: string[] = [];
      sql.exec = ((query: string, ...bindings: SqlStorageValue[]) => {
        queries.push(query);
        return origExec(query, ...bindings);
      }) as typeof sql.exec;

      try {
        agent.sql`CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, name TEXT)`;
        const insert = (id: number, name: string) =>
          agent.sql`INSERT INTO items (id, name) VALUES (${id}, ${name})`;
        const select = (id: number) =>
          agent.sql<{
            id: number;
            name: string;
          }>`SELECT id, name FROM items WHERE id = ${id}`;

        insert(1, "alpha");
        insert(2, "beta");

        expect(select(1)).toEqual([{ id: 1, name: "alpha" }]);
        expect(select(2)).toEqual([{ id: 2, name: "beta" }]);
        expect(queries).toEqual([
          "CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, name TEXT)",
          "INSERT INTO items (id, name) VALUES (?, ?)",
          "INSERT INTO items (id, name) VALUES (?, ?)",
          "SELECT id, name FROM items WHERE id = ?",
          "SELECT id, name FROM items WHERE id = ?"
        ]);
      } finally {
        sql.exec = origExec;
      }
    });
  });

  it("handles empty template queries cleanly", async () => {
    const stub = await getAgentByName(
      env.TestAlarmInitAgent,
      crypto.randomUUID()
    );
    await runInDurableObject(stub, async (agent: TestAlarmInitAgent, state) => {
      const sql = state.storage.sql;
      const origExec = sql.exec.bind(sql);
      const queries: string[] = [];
      sql.exec = ((query: string, ...bindings: SqlStorageValue[]) => {
        queries.push(query);
        return origExec(query, ...bindings);
      }) as typeof sql.exec;

      try {
        for (let i = 0; i < 2; i++) {
          let error: unknown;
          try {
            agent.sql``;
          } catch (e) {
            error = e;
          }
          expect(error).toBeInstanceOf(SqlError);
          expect((error as SqlError).query).toBe("");
          expect((error as SqlError).message).toContain(
            "SQL code did not contain a statement"
          );
        }
        expect(queries).toEqual(["", ""]);
      } finally {
        sql.exec = origExec;
      }
    });
  });

  it("bypasses the cache for mutable synthetic TemplateStringsArray values", async () => {
    const stub = await getAgentByName(
      env.TestAlarmInitAgent,
      crypto.randomUUID()
    );
    await runInDurableObject(stub, async (agent: TestAlarmInitAgent) => {
      const strings = Object.assign(["SELECT ", " AS value"], {
        raw: ["SELECT ", " AS value"]
      });

      expect(
        agent.sql<{ value: string }>(
          strings as unknown as TemplateStringsArray,
          "first"
        )
      ).toEqual([{ value: "first" }]);

      strings[1] = " AS renamed";
      strings.raw = [...strings];
      expect(
        agent.sql<{ renamed: string }>(
          strings as unknown as TemplateStringsArray,
          "second"
        )
      ).toEqual([{ renamed: "second" }]);

      strings.splice(1, 1, " + ", " AS total");
      strings.raw = [...strings];
      expect(
        agent.sql<{ total: number }>(
          strings as unknown as TemplateStringsArray,
          2,
          3
        )
      ).toEqual([{ total: 5 }]);
    });
  });

  it("bypasses the cache when a frozen template is called with mismatched arity", async () => {
    const stub = await getAgentByName(
      env.TestAlarmInitAgent,
      crypto.randomUUID()
    );
    await runInDurableObject(stub, async (agent: TestAlarmInitAgent, state) => {
      const sql = state.storage.sql;
      const origExec = sql.exec.bind(sql);
      const queries: string[] = [];
      sql.exec = ((query: string, ...bindings: SqlStorageValue[]) => {
        queries.push(query);
        return origExec(query, ...bindings);
      }) as typeof sql.exec;

      try {
        const frozen = Object.freeze(
          Object.assign(["SELECT ", " AS v"], {
            raw: ["SELECT ", " AS v"]
          })
        ) as unknown as TemplateStringsArray;

        expect(agent.sql<{ v: number }>(frozen, 42)).toEqual([{ v: 42 }]);

        let missingValueError: unknown;
        try {
          agent.sql(frozen);
        } catch (error) {
          missingValueError = error;
        }
        expect(missingValueError).toBeInstanceOf(SqlError);
        expect((missingValueError as SqlError).query).toBe("SELECT  AS v");

        let extraValueError: unknown;
        try {
          agent.sql(frozen, 1, 2);
        } catch (error) {
          extraValueError = error;
        }
        expect(extraValueError).toBeInstanceOf(SqlError);
        expect((extraValueError as SqlError).query).toBe("SELECT ? AS v?");

        expect(queries).toEqual([
          "SELECT ? AS v",
          "SELECT  AS v",
          "SELECT ? AS v?"
        ]);
      } finally {
        sql.exec = origExec;
      }
    });
  });

  it("preserves the placeholder query on SqlError for cached templates", async () => {
    const stub = await getAgentByName(
      env.TestAlarmInitAgent,
      crypto.randomUUID()
    );
    await runInDurableObject(stub, async (agent: TestAlarmInitAgent) => {
      const runBroken = (id: number) =>
        agent.sql`SELECT * FROM missing_table WHERE id = ${id}`;

      for (const id of [1, 2]) {
        let error: unknown;
        try {
          runBroken(id);
        } catch (e) {
          error = e;
        }
        expect(error).toBeInstanceOf(SqlError);
        expect((error as SqlError).query).toBe(
          "SELECT * FROM missing_table WHERE id = ?"
        );
        expect((error as SqlError).message).toContain("no such table");
      }
    });
  });

  it("materializes rows via cursor.toArray() instead of cursor iteration", async () => {
    const stub = await getAgentByName(
      env.TestAlarmInitAgent,
      crypto.randomUUID()
    );
    await runInDurableObject(stub, async (agent: TestAlarmInitAgent, state) => {
      const sql = state.storage.sql;
      const origExec = sql.exec.bind(sql);
      const toArraySpy = vi.fn();
      const iteratorSpy = vi.fn();

      sql.exec = ((query: string, ...bindings: SqlStorageValue[]) => {
        const cursor = origExec(query, ...bindings);
        const origToArray = cursor.toArray.bind(cursor);
        const origIterator = cursor[Symbol.iterator].bind(cursor);
        cursor.toArray = () => {
          toArraySpy();
          return origToArray();
        };
        cursor[Symbol.iterator] = () => {
          iteratorSpy();
          return origIterator();
        };
        return cursor;
      }) as typeof sql.exec;

      try {
        const rows = agent.sql<{
          n: number;
        }>`SELECT ${1} AS n UNION ALL SELECT ${2} AS n`;
        expect(rows).toEqual([{ n: 1 }, { n: 2 }]);
        expect(toArraySpy).toHaveBeenCalledTimes(1);
        expect(iteratorSpy).not.toHaveBeenCalled();
      } finally {
        sql.exec = origExec;
      }
    });
  });
});
