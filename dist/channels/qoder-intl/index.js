import { createQoderChannel } from '../qoder-shared/core.js';
export function createQoderIntlChannel(transport) {
    return createQoderChannel(transport, 'intl');
}
