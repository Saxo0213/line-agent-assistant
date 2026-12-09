import { describe, expect, it } from 'vitest';
import { AuditRepository } from './audit-repository.js';
import { createTestDatabase } from './test-database.js';

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;

database('worker_start audit reason auto_restart', () => {
  it('accepts the reason code auto_restart and still rejects an unknown reason code', async () => {
    const { pool, close } = await createTestDatabase();
    try {
      await new AuditRepository(pool).append({ action: 'worker_start', phase: 'requested', initiator: 'system', correlationId: 'auto-restart-1',
        accountId: 'account-a', reasonCode: 'auto_restart', createdAt: '2026-12-09T10:00:00.000Z' });
      const rows = await pool.query<{ code: string }>("SELECT details->>'reason_code' AS code FROM audit_logs WHERE action = 'worker_start'");
      expect(rows.rows).toEqual([{ code: 'auto_restart' }]);
      await expect(pool.query(`INSERT INTO audit_logs(action, actor, details) VALUES
        ('worker_start', 'system', '{"phase":"requested","correlation_id":"bad-reason-1","reason_code":"leaked"}')`)).rejects.toThrow('invalid audit reason code');
    } finally { await close(); }
  });

  it('accepts the line_watchdog action with its reason codes and a trigger detail', async () => {
    const { pool, close } = await createTestDatabase();
    try {
      const audit = new AuditRepository(pool);
      for (const [index, reasonCode] of (['watchdog_relogin', 'watchdog_restart', 'watchdog_limit', 'watchdog_suspended'] as const).entries()) {
        await audit.append({ action: 'line_watchdog', phase: 'observed', initiator: 'system', correlationId: `watchdog-${index}`,
          accountId: 'account-a', reasonCode, createdAt: `2026-12-09T10:00:0${index}.000Z`,
          diagnostic: { operation: 'unknown', stage: 'execute', category: 'unknown', recovery: 'retry', outcome: 'failed', detail: 'trigger:send_unknown' } });
      }
      const rows = await pool.query<{ code: string }>("SELECT details->>'reason_code' AS code FROM audit_logs WHERE action = 'line_watchdog' ORDER BY audit_id");
      expect(rows.rows.map((row) => row.code)).toEqual(['watchdog_relogin', 'watchdog_restart', 'watchdog_limit', 'watchdog_suspended']);
    } finally { await close(); }
  });
});
