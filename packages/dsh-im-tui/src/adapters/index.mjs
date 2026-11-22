import { TuiChatAdapter } from './tui-chat.mjs';

/**
 * Build the channel adapter named by config.channel.
 * Add new platforms here; the bridge engine stays unchanged.
 */
export function createChannelAdapter(channel, options) {
  switch (channel) {
    case 'tui-chat':
      return new TuiChatAdapter(options);
    default:
      throw new Error(`dsh-im-tui: unknown channel "${channel}" (supported: tui-chat)`);
  }
}
