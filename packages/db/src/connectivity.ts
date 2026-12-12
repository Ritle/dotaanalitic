import pg from 'pg';

/** Give each probe a fresh connection with its own deadlines and socket lifecycle. */
export async function checkDatabaseConnection(connectionString: string): Promise<boolean> {
  let client: pg.Client | undefined;
  let connectionFailed = false;
  try {
    client = new pg.Client({
      connectionString,
      connectionTimeoutMillis: 1000,
      query_timeout: 1000
    });
    client.on('error', () => { connectionFailed = true; });
    await client.connect();
    await client.query('SELECT 1');
  } catch {
    connectionFailed = true;
  } finally {
    await client?.end().catch(() => { connectionFailed = true; });
  }
  return !connectionFailed;
}
