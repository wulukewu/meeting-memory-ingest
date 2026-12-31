// @ts-expect-error Node 22 測試專用，Worker 不載入 Node 型別。
import { DatabaseSync } from "node:sqlite";

// 用實際的唯一鍵、條件更新及交易重現排程與回呼之間的競爭。
export const db = new DatabaseSync(":memory:");
function prepare(sql: string) {
  let values: unknown[] = [];
  return {
    bind(...bound: unknown[]) { values = bound; return this; },
    run: () => ({ meta: db.prepare(sql).run(...values) }),
    first: () => db.prepare(sql).get(...values) ?? null,
    all: () => ({ results: db.prepare(sql).all(...values) }),
  };
}

export const QUEUE_DB = {
  prepare,
  batch: async (statements: ReturnType<typeof prepare>[]) => {
    db.exec("BEGIN");
    try {
      const result = statements.map((stmt) => stmt.run());
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  },
};
