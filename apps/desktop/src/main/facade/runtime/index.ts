import { diagnosticFailure } from '@line-agent/contracts';
import type { DiagnosticIdentity, SafeDiagnostic } from '@line-agent/contracts';
import { trackOperation, type TrackedOperationContext } from '../../tracked-operation.js';

export interface FacadeRuntimeDeps {
  /** Reports a failure to the audit. The caller reads its audit at call time. */
  onFailure: (diagnostic: SafeDiagnostic, identity?: DiagnosticIdentity & { initiator: 'system' }) => void;
}

export interface FacadeRuntime {
  isClosing(): boolean;
  markClosing(): void;
  track<T>(work: () => Promise<T>, context: TrackedOperationContext): Promise<T>;
  admitted<T>(work: () => Promise<T>, context: TrackedOperationContext): Promise<T>;
  onceCleanup(action: () => void | Promise<void>): () => Promise<void>;
  drainInFlight(): Promise<void>;
}

/** Owns the closing flag and the set of in-flight operations of the facade. */
export function createFacadeRuntime(deps: FacadeRuntimeDeps): FacadeRuntime {
  let closing = false;
  const inFlight = new Set<Promise<unknown>>();
  function track<T>(work: () => Promise<T>, context: TrackedOperationContext): Promise<T> {
    return trackOperation(work, context, {
      inFlight,
      isClosing: () => closing,
      onFailure: (diagnostic, identity) => deps.onFailure(diagnostic, identity),
    });
  }
  function admitted<T>(work: () => Promise<T>, context: TrackedOperationContext): Promise<T> {
    return closing ? Promise.reject(new Error('Service is closing')) : track(work, context);
  }
  function onceCleanup(action: () => void | Promise<void>): () => Promise<void> {
    let result: Promise<void> | undefined;
    return () => result ??= Promise.resolve().then(action).catch((error: unknown) => {
      deps.onFailure(diagnosticFailure('shutdown', 'cleanup', error));
      throw error;
    });
  }
  return {
    isClosing: () => closing,
    markClosing: () => { closing = true; },
    track,
    admitted,
    onceCleanup,
    drainInFlight: async () => { while (inFlight.size) await Promise.allSettled([...inFlight]); },
  };
}
