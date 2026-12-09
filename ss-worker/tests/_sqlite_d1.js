// A real SQLite database behind D1's prepare/bind/first/all/run interface,
// so SQL the Worker sends to D1 is tested for real rather than against a mock
// that pattern-matches query strings. Returns null when node:sqlite isn't
// available (Node < 22.13), and callers skip.

export async function createSqliteD1() {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    return null;
  }
  const db = new DatabaseSync(':memory:');
  const norm = v => (v === undefined ? null : v);
  return {
    _db: db,
    prepare(sql) {
      let args = [];
      const stmt = {
        bind(...a) {
          args = a.map(norm);
          return stmt;
        },
        async first() {
          return db.prepare(sql).get(...args) ?? null;
        },
        async all() {
          return { results: db.prepare(sql).all(...args) };
        },
        async run() {
          db.prepare(sql).run(...args);
          return { success: true };
        }
      };
      return stmt;
    }
  };
}
