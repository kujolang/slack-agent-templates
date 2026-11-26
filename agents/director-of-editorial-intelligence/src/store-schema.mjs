export const schema=`
    CREATE TABLE IF NOT EXISTS entity (
      kind TEXT NOT NULL, scope TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY(kind,scope,id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS event (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, workspace TEXT NOT NULL, thread TEXT NOT NULL,
      id TEXT UNIQUE NOT NULL, source TEXT NOT NULL, occurrence TEXT NOT NULL,
      hash TEXT NOT NULL, created INTEGER NOT NULL, value TEXT NOT NULL,
      UNIQUE(workspace,source,occurrence)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS event_workspace_seq ON event(workspace,seq);
    CREATE TABLE IF NOT EXISTS delivery (
      id TEXT PRIMARY KEY, workspace TEXT NOT NULL, connection TEXT NOT NULL, eventId TEXT NOT NULL,
      thread TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      due INTEGER NOT NULL, result TEXT, FOREIGN KEY(eventId) REFERENCES event(id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX IF NOT EXISTS delivery_due ON delivery(state,due,connection);
`;
