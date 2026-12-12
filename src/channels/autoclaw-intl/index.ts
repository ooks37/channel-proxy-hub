import type { ChannelPod } from '../../types/channel.js';
import type { AccountTransport } from '../../core/egress/account-transport.js';
import { createAutoClawChannel } from '../autoclaw-shared/core.js';

export function createAutoClawIntlChannel(transport: AccountTransport): ChannelPod {
  return createAutoClawChannel(transport, 'intl');
}
