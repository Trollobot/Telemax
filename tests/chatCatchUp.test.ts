import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Telegraf } from 'telegraf';
import type { MaxClient, MaxHistoryMessage } from '../src/max/client.js';
import { ChatMapStore } from '../src/store/chatMapStore.js';
import { ChatBannedError, StrikeCounter } from '../src/bridge/catchUp.js';
import { historyDaysNotice } from '../src/bridge/history.js';
import {
  CHANNEL_HISTORY_LIMIT,
  CHANNEL_MORE_POSTS,
  ChatCatchUp,
  MORE_POSTS_LABEL,
  MORE_POSTS_PROMPT,
  MessageLinkStore,
  NO_OLDER_POSTS_TEXT,
  gaveUpStubText,
  historyLimitFromEnv,
  historyLimitNotice,
  isLeftChat,
  lateTimeStamp,
  morePostsKeyboard,
  olderPostsFooter,
  olderPostsHeader,
  parseMorePostsData,
  showsAuthor,
  syncAllChatsToTelegram,
} from '../src/bridge/sync.js';

// One writer per chat, catch-up on first touch, and the cursor gate — see ChatCatchUp in sync.ts.

let dir: string;
let store: ChatMapStore;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'telemax-catchup-'));
  store = new ChatMapStore(path.join(dir, 'chat-map.json'));
  // The fixtures' MAX times are of 1970: every message would be «late» and get its time line (lateTimeStamp).
  process.env.BACKFILL_TIME = 'off';
});

afterEach(async () => {
  delete process.env.BACKFILL_TIME;
  await rm(dir, { recursive: true, force: true });
});

const badGateway = () => Object.assign(new Error('502: Bad Gateway'), { response: { error_code: 502, description: 'Bad Gateway' } });
const threadNotFound = () => Object.assign(new Error('400: Bad Request: message thread not found'), { response: { error_code: 400, description: 'Bad Request: message thread not found' } });
const msg = (id: number, time: number, text: string): MaxHistoryMessage => ({ id, time, text }) as unknown as MaxHistoryMessage;
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

function fakeWorld(history: MaxHistoryMessage[] = [], onSend?: (text: string, topicId: number) => Promise<void> | void, strikes?: StrikeCounter, historyLimit?: number) {
  const sends: Array<{ text: string; topicId: number }> = [];
  let nextId = 1000;
  const telegram = {
    sendMessage: vi.fn(async (_group: string, text: string, extra: { message_thread_id: number }) => {
      await onSend?.(text, extra.message_thread_id);
      sends.push({ text, topicId: extra.message_thread_id });
      return { message_id: nextId++ };
    }),
    sendLocation: vi.fn(async () => ({ message_id: nextId++ })),
    createForumTopic: vi.fn(async (_group: string, name: string) => ({ message_thread_id: 999, name })),
    editForumTopic: vi.fn(async (_group: string, _topicId: number, _extra?: { name?: string }) => true),
    deleteForumTopic: vi.fn(async () => true),
    deleteMessage: vi.fn(async (_group: string, _id: number) => true),
  };
  // One page: fetchFullHistory filters by its cursor and stops on a batch that does not move back.
  const getChatHistory = vi.fn(async () => history);
  const links = new MessageLinkStore();
  const sendCard = vi.fn(async () => {});
  const forgetChatLinks = vi.fn((chatId: unknown) => {
    links.removeByChat(chatId);
  });
  let wiping = false;
  const sync = new ChatCatchUp({
    bot: { telegram } as unknown as Telegraf,
    groupId: 'g',
    max: { getChatHistory } as unknown as MaxClient,
    chatMapStore: store,
    messageLinks: links,
    getChats: () => [],
    getMyAccountId: () => null,
    getContactProfiles: () => new Map(),
    sendCard,
    forgetChatLinks,
    isWiping: () => wiping,
    paceMs: 5,
    ...(strikes ? { strikes } : {}),
    ...(historyLimit ? { historyLimit } : {}),
  });
  const retry = vi.fn();
  sync.setRetryHandler(retry);
  /** What handleMaxPush does for a new message: open (catch up), skip when deferred or when the catch-up relayed it, else send and link. */
  const livePush = (chatId: unknown, m: MaxHistoryMessage) =>
    sync.runInChat(chatId, async () => {
      const opened = await sync.openTopic(chatId);
      if (!opened || opened.deferred || links.getByMax(chatId, m.id)) return;
      const sent = await telegram.sendMessage('g', m.text ?? '', { message_thread_id: opened.topicId });
      links.add({ maxChatId: chatId, maxMessageId: m.id, telegramMessageId: sent.message_id });
      await sync.advanceCursor(chatId, m.time, 'test');
    });
  return { sync, telegram, sends, links, sendCard, forgetChatLinks, retry, getChatHistory, livePush, setWiping: (v: boolean) => (wiping = v) };
}

describe('ChatCatchUp.runInChat — one writer per chat', () => {
  it('runs the jobs of one chat in order and lets different chats interleave', async () => {
    const { sync } = fakeWorld();
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const a1 = sync.runInChat(1, async () => {
      order.push('a1 start');
      await gate;
      order.push('a1 end');
    });
    const a2 = sync.runInChat('1', async () => {
      order.push('a2');
    });
    const b1 = sync.runInChat(2, async () => {
      order.push('b1');
    });
    await b1;
    await tick();
    expect(order).toEqual(['a1 start', 'b1']); // a2 waits for a1; chat 2 did not
    release();
    await Promise.all([a1, a2]);
    expect(order).toEqual(['a1 start', 'b1', 'a1 end', 'a2']);
  });

  it('keeps going after a failed job, and skips jobs while the group is being wiped', async () => {
    const w = fakeWorld();
    const ran: string[] = [];
    const failing = w.sync.runInChat(1, async () => {
      throw new Error('boom');
    });
    const next = w.sync.runInChat(1, async () => {
      ran.push('next');
    });
    await expect(failing).rejects.toThrow('boom');
    await next;
    expect(ran).toEqual(['next']);
    w.setWiping(true);
    await w.sync.runInChat(1, async () => {
      ran.push('during wipe');
    });
    await w.sync.drain();
    expect(ran).toEqual(['next']);
  });
});

describe('ChatCatchUp — catch-up on first touch', () => {
  it('a live push for a chat not caught up backfills the older messages first and is not delivered twice', async () => {
    await store.upsert({ maxChatId: '42', telegramTopicId: 100, title: 'Анна', createdAt: 'x', historyBackfillCursor: '50' });
    const live = msg(3, 300, 'live');
    const w = fakeWorld([msg(1, 100, 'older 1'), msg(2, 200, 'older 2'), live]);
    await w.livePush(42, live);
    expect(w.sends).toEqual([
      { text: 'older 1', topicId: 100 },
      { text: 'older 2', topicId: 100 },
      { text: 'live', topicId: 100 },
    ]);
    expect(w.telegram.sendMessage).toHaveBeenCalledTimes(3);
    expect(w.sync.isCaughtUp('42')).toBe(true);
    expect((await store.getByMaxChatId('42'))?.historyBackfillCursor).toBe('300');
    // The same push again (a repeat) finds its link: nothing more goes out.
    await w.livePush(42, live);
    expect(w.telegram.sendMessage).toHaveBeenCalledTimes(3);
    expect(w.getChatHistory).toHaveBeenCalledTimes(2); // one catch-up (two pages), none once caught up
    expect(w.retry).not.toHaveBeenCalled();
  });

  it('a chat born live (no mapping) gets its topic, its card and its whole history from a null cursor', async () => {
    const first = msg(2, 200, 'hello');
    const w = fakeWorld([msg(1, 100, 'earlier, while offline'), first]);
    await w.livePush(7, first);
    expect(w.telegram.createForumTopic).toHaveBeenCalledTimes(1);
    expect(w.sendCard).toHaveBeenCalledWith(7, 999, undefined);
    expect(w.sends.map((s) => s.text)).toEqual(['earlier, while offline', 'hello']);
    expect(w.sync.isCaughtUp(7)).toBe(true);
    expect((await store.getByMaxChatId(7))?.historyBackfillCursor).toBe('200');
  });

  it('HISTORY_LIMIT: a chat filled from scratch gets only its newest messages, under a line saying why', async () => {
    const live = msg(5, 500, 'm5');
    const w = fakeWorld([msg(1, 100, 'm1'), msg(2, 200, 'm2'), msg(3, 300, 'm3'), msg(4, 400, 'm4'), live], undefined, undefined, 2);
    await w.livePush(8, live);
    expect(w.sends.map((s) => s.text)).toEqual([historyLimitNotice(2), 'm4', 'm5']);
    expect((await store.getByMaxChatId(8))?.historyBackfillCursor).toBe('500');
  });

  it('HISTORY_LIMIT leaves a catch-up from a cursor alone, and a chat no longer than the limit gets no notice', async () => {
    await store.upsert({ maxChatId: '43', telegramTopicId: 101, title: 'Б', createdAt: 'x', historyBackfillCursor: '50' });
    const live = msg(3, 300, 'c');
    const w = fakeWorld([msg(1, 100, 'a'), msg(2, 200, 'b'), live], undefined, undefined, 1);
    await w.livePush(43, live);
    expect(w.sends.map((s) => s.text)).toEqual(['a', 'b', 'c']);
    const short = fakeWorld([msg(6, 600, 'only')], undefined, undefined, 5);
    await short.livePush(44, msg(6, 600, 'only'));
    expect(short.sends.map((s) => s.text)).toEqual(['only']);
  });

  it('a transient failure in the catch-up leaves the cursor before the failed message and the chat out of caughtUp', async () => {
    await store.upsert({ maxChatId: '42', telegramTopicId: 100, title: 'Анна', createdAt: 'x', historyBackfillCursor: '50' });
    let telegramDown = true;
    const w = fakeWorld([msg(1, 100, 'one'), msg(2, 200, 'two')], (text) => {
      if (telegramDown && text === 'two') throw badGateway();
    });
    await expect(w.sync.runInChat(42, () => w.sync.ensureCaughtUp(42).then(() => undefined))).rejects.toThrow('Bad Gateway');
    expect(w.sync.isCaughtUp('42')).toBe(false);
    expect((await store.getByMaxChatId('42'))?.historyBackfillCursor).toBe('100');
    // A live push meanwhile: openTopic defers it (it is in the history above the cursor) and asks for a retry.
    await w.livePush(42, msg(3, 300, 'three'));
    expect(w.sends.map((s) => s.text)).toEqual(['one']);
    expect(w.retry).toHaveBeenCalledTimes(1);
    // Telegram is back: the retry resumes at the failed message, skipping what is linked already.
    telegramDown = false;
    await w.sync.runInChat(42, () => w.sync.ensureCaughtUp(42).then(() => undefined));
    expect(w.sends.map((s) => s.text)).toEqual(['one', 'two']);
    expect(w.sync.isCaughtUp('42')).toBe(true);
    expect((await store.getByMaxChatId('42'))?.historyBackfillCursor).toBe('200');
  });

  it('a deferred catch-up still lets an event outside the history (a call) into the existing topic', async () => {
    await store.upsert({ maxChatId: '42', telegramTopicId: 100, title: 'Анна', createdAt: 'x' });
    const w = fakeWorld([msg(1, 100, 'one')], (text) => {
      if (text === 'one') throw badGateway();
    });
    await expect(w.sync.runInChat(42, async () => {
      expect(await w.sync.openTopic(42)).toEqual({ topicId: 100, deferred: true });
    })).resolves.toBeUndefined();
    expect(w.retry).toHaveBeenCalledTimes(1);
  });

  it('a MAX-side catch-up failure (its rate limit) does not hold the live message back: relayed now, cursor put, catch-up retried without a duplicate', async () => {
    await store.upsert({ maxChatId: '42', telegramTopicId: 100, title: 'MAX', createdAt: 'x', historyBackfillCursor: '50' });
    const w = fakeWorld([msg(1, 100, 'old'), msg(2, 200, 'live')]);
    w.getChatHistory.mockRejectedValueOnce(new Error('Слишком много запросов'));
    await w.livePush(42, msg(2, 200, 'live'));
    expect(w.sends.map((s) => s.text)).toEqual(['live']); // not kept back for the retry
    expect(w.retry).toHaveBeenCalledTimes(1);
    expect(w.sync.isCaughtUp('42')).toBe(false);
    expect((await store.getByMaxChatId('42'))?.historyBackfillCursor).toBe('50');
    await w.sync.runInChat(42, async () => void (await w.sync.ensureCaughtUp(42))); // the retry
    expect(w.sends.map((s) => s.text)).toEqual(['live', 'old']); // 'live' is linked — not sent twice
    expect(w.sync.isCaughtUp('42')).toBe(true);
  });

  it('a MAX reconnect during a catch-up keeps the chat out of caughtUp: its snapshot could not see the new gap', async () => {
    await store.upsert({ maxChatId: '42', telegramTopicId: 100, title: 'Анна', createdAt: 'x', historyBackfillCursor: '50' });
    const w = fakeWorld([msg(1, 100, 'one'), msg(2, 200, 'two')], (text) => {
      if (text === 'one') w.sync.reset(); // the socket dropped and came back while this went out
    });
    await w.sync.ensureCaughtUp(42);
    expect(w.sends.map((s) => s.text)).toEqual(['one', 'two']);
    expect(w.sync.isCaughtUp(42)).toBe(false);
    expect((await store.getByMaxChatId('42'))?.historyBackfillCursor).toBe('200'); // advanced per message anyway
    // The LOGIN pass fetches again from the cursor — nothing new here — and only then marks it.
    await w.sync.ensureCaughtUp(42);
    expect(w.sends).toHaveLength(2);
    expect(w.sync.isCaughtUp(42)).toBe(true);
  });

  it('the cursor moves for a live delivery only when the chat is caught up', async () => {
    await store.upsert({ maxChatId: '42', telegramTopicId: 100, title: 'Анна', createdAt: 'x', historyBackfillCursor: '50' });
    const w = fakeWorld();
    await w.sync.advanceCursor(42, 900, 'outgoing send');
    expect((await store.getByMaxChatId('42'))?.historyBackfillCursor).toBe('50');
    w.sync.markCaughtUp(42);
    await w.sync.advanceCursor(42, 900, 'outgoing send');
    expect((await store.getByMaxChatId('42'))?.historyBackfillCursor).toBe('900');
    w.sync.markDirty(42);
    await w.sync.advanceCursor(42, 950, 'outgoing send');
    expect((await store.getByMaxChatId('42'))?.historyBackfillCursor).toBe('900');
  });

  it('after the strikes of one message have struck out, the next try degrades it to a placeholder', async () => {
    await store.upsert({ maxChatId: '42', telegramTopicId: 100, title: 'Анна', createdAt: 'x' });
    const location = { id: 1, time: 100, attaches: [{ _type: 'LOCATION', latitude: 1, longitude: 2 }] } as unknown as MaxHistoryMessage;
    const w = fakeWorld([location], undefined, new StrikeCounter(3, 500, 0));
    w.telegram.sendLocation.mockRejectedValue(badGateway());
    for (let i = 0; i < 3; i++) await expect(w.sync.ensureCaughtUp(42)).rejects.toThrow('Bad Gateway');
    expect((await store.getByMaxChatId('42'))?.historyBackfillCursor).toBeUndefined();
    await w.sync.ensureCaughtUp(42);
    expect(w.sends).toHaveLength(1); // the placeholder text
    expect(w.sync.isCaughtUp('42')).toBe(true);
    expect((await store.getByMaxChatId('42'))?.historyBackfillCursor).toBe('100');
    // With the default minimum span, three quick strikes (a short outage) do not strike out.
    await store.upsert({ maxChatId: '43', telegramTopicId: 101, title: 'Борис', createdAt: 'x' });
    const w2 = fakeWorld([location]);
    w2.telegram.sendLocation.mockRejectedValue(badGateway());
    for (let i = 0; i < 4; i++) await expect(w2.sync.ensureCaughtUp(43)).rejects.toThrow('Bad Gateway');
    expect(w2.sends).toHaveLength(0);
    expect((await store.getByMaxChatId('43'))?.historyBackfillCursor).toBeUndefined();
  });
});

describe('ChatCatchUp.restoreTopic', () => {
  it('a topic found deleted mid-catch-up comes back with the whole history, its old links forgotten', async () => {
    await store.upsert({ maxChatId: '42', telegramTopicId: 100, title: 'Анна', createdAt: 'x', historyBackfillCursor: '500' });
    const w = fakeWorld([msg(1, 100, 'old'), msg(2, 600, 'new')], (_text, topicId) => {
      if (topicId === 100) throw threadNotFound();
    });
    w.links.add({ maxChatId: '42', maxMessageId: 1, telegramMessageId: 5, outgoing: true });
    expect(await w.sync.ensureCaughtUp(42)).toBe(999); // the recreated topic
    expect(w.forgetChatLinks).toHaveBeenCalledWith(42);
    expect(w.telegram.createForumTopic).toHaveBeenCalledTimes(1);
    expect(w.sendCard).toHaveBeenCalledWith(42, 999);
    expect(w.sends).toEqual([
      { text: 'old', topicId: 999 },
      { text: 'new', topicId: 999 },
    ]);
    const mapping = await store.getByMaxChatId('42');
    expect(mapping?.telegramTopicId).toBe(999);
    expect(mapping?.title).toBe('Анна');
    expect(mapping?.historyBackfillCursor).toBe('600');
    expect(w.sync.isCaughtUp('42')).toBe(true);
  });

  it('a /ban landing mid-backfill stops the chat instead of recreating its topic', async () => {
    await store.upsert({ maxChatId: '7', telegramTopicId: 100, title: 'Группа', createdAt: 'x' });
    const w = fakeWorld([msg(1, 100, 'first'), msg(2, 200, 'second')], async (text) => {
      // The first message goes out, then the owner bans the chat (setBanned + topic deleted).
      if (text === 'first') await store.setBanned('7', true);
      if (text === 'second') throw threadNotFound();
    });
    await syncAllChatsToTelegram(w.sync, [{ id: 7, status: 'ACTIVE' }], () => 'Группа');
    expect(w.sends.map((s) => s.text)).toEqual(['first']);
    expect(w.telegram.createForumTopic).not.toHaveBeenCalled();
    const mapping = await store.getByMaxChatId('7');
    expect(mapping?.banned).toBe(true);
    expect(mapping?.telegramTopicId).toBe(100);
    expect(w.sync.isCaughtUp('7')).toBe(false);
    expect(w.retry).not.toHaveBeenCalled(); // a ban is not a transient failure
    // A live event for the banned chat is not written either.
    await expect(w.sync.restoreTopic(7)).rejects.toBeInstanceOf(ChatBannedError);
  });
});

describe('syncAllChatsToTelegram', () => {
  it('creates missing topics with their card, catches every chat up, and covers mapped chats missing from the snapshot', async () => {
    await store.upsert({ maxChatId: '8', telegramTopicId: 80, title: 'Старый', createdAt: 'x', historyBackfillCursor: '150' });
    await store.upsert({ maxChatId: '11', telegramTopicId: 81, title: 'Бан', createdAt: 'x', banned: true });
    const w = fakeWorld([msg(1, 100, 'one'), msg(2, 200, 'two')]);
    await syncAllChatsToTelegram(w.sync, [{ id: 9, status: 'ACTIVE' }, { id: 10, status: 'CLOSED' }], () => 'Новый');
    expect(w.telegram.createForumTopic).toHaveBeenCalledTimes(1);
    expect(w.sendCard).toHaveBeenCalledWith(9, 999);
    expect(w.sends).toEqual([
      { text: 'one', topicId: 999 },
      { text: 'two', topicId: 999 },
      { text: 'two', topicId: 80 }, // chat 8: mapped, not in the snapshot, cursor-bounded
    ]);
    expect(w.sync.isCaughtUp('9')).toBe(true);
    expect(w.sync.isCaughtUp('8')).toBe(true);
    expect(w.sync.isCaughtUp('10')).toBe(false);
    expect(w.sync.isCaughtUp('11')).toBe(false); // banned: nothing fetched for it
  });

  it('a transient failure keeps the chat out of caughtUp and asks for a retry; a cancelled run stops', async () => {
    const w = fakeWorld([msg(1, 100, 'offline 1')]);
    w.telegram.createForumTopic.mockRejectedValueOnce(badGateway());
    await syncAllChatsToTelegram(w.sync, [{ id: 9, status: 'ACTIVE' }], () => 'Новый');
    expect(w.retry).toHaveBeenCalledTimes(1);
    expect(w.sync.isCaughtUp('9')).toBe(false);
    expect(await store.getByMaxChatId(9)).toBeUndefined();
    await syncAllChatsToTelegram(w.sync, [{ id: 9, status: 'ACTIVE' }], () => 'Новый', () => true);
    expect(w.telegram.createForumTopic).toHaveBeenCalledTimes(1);
    expect(w.sends).toHaveLength(0);
  });

  it('backfills a poll as its text rendering, options included', async () => {
    await store.upsert({ maxChatId: '42', telegramTopicId: 100, title: 'Анна', createdAt: 'x', historyBackfillCursor: '50' });
    const poll = {
      id: 1,
      time: 100,
      attaches: [{ _type: 'POLL', title: 'Куда едем?', answers: [{ text: 'Море', answerId: 1 }, { text: 'Горы', answerId: 2 }], settings: 0 }],
    } as unknown as MaxHistoryMessage;
    const w = fakeWorld([poll]);
    await syncAllChatsToTelegram(w.sync, [{ id: 42, status: 'ACTIVE' }], () => 'Анна');
    expect(w.sends).toHaveLength(1);
    expect(w.sends[0]?.text).toContain('📊 Опрос: Куда едем?');
    expect(w.sends[0]?.text).toContain('• Море');
    expect(w.sends[0]?.text).toContain('• Горы');
    expect(w.links.getByTelegram(1000)?.maxMessageId).toBe(1);
  });

  it('asks MAX about mapped chats missing from the chat list: a group or channel the account left gets no catch-up, the rest as before', async () => {
    await store.upsert({ maxChatId: '20', telegramTopicId: 120, title: 'Отписан', createdAt: 'x', historyBackfillCursor: '150' });
    await store.upsert({ maxChatId: '21', telegramTopicId: 121, title: 'Канал', createdAt: 'x', historyBackfillCursor: '150' });
    await store.upsert({ maxChatId: '22', telegramTopicId: 122, title: 'Без ответа', createdAt: 'x', historyBackfillCursor: '150' });
    await store.upsert({ maxChatId: '23', telegramTopicId: 123, title: 'Бан', createdAt: 'x', banned: true });
    const w = fakeWorld([msg(1, 100, 'old'), msg(2, 200, 'new')]);
    const chatsInfo = vi.fn(async (_ids: unknown[]) => [
      // Unsubscribed: the channel itself stays ACTIVE — the account is just not among its participants.
      { id: 20, type: 'CHANNEL', status: 'ACTIVE', participants: { '9': 1 } },
      { id: 21, type: 'CHANNEL', status: 'ACTIVE', participants: { '5': 1 } },
    ]);
    (w.sync.deps.max as unknown as { chatsInfo: typeof chatsInfo }).chatsInfo = chatsInfo;
    const rememberChat = vi.fn();
    w.sync.deps.rememberChat = rememberChat;
    w.sync.deps.getMyAccountId = () => 5;
    await syncAllChatsToTelegram(w.sync, [], () => 'x');
    expect(chatsInfo).toHaveBeenCalledTimes(1);
    expect(chatsInfo).toHaveBeenCalledWith(['20', '21', '22']); // a banned chat is not asked about
    expect(w.sends).toEqual([
      { text: 'new', topicId: 121 },
      { text: 'new', topicId: 122 }, // MAX said nothing about it — caught up as before
    ]);
    expect(rememberChat).toHaveBeenCalledWith({ id: 21, type: 'CHANNEL', status: 'ACTIVE', participants: { '5': 1 } });
    expect(w.sync.isCaughtUp('20')).toBe(false);
    // No ban: should MAX be wrong and the posts keep coming, the next live one goes through and brings the gap.
    expect((await store.getByMaxChatId('20'))?.banned).toBeFalsy();
    await w.livePush(20, msg(3, 300, 'live'));
    expect(w.sends.slice(2)).toEqual([
      { text: 'new', topicId: 120 },
      { text: 'live', topicId: 120 },
    ]);
  });

  it('catches the missing chats up as before when MAX does not describe them', async () => {
    await store.upsert({ maxChatId: '20', telegramTopicId: 120, title: 'Канал', createdAt: 'x', historyBackfillCursor: '150' });
    const w = fakeWorld([msg(2, 200, 'new')]);
    (w.sync.deps.max as unknown as { chatsInfo: () => Promise<unknown[]> }).chatsInfo = async () => {
      throw new Error('Timed out waiting for 0x0030 [CHAT_INFO]');
    };
    await syncAllChatsToTelegram(w.sync, [], () => 'x');
    expect(w.sends).toEqual([{ text: 'new', topicId: 120 }]);
  });
});

describe('late messages and authors', () => {
  it('a message delivered late gets its MAX time; a fresh one and BACKFILL_TIME=off get none', () => {
    const sent = Date.parse('2026-09-10T08:27:00Z');
    expect(lateTimeStamp(sent, { TZ: 'Europe/Moscow' }, sent + 6 * 60_000)).toBe('🕓 10.09.2026, 11:27');
    expect(lateTimeStamp(sent, {}, sent + 6 * 60_000)).toBe('🕓 10.09.2026, 11:27'); // МСК by default
    expect(lateTimeStamp(sent, {}, sent + 4 * 60_000)).toBeUndefined(); // the live message a catch-up delivers
    expect(lateTimeStamp(sent, { BACKFILL_TIME: 'off' }, sent + 60 * 60_000)).toBeUndefined();
    expect(lateTimeStamp('мусор', {}, sent)).toBeUndefined();
  });

  it('a group shows its authors by its type, whatever part of its members the chat list carries', () => {
    expect(showsAuthor({ type: 'CHAT', participants: { '1': 0, '2': 0 } })).toBe(true); // GitHub #3: a big group listed with two
    expect(showsAuthor({ type: 'CHAT' })).toBe(true);
    expect(showsAuthor({ type: 'DIALOG', participants: { '1': 0, '2': 0 } })).toBe(false);
    expect(showsAuthor({ participants: { '1': 0, '2': 0, '3': 0 } })).toBe(true); // no type: as before
    expect(showsAuthor({ type: 'CHANNEL', participants: { '1': 0 } })).toBe(false);
    expect(showsAuthor(undefined)).toBe(false);
  });

  it('a history fill writes the author of a group message and its time', async () => {
    delete process.env.BACKFILL_TIME;
    await store.upsert({ maxChatId: '7', telegramTopicId: 100, title: 'Дом', createdAt: 'x' });
    const old = Date.now() - 3 * 86_400_000;
    const w = fakeWorld([{ id: 1, time: old, text: 'лифт сломан', sender: 42 } as unknown as MaxHistoryMessage]);
    w.sync.deps.getChats = () => [{ id: 7, type: 'CHAT', participants: { '5': 0, '42': 0 } }];
    await w.sync.ensureCaughtUp(7);
    expect(w.sends).toHaveLength(1);
    expect(w.sends[0]!.text).toMatch(/^👤 [^\n]+:\nлифт сломан\n🕓 \d\d\.\d\d\.\d{4}, \d\d:\d\d$/);
  });

  it('an author line with nothing under it (a bare photo) gets the time right below, no empty line', async () => {
    delete process.env.BACKFILL_TIME;
    await store.upsert({ maxChatId: '7', telegramTopicId: 100, title: 'Дом', createdAt: 'x' });
    const old = Date.now() - 86_400_000;
    const w = fakeWorld([{ id: 1, time: old, sender: 42, attaches: [{ _type: 'PHOTO', photoId: 9 }] } as unknown as MaxHistoryMessage]);
    w.sync.deps.getChats = () => [{ id: 7, type: 'CHAT' }];
    await w.sync.ensureCaughtUp(7);
    expect(w.sends[0]!.text).toMatch(/^👤 [^\n]+:\n🕓 \d\d\.\d\d\.\d{4}, \d\d:\d\d$/);
  });
});

describe('history depth (days)', () => {
  const DAY = 86_400_000;

  it('a topic filled from scratch gets only the last N days, under a line saying so', async () => {
    await store.upsert({ maxChatId: '7', telegramTopicId: 100, title: 'Дом', createdAt: 'x' });
    const now = Date.now();
    const w = fakeWorld([msg(1, now - 10 * DAY, 'старое'), msg(2, now - 2 * DAY, 'на неделе'), msg(3, now - 60_000, 'свежее')]);
    w.sync.deps.historyDays = () => 7;
    await w.sync.ensureCaughtUp(7);
    expect(w.sends.map((s) => s.text)).toEqual([historyDaysNotice(7), 'на неделе', 'свежее']);
  });

  it('nothing within the depth: the topic says so once, and the next catch-up starts where the depth began', async () => {
    await store.upsert({ maxChatId: '7', telegramTopicId: 100, title: 'Дом', createdAt: 'x' });
    const old = Date.now() - 40 * DAY;
    const w = fakeWorld([msg(1, old, 'давно')]);
    w.sync.deps.historyDays = () => 30;
    await w.sync.ensureCaughtUp(7);
    expect(w.sends.map((s) => s.text)).toEqual([historyDaysNotice(30)]);
    expect(Number((await store.getByMaxChatId('7'))?.historyBackfillCursor)).toBeGreaterThan(old);
  });

  it('the whole history (0) is not cut, and neither is a catch-up from a cursor', async () => {
    await store.upsert({ maxChatId: '7', telegramTopicId: 100, title: 'Дом', createdAt: 'x' });
    await store.upsert({ maxChatId: '8', telegramTopicId: 101, title: 'Дача', createdAt: 'x', historyBackfillCursor: String(Date.now() - 90 * DAY) });
    const now = Date.now();
    const w = fakeWorld([msg(1, now - 60 * DAY, 'давно'), msg(2, now - 60_000, 'свежее')]);
    w.sync.deps.historyDays = () => 0;
    await w.sync.ensureCaughtUp(7);
    expect(w.sends.map((s) => s.text)).toEqual(['давно', 'свежее']);
    w.sync.deps.historyDays = () => 7;
    await w.sync.ensureCaughtUp(8); // its cursor is older than the depth: everything new still comes
    expect(w.sends.slice(2).map((s) => s.text)).toEqual(['давно', 'свежее']);
  });
});

describe('isLeftChat', () => {
  it('is MAX saying the account is out of a group or channel — never a dialog, never an unclear answer', () => {
    expect(isLeftChat({ type: 'CHANNEL', status: 'LEFT' })).toBe(true);
    expect(isLeftChat({ type: 'CHAT', status: 'REMOVED' })).toBe(true);
    expect(isLeftChat({ type: 'CHAT', status: 'CLOSED' })).toBe(true);
    expect(isLeftChat({ type: 'CHANNEL', status: 'ACTIVE' })).toBe(false);
    expect(isLeftChat({ type: 'CHANNEL', status: 'HIDDEN' })).toBe(false);
    // A channel's status is its own: membership is the account among the participants.
    expect(isLeftChat({ type: 'CHANNEL', status: 'ACTIVE', participants: { '9': 1 } }, 5)).toBe(true);
    expect(isLeftChat({ type: 'CHANNEL', status: 'ACTIVE', participants: {} }, 5)).toBe(true);
    expect(isLeftChat({ type: 'CHANNEL', status: 'ACTIVE', participants: { '5': 1 } }, 5)).toBe(false);
    expect(isLeftChat({ type: 'CHANNEL', status: 'ACTIVE', participants: { '9': 1 } })).toBe(false); // own id unknown
    expect(isLeftChat({ type: 'CHANNEL', status: 'ACTIVE' }, 5)).toBe(false); // no participants: not known
    expect(isLeftChat({ type: 'DIALOG', status: 'REMOVED' })).toBe(false);
    expect(isLeftChat({ type: 'DIALOG', status: 'ACTIVE', participants: { '9': 1 } }, 5)).toBe(false);
    expect(isLeftChat({ type: 'CHANNEL' })).toBe(false);
    expect(isLeftChat(undefined)).toBe(false);
  });
});

describe('ChatBannedError', () => {
  it('names the chat', () => {
    const err = new ChatBannedError('7');
    expect(err.chatId).toBe('7');
    expect(err.name).toBe('ChatBannedError');
  });
});

describe('HISTORY_LIMIT setting', () => {
  it('reads a positive whole number, anything else means the whole history', () => {
    expect(historyLimitFromEnv({ HISTORY_LIMIT: '300' })).toBe(300);
    expect(historyLimitFromEnv({ HISTORY_LIMIT: ' 50 ' })).toBe(50);
    expect(historyLimitFromEnv({})).toBe(0);
    expect(historyLimitFromEnv({ HISTORY_LIMIT: '0' })).toBe(0);
    expect(historyLimitFromEnv({ HISTORY_LIMIT: '-5' })).toBe(0);
    expect(historyLimitFromEnv({ HISTORY_LIMIT: 'all' })).toBe(0);
    expect(historyLimitFromEnv({ HISTORY_LIMIT: '1.5' })).toBe(0);
  });

  it('says the number the Russian way', () => {
    expect(historyLimitNotice(1)).toMatch(/^📜 Здесь последнее 1 сообщение этого чата/);
    expect(historyLimitNotice(3)).toMatch(/последние 3 сообщения этого/);
    expect(historyLimitNotice(12)).toMatch(/последние 12 сообщений этого/);
    expect(historyLimitNotice(21)).toMatch(/последнее 21 сообщение этого/);
    expect(historyLimitNotice(300)).toMatch(/последние 300 сообщений этого/);
  });
});

describe('channel topics filled from scratch', () => {
  it('say «последние N постов канала»', () => {
    expect(historyLimitNotice(50, true)).toBe('📜 Здесь последние 50 постов канала. Более ранние — в MAX.');
    expect(historyLimitNotice(21, true)).toBe('📜 Здесь последний 21 пост канала. Более ранние — в MAX.');
    expect(historyLimitNotice(3, true)).toBe('📜 Здесь последние 3 поста канала. Более ранние — в MAX.');
  });
});

// 1.4.7: the «Здесь последние N…» line once, strikes for the text part, «📜 Ещё 20 постов».
describe('a fill that breaks off and starts again', () => {
  const channel = (id: number) => [{ id, type: 'CHANNEL', status: 'ACTIVE' }];
  const posts = (n: number): MaxHistoryMessage[] => Array.from({ length: n }, (_, i) => msg(i + 1, (i + 1) * 100, `p${i + 1}`));
  const markupOf = (w: ReturnType<typeof fakeWorld>, text: string) =>
    (w.telegram.sendMessage.mock.calls.find((c) => c[1] === text)?.[2] as { reply_markup?: unknown } | undefined)?.reply_markup;

  it('says «Здесь последние 10 постов канала» once, and the button once, after the last post, however many times it restarts', async () => {
    await store.upsert({ maxChatId: '-5', telegramTopicId: 100, title: 'Канал', createdAt: 'x' });
    let failing = true;
    const w = fakeWorld(posts(12), (text) => {
      if (failing && text === 'p3') throw badGateway();
    });
    w.sync.deps.getChats = () => channel(-5);
    const note = historyLimitNotice(CHANNEL_HISTORY_LIMIT, true);
    // The very first post fails, twice: before 1.4.7 each restart was one more «from scratch» with the line again.
    await expect(w.sync.ensureCaughtUp(-5)).rejects.toThrow('Bad Gateway');
    expect(w.sends.map((s) => s.text)).toEqual([note]);
    expect((await store.getByMaxChatId(-5))?.historyBackfillCursor).toBe('299'); // right below the oldest post of the fill
    await expect(w.sync.ensureCaughtUp(-5)).rejects.toThrow('Bad Gateway');
    expect(w.sends.map((s) => s.text)).toEqual([note]);
    failing = false;
    await w.sync.ensureCaughtUp(-5);
    expect(w.sends.map((s) => s.text)).toEqual([note, ...posts(12).slice(2).map((p) => p.text), MORE_POSTS_PROMPT]);
    expect(markupOf(w, note)).toBeUndefined();
    expect(markupOf(w, MORE_POSTS_PROMPT)).toEqual(morePostsKeyboard(-5, 300));
    expect((await store.getByMaxChatId(-5))?.historyBackfillCursor).toBe('1200');
    expect((await store.getByMaxChatId(-5))?.morePostsBefore).toBeUndefined();
    expect(w.sync.isCaughtUp(-5)).toBe(true);
    // A later catch-up does not bring the button again.
    w.sync.markDirty(-5);
    await w.sync.ensureCaughtUp(-5);
    expect(w.sends.filter((s) => s.text === MORE_POSTS_PROMPT)).toHaveLength(1);
  });

  it('a channel no longer than the cap gets neither the line nor the button', async () => {
    await store.upsert({ maxChatId: '-6', telegramTopicId: 100, title: 'Канал', createdAt: 'x' });
    const w = fakeWorld(posts(4));
    w.sync.deps.getChats = () => channel(-6);
    await w.sync.ensureCaughtUp(-6);
    expect(w.sends.map((s) => s.text)).toEqual(['p1', 'p2', 'p3', 'p4']);
    expect(w.telegram.sendMessage.mock.calls.every((c) => (c[2] as { reply_markup?: unknown }).reply_markup === undefined)).toBe(true);
  });

  it('HISTORY_LIMIT and the history depth say their line once too; an ordinary chat gets no button', async () => {
    await store.upsert({ maxChatId: '8', telegramTopicId: 100, title: 'Чат', createdAt: 'x' });
    let failing = true;
    const w = fakeWorld(posts(5), (text) => {
      if (failing && text === 'p5') throw badGateway();
    }, undefined, 2);
    await expect(w.sync.ensureCaughtUp(8)).rejects.toThrow('Bad Gateway');
    failing = false;
    await w.sync.ensureCaughtUp(8);
    expect(w.sends.map((s) => s.text)).toEqual([historyLimitNotice(2), 'p4', 'p5']);
    expect(markupOf(w, historyLimitNotice(2))).toBeUndefined();

    await store.upsert({ maxChatId: '9', telegramTopicId: 101, title: 'Дом', createdAt: 'x' });
    const now = Date.now();
    const DAY = 86_400_000;
    failing = true;
    const d = fakeWorld([msg(1, now - 10 * DAY, 'старое'), msg(2, now - 2 * DAY, 'на неделе'), msg(3, now - 60_000, 'свежее')], (text) => {
      if (failing && text === 'на неделе') throw badGateway();
    });
    d.sync.deps.historyDays = () => 7;
    await expect(d.sync.ensureCaughtUp(9)).rejects.toThrow('Bad Gateway');
    failing = false;
    await d.sync.ensureCaughtUp(9);
    expect(d.sends.map((s) => s.text)).toEqual([historyDaysNotice(7), 'на неделе', 'свежее']);
  });
});

describe('a post that keeps failing on its text', () => {
  it('after three failed tries the next one leaves a «не удалось перенести» note and the run goes on', async () => {
    await store.upsert({ maxChatId: '42', telegramTopicId: 100, title: 'Канал', createdAt: 'x', historyBackfillCursor: '50' });
    const w = fakeWorld(
      [msg(1, 100, 'ok'), msg(2, 200, 'bad'), msg(3, 300, 'after')],
      (text) => {
        if (text === 'bad') throw badGateway();
      },
      new StrikeCounter(3, 500, 0),
    );
    for (let i = 0; i < 3; i++) await expect(w.sync.ensureCaughtUp(42)).rejects.toThrow('Bad Gateway');
    expect(w.sends.map((s) => s.text)).toEqual(['ok']);
    expect((await store.getByMaxChatId('42'))?.historyBackfillCursor).toBe('100');
    await w.sync.ensureCaughtUp(42);
    expect(w.sends.map((s) => s.text)).toEqual(['ok', gaveUpStubText(200), 'after']);
    expect((await store.getByMaxChatId('42'))?.historyBackfillCursor).toBe('300');
    expect(w.sync.isCaughtUp('42')).toBe(true);
  });

  it('when the note does not go out either it is Telegram that is down: the post waits and arrives whole later', async () => {
    await store.upsert({ maxChatId: '42', telegramTopicId: 100, title: 'Канал', createdAt: 'x', historyBackfillCursor: '50' });
    let down = true;
    const w = fakeWorld(
      [msg(1, 100, 'one'), msg(2, 200, 'two')],
      () => {
        if (down) throw badGateway();
      },
      new StrikeCounter(3, 500, 0),
    );
    for (let i = 0; i < 6; i++) await expect(w.sync.ensureCaughtUp(42)).rejects.toThrow('Bad Gateway');
    expect(w.sends).toHaveLength(0);
    expect((await store.getByMaxChatId('42'))?.historyBackfillCursor).toBe('50');
    down = false;
    await w.sync.ensureCaughtUp(42);
    expect(w.sends.map((s) => s.text)).toEqual(['one', 'two']);
  });

  it('three quick failures (a short outage) do not strike a post out — the default span is an hour', async () => {
    await store.upsert({ maxChatId: '42', telegramTopicId: 100, title: 'Канал', createdAt: 'x', historyBackfillCursor: '50' });
    let failing = true;
    const w = fakeWorld([msg(1, 100, 'bad'), msg(2, 200, 'after')], (text) => {
      if (failing && text === 'bad') throw badGateway();
    });
    for (let i = 0; i < 5; i++) await expect(w.sync.ensureCaughtUp(42)).rejects.toThrow('Bad Gateway');
    expect(w.sends).toHaveLength(0);
    failing = false;
    await w.sync.ensureCaughtUp(42);
    expect(w.sends.map((s) => s.text)).toEqual(['bad', 'after']);
  });

  it('text failures never degrade the attachments of the message a Telegram outage stopped at', async () => {
    await store.upsert({ maxChatId: '42', telegramTopicId: 100, title: 'Анна', createdAt: 'x' });
    const withPlace = { id: 1, time: 100, text: 'мы тут', attaches: [{ _type: 'LOCATION', latitude: 1, longitude: 2 }] } as unknown as MaxHistoryMessage;
    let down = true;
    const w = fakeWorld(
      [withPlace],
      () => {
        if (down) throw badGateway();
      },
      new StrikeCounter(3, 500, 0),
    );
    for (let i = 0; i < 5; i++) await expect(w.sync.ensureCaughtUp(42)).rejects.toThrow('Bad Gateway');
    down = false;
    await w.sync.ensureCaughtUp(42);
    expect(w.sends.map((s) => s.text)).toEqual(['мы тут']);
    expect(w.telegram.sendLocation).toHaveBeenCalledTimes(1); // the real location, not a placeholder
  });

  it('the note names the MAX time and says where the message is', () => {
    expect(gaveUpStubText(Date.UTC(2026, 11, 1, 9, 30), 'Europe/Moscow')).toBe('⚠️ Сообщение из MAX (01.12.2026, 12:30) не удалось перенести сюда — несколько попыток подряд сорвались. Оно есть в MAX.');
    expect(gaveUpStubText(undefined)).toContain('неизвестно когда');
  });
});

describe('«📜 Ещё 20 постов»', () => {
  const T0 = Date.UTC(2026, 10, 1, 9, 0); // 01.11.2026 12:00 МСК
  const DAY = 86_400_000;
  const feed = (n: number): MaxHistoryMessage[] => Array.from({ length: n }, (_, i) => msg(i + 1, T0 + i * DAY, `p${i + 1}`));
  const lastMarkup = (w: ReturnType<typeof fakeWorld>) => (w.telegram.sendMessage.mock.calls.at(-1)?.[2] as { reply_markup?: unknown }).reply_markup;
  const world = async (n: number, onSend?: (text: string) => void) => {
    await store.upsert({ maxChatId: '-5', telegramTopicId: 100, title: 'Канал', createdAt: 'x' });
    const w = fakeWorld(feed(n), onSend);
    w.sync.deps.getChats = () => [{ id: -5, type: 'CHANNEL', status: 'ACTIVE' }];
    await w.sync.ensureCaughtUp(-5);
    w.sends.length = 0;
    return w;
  };

  it('each press brings the next 20 older posts under a line with their dates, then the button again — until the channel runs out', async () => {
    const w = await world(35); // the topic holds p26…p35
    const cursor = (await store.getByMaxChatId(-5))?.historyBackfillCursor;
    await w.sync.runInChat(-5, () => w.sync.loadOlder(-5, T0 + 25 * DAY));
    expect(w.sends.map((s) => s.text)).toEqual([
      olderPostsHeader(T0 + 5 * DAY, T0 + 24 * DAY),
      ...feed(35).slice(5, 25).map((p) => p.text),
      olderPostsFooter(T0 + 5 * DAY, true),
    ]);
    expect(w.sends[0]?.text).toBe('📜 Более ранние посты: с 06.11.2026 по 25.11.2026');
    expect(w.sends.every((s) => s.topicId === 100)).toBe(true);
    expect(lastMarkup(w)).toEqual(morePostsKeyboard(-5, T0 + 5 * DAY));

    w.sends.length = 0;
    await w.sync.runInChat(-5, () => w.sync.loadOlder(-5, T0 + 5 * DAY));
    expect(w.sends.map((s) => s.text)).toEqual([olderPostsHeader(T0, T0 + 4 * DAY), 'p1', 'p2', 'p3', 'p4', 'p5', olderPostsFooter(T0, false)]);
    expect(lastMarkup(w)).toBeUndefined(); // nothing older: no button

    w.sends.length = 0;
    await w.sync.runInChat(-5, () => w.sync.loadOlder(-5, T0));
    expect(w.sends.map((s) => s.text)).toEqual([NO_OLDER_POSTS_TEXT]);
    // Older posts are below the history cursor: it stays where the fill left it.
    expect((await store.getByMaxChatId(-5))?.historyBackfillCursor).toBe(cursor);
  });

  it('exactly 20 older posts: all of them, and no button after', async () => {
    const w = await world(30);
    await w.sync.runInChat(-5, () => w.sync.loadOlder(-5, T0 + 20 * DAY));
    expect(w.sends).toHaveLength(22);
    expect(w.sends.at(-1)?.text).toBe(olderPostsFooter(T0, false));
    expect(lastMarkup(w)).toBeUndefined();
  });

  it('older posts carry their MAX date like the rest of the history', async () => {
    delete process.env.BACKFILL_TIME;
    const w = await world(12);
    await w.sync.runInChat(-5, () => w.sync.loadOlder(-5, T0 + 2 * DAY));
    expect(w.sends.map((s) => s.text)).toEqual([olderPostsHeader(T0, T0 + DAY), 'p1\n🕓 01.11.2026, 12:00', 'p2\n🕓 02.11.2026, 12:00', olderPostsFooter(T0, false)]);
  });

  it('a press that breaks off half-way does not repeat what went out when pressed again', async () => {
    let failing = false;
    const w = await world(20, (text) => {
      if (failing && text === 'p4') throw badGateway();
    });
    failing = true;
    await expect(w.sync.runInChat(-5, () => w.sync.loadOlder(-5, T0 + 10 * DAY))).rejects.toThrow('Bad Gateway');
    expect(w.sends.map((s) => s.text)).toEqual([olderPostsHeader(T0, T0 + 9 * DAY), 'p1', 'p2', 'p3']);
    failing = false;
    w.sends.length = 0;
    await w.sync.runInChat(-5, () => w.sync.loadOlder(-5, T0 + 10 * DAY));
    expect(w.sends.map((s) => s.text)).toEqual([olderPostsHeader(T0, T0 + 9 * DAY), 'p4', 'p5', 'p6', 'p7', 'p8', 'p9', 'p10', olderPostsFooter(T0, false)]);
  });

  it('does nothing for a banned chat or one without a topic', async () => {
    const w = await world(15);
    await store.setBanned(-5, true);
    await w.sync.loadOlder(-5, T0 + 5 * DAY);
    await w.sync.loadOlder(777, T0);
    expect(w.sends).toHaveLength(0);
  });

  it('the button carries the chat and the time, within the 64 bytes Telegram allows', () => {
    const kb = morePostsKeyboard('-68327740517022', 1796000000123);
    const button = kb.inline_keyboard[0]?.[0] as { text: string; callback_data: string };
    expect(button.text).toBe('📜 Ещё 20 постов');
    expect(MORE_POSTS_LABEL).toBe(`📜 Ещё ${CHANNEL_MORE_POSTS} постов`);
    expect(Buffer.byteLength(button.callback_data)).toBeLessThanOrEqual(64);
    expect(parseMorePostsData(button.callback_data)).toEqual({ chatId: '-68327740517022', before: 1796000000123 });
    expect(parseMorePostsData('tlmx_more:abc:1')).toBeNull();
    expect(parseMorePostsData('tlmx_more:5:0')).toBeNull();
    expect(parseMorePostsData('tlmx_hist:7')).toBeNull();
  });
});
