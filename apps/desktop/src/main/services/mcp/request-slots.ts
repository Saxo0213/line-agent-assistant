import { McpDomainError } from '@line-agent/database';

/** Concurrency limit, cancellation and shutdown tracking for MCP requests. */
export class McpRequestSlots {
  private readonly inFlight = new Set<Promise<unknown>>();
  private readonly requestSlots = new Set<Promise<unknown>>();
  private readonly activeControllers = new Set<AbortController>();
  private isClosing = false;

  constructor(readonly maxConcurrentRequests: number) {}

  get closing(): boolean {
    return this.isClosing;
  }

  get inFlightCount(): number {
    return this.inFlight.size;
  }

  track<T>(work: (signal: AbortSignal, releaseRequestSlot: () => void) => Promise<T>, parentSignal?: AbortSignal): Promise<T> {
    if (this.isClosing) {
      return Promise.reject(new McpDomainError('RATE_LIMITED', 'MCP service is shutting down.'));
    }
    if (this.requestSlots.size >= this.maxConcurrentRequests) {
      return Promise.reject(
        new McpDomainError('RATE_LIMITED', 'Maximum concurrent MCP requests exceeded.'),
      );
    }
    const controller = new AbortController();
    const abort = () => controller.abort(parentSignal?.reason ?? new Error('MCP request cancelled'));
    if (parentSignal?.aborted) abort();
    else parentSignal?.addEventListener('abort', abort, { once: true });
    this.activeControllers.add(controller);
    let promise: Promise<T>;
    let requestSlotReleased = false;
    const releaseRequestSlot = () => {
      if (requestSlotReleased) return;
      requestSlotReleased = true;
      if (promise) this.requestSlots.delete(promise);
    };
    promise = Promise.resolve().then(() => work(controller.signal, releaseRequestSlot));
    this.inFlight.add(promise);
    this.requestSlots.add(promise);
    void promise.then(
      () => { this.inFlight.delete(promise); this.requestSlots.delete(promise); this.activeControllers.delete(controller); parentSignal?.removeEventListener('abort', abort); },
      () => { this.inFlight.delete(promise); this.requestSlots.delete(promise); this.activeControllers.delete(controller); parentSignal?.removeEventListener('abort', abort); },
    );
    return promise;
  }

  /** Shutdown step (a): refuse new requests. */
  beginClose(): void {
    this.isClosing = true;
  }

  /** Shutdown steps (c) and (d): abort active requests, then wait for all of them. */
  async abortAndDrain(): Promise<void> {
    for (const controller of this.activeControllers) controller.abort(new Error('MCP service shutting down'));
    await Promise.allSettled([...this.inFlight]);
  }
}
