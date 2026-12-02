import { emitToWorkspace } from './socket.service.js';
import { EVENTS } from './events.js';
import { childLogger } from '../config/logger.js';

const log = childLogger('message-broadcast');

export async function broadcastInboundMessage(workspaceId, message) {
  if (!workspaceId || !message) return;

  try {
    emitToWorkspace(workspaceId, EVENTS.MESSAGE_NEW, { message });
  } catch (error) {
    log.warn({ err: error.message }, 'Inbound message broadcast failed');
  }
}
