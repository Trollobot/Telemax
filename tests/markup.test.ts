import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Telegraf } from 'telegraf';
import type { MessageEntity } from 'telegraf/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cutEntities, elementsForMax, entitiesFromMax, shiftEntities, textExtra, withFormatting } from '../src/bridge/markup.js';
import { resolveForwardContent, sendTextPieces, wireBridge } from '../src/bridge/sync.js';
import { splitTelegramText, splitTextRanges } from '../src/bridge/text.js';
import type { MaxClient } from '../src/max/client.js';
import { OPCODES } from '../src/max/opcodes.js';
import { ChatMapStore } from '../src/store/chatMapStore.js';

const SITE = 'https://telemax.svnest.ru/news/';
const refusal = (description: string, error_code = 400) => Object.assign(new Error(`${error_code}: ${description}`), { response: { error_code, description } });
/** What each entity covers — offsets are right when the words are. */
const words = (text: string, entities: readonly MessageEntity[] | undefined) => (entities ?? []).map((e) => [e.type, text.slice(e.offset, e.offset + e.length)]);

describe('MAX elements -> Telegram entities', () => {
  it('maps every type MAX has a twin for, ranges in UTF-16 units', () => {
    const text = '🔥 жирный курсив черта зачерк моно';
    const el = (type: string, w: string) => ({ type, from: text.indexOf(w), length: w.length });
    const out = entitiesFromMax(text, [el('STRONG', 'жирный'), el('EMPHASIZED', 'курсив'), el('UNDERLINE', 'черта'), el('STRIKETHROUGH', 'зачерк'), el('MONOSPACED', 'моно')]);
    expect(words(text, out)).toEqual([['bold', 'жирный'], ['italic', 'курсив'], ['underline', 'черта'], ['strikethrough', 'зачерк'], ['code', 'моно']]);
    expect(entitiesFromMax('цитата', [{ type: 'QUOTE', length: 6 }])).toEqual([{ type: 'blockquote', offset: 0, length: 6 }]);
    expect(entitiesFromMax('a = 1', [{ type: 'CODE', length: 5 }])).toEqual([{ type: 'pre', offset: 0, length: 5 }]);
  });

  it('a link behind words, `from` left out at 0, a bold heading counted once', () => {
    expect(entitiesFromMax('Подписаться', [{ type: 'HEADING', length: 11, attributes: { level: 1 } }, { type: 'STRONG', length: 11 }, { type: 'LINK', length: 11, attributes: { url: SITE } }])).toEqual([
      { type: 'bold', offset: 0, length: 11 },
      { type: 'text_link', url: SITE, offset: 0, length: 11 },
    ]);
  });

  it('leaves a written-out address to Telegram, but not one that leads elsewhere', () => {
    const text = `смотри ${SITE}`;
    const link = (url: string) => entitiesFromMax(text, [{ type: 'LINK', from: 7, length: SITE.length, attributes: { url } }]);
    expect(link('https://telemax.svnest.ru/news')).toEqual([]);
    expect(link('https://evil.example/')).toMatchObject([{ type: 'text_link', url: 'https://evil.example/' }]);
  });

  it('takes web links only, adding the scheme MAX left out', () => {
    const url = (u: unknown) => (entitiesFromMax('слово', [{ type: 'LINK', length: 5, attributes: { url: u } }])[0] as { url?: string } | undefined)?.url;
    expect(url('telemax.svnest.ru/news')).toBe('https://telemax.svnest.ru/news');
    expect(url('site.ru:8080')).toBe('https://site.ru:8080');
    for (const bad of ['tg://proxy?server=x', 'javascript:alert(1)', 'mailto:a@b.ru', 'user@site.ru', 'не ссылка', 'слово', '', 42, undefined, `https://a.b/${'x'.repeat(2048)}`]) expect(url(bad)).toBeUndefined();
  });

  it('keeps ranges inside the text and off the middle of an emoji, drops garbage', () => {
    expect(entitiesFromMax('кор', [{ type: 'STRONG', length: 50 }])).toEqual([{ type: 'bold', offset: 0, length: 3 }]);
    expect(entitiesFromMax('🔥🔥 x', [{ type: 'STRONG', from: 1, length: 2 }])).toEqual([{ type: 'bold', offset: 0, length: 4 }]);
    expect(entitiesFromMax('abc', [null, 5, {}, { type: 'STRONG' }, { type: 'STRONG', from: -1, length: 2 }, { type: 'STRONG', from: 3, length: 1 }, { type: 'STRONG', from: 'x', length: 1 }, { type: 'USER_MENTION', length: 3 }, { type: 'toString', length: 3 }, { type: 'LINK', length: 3 }] as never)).toEqual([]);
    for (const bad of [undefined, null, 'x', {}]) expect(entitiesFromMax('abc', bad)).toEqual([]);
    expect(entitiesFromMax(undefined, [{ type: 'STRONG', length: 1 }])).toEqual([]);
  });

  it('survives a hostile message: shapes that throw on conversion, thousands of ranges over a run of slashes', () => {
    const trap = { toString: 1 };
    expect(entitiesFromMax('abc', [{ type: trap, length: 1 }, { type: 'STRONG', from: trap, length: 1 }, { type: 'STRONG', length: trap }, { type: 'LINK', length: 1, attributes: { url: trap } }, { type: 'STRONG', from: 1n, length: 2n }] as never)).toEqual([{ type: 'bold', offset: 1, length: 2 }]);
    const started = performance.now();
    const text = `https://a${'/'.repeat(3900)}x`;
    textExtra(text, entitiesFromMax(text, Array.from({ length: 5000 }, (_, i) => ({ type: 'LINK', from: i % 900, length: 3000, attributes: { url: i % 2 ? 'https://b.ru' : `${'.'.repeat(2047)}@` } }))));
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('a link wins over «code» on the same words, an address written in the code does not', () => {
    const text = 'curl site.ru/x.sh';
    expect(entitiesFromMax(text, [{ type: 'CODE', length: text.length }, { type: 'LINK', from: 5, length: 12, attributes: { url: 'https://site.ru/x.sh' } }])).toEqual([{ type: 'pre', offset: 0, length: text.length }]);
    expect(words('один два', entitiesFromMax('один два', [{ type: 'MONOSPACED', length: 4 }, { type: 'LINK', length: 4, attributes: { url: SITE } }, { type: 'MONOSPACED', from: 5, length: 3 }]))).toEqual([['text_link', 'один'], ['code', 'два']]);
  });
});

describe('Telegram entities -> MAX elements', () => {
  it('maps what MAX has and leaves out the rest', () => {
    const text = '0123456789';
    const e = (type: string, offset: number, more = {}) => ({ type, offset, length: 1, ...more }) as MessageEntity;
    expect(elementsForMax(text, [
      e('bold', 0), e('italic', 1), e('underline', 2), e('strikethrough', 3), e('code', 4), e('pre', 5), e('blockquote', 6), e('expandable_blockquote', 7), e('text_link', 8, { url: SITE }),
      e('spoiler', 9), e('mention', 9), e('url', 9), e('custom_emoji', 9), e('text_link', 9, { url: 'tg://user?id=1' }),
    ])).toEqual([
      ...['STRONG', 'EMPHASIZED', 'UNDERLINE', 'STRIKETHROUGH', 'MONOSPACED', 'CODE', 'QUOTE', 'QUOTE'].map((type, from) => ({ type, from, length: 1 })),
      { type: 'LINK', from: 8, length: 1, attributes: { url: SITE } },
    ]);
    expect(elementsForMax(text, undefined)).toEqual([]);
  });
});

describe('formatting moves with the text', () => {
  it('shifts and cuts', () => {
    const bold: MessageEntity[] = [{ type: 'bold', offset: 2, length: 6 }];
    expect(shiftEntities(bold, 3)).toEqual([{ type: 'bold', offset: 5, length: 6 }]);
    expect(shiftEntities(bold, 3, 2)).toEqual([{ type: 'bold', offset: 5, length: 6 }]);
    expect(shiftEntities(bold, 3, 4)).toEqual([{ type: 'bold', offset: 2, length: 9 }]);
    expect(shiftEntities(bold, 3, 8)).toEqual(bold);
    expect(cutEntities(bold, 0, 4)).toEqual([{ type: 'bold', offset: 2, length: 2 }]);
    expect(cutEntities(bold, 4, 20)).toEqual([{ type: 'bold', offset: 0, length: 4 }]);
    expect(cutEntities(bold, 8, 20)).toEqual([]);
  });

  it('splitTextRanges cuts exactly where splitTelegramText does', () => {
    for (const text of ['', '   ', 'привет', 'слово '.repeat(40), `${'a'.repeat(99)}😀${'b'.repeat(150)}`, `${'x'.repeat(80)}\n${' '.repeat(120)}\nконец`]) {
      const ranges = splitTextRanges(text, 100);
      expect(ranges.map((r) => text.slice(r.start, r.end))).toEqual(splitTelegramText(text, 100));
      expect(ranges.every((r, i) => r.end - r.start <= 100 && r.start >= (ranges[i - 1]?.end ?? 0))).toBe(true);
    }
  });

  it('a long text keeps the formatting of each piece', async () => {
    const text = `${'слово '.repeat(700)}ссылка ${'хвост '.repeat(100)}`;
    const sendMessage = vi.fn(async (_g: string, _t: string, _extra: { entities?: MessageEntity[] }) => ({ message_id: 1 }));
    await sendTextPieces({ telegram: { sendMessage } } as unknown as Telegraf, 'g', 7, text, { entities: [{ type: 'bold', offset: 4000, length: 150 }, { type: 'text_link', url: SITE, offset: text.indexOf('ссылка'), length: 6 }] });
    const sent = sendMessage.mock.calls.map(([, piece, extra]) => words(piece, extra.entities));
    expect(sent).toHaveLength(2);
    expect(sent[0]!.map((w) => w[0])).toEqual(['bold']);
    expect(sent[1]!.map((w) => w[0])).toEqual(['bold', 'text_link']);
    expect(sent[1]![1]).toEqual(['text_link', 'ссылка']);
  });
});

describe('textExtra — the preview card', () => {
  const link = (offset: number, length: number, url = SITE): MessageEntity => ({ type: 'text_link', url, offset, length });
  it('is off only when every link is behind words', () => {
    expect(textExtra('Подписаться', [link(0, 11)])).toEqual({ entities: [link(0, 11)], link_preview_options: { is_disabled: true } });
    expect(textExtra('Site.ru рядом', [link(0, 7, 'https://site.ru/')])).toEqual({ entities: [link(0, 7, 'https://site.ru/')] });
    expect(textExtra(`тут ${SITE}`, [link(0, 3)])).toEqual({ entities: [link(0, 3)] });
    expect(textExtra('жирный', [{ type: 'bold', offset: 0, length: 6 }])).toEqual({ entities: [{ type: 'bold', offset: 0, length: 6 }] });
    expect(textExtra('текст', [])).toEqual({});
  });

  it('is drawn for the address the reader sees, not for a hidden link before it', () => {
    const preview = (text: string, ...links: MessageEntity[]) => textExtra(text, links).link_preview_options;
    expect(preview('Канал — статья https://habr.com/ru/1/.', link(0, 5))).toEqual({ url: 'https://habr.com/ru/1/' });
    expect(preview('Канал и site.ru', link(0, 5), link(8, 7, 'https://site.ru'))).toEqual({ url: 'https://site.ru' });
    expect(preview('https://habr.com/ru/1/ — канал', link(25, 5))).toBeUndefined();
    expect(preview('https://habr.com', link(0, 16))).toEqual({ is_disabled: true }); // leads elsewhere than it says
  });
});

describe('withFormatting', () => {
  const bold: MessageEntity[] = [{ type: 'bold', offset: 0, length: 1 }];
  it('falls back to plain text when Telegram refuses the message', async () => {
    const send = vi.fn(async (e?: readonly MessageEntity[]) => {
      if (e) throw refusal("Bad Request: can't parse entities: wrong offset");
      return 5;
    });
    expect(await withFormatting(bold, send)).toBe(5);
    expect(send.mock.calls).toEqual([[bold], [undefined]]);
  });

  it('falls back when the links make the request too large (413)', async () => {
    const send = vi.fn(async (e?: readonly MessageEntity[]) => {
      if (e) throw refusal('Request Entity Too Large', 413);
      return 5;
    });
    expect(await withFormatting(bold, send)).toBe(5);
  });

  it.each([
    ['«not modified» — the plain text would wipe the formatting', bold, refusal('Bad Request: message is not modified: specified new message content…'), 1],
    ['an outage', bold, refusal('Bad Gateway', 502), 1],
    ['a message without formatting', [], refusal('Bad Request: chat not found'), 1],
    ['another refusal, which comes back as it is', bold, refusal('Bad Request: message thread not found'), 2],
  ])('gives up on %s', async (_name, entities, err, calls) => {
    const send = vi.fn(async () => { throw err; });
    await expect(withFormatting(entities, send)).rejects.toBe(err);
    expect(send).toHaveBeenCalledTimes(calls);
  });
});

// The whole way through the bridge: whatever line it puts in front, the formatting stays on its words.
describe('formatting through the bridge', () => {
  const groupId = '-100200';
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'telemax-markup-'));
    await mkdir(path.join(directory, '.data'));
    vi.stubEnv('FILES', 'off');
    vi.stubEnv('TELEMETRY', 'off');
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  async function setup() {
    type Handler = (ctx: unknown) => Promise<void>;
    const updates = new Map<string, Handler>();
    const map = new ChatMapStore(path.join(directory, '.data', 'chat-map.json'));
    await map.upsert({ maxChatId: '-41', telegramTopicId: 17, createdAt: '2026-01-01', lastSyncedTime: 1 } as never);
    let lastId = 1000;
    const telegram = {
      sendMessage: vi.fn(async (_g: string, _text: string, _extra: { entities?: MessageEntity[] }) => ({ message_id: ++lastId })),
      editMessageText: vi.fn(async (_g: string, _id: number, _i: unknown, _text: string, _extra: { entities?: MessageEntity[] }) => true),
      editMessageCaption: vi.fn(async (_g: string, _id: number, _i: unknown, _text: string, _extra?: { caption_entities?: MessageEntity[] }) => true),
      getChatMember: async () => ({ status: 'creator' }),
    };
    const bot = { telegram, use() {}, action() {}, command() {}, on: (name: string, handler: Handler) => updates.set(name, handler) } as unknown as Telegraf;
    const sendToMax = vi.fn(async (..._args: unknown[]) => ({ cid: ++lastId, messageId: BigInt(lastId), attaches: [], time: Date.now() }));
    const editMessage = vi.fn(async (..._args: unknown[]) => {});
    const max = Object.assign(new EventEmitter(), {
      isLoggedIn: true, markChatRead: async () => {}, sendMessage: sendToMax, editMessage, getChatHistory: async () => [],
      getContactInfo: async () => [{ id: 9, names: [{ name: 'Анна' }] }], getContacts: async () => [], addReaction: async () => {},
    }) as unknown as MaxClient;
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(directory);
    try {
      wireBridge({
        bot, max, chatMapStore: map, targetGroupId: groupId,
        getChats: () => [{ id: -41, type: 'CHAT', title: 'Дача' }], getMyAccountId: () => 7, getContactProfiles: () => new Map([[9, { name: 'Анна' } as never]]),
        getActivePhone: () => '70000000000', getMaxState: () => ({ connected: true, lastLoginAt: null }),
        triggerFullResync: async () => {}, killEverything: async () => ({ endedOnMax: true }), logoutMax: async () => ({ endedOnMax: true }),
        suspendChatSync: async () => () => {},
        auth: { getLastKnownPhone: () => '', requestSms: async () => {}, verifyCode: async () => ({ ok: true }), checkPassword: async () => {} },
        pause: { start() {}, stop: () => false, until: () => null },
      });
    } finally {
      cwd.mockRestore();
    }
    const push = (message: Record<string, unknown>) => max.emit('message', { opcode: OPCODES.PUSH_MESSAGE, payload: { chatId: -41, message } });
    const base = { message_thread_id: 17, chat: { id: Number(groupId) }, from: { id: 5 } };
    return {
      telegram, sendToMax, editMessage, push,
      send: (message: Record<string, unknown>) => updates.get('message')!({ message: { ...base, ...message } }),
      edit: (message: Record<string, unknown>) => updates.get('edited_message')!({ editedMessage: { ...base, ...message } }),
    };
  }

  const elements = [{ type: 'STRONG', length: 6 }, { type: 'LINK', from: 7, length: 6, attributes: { url: SITE } }];
  const marked = [['bold', 'Привет'], ['text_link', 'ссылка']];

  it('MAX -> topic: a group message under its author, then its edit', async () => {
    const b = await setup();
    b.push({ id: 1n, time: Date.now(), sender: 9, text: 'Привет ссылка', elements });
    await vi.waitFor(() => expect(b.telegram.sendMessage).toHaveBeenCalledOnce());
    const [, text, extra] = b.telegram.sendMessage.mock.calls[0]!;
    expect(text).toMatch(/^👤 [^\n]+:\nПривет ссылка/);
    expect(words(text, extra.entities)).toEqual(marked);
    b.push({ id: 1n, time: Date.now(), sender: 9, status: 'EDITED', text: 'Привет ссылка!', elements });
    await vi.waitFor(() => expect(b.telegram.editMessageText).toHaveBeenCalledOnce());
    const [, , , edited, more] = b.telegram.editMessageText.mock.calls[0]!;
    expect(edited).toMatch(/^✏️ /);
    expect(words(edited, more.entities)).toEqual(marked);
  });

  it('MAX -> topic: a reply to an unknown message, a forward, and an edit that ends up in a caption', async () => {
    const b = await setup();
    b.push({ id: 2n, time: Date.now(), sender: 9, text: 'Привет ссылка', elements, link: { type: 'REPLY', message: { id: 77n, text: 'о чём?' } } });
    b.push({ id: 3n, time: Date.now(), sender: 9, text: '', link: { type: 'FORWARD', chatId: -5, message: { id: 78n, sender: 9, text: 'Привет ссылка', elements } } });
    await vi.waitFor(() => expect(b.telegram.sendMessage).toHaveBeenCalledTimes(2));
    for (const [, text, extra] of b.telegram.sendMessage.mock.calls) {
      expect(text).toContain('↩️');
      expect(words(text, extra.entities)).toEqual(marked);
    }
    b.telegram.editMessageText.mockRejectedValue(refusal('Bad Request: there is no text in the message to edit'));
    b.push({ id: 2n, time: Date.now(), sender: 9, status: 'EDITED', text: 'Привет ссылка!', elements });
    await vi.waitFor(() => expect(b.telegram.editMessageCaption).toHaveBeenCalledOnce());
    const [, , , caption, extra] = b.telegram.editMessageCaption.mock.calls[0]!;
    expect(words(caption, extra?.caption_entities)).toEqual(marked);
  });

  it('topic -> MAX: a message, a forwarded one and an edit', async () => {
    const b = await setup();
    const entities = [{ type: 'bold', offset: 0, length: 6 }, { type: 'text_link', offset: 7, length: 6, url: SITE }];
    await b.send({ message_id: 60, text: 'Привет ссылка', entities });
    expect(b.sendToMax.mock.calls[0]).toEqual(['-41', 'Привет ссылка', [], undefined, [{ type: 'STRONG', from: 0, length: 6 }, { type: 'LINK', from: 7, length: 6, attributes: { url: SITE } }]]);
    await b.send({ message_id: 61, text: 'Привет ссылка', entities, forward_origin: { type: 'hidden_user', sender_user_name: 'Кто-то', date: 1 } });
    const [, text, , , sent] = b.sendToMax.mock.calls[1]! as [unknown, string, unknown, unknown, Array<{ type: string; from: number; length: number }>];
    expect(text).toContain('Кто-то');
    expect(sent.map((e) => [e.type, text.slice(e.from, e.from + e.length)])).toEqual([['STRONG', 'Привет'], ['LINK', 'ссылка']]);
    await b.edit({ message_id: 60, text: 'Привет всем', entities: [{ type: 'italic', offset: 7, length: 4 }] });
    expect(b.editMessage.mock.calls[0]!.slice(2)).toEqual(['Привет всем', [], [{ type: 'EMPHASIZED', from: 7, length: 4 }]]);
  });

  it('an unwrapped forward carries the original’s formatting', async () => {
    const max = { getContactInfo: async () => [] } as unknown as MaxClient;
    const out = await resolveForwardContent(max, [], { type: 'FORWARD', message: { text: 'Привет ссылка', elements } }, 1, 2);
    expect(words(out!.text, out!.entities)).toEqual(marked);
  });
});
