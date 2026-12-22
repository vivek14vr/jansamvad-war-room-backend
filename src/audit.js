import { AuditEvent } from './models/AuditEvent.js';

export function recordAuditEvent({ request, user = null, workspaceId = null, action, entityType, entityId = '', metadata = {} }) {
  return AuditEvent.create({
    workspaceId: workspaceId || user?.workspaceId || null,
    actorId: user?._id || user || null,
    action,
    entityType,
    entityId: String(entityId || ''),
    metadata,
    requestId: request?.requestId || '',
    ipAddress: request?.ip || '',
  }).catch((error) => {
    console.error('Audit event write failed:', error.message);
  });
}
