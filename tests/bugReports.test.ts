import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BUGREPORT_BOT_DESCRIPTION,
  REPLY_BLOCKED_WARNING,
  REPLY_FAILED_WARNING,
  createBugReports,
  STRAY_REPLY,
  WHO_PREFIX,
  WHO_PROMPT,
  whoKeyboard,
  isBlockedByUser,
  isCommandNotReport,
  sourceLabel,
  startSource,
} from '../src/bridge/bugReports.js';
import { BugReportStore } from '../src/store/bugReportStore.js';

describe('isCommandNotReport', () => {
  it('answers the bridge commands pressed from a menu instead of relaying them', () => {
    expect(isCommandNotReport('/logout')).toBe(true);
    expect(isCommandNotReport('/version')).toBe(true);
    expect(isCommandNotReport('/help@SomeBot')).toBe(true);
    expect(isCommandNotReport('  /panel ')).toBe(true);
  });

  it('leaves /start and real reports alone', () => {
    expect(isCommandNotReport('/start')).toBe(false);
    expect(isCommandNotReport('/start login')).toBe(false);
    expect(isCommandNotReport('Не приходят фото')).toBe(false);
    expect(isCommandNotReport('после /version ничего не происходит')).toBe(false);
    expect(isCommandNotReport('/')).toBe(false);
    expect(isCommandNotReport(undefined)).toBe(false);
  });
});

describe('BUGREPORT_BOT_DESCRIPTION', () => {
  it('fits Telegram’s 512-character limit', () => {
    expect(BUGREPORT_BOT_DESCRIPTION.length).toBeLessThanOrEqual(512);
  });
});

describe('report source labels', () => {
  it('reads the label of a deep link start', () => {
    expect(startSource('/start site')).toBe('site');
    expect(startSource('/start@TelemaxSvv_bot guide')).toBe('guide');
    expect(startSource('/start')).toBeUndefined();
    expect(startSource('/start два слова')).toBeUndefined();
    expect(startSource('/start <b>x</b>')).toBeUndefined();
    expect(startSource('/start ' + 'a'.repeat(65))).toBeUndefined();
    expect(startSource(undefined)).toBeUndefined();
  });

  it('names known labels in words and shows unknown ones as is', () => {
    expect(sourceLabel('site')).toBe('сайт');
    expect(sourceLabel('help')).toBe('/help в мосту');
    expect(sourceLabel('vk_post')).toBe('vk_post');
  });
});

describe('isBlockedByUser', () => {
  it('tells a blocked bot from other delivery failures', () => {
    expect(isBlockedByUser({ response: { error_code: 403, description: 'Forbidden: bot was blocked by the user' } })).toBe(true);
    expect(isBlockedByUser({ response: { error_code: 403, description: 'Forbidden: user is deactivated' } })).toBe(true);
    expect(isBlockedByUser({ response: { error_code: 400, description: 'Bad Request: message to copy not found' } })).toBe(false);
    expect(isBlockedByUser(new Error('socket hang up'))).toBe(false);
  });
});

describe('createBugReports', () => {
  type Sent = { chat: unknown; text?: string; thread?: number; copyFrom?: unknown };
  function setup(copyFails?: Error) {
    const sent: Sent[] = [];
    const bot = {
      telegram: {
        createForumTopic: async () => ({ message_thread_id: 77 }),
        sendMessage: async (chat: unknown, text: string, opts?: { message_thread_id?: number }) => {
          sent.push({ chat, text, thread: opts?.message_thread_id });
        },
        copyMessage: async (chat: unknown, from: unknown, _id: number, opts?: { message_thread_id?: number }) => {
          if (copyFails && chat === 555) throw copyFails;
          sent.push({ chat, copyFrom: from, thread: opts?.message_thread_id });
        },
      },
    };
    const replies: string[] = [];
    const dm = (text: string, id = 1) =>
      ({ chat: { id: 555 }, from: { id: 555, first_name: 'Тест' }, message: { text, message_id: id }, reply: async (t: string) => void replies.push(t) }) as never;
    const edited: string[] = [];
    const press = (data: string) =>
      ({
        chat: { id: 555 },
        from: { id: 555, first_name: 'Тест' },
        callbackQuery: { data },
        answerCbQuery: async () => true,
        editMessageText: async (t: string) => void edited.push(t),
        reply: async (t: string) => void replies.push(t),
      }) as never;
    const store = new BugReportStore(path.join(mkdtempSync(path.join(os.tmpdir(), 'bugrep-')), 'b.json'));
    const reports = createBugReports({ bot: bot as never, targetGroupId: '-100', enabled: true, store });
    return { sent, replies, dm, press, edited, reports };
  }

  it('puts the start label into the new topic header', async () => {
    const { sent, dm, reports } = setup();
    await reports.handleIncomingPrivate(dm('/start guide'));
    await reports.handleIncomingPrivate(dm('Установить приложение', 2));
    const header = sent.find((m) => m.text?.startsWith('🐞 Баг-репорт'));
    expect(header?.text).toContain('Пришёл: инструкция на сайте');
    expect(header?.thread).toBe(77);
  });

  it('leaves the line out when the reporter came without a label', async () => {
    const { sent, dm, reports } = setup();
    await reports.handleIncomingPrivate(dm('/start'));
    await reports.handleIncomingPrivate(dm('Не приходят фото', 2));
    expect(sent.find((m) => m.text?.startsWith('🐞 Баг-репорт'))?.text).not.toContain('Пришёл');
  });

  it('says plainly when the reporter blocked the bot', async () => {
    const blocked = Object.assign(new Error('403'), { response: { error_code: 403, description: 'Forbidden: bot was blocked by the user' } });
    const { sent, dm, reports } = setup(blocked);
    await reports.handleIncomingPrivate(dm('Привет', 2));
    const reply = { chat: { id: -100 }, message: { message_thread_id: 77, message_id: 9 } } as never;
    expect(await reports.relayTopicReply(reply)).toBe(true);
    expect(sent.at(-1)?.text).toBe(REPLY_BLOCKED_WARNING);
  });

  it('keeps the old warning for other failures', async () => {
    const { sent, dm, reports } = setup(new Error('Bad Request: message to copy not found'));
    await reports.handleIncomingPrivate(dm('Привет', 2));
    await reports.relayTopicReply({ chat: { id: -100 }, message: { message_thread_id: 77, message_id: 9 } } as never);
    expect(sent.at(-1)?.text).toBe(REPLY_FAILED_WARNING);
  });

  it('asks «Кто вы?» on /start and puts the answer into the header', async () => {
    const { sent, replies, dm, press, edited, reports } = setup();
    await reports.handleIncomingPrivate(dm('/start bridge'));
    expect(replies.at(-1)).toBe(WHO_PROMPT);
    await reports.handleIncomingPrivate(press(`${WHO_PREFIX}own`));
    expect(edited.at(-1)).toContain('Опишите проблему');
    await reports.handleIncomingPrivate(dm('Не приходят фото', 2));
    const header = sent.find((m) => m.text?.startsWith('🐞 Баг-репорт'))?.text;
    expect(header).toContain('Пришёл: ответ чужого моста');
    expect(header).toContain('Кто: свой мост');
  });

  it('«Просто нашёл бота» gets the guide and opens no topic', async () => {
    const { sent, dm, press, edited, reports } = setup();
    await reports.handleIncomingPrivate(dm('/start'));
    await reports.handleIncomingPrivate(press(`${WHO_PREFIX}stray`));
    expect(edited.at(-1)).toBe(STRAY_REPLY);
    expect(sent).toEqual([]);
  });

  it('ignores an unknown answer', async () => {
    const { sent, dm, press, edited, reports } = setup();
    await reports.handleIncomingPrivate(press(`${WHO_PREFIX}nope`));
    expect(edited).toEqual([]);
    await reports.handleIncomingPrivate(dm('Привет', 2));
    expect(sent.find((m) => m.text?.startsWith('🐞 Баг-репорт'))?.text).not.toContain('Кто:');
  });

  it('has one button per answer', () => {
    expect(whoKeyboard().inline_keyboard.map((r) => r[0]?.callback_data)).toEqual([`${WHO_PREFIX}own`, `${WHO_PREFIX}plan`, `${WHO_PREFIX}stray`]);
  });
});
