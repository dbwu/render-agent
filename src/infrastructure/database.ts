import { readFile, mkdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';

export type Query = <T extends object>(
  sql: string,
  params?: unknown[],
) => Promise<T[]>;
export interface Database {
  query: Query;
  transaction<T>(work: (q: Query) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export async function connect(
  url?: string,
  directory = '.data/postgres',
): Promise<Database> {
  if (url) {
    const pool = new pg.Pool({
      connectionString: url,
      connectionTimeoutMillis: 5000,
    });
    return {
      query: async (sql, args) => (await pool.query(sql, args)).rows,
      async transaction(work) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const result = await work(
            async (sql, args) => (await client.query(sql, args)).rows,
          );
          await client.query('COMMIT');
          return result;
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        } finally {
          client.release();
        }
      },
      close: () => pool.end(),
    };
  }
  if (directory !== 'memory://') await mkdir(directory, { recursive: true });
  const local = new PGlite(directory);
  const installed = await local.query<{
    installed: boolean;
    m5: boolean;
    m6: boolean;
    m3: boolean;
  }>(
    "SELECT to_regclass('render_generation') IS NOT NULL AS installed, to_regclass('render_selected_once') IS NOT NULL AS m5, to_regclass('render_delivery') IS NOT NULL AS m6, to_regclass('render_job_pending') IS NOT NULL AS m3",
  );
  const state = installed.rows[0]!;
  if (!state.m3)
    await local.transaction(async (tx) => {
      const applied = state.m6 ? 5 : state.m5 ? 4 : state.installed ? 3 : 0;
      for (const migration of ['001', '002', '003', '004', '005', '006'].slice(
        applied,
      ))
        await tx.exec(
          await readFile(
            new URL(
              `../../schemas/render-service/changelog/${migration}.sql`,
              import.meta.url,
            ),
            'utf8',
          ),
        );
    });
  return {
    query: async <T extends object>(sql: string, args?: unknown[]) =>
      (await local.query<T>(sql, args)).rows,
    transaction: (work) =>
      local.transaction((tx) =>
        work(
          async <T extends object>(sql: string, args?: unknown[]) =>
            (await tx.query<T>(sql, args)).rows,
        ),
      ),
    close: () => local.close(),
  };
}
