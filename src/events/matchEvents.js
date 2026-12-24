import { EventEmitter } from 'node:events';

/**
 * Shared event bus for match updates (e.g. 'ball' events for WebSocket fan-out).
 */
export const matchEvents = new EventEmitter();
