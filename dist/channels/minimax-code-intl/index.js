import { createMiniMaxCodeChannel } from '../minimax-shared/index.js';
export * from '../minimax-shared/index.js';

export function createMiniMaxCodeIntlChannel(transport) {
    return createMiniMaxCodeChannel(transport, 'intl');
}
