/**
 * A shared shape for the audit events of an app and for the sink that takes
 * them (a table, a log file, a queue). Nothing in this package emits or reads
 * them: `AuthWorkflow` writes no audit log. Make the events in an overridden
 * step or hook of a workflow subclass, or in an interceptor.
 */

export interface AuditEvent {
  kind: string;
  /** Auth-scoped user identity (the `username` resolved by the workflow). */
  userId?: string;
  /** Workflow id that emitted the event (e.g. `auth/login/flow`). */
  workflow?: string;
  /** Source IP (when the workflow could resolve one). */
  ip?: string;
  /** User-agent header. */
  userAgent?: string;
  /** Free-form payload — `method`, `tenantId`, etc. */
  [key: string]: unknown;
}

export interface AuditEmitter {
  emit(event: AuditEvent): Promise<void> | void;
}
