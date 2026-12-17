import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createLogger } from '../logger.js';

const logger = createLogger('read-receipts');

/**
 * Read receipts, both ways (an idea from GitHub issue #24 and a user's letter, 2026-12-17):
 *
 * - Telegram → MAX. A bot never learns that someone read a message in a group, so the nearest honest
 *   signal is the owner WRITING in the topic: every own message sent to MAX marks that chat read
 *   there, up to the message just sent (CHAT_MARK). Groups included.
 * - MAX → Telegram. In a 1:1 chat the newest own message carries a 👀 reaction until the other person
 *   has read it in MAX (PUSH_READ_MARK, or their read mark in the chat list after a restart); then
 *   the 👀 goes. Only the newest one: one 👀 per chat, moved along with each new message — a read
 *   mark covers everything before it anyway. Not in groups: «read» there means «read by someone».
 *   A reaction the other person puts in MAX replaces the 👀 (the bot has one reaction per message)
 *   and says «read» just as well.
 *
 * The 👀 watches are kept in .data/read-watch.json, so a restart does not leave a 👀 behind for good.
 */

export const READ_PENDING_EMOJI = '👀';

/** The newest own message of a 1:1 chat that the other person has not read yet. */
export interface ReadWatch {
  maxChatId: string;
  telegramMessageId: number;
  /** MAX server time of the message (ms): read once the other person's mark reaches it. */
  time: number;
}

export interface ReadReceiptDeps {
  /** Puts the bot's reaction on a message in the bridge group (`null` clears it). */
  setReaction: (telegramMessageId: number, emoji: string | null) => Promise<void>;
  markChatRead: (maxChatId: string, mark: number) => Promise<void>;
  /** The other person of a 1:1 chat, or null for a group, a channel, «Избранное» or a chat not known yet. */
  dialogPeer: (maxChatId: string) => number | null;
  /** The read mark the cached chat list holds for `userId` in `maxChatId` (chat.participants). */
  cachedReadMark: (maxChatId: string, userId: number) => number | undefined;
  myAccountId: () => number | null;
  /** The owner's switch («👀 Отметка о прочтении» in the panel); off = no 👀 at all. */
  enabled: () => boolean;
  filePath?: string;
}

export interface ReadReceipts {
  load(): Promise<void>;
  /** An own message reached MAX. `peer` — the other person when the caller already knows it's a 1:1 (a dialog opened by this very message). */
  ownSend(maxChatId: unknown, telegramMessageId: number, time: unknown, peer?: number): Promise<void>;
  /** Marks the chat read in MAX up to `mark` (a message time) — the owner reacted in its topic. */
  markRead(maxChatId: unknown, mark: number): void;
  /** PUSH_READ_MARK. */
  onReadMark(payload: unknown): Promise<void>;
  /** Clears every 👀 the cached chat list already shows as read. Run now and then (a mark pushed while disconnected is caught here). */
  sweep(): Promise<void>;
  /** A MAX reaction now sits on this message instead of the 👀: stop watching it, leave the reaction alone. */
  replacedByReaction(telegramMessageId: number): void;
  /** The 👀 the deletion probe has to re-affirm on this message (it would wipe it otherwise), if any. */
  pendingEmoji(telegramMessageId: number): string | undefined;
  /** The message is gone. */
  forgetMessage(telegramMessageId: number): void;
  /** The chat's topic is going away. */
  forgetChat(maxChatId: unknown): void;
  /** /reboot, /kill. */
  forgetAll(): void;
  /** The switch was turned off: every 👀 comes off. */
  clearAll(): Promise<void>;
  /** Resolves once every change so far is on disk (tests). */
  saved(): Promise<void>;
}

/** A read mark as a number, or undefined when it isn't one. Exported for tests. */
export function markTime(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
  return undefined;
}

export function createReadReceipts(deps: ReadReceiptDeps): ReadReceipts {
  const filePath = deps.filePath ?? path.join(process.cwd(), '.data', 'read-watch.json');
  const watches = new Map<string, ReadWatch>(); // by maxChatId
  // One step at a time: two quick messages of one chat must not move the 👀 out of order.
  let queue: Promise<void> = Promise.resolve();
  const serial = (step: () => Promise<void>): Promise<void> => {
    const run = queue.then(step);
    queue = run.catch(() => undefined);
    return run;
  };
  let writeQueue: Promise<void> = Promise.resolve();
  const save = (): void => {
    const snapshot = JSON.stringify([...watches.values()], null, 2);
    writeQueue = writeQueue
      .then(async () => {
        await mkdir(path.dirname(filePath), { recursive: true });
        await writeFile(`${filePath}.tmp`, snapshot, 'utf8');
        await rename(`${filePath}.tmp`, filePath);
      })
      .catch((err) => logger.error('Failed to save the read watches', err));
  };

  // A refused CHAT_MARK costs the MAX connection (MAX drops it on a validation error): after one
  // refusal no more marks until the bridge restarts — reading still shows, nothing else breaks.
  let markingRefused = false;

  function markRead(maxChatId: unknown, mark: number): void {
    if (markingRefused) return;
    const chatId = String(maxChatId);
    void deps.markChatRead(chatId, mark).catch((err) => {
      markingRefused = true;
      logger.warn(`Could not mark MAX chat ${chatId} read — no more read marks to MAX until a restart`, err);
    });
  }

  const findByTelegram = (telegramMessageId: number): ReadWatch | undefined => [...watches.values()].find((w) => w.telegramMessageId === telegramMessageId);

  /** Drops the watch and takes its 👀 off. */
  async function clear(watch: ReadWatch, why: string): Promise<void> {
    if (watches.get(watch.maxChatId) !== watch) return;
    watches.delete(watch.maxChatId);
    save();
    await deps
      .setReaction(watch.telegramMessageId, null)
      .then(() => logger.info(`👀 off message ${watch.telegramMessageId} (MAX chat ${watch.maxChatId}): ${why}`))
      .catch((err) => logger.warn(`Could not take 👀 off message ${watch.telegramMessageId}`, err));
  }

  return {
    async load() {
      try {
        const parsed = JSON.parse(await readFile(filePath, 'utf8')) as unknown;
        if (!Array.isArray(parsed)) return;
        for (const w of parsed as ReadWatch[]) {
          if (w && typeof w.maxChatId === 'string' && typeof w.telegramMessageId === 'number' && typeof w.time === 'number') watches.set(w.maxChatId, w);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') logger.error('Failed to read the read watches', err);
      }
    },

    ownSend(maxChatId, telegramMessageId, time, peer) {
      const chatId = String(maxChatId);
      const sentAt = markTime(time);
      if (sentAt == null) return Promise.resolve();
      // Written in the topic = read: MAX's own client marks a chat read the same way.
      markRead(chatId, sentAt);
      return serial(async () => {
        if (!deps.enabled()) return;
        if ((peer ?? deps.dialogPeer(chatId)) == null) return;
        const previous = watches.get(chatId);
        if (previous && previous.time > sentAt) return; // a newer message already carries it
        const watch: ReadWatch = { maxChatId: chatId, telegramMessageId, time: sentAt };
        try {
          await deps.setReaction(telegramMessageId, READ_PENDING_EMOJI);
        } catch (err) {
          // A group that allows only some reactions refuses 👀 — nothing to show then.
          logger.warn(`Could not put 👀 on message ${telegramMessageId}`, err);
          return;
        }
        watches.set(chatId, watch);
        save();
        if (previous && previous.telegramMessageId !== telegramMessageId) {
          await deps.setReaction(previous.telegramMessageId, null).catch((err) => logger.warn(`Could not take 👀 off message ${previous.telegramMessageId}`, err));
        }
      });
    },

    markRead,

    onReadMark(payload) {
      const p = payload as { chatId?: unknown; userId?: unknown; mark?: unknown; setAsUnread?: unknown } | null;
      if (!p || p.chatId == null || p.setAsUnread === true) return Promise.resolve();
      const userId = markTime(p.userId);
      if (userId == null || userId === deps.myAccountId()) return Promise.resolve(); // the owner's own reading
      const mark = markTime(p.mark);
      const watch = watches.get(String(p.chatId));
      if (!watch || mark == null || mark < watch.time) return Promise.resolve();
      return serial(() => clear(watch, 'read in MAX'));
    },

    sweep() {
      return serial(async () => {
        for (const watch of [...watches.values()]) {
          const peer = deps.dialogPeer(watch.maxChatId);
          if (peer == null) continue;
          const mark = deps.cachedReadMark(watch.maxChatId, peer);
          if (mark != null && mark >= watch.time) await clear(watch, 'read in MAX (chat list)');
        }
      });
    },

    replacedByReaction(telegramMessageId) {
      const watch = findByTelegram(telegramMessageId);
      if (!watch) return;
      watches.delete(watch.maxChatId);
      save();
    },

    pendingEmoji(telegramMessageId) {
      return deps.enabled() && findByTelegram(telegramMessageId) ? READ_PENDING_EMOJI : undefined;
    },

    forgetMessage(telegramMessageId) {
      const watch = findByTelegram(telegramMessageId);
      if (!watch) return;
      watches.delete(watch.maxChatId);
      save();
    },

    forgetChat(maxChatId) {
      if (watches.delete(String(maxChatId))) save();
    },

    forgetAll() {
      if (watches.size === 0) return;
      watches.clear();
      save();
    },

    clearAll() {
      return serial(async () => {
        for (const watch of [...watches.values()]) await clear(watch, 'switched off');
      });
    },

    async saved() {
      await queue;
      await writeQueue;
    },
  };
}
