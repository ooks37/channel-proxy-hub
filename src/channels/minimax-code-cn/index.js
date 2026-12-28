import { createMiniMaxCodeChannel } from '../minimax-shared/index.js';
export * from '../minimax-shared/index.js';

export function createMiniMaxCodeCnChannel(transport) {
    return createMiniMaxCodeChannel(transport, 'cn');
}
