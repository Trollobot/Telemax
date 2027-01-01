import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Telegraf } from 'telegraf';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OutgoingEdits } from '../src/bridge/outgoingEdits.js';
import { wireBridge } from '../src/bridge/sync.js';
import type { MaxClient } from '../src/max/client.js';
import { ChatMapStore } from '../src/store/chatMapStore.js';

const groupId = '-100200';
const mapping = { maxChatId: '-41', telegramTopicId: 17, createdAt: '2026-01-01' };
const link = { accountId: 7, chatId: mapping.maxChatId, topicId: mapping.telegramTopicId, telegramId: 42, maxId: 80n };
const edited = { chat: { id: Number(groupId) }, message_id: link.telegramId, message_thread_id: link.topicId, text: 'Updated text' };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('Outgoing edit links at the bridge command entry points', () => {
  let directory: string;
  let indexPath: string;
  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'telemax-edit-reset-'));
    indexPath = path.join(directory, '.data', 'outgoing-edits.json');
    await mkdir(path.dirname(indexPath));
    const saved = new OutgoingEdits(groupId, indexPath);
    await saved.remember(link);
    await saved.flush();
    vi.stubEnv('FILES', 'off');
    vi.stubEnv('TELEMETRY', 'off');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });

  async function setup() {
    type Command = (ctx: { payload?: string; message: { message_thread_id?: number }; reply?: typeof reply }) => Promise<void>;
    const reply = vi.fn(async () => ({}));
    const commands = new Map<string, Command>();
    const actions = new Map<string, (ctx: { answerCbQuery: () => Promise<void>; editMessageText: () => Promise<void> }) => Promise<void>>();
    type MessageHandler = (ctx: { message: typeof edited }) => Promise<void>;
    const updates = new Map<string, MessageHandler>();
    const map = new ChatMapStore(path.join(directory, '.data', 'chat-map.json'));
    await map.upsert(mapping);
    const released = deferred<void>();
    const outgoingStarted = deferred<void>();
    const outgoingResult = deferred<{ cid: number; messageId: bigint; time: number }>();
    const request = vi.fn(async () => {});
    const deleteForumTopic = vi.fn(() => stat(indexPath).then(
      () => false,
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return true;
      },
    ));
    const bot = {
      telegram: { sendMessage: reply, deleteForumTopic },
      use() {},
      command: (name: string, handler: Command) => commands.set(name, handler),
      action: (name: string, handler: NonNullable<ReturnType<typeof actions.get>>) => actions.set(name, handler),
      on: (name: string, handler: MessageHandler) => updates.set(name, handler),
    } as unknown as Telegraf;
    const max = Object.assign(new EventEmitter(), {
      isLoggedIn: true,
      markChatRead: async () => {},
      sendMessage: () => {
        outgoingStarted.resolve();
        return outgoingResult.promise;
      },
    }) as unknown as MaxClient;
    const triggerFullResync = vi.fn(async () => {});
    const killEverything = vi.fn(async () => ({ endedOnMax: true }));
    const logoutMax = vi.fn(async () => ({ endedOnMax: true }));
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(directory);
    let bridge: ReturnType<typeof wireBridge>;
    try {
      bridge = wireBridge({
        bot, max, chatMapStore: map, targetGroupId: groupId,
        getChats: () => [], getMyAccountId: () => 7, getContactProfiles: () => new Map(),
        getActivePhone: () => '70000000000', getMaxState: () => ({ connected: true, lastLoginAt: null }),
        triggerFullResync, killEverything, logoutMax,
        suspendChatSync: async () => released.resolve,
        auth: { getLastKnownPhone: () => '', requestSms: async () => {}, verifyCode: async () => ({ ok: true }), checkPassword: async () => {} },
        pause: { start() {}, stop: () => false, until: () => null },
      });
    } finally {
      cwd.mockRestore();
    }
    return { bridge, commands, actions, updates, released, outgoingStarted, outgoingResult, request, map, triggerFullResync, killEverything, logoutMax, deleteForumTopic, reply };
  }

  it.each([['reboot', 'ПОДТВЕРДИТЬ'], ['kill', 'УНИЧТОЖИТЬ']])(
    '/%s removes saved links and does not restore a link from an in-flight send',
    async (command, payload) => {
      const fixture = await setup();
      const send = fixture.updates.get('message')!({ message: { ...edited, message_id: 43 } });
      await fixture.outgoingStarted.promise;
      await fixture.commands.get(command)!({ payload, message: {} });
      await fixture.released.promise;
      fixture.outgoingResult.resolve({ cid: 1, messageId: 81n, time: Date.now() });
      await send;
      await fixture.bridge.chatSync.drain();

      const restarted = new OutgoingEdits(groupId, indexPath);
      await restarted.relay(7, mapping.maxChatId, edited, fixture.request);
      await restarted.relay(7, mapping.maxChatId, { ...edited, message_id: 43 }, fixture.request);
      expect(fixture.request).not.toHaveBeenCalled();
      expect(fixture.deleteForumTopic).toHaveBeenCalledExactlyOnceWith(groupId, link.topicId);
      await expect(fixture.deleteForumTopic.mock.results[0]!.value).resolves.toBe(true);
      expect(fixture.killEverything).toHaveBeenCalledTimes(command === 'kill' ? 1 : 0);
      expect(fixture.triggerFullResync).toHaveBeenCalledTimes(command === 'reboot' ? 1 : 0);
    },
  );

  it('/logout preserves the index for edits after the same account reconnects', async () => {
    const fixture = await setup();
    await fixture.commands.get('logout')!({ message: {}, reply: fixture.reply });
    await fixture.actions.get('tlmx_panel:logout:go')!({ answerCbQuery: async () => {}, editMessageText: async () => {} });
    expect(fixture.logoutMax).toHaveBeenCalledOnce();
    expect(fixture.deleteForumTopic).not.toHaveBeenCalled();
    await new OutgoingEdits(groupId, indexPath).relay(7, mapping.maxChatId, edited, fixture.request);
    expect(fixture.request).toHaveBeenCalledExactlyOnceWith(mapping.maxChatId, link.maxId, edited.text, [], []);
  });
});
