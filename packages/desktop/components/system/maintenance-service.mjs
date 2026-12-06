import {MaintenanceStore} from './maintenance.mjs';
import {createMaintenanceExecutor} from './maintenance-executor.mjs';

// One public contract for panel, chat and goal diagnostics. Credentials, DB
// transactions, adapter registration and journal internals are not public methods.
export function createMaintenanceService({file, executionFile, inventory, repairers}) {
  const store = new MaintenanceStore({file,inventory});
  const executor = createMaintenanceExecutor({store,inventory,file:executionFile,repairers});
  store.setExecutionMode(executor.enabled);
  let closing;
  return Object.freeze({
    manage: store.manage.bind(store),
    observeDiagnostic: store.observeDiagnostic.bind(store),
    executeApproved: executor.execute,
    rollbackApproved: executor.rollback,
    executionList: executor.list,
    executionInspect: executor.inspect,
    close() {
      return closing ??= Promise.allSettled([store.close(),executor.close()]);
    },
  });
}
