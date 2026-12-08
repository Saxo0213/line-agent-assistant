import { createDirectMonitorRunner, type DirectMonitorDeps } from './dispatch-loop.js';
import { createExternalImport, type ExternalImport, type ExternalImportDeps } from './import.js';

export type { ExternalImportProgress, ExternalMonitorImporter } from './dispatch-loop.js';

export type ExternalMonitorRunDeps = DirectMonitorDeps
  & Omit<ExternalImportDeps, 'runDirectMonitor' | 'ensureOfficialSnapshotImporter' | 'externalMonitor' | 'options'>
  & { options: DirectMonitorDeps['options'] & ExternalImportDeps['options'] };

/** Owns the run code of the External Monitor: the direct monitoring loop, the history import and the resume at startup. */
export function createExternalMonitorRun(deps: ExternalMonitorRunDeps): ExternalImport {
  const runDirectMonitor = createDirectMonitorRunner(deps);
  return createExternalImport({ ...deps, runDirectMonitor });
}
