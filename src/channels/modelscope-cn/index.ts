import type { ChannelPod } from '../../types/channel.js';
import type { AccountTransport } from '../../core/egress/account-transport.js';
import { createModelScopeChannel } from '../modelscope-shared/core.js';

export function createModelScopeCnChannel(transport: AccountTransport): ChannelPod {
  return createModelScopeChannel(transport, 'cn');
}
