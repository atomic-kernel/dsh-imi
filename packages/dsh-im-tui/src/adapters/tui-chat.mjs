import { ChatBotClient } from '../chat-client.mjs';

/**
 * TUI office chat adapter.
 *
 * The bridge engine only depends on this surface, so another chat platform can
 * be added by writing a sibling adapter and returning it from
 * `createChannelAdapter()` in `./index.mjs`:
 *
 *   id: string
 *   capabilities: { threads, edit, reply, mentions, maxTextLength }
 *   start(): void
 *   stop(): void
 *   on(event, handler): void        // ready(account) | message({groupId, ...}) | close
 *   listGroups(): Promise<Group[]>
 *   joinGroup(groupId): Promise<Group>
 *   sendMessage(groupId, text, replyTo?): Promise<Message>
 *
 * Thread ids are opaque strings. The engine treats them as chat channels and
 * maps each one to a DSH session.
 */
export class TuiChatAdapter {
  constructor({ host, port, username, password, logger }) {
    this.id = 'tui-chat';
    this.capabilities = Object.freeze({
      threads: true,
      edit: false,
      reply: true,
      mentions: true,
      maxTextLength: 4000,
    });
    this.client = new ChatBotClient({ host, port, username, password, logger });
  }

  start() {
    this.client.start();
  }

  stop() {
    this.client.stop();
  }

  on(event, handler) {
    this.client.on(event, handler);
  }

  listGroups() {
    return this.client.listGroups();
  }

  joinGroup(groupId) {
    return this.client.joinGroup(groupId);
  }

  sendMessage(groupId, text, replyTo) {
    return this.client.sendMessage(groupId, text, replyTo);
  }
}
