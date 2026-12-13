import { createQoderChannel } from '../qoder-shared/core.js';
export function createQoderCnChannel(transport) {
    return createQoderChannel(transport, 'cn');
}
