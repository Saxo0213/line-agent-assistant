import { describe, expect, it } from 'vitest';
import type { ClaimedLineDelivery } from '../../../../../packages/database/src/agent-repository.js';
import { DeliveryService, splitDeliveryText } from './delivery-service.js';
import { createOperationalAudit, type AuditEvent } from './operational-audit.js';

describe('delivery composition', () => {
  it('persists separate failures for distinct jobs with their worker request identities', async () => {
    const stored: AuditEvent[] = [];
    const audit = createOperationalAudit({ append: async (event) => { stored.push(event); }, appendFallback: async () => {}, logSinkState() {} });
    const service = new DeliveryService({
      async getJob(jobId) { return { jobId, accountId: 'account', chatType: 'group', chatId: 'chat', provider: 'codex', prompt: 'private-prompt',
        workspacePath: 'C:\\private-path', generation: 0, status: 'completed', sourceType: 'line', sourceMessageId: 'm', sourceRequestId: null, creationEpoch: 4 }; },
      async listDeliveries(jobId) { return [{ deliveryId: 'd', jobId, partIndex: 0, text: 'private-message', idempotencyKey: jobId,
        status: 'pending', lineMessageId: null }]; },
      async claimLineDelivery(jobId) { return { deliveryId: 'd', jobId, partIndex: 0, text: 'private-message', idempotencyKey: jobId,
        status: 'sending', lineMessageId: null, accountId: 'account', chatType: 'group', chatId: 'chat', controlEpoch: 4 }; },
      async markDeliveryUnknown() { return true; }, async markDeliverySent() { return true; },
    }, {
      async binding() { return { accountId: 'account', workerInstanceId: 'worker', controlEpoch: 4, mode: 'ACTIVE_CONTROL' }; },
      async send() { throw new Error('private-exception'); },
    }, async () => true, (diagnostic, identity) => { audit.failure(diagnostic, identity); });
    await service.deliverCompletedJob('job-a'); await service.deliverCompletedJob('job-b');
    await audit.flush();
    expect(stored).toHaveLength(2);
    expect(stored).toMatchObject([{ jobId: 'job-a', accountId: 'account', workerInstanceId: 'worker', requestId: expect.any(String) },
      { jobId: 'job-b', accountId: 'account', workerInstanceId: 'worker', requestId: expect.any(String) }]);
    expect(stored[0]?.correlationId).not.toBe(stored[1]?.correlationId);
    expect(JSON.stringify(stored)).not.toMatch(/private-prompt|private-path|private-message|private-exception/);
    await service.shutdown();
  });
  it('sendInterim commits the send-attempt marker before the send, and does not send when the marker fails', async () => {
    const order: string[] = [];
    let markerFails = false;
    const repository = {
      async getJob() { return { jobId: 'j', accountId: 'account', chatType: 'direct' as const, chatId: 'chat', provider: 'codex' as const, prompt: 'work',
        workspacePath: 'C:\\trusted', generation: 0, status: 'running' as const, sourceType: 'line' as const, sourceMessageId: 'm', sourceRequestId: null, creationEpoch: 4 }; },
      async listDeliveries() { return []; }, async claimLineDelivery() { return null; },
      async markDeliveryUnknown() { return true; }, async markDeliverySent() { return true; },
      async markJobSendTried() { order.push('marker'); if (markerFails) throw new Error('marker failed'); },
    };
    const service = new DeliveryService(repository, {
      async binding() { return { accountId: 'account', workerInstanceId: 'instance', controlEpoch: 4, mode: 'ACTIVE_CONTROL' as const }; },
      async send(command) { order.push('send'); return { type: 'sendResult' as const, accountId: 'account', workerInstanceId: 'instance', controlEpoch: 4,
        requestId: command.requestId, status: 'unknown' as const, messageId: null, error: null }; },
    });
    // An unknown result still leaves the marker that was committed before the send.
    expect(await service.sendInterim('j', 'first part', true)).toBe(false);
    expect(order).toEqual(['marker', 'send']);
    markerFails = true;
    expect(await service.sendInterim('j', 'second part', false)).toBe(false);
    expect(order).toEqual(['marker', 'send', 'marker']);
    await service.shutdown();
  });

  it('sendInterim: an Output Gate drop sends nothing, sets no marker and is told apart from a failure; send goes on', async () => {
    const order: string[] = [];
    let decision: 'send' | 'drop' = 'drop';
    const repository = {
      async getJob() { return { jobId: 'j', accountId: 'account', chatType: 'direct' as const, chatId: 'chat', provider: 'codex' as const, prompt: 'work',
        workspacePath: 'C:\\trusted', generation: 0, status: 'running' as const, sourceType: 'line' as const, sourceMessageId: 'm', sourceRequestId: null, creationEpoch: 4 }; },
      async listDeliveries() { return []; }, async claimLineDelivery() { return null; },
      async markDeliveryUnknown() { return true; }, async markDeliverySent() { return true; },
      async markJobSendTried() { order.push('marker'); },
    };
    const gate = { async check(jobId: string) { order.push(`gate:${jobId}`); return decision; } };
    const service = new DeliveryService(repository, {
      async binding() { return { accountId: 'account', workerInstanceId: 'instance', controlEpoch: 4, mode: 'ACTIVE_CONTROL' as const }; },
      async send(command) { order.push('send'); return { type: 'sendResult' as const, accountId: 'account', workerInstanceId: 'instance', controlEpoch: 4,
        requestId: command.requestId, status: 'sent' as const, messageId: 'line-1', error: null }; },
    }, async () => true, undefined, undefined, gate);
    expect(await service.sendInterimOutcome('j', 'text', true)).toBe('dropped');
    expect(await service.sendInterim('j', 'text', true)).toBe(false);
    expect(order).toEqual(['gate:j', 'gate:j']);
    decision = 'send';
    expect(await service.sendInterimOutcome('j', 'text', true)).toBe('sent');
    expect(order.slice(2)).toEqual(['gate:j', 'marker', 'send']);
    await service.shutdown();
  });

  it('splits long output deterministically and balances code fences', () => {
    const source = '```ts\n' + 'x'.repeat(120) + '\n```';
    const parts = splitDeliveryText(source, 60);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((part) => part.length <= 60)).toBe(true);
    expect(parts.every((part) => (part.match(/```/g) ?? []).length % 2 === 0)).toBe(true);
    expect(parts.join('').replaceAll('【接續】\n', '').replaceAll('```ts\n', '').replaceAll('\n```', '')).toContain('x'.repeat(120));
  });
  it('balances a code fence embedded between prose sections', () => {
    const parts = splitDeliveryText('before\n```ts\n' + 'x'.repeat(120) + '\n```\nafter', 60);
    expect(parts.every((part) => part.length <= 60)).toBe(true);
    expect(parts.every((part) => (part.match(/```/g) ?? []).length % 2 === 0)).toBe(true);
  });
  it('uses authoritative delivery key, serializes sends per account and never retries unknown', async () => {
    const claimed: ClaimedLineDelivery = { deliveryId: 'd', jobId: 'j', partIndex: 0, text: 'answer', idempotencyKey: 'j:0',
      status: 'sending', lineMessageId: null, accountId: 'account', chatType: 'group', chatId: 'real-chat', controlEpoch: 4 };
    let claimCount = 0; let unknownCount = 0;
    const repository = {
      async getJob() { return { jobId: 'j', accountId: 'account', chatType: 'group' as const, chatId: 'real-chat',
        provider: 'codex' as const, prompt: 'work', workspacePath: 'C:\\trusted', generation: 0, status: 'completed' as const,
        sourceType: 'line' as const, sourceMessageId: 'm', sourceRequestId: null, creationEpoch: 4 }; },
      async listDeliveries() { return [{ ...claimed, status: 'pending' as const }]; },
      async claimLineDelivery() { claimCount++; return claimCount === 1 ? claimed : null; },
      async markDeliveryUnknown() { unknownCount++; return true; }, async markDeliverySent() { throw new Error('must not mark sent'); },
    };
    const commands: unknown[] = [];
    const service = new DeliveryService(repository, {
      async binding() { return { accountId: 'account', workerInstanceId: 'instance', controlEpoch: 4, mode: 'ACTIVE_CONTROL' as const }; },
      async send(command) { commands.push(command); return { type: 'sendResult' as const, accountId: 'account', workerInstanceId: 'instance', controlEpoch: 4,
        requestId: command.requestId, status: 'unknown' as const, messageId: null, error: null }; },
    });
    await service.deliverCompletedJob('j');
    await service.deliverCompletedJob('j');
    expect(commands).toMatchObject([{ type: 'sendText', accountId: 'account', chatType: 'group', chatId: 'real-chat', text: 'answer' }]);
    expect(unknownCount).toBe(1);
  });

  it('retries durable pending delivery after a worker binding appears', async () => {
    const claimed: ClaimedLineDelivery = { deliveryId: 'd', jobId: 'j', partIndex: 0, text: 'answer', idempotencyKey: 'j:0',
      status: 'sending', lineMessageId: null, accountId: 'account', chatType: 'group', chatId: 'real-chat', controlEpoch: 4 };
    let binding: { accountId: string; workerInstanceId: string; controlEpoch: number; mode: 'ACTIVE_CONTROL' } | null = null;
    let deliveryStatus: 'pending' | 'sent' = 'pending'; let sendCalls = 0;
    const repository = {
      async getJob() { return { jobId: 'j', accountId: 'account', chatType: 'group' as const, chatId: 'real-chat',
        provider: 'codex' as const, prompt: 'work', workspacePath: 'C:\\trusted', generation: 0, status: 'completed' as const,
        sourceType: 'line' as const, sourceMessageId: 'm', sourceRequestId: null, creationEpoch: 4 }; },
      async listDeliveries() { return [{ ...claimed, status: deliveryStatus }]; },
      async listPendingLineDeliveryJobs(accountId: string) { return accountId === 'account' && deliveryStatus === 'pending' ? ['j'] : []; },
      async claimLineDelivery() { return deliveryStatus === 'pending' ? claimed : null; },
      async markDeliveryUnknown() { throw new Error('binding recovery must not mark unknown'); },
      async markDeliverySent() { deliveryStatus = 'sent'; return true; },
    };
    const service = new DeliveryService(repository, {
      async binding() { return binding; },
      async send(command) {
        sendCalls++;
        return { type: 'sendResult' as const, accountId: 'account', workerInstanceId: command.workerInstanceId,
          controlEpoch: command.controlEpoch, requestId: command.requestId, status: 'sent' as const, messageId: 'line-message', error: null };
      },
    });

    await service.deliverCompletedJob('j');
    binding = { accountId: 'account', workerInstanceId: 'instance', controlEpoch: 4, mode: 'ACTIVE_CONTROL' };
    await service.recoverPending('account');

    expect(sendCalls).toBe(1);
    expect(deliveryStatus).toBe('sent');
  });

  it('claims no delivery while the restart gate is closed, and scans all pending deliveries when it opens', async () => {
    let status: 'pending' | 'sent' = 'pending'; let claims = 0;
    const claimed: ClaimedLineDelivery = { deliveryId: 'd', jobId: 'j', partIndex: 0, text: 'answer', idempotencyKey: 'j:0',
      status: 'sending', lineMessageId: null, accountId: 'account', chatType: 'group', chatId: 'real-chat', controlEpoch: 4 };
    const repository = {
      async getJob() { return { jobId: 'j', accountId: 'account', chatType: 'group' as const, chatId: 'real-chat',
        provider: 'codex' as const, prompt: 'work', workspacePath: 'C:\\trusted', generation: 0, status: 'completed' as const,
        sourceType: 'line' as const, sourceMessageId: 'm', sourceRequestId: null, creationEpoch: 4 }; },
      async listDeliveries() { return [{ ...claimed, status }]; },
      async listPendingLineDeliveryJobs(_account: string | undefined, after: string | undefined) { return status === 'pending' && !after ? ['j'] : []; },
      async claimLineDelivery() { claims++; return status === 'pending' ? claimed : null; },
      async markDeliveryUnknown() { return true; },
      async markDeliverySent() { status = 'sent'; return true; },
    };
    const service = new DeliveryService(repository, {
      async binding() { return { accountId: 'account', workerInstanceId: 'instance', controlEpoch: 4, mode: 'ACTIVE_CONTROL' as const }; },
      async send(command) {
        return { type: 'sendResult' as const, accountId: 'account', workerInstanceId: command.workerInstanceId,
          controlEpoch: command.controlEpoch, requestId: command.requestId, status: 'sent' as const, messageId: 'line-message', error: null };
      },
    });
    service.closeGate();
    await service.recoverPending('account');
    await service.deliverCompletedJob('j');
    expect(claims).toBe(0);
    service.openGate();
    const isSent = (): boolean => status === ('sent' as string);
    for (let tries = 0; tries < 50 && !isSent(); tries++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(isSent()).toBe(true);
    await service.shutdown();
  });

  it('does not claim a pending delivery until the worker acknowledges ACTIVE_CONTROL', async () => {
    const claimed: ClaimedLineDelivery = { deliveryId: 'd', jobId: 'j', partIndex: 0, text: 'answer', idempotencyKey: 'j:0',
      status: 'sending', lineMessageId: null, accountId: 'account', chatType: 'group', chatId: 'real-chat', controlEpoch: 4 };
    let acknowledged = false;
    let status: 'pending' | 'sending' | 'sent' = 'pending';
    let claimCalls = 0;
    const repository = {
      async getJob() { return { jobId: 'j', accountId: 'account', chatType: 'group' as const, chatId: 'real-chat',
        provider: 'codex' as const, prompt: 'work', workspacePath: 'C:\\trusted', generation: 0, status: 'completed' as const,
        sourceType: 'line' as const, sourceMessageId: 'm', sourceRequestId: null, creationEpoch: 4 }; },
      async listDeliveries() { return [{ ...claimed, status }]; },
      async listPendingLineDeliveryJobs() { return status === 'pending' ? ['j'] : []; },
      async claimLineDelivery() { claimCalls++; status = 'sending'; return claimed; },
      async markDeliveryUnknown() { throw new Error('pre-ack must not claim'); },
      async markDeliverySent() { status = 'sent'; return true; },
    };
    let sendCalls = 0;
    const service = new DeliveryService(repository, {
      async binding() { return { accountId: 'account', workerInstanceId: 'instance', controlEpoch: 4, mode: 'ACTIVE_CONTROL' as const }; },
      async waitModeAck() { return acknowledged; },
      async send(command) { sendCalls++; return { type: 'sendResult' as const, accountId: 'account', workerInstanceId: command.workerInstanceId,
        controlEpoch: command.controlEpoch, requestId: command.requestId, status: 'sent' as const, messageId: 'line-message', error: null }; },
    });

    await service.recoverPending('account');
    expect({ status, claimCalls, sendCalls }).toEqual({ status: 'pending', claimCalls: 0, sendCalls: 0 });
    acknowledged = true;
    await service.recoverPending('account');
    expect({ status, claimCalls, sendCalls }).toEqual({ status: 'sent', claimCalls: 1, sendCalls: 1 });
  });

  it('coalesces recovery bursts, batches scans and drains owned work on shutdown', async () => {
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
    const scanCalls = new Map<string, number>();
    let activeScans = 0;
    let maxActiveScans = 0;
    let releaseSend!: () => void;
    const sendGate = new Promise<void>((resolve) => { releaseSend = resolve; });
    let includeJob = false;
    let activeSends = 0;
    let maxActiveSends = 0;
    let sendCalls = 0;
    let announceSend!: () => void;
    const sendStarted = new Promise<void>((resolve) => { announceSend = resolve; });
    const repository = {
      async getJob(jobId: string) { return { jobId, accountId: jobId.startsWith('a-') ? 'a' : 'b', chatType: 'group' as const, chatId: 'chat',
        provider: 'codex' as const, prompt: 'work', workspacePath: 'C:\\trusted', generation: 0, status: 'completed' as const,
        sourceType: 'line' as const, sourceMessageId: 'm', sourceRequestId: null, creationEpoch: 4 }; },
      async listDeliveries(jobId: string) { return [{ deliveryId: jobId, jobId, partIndex: 0, text: 'answer', idempotencyKey: `${jobId}:0`,
        status: 'pending' as const, lineMessageId: null }]; },
      async listPendingLineDeliveryJobs(accountId: string, afterJobId?: string, limit = 32) {
        scanCalls.set(accountId, (scanCalls.get(accountId) ?? 0) + 1);
        activeScans++; maxActiveScans = Math.max(maxActiveScans, activeScans);
        try {
          if (accountId === 'a' && !afterJobId) await gateA;
          return afterJobId || !includeJob ? [] : [{ job_id: `${accountId}-job` }].slice(0, limit).map((row) => row.job_id);
        } finally { activeScans--; }
      },
      async claimLineDelivery(jobId: string) { return { deliveryId: jobId, jobId, partIndex: 0, text: 'answer', idempotencyKey: `${jobId}:0`,
        status: 'sending' as const, lineMessageId: null, accountId: jobId.startsWith('a-') ? 'a' : 'b', chatType: 'group' as const, chatId: 'chat', controlEpoch: 4 }; },
      async markDeliveryUnknown() { return true; }, async markDeliverySent() { return true; },
    };
    const service = new DeliveryService(repository, {
      async binding(accountId) { return { accountId, workerInstanceId: `worker-${accountId}`, controlEpoch: 4, mode: 'ACTIVE_CONTROL' as const }; },
      async send(_command, signal) {
        sendCalls++; activeSends++; maxActiveSends = Math.max(maxActiveSends, activeSends);
        announceSend();
        try {
          await new Promise<void>((resolve, reject) => {
            const abort = () => reject(new Error('cancelled'));
            signal?.addEventListener('abort', abort, { once: true });
            sendGate.then(resolve, reject);
          });
          throw new Error('send should be cancelled at shutdown');
        } finally { activeSends--; }
      },
    });

    const a = service.recoverPending('a');
    const repeated = Array.from({ length: 100 }, () => service.recoverPending('a'));
    const b = service.recoverPending('b');
    await expect(b).resolves.toBeUndefined();
    expect(scanCalls.get('b')).toBe(1);
    releaseA();
    await Promise.all([a, ...repeated]);
    expect(scanCalls.get('a')).toBe(2);
    expect(maxActiveScans).toBeLessThanOrEqual(2);

    includeJob = true;
    const shutdownScan = service.recoverPending('b');
    await sendStarted;
    const shutdown = service.shutdown();
    await Promise.all([shutdownScan, shutdown]);
    releaseSend();
    expect({ sendCalls, maxActiveSends }).toEqual({ sendCalls: 1, maxActiveSends: 1 });
  });

  it('retains overflowed distinct-account recovery with one bounded global scan', async () => {
    let releaseScans!: () => void;
    const scansGate = new Promise<void>((resolve) => { releaseScans = resolve; });
    let announceInitialScans!: () => void;
    const initialScansStarted = new Promise<void>((resolve) => { announceInitialScans = resolve; });
    const scannedAccounts = new Set<string>();
    let activeScans = 0;
    let maxActiveScans = 0;
    const repository = {
      async listPendingLineDeliveryJobs(accountId?: string) {
        scannedAccounts.add(accountId ?? '*');
        activeScans++;
        maxActiveScans = Math.max(maxActiveScans, activeScans);
        if (activeScans === 4) announceInitialScans();
        try { if (accountId !== undefined) await scansGate; return []; }
        finally { activeScans--; }
      },
    };
    const service = new DeliveryService(repository as never, {} as never);
    const requests = Array.from({ length: 100 }, (_, index) => service.recoverPending(`account-${index}`));

    await initialScansStarted;
    releaseScans();
    await Promise.all(requests);

    expect(scannedAccounts.has('*')).toBe(true);
    expect(maxActiveScans).toBeLessThanOrEqual(4);
    await service.shutdown();
  });

  it('rediscovers deferred send-account overflow after bounded per-account reservations fill', async () => {
    let releaseSends!: () => void;
    const sendsGate = new Promise<void>((resolve) => { releaseSends = resolve; });
    let announceInitialSends!: () => void;
    const initialSendsStarted = new Promise<void>((resolve) => { announceInitialSends = resolve; });
    let announceWildcardScan!: () => void;
    const wildcardScanStarted = new Promise<void>((resolve) => { announceWildcardScan = resolve; });
    const jobs = new Map<string, 'pending' | 'sent'>();
    let activeSends = 0;
    let maxActiveSends = 0;
    const repository = {
      async getJob(jobId: string) {
        return { jobId, accountId: jobId, chatType: 'direct' as const, chatId: 'chat', provider: 'codex' as const,
          prompt: 'work', workspacePath: 'C:\\trusted', generation: 0, status: 'completed' as const,
          sourceType: 'line' as const, sourceMessageId: jobId, sourceRequestId: null, creationEpoch: 4 };
      },
      async listDeliveries(jobId: string) {
        return [{ deliveryId: jobId, jobId, partIndex: 0, text: 'answer', idempotencyKey: `${jobId}:0`,
          status: jobs.get(jobId) === 'sent' ? 'sent' as const : 'pending' as const, lineMessageId: null }];
      },
      async claimLineDelivery(jobId: string) {
        if (jobs.get(jobId) === 'sent') return null;
        jobs.set(jobId, 'sent');
        return { deliveryId: jobId, jobId, partIndex: 0, text: 'answer', idempotencyKey: `${jobId}:0`, status: 'sending' as const,
          lineMessageId: null, accountId: jobId, chatType: 'direct' as const, chatId: 'chat', controlEpoch: 4 };
      },
      async markDeliverySent() { return true; },
      async markDeliveryUnknown() { return true; },
      async listPendingLineDeliveryJobs(accountId?: string) { if (!accountId) announceWildcardScan(); return []; },
    };
    const service = new DeliveryService(repository as never, {
      async binding(accountId: string) { return { accountId, workerInstanceId: `worker-${accountId}`, controlEpoch: 4, mode: 'ACTIVE_CONTROL' as const }; },
      async send(command: { accountId: string }) {
        activeSends++;
        maxActiveSends = Math.max(maxActiveSends, activeSends);
        if (activeSends === 4) announceInitialSends();
        try {
          await sendsGate;
          return { type: 'sendResult' as const, accountId: command.accountId, workerInstanceId: `worker-${command.accountId}`,
            controlEpoch: 4, requestId: 'request', status: 'sent' as const, messageId: 'line-id', error: null };
        } finally { activeSends--; }
      },
    });
    const jobsToDeliver = Array.from({ length: 100 }, (_, index) => `send-account-${index}`);
    const deliveries = Promise.all(jobsToDeliver.map((jobId) => {
      jobs.set(jobId, 'pending');
      return service.deliverCompletedJob(jobId);
    }));

    await initialSendsStarted;
    releaseSends();
    await deliveries;
    await wildcardScanStarted;

    expect(maxActiveSends).toBeLessThanOrEqual(4);
    await service.shutdown();
  });

  it('continues past offline deferred accounts and actually delivers later ready accounts', async () => {
    let releaseHeldSends!: () => void;
    const heldSends = new Promise<void>((resolve) => { releaseHeldSends = resolve; });
    let announceInitialSends!: () => void;
    const initialSendsStarted = new Promise<void>((resolve) => { announceInitialSends = resolve; });
    let announceAllReadyDelivered!: () => void;
    const allReadyDelivered = new Promise<void>((resolve) => { announceAllReadyDelivered = resolve; });
    const delivered = new Set<string>();
    const scannedAccounts: string[] = [];
    const bindingChecks = new Map<string, number>();
    let activeSends = 0;
    const repository = {
      async getJob(jobId: string) {
        return { jobId, accountId: jobId, chatType: 'direct' as const, chatId: 'chat', provider: 'codex' as const,
          prompt: 'work', workspacePath: 'C:\\trusted', generation: 0, status: 'completed' as const,
          sourceType: 'line' as const, sourceMessageId: jobId, sourceRequestId: null, creationEpoch: 4 };
      },
      async listDeliveries(jobId: string) {
        return [{ deliveryId: jobId, jobId, partIndex: 0, text: 'answer', idempotencyKey: `${jobId}:0`,
          status: 'pending' as const, lineMessageId: null }];
      },
      async claimLineDelivery(jobId: string) {
        return { deliveryId: jobId, jobId, partIndex: 0, text: 'answer', idempotencyKey: `${jobId}:0`, status: 'sending' as const,
          lineMessageId: null, accountId: jobId, chatType: 'direct' as const, chatId: 'chat', controlEpoch: 4 };
      },
      async markDeliverySent(jobId: string) {
        delivered.add(jobId);
        if ([...delivered].filter((value) => value.startsWith('ready-')).length === 4) announceAllReadyDelivered();
        return true;
      },
      async markDeliveryUnknown() { return true; },
      async listPendingLineDeliveryJobs(accountId?: string) {
        scannedAccounts.push(accountId ?? '*');
        return accountId?.startsWith('ready-') ? [accountId] : [];
      },
    };
    const service = new DeliveryService(repository as never, {
      async binding(accountId: string) {
        const checks = (bindingChecks.get(accountId) ?? 0) + 1;
        bindingChecks.set(accountId, checks);
        if (/^offline-/.test(accountId) && checks > 1) return null;
        return { accountId, workerInstanceId: `worker-${accountId}`, controlEpoch: 4, mode: 'ACTIVE_CONTROL' as const };
      },
      async send(command: { accountId: string; workerInstanceId: string; requestId: string }) {
        if (/^held-/.test(command.accountId)) {
          activeSends++;
          if (activeSends === 4) announceInitialSends();
          try { await heldSends; }
          finally { activeSends--; }
        }
        return { type: 'sendResult' as const, accountId: command.accountId, workerInstanceId: command.workerInstanceId,
          controlEpoch: 4, requestId: command.requestId, status: 'sent' as const, messageId: `line-${command.accountId}`, error: null };
      },
    });
    const jobIds = [
      ...Array.from({ length: 4 }, (_, index) => `held-${index}`),
      ...Array.from({ length: 4 }, (_, index) => `offline-${index}`),
      ...Array.from({ length: 4 }, (_, index) => `ready-${index}`),
    ];
    const heldCalls = jobIds.slice(0, 4).map((jobId) => service.deliverCompletedJob(jobId));
    await initialSendsStarted;
    for (const jobId of jobIds.slice(4)) await service.deliverCompletedJob(jobId);
    releaseHeldSends();
    await Promise.all(heldCalls);
    let readinessTimeout!: ReturnType<typeof setTimeout>;
    const readyDelivered = await Promise.race([
      allReadyDelivered.then(() => true),
      new Promise<boolean>((resolve) => { readinessTimeout = setTimeout(() => resolve(false), 1000); }),
    ]);
    clearTimeout(readinessTimeout);

    expect(scannedAccounts).toEqual(expect.arrayContaining(['offline-0', 'offline-1', 'offline-2', 'offline-3']));
    expect([...delivered].filter((jobId) => jobId.startsWith('ready-')).sort()).toEqual(['ready-0', 'ready-1', 'ready-2', 'ready-3']);
    expect(readyDelivered).toBe(true);
    await service.shutdown();
  });

  it('advances deferred account recovery past empty and unready scopes after sends drain', async () => {
    let releaseBaseSends!: () => void;
    const baseSendGate = new Promise<void>((resolve) => { releaseBaseSends = resolve; });
    let releaseReadySend!: () => void;
    const readySendGate = new Promise<void>((resolve) => { releaseReadySend = resolve; });
    let announceBaseSends!: () => void;
    const baseSendsStarted = new Promise<void>((resolve) => { announceBaseSends = resolve; });
    let announceReadySend!: () => void;
    const readySendStarted = new Promise<void>((resolve) => { announceReadySend = resolve; });
    const deferredAccounts = ['empty-first', 'unready-second', 'empty-third', 'empty-fourth', 'ready-last'];
    const jobAccount = new Map<string, string>();
    const scans: string[] = [];
    let baseSendCount = 0;
    let unready = false;
    const sentJobs = new Set<string>();
    const repository = {
      async getJob(jobId: string) {
        const accountId = jobAccount.get(jobId)!;
        return { jobId, accountId, chatType: 'direct' as const, chatId: accountId, provider: 'codex' as const,
          prompt: 'work', workspacePath: 'C:\\trusted', generation: 0, status: 'completed' as const,
          sourceType: 'line' as const, sourceMessageId: jobId, sourceRequestId: null, creationEpoch: 4 };
      },
      async listDeliveries(jobId: string) {
        return [{ deliveryId: jobId, jobId, partIndex: 0, text: 'answer', idempotencyKey: `${jobId}:0`,
          status: sentJobs.has(jobId) ? 'sent' as const : 'pending' as const, lineMessageId: null }];
      },
      async claimLineDelivery(jobId: string) {
        const accountId = jobAccount.get(jobId)!;
        if (sentJobs.has(jobId)) return null;
        sentJobs.add(jobId);
        return { deliveryId: jobId, jobId, partIndex: 0, text: 'answer', idempotencyKey: `${jobId}:0`, status: 'sending' as const,
          lineMessageId: null, accountId, chatType: 'direct' as const, chatId: accountId, controlEpoch: 4 };
      },
      async markDeliverySent() { return true; }, async markDeliveryUnknown() { return true; },
      async listPendingLineDeliveryJobs(accountId?: string) {
        if (!accountId) return [];
        scans.push(accountId);
        if (accountId.startsWith('empty-')) return [];
        return [`job-${accountId}`];
      },
    };
    const service = new DeliveryService(repository as never, {
      async binding(accountId: string) {
        if (accountId === 'unready-second' && unready) return null;
        return { accountId, workerInstanceId: `worker-${accountId}`, controlEpoch: 4, mode: 'ACTIVE_CONTROL' as const };
      },
      async send(command: { accountId: string; workerInstanceId: string; controlEpoch: number; requestId: string }) {
        if (command.accountId.startsWith('base-')) {
          baseSendCount++;
          if (baseSendCount === 4) announceBaseSends();
          await baseSendGate;
        } else if (command.accountId === 'ready-last') {
          announceReadySend();
          await readySendGate;
        }
        return { type: 'sendResult' as const, accountId: command.accountId, workerInstanceId: command.workerInstanceId,
          controlEpoch: command.controlEpoch, requestId: command.requestId, status: 'sent' as const, messageId: 'line-id', error: null };
      },
    });
    const baseJobs = Array.from({ length: 4 }, (_, index) => `job-base-${index}`);
    for (const jobId of baseJobs) jobAccount.set(jobId, jobId.replace('job-', ''));
    const basePromises = baseJobs.map((jobId) => service.deliverCompletedJob(jobId));
    const baseStartedOnTime = await Promise.race([baseSendsStarted.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 250))]);
    expect({ baseStartedOnTime, baseSendCount }).toEqual({ baseStartedOnTime: true, baseSendCount: 4 });
    for (const accountId of deferredAccounts) jobAccount.set(`job-${accountId}`, accountId);
    await Promise.all(deferredAccounts.map((accountId) => service.deliverCompletedJob(`job-${accountId}`)));
    unready = true;

    releaseBaseSends();
    await Promise.all(basePromises);
    const readyStartedOnTime = await Promise.race([readySendStarted.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 250))]);
    expect(readyStartedOnTime).toBe(true);
    expect(scans).toEqual(deferredAccounts);
    releaseReadySend();
    await service.shutdown();
  });

  it('does not rescan an account with an active send and resumes its deferred job when that send releases', async () => {
    let releaseA1!: () => void;
    let releaseB1!: () => void;
    let announceA1!: () => void;
    let announceB1!: () => void;
    let announceA2!: () => void;
    const a1Gate = new Promise<void>((resolve) => { releaseA1 = resolve; });
    const b1Gate = new Promise<void>((resolve) => { releaseB1 = resolve; });
    const a1Started = new Promise<void>((resolve) => { announceA1 = resolve; });
    const b1Started = new Promise<void>((resolve) => { announceB1 = resolve; });
    const a2Started = new Promise<void>((resolve) => { announceA2 = resolve; });
    const jobs = new Map([['a1', 'account-a'], ['a2', 'account-a'], ['b1', 'account-b']]);
    const sent = new Set<string>();
    let accountAScans = 0;
    const repository = {
      async getJob(jobId: string) {
        const accountId = jobs.get(jobId)!;
        return { jobId, accountId, chatType: 'direct' as const, chatId: jobId, provider: 'codex' as const,
          prompt: 'work', workspacePath: 'C:\\trusted', generation: 0, status: 'completed' as const,
          sourceType: 'line' as const, sourceMessageId: jobId, sourceRequestId: null, creationEpoch: 4 };
      },
      async listDeliveries(jobId: string) {
        return [{ deliveryId: jobId, jobId, partIndex: 0, text: 'answer', idempotencyKey: `${jobId}:0`,
          status: sent.has(jobId) ? 'sent' as const : 'pending' as const, lineMessageId: null }];
      },
      async claimLineDelivery(jobId: string) {
        if (sent.has(jobId)) return null;
        sent.add(jobId);
        const accountId = jobs.get(jobId)!;
        return { deliveryId: jobId, jobId, partIndex: 0, text: 'answer', idempotencyKey: `${jobId}:0`, status: 'sending' as const,
          lineMessageId: null, accountId, chatType: 'direct' as const, chatId: jobId, controlEpoch: 4 };
      },
      async markDeliverySent() { return true; }, async markDeliveryUnknown() { return true; },
      async listPendingLineDeliveryJobs(accountId?: string) {
        if (accountId === 'account-a') {
          accountAScans++;
          await new Promise((resolve) => setTimeout(resolve, 1));
          return sent.has('a2') ? [] : ['a2'];
        }
        return [];
      },
    };
    const service = new DeliveryService(repository as never, {
      async binding(accountId: string) { return { accountId, workerInstanceId: `worker-${accountId}`, controlEpoch: 4, mode: 'ACTIVE_CONTROL' as const }; },
      async send(command: { accountId: string; workerInstanceId: string; controlEpoch: number; requestId: string; chatId: string }) {
        if (command.chatId === 'a1') { announceA1(); await a1Gate; }
        if (command.chatId === 'b1') { announceB1(); await b1Gate; }
        if (command.chatId === 'a2') announceA2();
        return { type: 'sendResult' as const, accountId: command.accountId, workerInstanceId: command.workerInstanceId,
          controlEpoch: command.controlEpoch, requestId: command.requestId, status: 'sent' as const, messageId: 'line-id', error: null };
      },
    });

    const a1 = service.deliverCompletedJob('a1');
    await a1Started;
    await service.deliverCompletedJob('a2');
    const b1 = service.deliverCompletedJob('b1');
    await b1Started;
    releaseB1();
    await b1;
    await new Promise((resolve) => setTimeout(resolve, 25));
    const scansWhileA1Active = accountAScans;
    releaseA1();
    await a1;
    await a2Started;
    await service.shutdown();

    expect(scansWhileA1Active).toBe(0);
    expect(accountAScans).toBeGreaterThan(0);
  });
});

describe('delivery mentions', () => {
  const memberMid = `u${'1'.repeat(32)}`;
  const selfMid = `u${'f'.repeat(32)}`;
  async function run(chatType: 'direct' | 'group' | 'room' | 'thread', text: string, options: {
    members?: Array<{ mid: string; name: string }>; lookupFails?: boolean; withLookup?: boolean; sender?: string; partIndex?: number;
    threadParent?: string | null } = {}) {
    const claimed: ClaimedLineDelivery = { deliveryId: 'd', jobId: 'j', partIndex: options.partIndex ?? 0, text, idempotencyKey: 'j:0',
      status: 'sending', lineMessageId: null, accountId: 'account', chatType, chatId: 'real-chat', controlEpoch: 4 };
    const lookups: unknown[][] = [];
    const repository = {
      async getJob() { return { jobId: 'j', accountId: 'account', chatType, chatId: 'real-chat',
        provider: 'codex' as const, prompt: 'work', workspacePath: 'C:\trusted', generation: 0, status: 'completed' as const,
        sourceType: 'line' as const, sourceMessageId: 'm', sourceRequestId: null, creationEpoch: 4 }; },
      async listDeliveries() { return [{ ...claimed, status: 'pending' as const }]; },
      async claimLineDelivery() { return claimed; },
      async markDeliveryUnknown() { return true; }, async markDeliverySent() { return true; },
      ...(options.sender ? { async getJobSender() { return options.sender!; } } : {}),
      ...(options.threadParent === undefined ? {} : { async resolveThreadParent() { return options.threadParent!; } }),
      ...(options.withLookup === false ? {} : {
        async listMentionCandidates(...args: unknown[]) {
          lookups.push(args);
          if (options.lookupFails) throw new Error('db down');
          return { members: options.members ?? [{ mid: memberMid, name: '小明' }, { mid: selfMid, name: 'Agent' }], selfMid };
        } }),
    };
    const commands: any[] = [];
    const service = new DeliveryService(repository, {
      async binding() { return { accountId: 'account', workerInstanceId: 'instance', controlEpoch: 4, mode: 'ACTIVE_CONTROL' as const }; },
      async send(command) { commands.push(command); return { type: 'sendResult' as const, accountId: 'account', workerInstanceId: 'instance', controlEpoch: 4,
        requestId: command.requestId, status: 'sent' as const, messageId: 'line-1', error: null }; },
    });
    await service.deliverCompletedJob('j');
    await service.shutdown();
    return { commands, lookups };
  }

  it('sends a group reply with LINE mentions for matching members and keeps the text', async () => {
    const { commands, lookups } = await run('group', '好的 @小明 完成了，@Agent 也同意');
    expect(lookups).toEqual([['account', 'group', 'real-chat']]);
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ type: 'sendText', text: '好的 @小明 完成了，@Agent 也同意', mentions: [{ start: 3, end: 6, userId: memberMid }] });
    expect(commands[0].mentions).toHaveLength(1);
  });

  it('sends a thread reply with the community chat of the thread, and mentions by the thread member list', async () => {
    const parent = `m${'1'.repeat(32)}`;
    const member = `p${'1'.repeat(32)}`;
    const { commands, lookups } = await run('thread', '@小明 hi', { threadParent: parent, members: [{ mid: member, name: '小明' }] });
    expect(lookups).toEqual([['account', 'thread', 'real-chat']]);
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ type: 'sendText', chatType: 'thread', chatId: 'real-chat', parentChatId: parent,
      mentions: [{ start: 0, end: 3, userId: member }] });
  });

  it('sends nothing for a thread whose community chat is unknown', async () => {
    const { commands } = await run('thread', 'hi', { threadParent: null });
    expect(commands).toEqual([]);
    expect((await run('thread', 'hi')).commands).toEqual([]);
  });

  it('never sends a parent community chat field for a group', async () => {
    const { commands } = await run('group', 'hi');
    expect(commands[0]).not.toHaveProperty('parentChatId');
  });

  it('mentions in a multi-person room too', async () => {
    const { commands } = await run('room', '@小明 hi');
    expect(commands[0].mentions).toEqual([{ start: 0, end: 3, userId: memberMid }]);
  });

  it('never mentions in a one-to-one chat and does not even look members up', async () => {
    const { commands, lookups } = await run('direct', '@小明 hi');
    expect(lookups).toEqual([]);
    expect(commands[0]).not.toHaveProperty('mentions');
  });

  it('sends plain text when nothing matches, the text has no @, or the lookup fails or is unavailable', async () => {
    expect((await run('group', '@不存在 hi')).commands[0]).not.toHaveProperty('mentions');
    const noAt = await run('group', 'hi');
    expect(noAt.lookups).toEqual([]);
    expect(noAt.commands[0]).not.toHaveProperty('mentions');
    const failed = await run('group', '@小明 hi', { lookupFails: true });
    expect(failed.commands).toHaveLength(1);
    expect(failed.commands[0]).not.toHaveProperty('mentions');
    expect((await run('group', '@小明 hi', { withLookup: false })).commands[0]).not.toHaveProperty('mentions');
  });

  it('does not mention when two members share a name', async () => {
    const { commands } = await run('group', '@小明 hi', { members: [{ mid: memberMid, name: '小明' }, { mid: `u${'2'.repeat(32)}`, name: '小明' }] });
    expect(commands[0]).not.toHaveProperty('mentions');
  });

  it('derives mentions from each segment text, so a retried segment carries the same mentions', async () => {
    const first = await run('group', '@小明 hi');
    const second = await run('group', '@小明 hi');
    expect(second.commands[0].mentions).toEqual(first.commands[0].mentions);
  });

  describe('sender mention at the start of a reply', () => {
    it('adds the prefix to part 0 of a group reply and shifts the other mentions', async () => {
      const other = `u${'2'.repeat(32)}`;
      const members = [{ mid: memberMid, name: '小明' }, { mid: other, name: '小華' }, { mid: selfMid, name: 'Agent' }];
      const { commands } = await run('group', '請 @小華 看', { sender: memberMid, members });
      expect(commands[0].text).toBe('@小明 請 @小華 看');
      expect(commands[0].mentions).toEqual([{ start: 0, end: 3, userId: memberMid }, { start: 6, end: 9, userId: other }]);
    });
    it('adds no prefix to a later part', async () => {
      const { commands } = await run('group', 'part two', { sender: memberMid, partIndex: 1 });
      expect(commands[0].text).toBe('part two');
      expect(commands[0]).not.toHaveProperty('mentions');
    });
    it('adds no prefix in a direct chat', async () => {
      const { commands } = await run('direct', 'hi', { sender: memberMid });
      expect(commands[0].text).toBe('hi');
    });
    it('adds no prefix when the text already mentions the sender', async () => {
      const { commands } = await run('group', 'hi @小明', { sender: memberMid });
      expect(commands[0].text).toBe('hi @小明');
      expect(commands[0].mentions).toEqual([{ start: 3, end: 6, userId: memberMid }]);
    });
    it('adds no prefix when the sender is the Agent or has no name', async () => {
      expect((await run('group', 'hi', { sender: selfMid })).commands[0].text).toBe('hi');
      expect((await run('group', 'hi', { sender: `u${'3'.repeat(32)}` })).commands[0].text).toBe('hi');
    });
  });
});
