import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Telegraf } from 'telegraf';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OutgoingEdits } from '../src/bridge/outgoingEdits.js';
import { wireBridge } from '../src/bridge/sync.js';
import type { MaxClient } from '../src/max/client.js';
import { OPCODES } from '../src/max/opcodes.js';
import { ChatMapStore } from '../src/store/chatMapStore.js';

const groupId = '-100200';
const saved = { accountId: 7, chatId: '-41', topicId: 17, telegramId: 42, maxId: 9223372036854775801n };

// Every test starts a fresh bridge over an index saved by an earlier run — i.e. right after a restart.
describe('Deleting a message on either side', () => {
  let directory: string;
  let indexPath: string;
  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'telemax-delete-restart-'));
    indexPath = path.join(directory, '.data', 'outgoing-edits.json');
    await mkdir(path.dirname(indexPath));
    const index = new OutgoingEdits(groupId, indexPath);
    await index.remember(saved);
    await index.flush();
    vi.stubEnv('FILES', 'off');
    vi.stubEnv('TELEMETRY', 'off');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  async function setup({ topicId = 17, accountId = 7, status = 'creator' } = {}) {
    type Handler = (ctx: unknown) => Promise<void>;
    const commands = new Map<string, Handler>();
    const updates = new Map<string, Handler>();
    const map = new ChatMapStore(path.join(directory, '.data', 'chat-map.json'));
    await map.upsert({ maxChatId: '-41', telegramTopicId: topicId, createdAt: '2026-01-01' });
    const sendMessage = vi.fn(async () => ({}));
    const deleteMessage = vi.fn(async () => true);
    const deleteMessages = vi.fn(async () => {});
    const addReaction = vi.fn(async () => {});
    let lastId = 1000;
    const sendToMax = vi.fn(async () => ({ cid: ++lastId, messageId: BigInt(lastId), time: Date.now() }));
    const bot = {
      telegram: { sendMessage, deleteMessage, getChatMember: async () => ({ status }) },
      use() {},
      action() {},
      command: (name: string, handler: Handler) => commands.set(name, handler),
      on: (name: string, handler: Handler) => updates.set(name, handler),
    } as unknown as Telegraf;
    const max = Object.assign(new EventEmitter(), { isLoggedIn: true, markChatRead: async () => {}, deleteMessages, addReaction, sendMessage: sendToMax, getChatHistory: async () => [] }) as unknown as MaxClient;
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(directory);
    try {
      wireBridge({
        bot, max, chatMapStore: map, targetGroupId: groupId,
        getChats: () => [], getMyAccountId: () => accountId, getContactProfiles: () => new Map(),
        getActivePhone: () => '70000000000', getMaxState: () => ({ connected: true, lastLoginAt: null }),
        triggerFullResync: async () => {}, killEverything: async () => ({ endedOnMax: true }), logoutMax: async () => ({ endedOnMax: true }),
        suspendChatSync: async () => () => {},
        auth: { getLastKnownPhone: () => '', requestSms: async () => {}, verifyCode: async () => ({ ok: true }), checkPassword: async () => {} },
        pause: { start() {}, stop: () => false, until: () => null },
      });
    } finally {
      cwd.mockRestore();
    }
    const react = (emoji: string, messageId = 42, chatId = Number(groupId)) => updates.get('message_reaction')!({
      messageReaction: { chat: { id: chatId }, message_id: messageId, user: { id: 5 }, old_reaction: [], new_reaction: [{ type: 'emoji', emoji }] },
    });
    const del = (payload = '', topic = 17) => commands.get('delete')!({ payload, message: { message_thread_id: topic, reply_to_message: { message_id: 42 } } });
    const send = (message: Record<string, unknown>) => updates.get('message')!({ message });
    const push = (opcode: number, payload: unknown) => max.emit('message', { opcode, payload });
    return { react, del, send, push, sendToMax, sendMessage, deleteMessage, deleteMessages, addReaction };
  }

  it('👎 deletes it on both sides and forgets it on disk', async () => {
    const bridge = await setup();
    await bridge.react('👎');
    expect(bridge.deleteMessages).toHaveBeenCalledExactlyOnceWith('-41', [saved.maxId], false);
    expect(bridge.deleteMessage).toHaveBeenCalledExactlyOnceWith(groupId, 42);
    await bridge.react('👎');
    expect(bridge.deleteMessages).toHaveBeenCalledOnce();
    await vi.waitFor(async () => expect(JSON.parse(await readFile(indexPath, 'utf8')).links).toEqual([]), { timeout: 4000 });
  });

  it('/delete works too, for everyone or only for me', async () => {
    const bridge = await setup();
    await bridge.del('me');
    expect(bridge.deleteMessages).toHaveBeenCalledExactlyOnceWith('-41', [saved.maxId], true);
    expect(bridge.deleteMessage).toHaveBeenCalledExactlyOnceWith(groupId, 42);
  });

  it.each([
    ['a non-admin', { status: 'member' }, 42, Number(groupId)],
    ['another MAX account', { accountId: 8 }, 42, Number(groupId)],
    ['a chat that moved to another topic', { topicId: 18 }, 42, Number(groupId)],
    ['a message that is not in the index', {}, 43, Number(groupId)],
    ['another group', {}, 42, -100201],
  ])('👎 deletes nothing for %s', async (_name, options, messageId, chatId) => {
    const bridge = await setup(options);
    await bridge.react('👎', messageId, chatId);
    expect(bridge.deleteMessages).not.toHaveBeenCalled();
    expect(bridge.deleteMessage).not.toHaveBeenCalled();
  });

  it('/delete from another topic deletes nothing and says so', async () => {
    const bridge = await setup();
    await bridge.del('', 99);
    expect(bridge.deleteMessages).not.toHaveBeenCalled();
    expect(bridge.sendMessage).toHaveBeenCalledOnce();
  });

  it('any other reaction leaves the message alone', async () => {
    const bridge = await setup();
    await bridge.react('👍');
    expect(bridge.deleteMessages).not.toHaveBeenCalled();
    expect(bridge.addReaction).not.toHaveBeenCalled();
  });

  it('👎 deletes every piece of a long text', async () => {
    const index = new OutgoingEdits(groupId, indexPath);
    await index.remember({ ...saved, telegramId: 50, maxId: 80n, extraMaxIds: [81n, 82n], deleteOnly: true });
    await index.flush();
    const bridge = await setup();
    await bridge.react('👎', 50);
    expect(bridge.deleteMessages).toHaveBeenCalledExactlyOnceWith('-41', [80n, 81n, 82n], false);
  });

  it.each([
    ['a location', { location: { latitude: 1, longitude: 2 } }, 1],
    ['a contact', { contact: { first_name: 'Test', phone_number: '70000000000' } }, 1],
    ['a poll', { poll: { question: 'q', options: [{ text: 'a' }, { text: 'b' }], is_anonymous: true, allows_multiple_answers: false } }, 1],
    ['a long text', { text: 'я'.repeat(4050) }, 2],
  ])('%s sent before a restart can be deleted after it', async (_name, content, pieces) => {
    const before = await setup();
    await before.send({ message_id: 60, message_thread_id: 17, chat: { id: Number(groupId) }, from: { id: 5 }, ...content });
    expect(before.sendToMax).toHaveBeenCalledTimes(pieces);
    await vi.waitFor(async () => expect(JSON.parse(await readFile(indexPath, 'utf8')).links).toHaveLength(2), { timeout: 4000 });

    const after = await setup();
    await after.react('👎', 60);
    expect(after.deleteMessages).toHaveBeenCalledExactlyOnceWith('-41', Array.from({ length: pieces }, (_, i) => BigInt(1001 + i)), false);
  });

  it.each([
    ['its own notice', OPCODES.NOTIF_MSG_DELETE, { chat: { id: -41, type: 'DIALOG', lastMessage: { text: 'секрет' } }, messageIds: [1001n], ttl: false }],
    ['a REMOVED push', OPCODES.PUSH_MESSAGE, { chatId: -41, message: { id: 1001n, status: 'REMOVED' } }],
  ])('a deletion on MAX, as %s, removes the Telegram message', async (_name, opcode, payload) => {
    const bridge = await setup();
    await bridge.send({ message_id: 60, message_thread_id: 17, chat: { id: Number(groupId) }, from: { id: 5 }, text: 'привет' });
    bridge.push(opcode, payload);
    await vi.waitFor(() => expect(bridge.deleteMessage).toHaveBeenCalledExactlyOnceWith(groupId, 60));
    expect(bridge.deleteMessages).not.toHaveBeenCalled();
  });

  it('a deletion notice for another message or of an unknown shape removes nothing and logs no text', async () => {
    const lines: string[] = [];
    for (const method of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation((...args) => void lines.push(args.join(' ')));
    const bridge = await setup();
    await bridge.send({ message_id: 60, message_thread_id: 17, chat: { id: Number(groupId) }, from: { id: 5 }, text: 'привет' });
    bridge.push(OPCODES.NOTIF_MSG_DELETE, { chat: { id: -41, lastMessage: { text: 'секрет' } }, messageIds: [7n] });
    bridge.push(OPCODES.NOTIF_MSG_DELETE, { something: { lastMessage: { text: 'секрет' } } });
    bridge.push(OPCODES.NOTIF_MSG_DELETE, null);
    await vi.waitFor(() => expect(lines.join('\n')).toContain('has no Telegram link'));
    expect(bridge.deleteMessage).not.toHaveBeenCalled();
    expect(lines.join('\n')).toContain('keys: something');
    expect(lines.join('\n')).not.toContain('секрет');
  });
});
