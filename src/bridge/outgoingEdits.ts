import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createLogger } from '../logger.js';
import type { MessageEntity } from 'telegraf/types';
import type { MaxElement } from '../max/client.js';
import { elementsForMax } from './markup.js';
import { MAX_TEXT_LIMIT } from './text.js';

const logger = createLogger('outgoing-edits');

type Link = {
  accountId: number;
  chatId: string;
  topicId: number;
  telegramId: number;
  maxId: unknown;
  attachment?: Record<string, unknown>;
  mediaId?: string;
  /** The further MAX messages of a long text sent in pieces — deleted together with `maxId`. */
  extraMaxIds?: unknown[];
  /** Kept only so it can be deleted (a video note, a sticker, a poll, a text in pieces, …): never edited. */
  deleteOnly?: boolean;
};
type EditableMedia = {
  photo?: { file_unique_id: string }[];
  document?: { file_unique_id: string };
  video?: { file_unique_id: string };
  animation?: { file_unique_id: string };
  audio?: { file_unique_id: string };
  voice?: { file_unique_id: string };
};
type Edit = EditableMedia & {
  chat: { id: number };
  message_id: number;
  message_thread_id?: number;
  text?: string;
  entities?: MessageEntity[];
  caption?: string;
  caption_entities?: MessageEntity[];
};
type EditRequest = (chatId: string, messageId: bigint, text: string, attachments: Record<string, unknown>[], elements: MaxElement[]) => Promise<void>;

/**
 * What became of an edit: `edited` went to MAX; `unlinked` — the index has no such message (the
 * caller may still know it from this run); anything else names why a linked message was left alone.
 */
export type EditOutcome = 'edited' | 'unlinked' | 'delete-only' | 'mismatch' | 'media-replaced' | 'too-long' | 'not-editable';

export function editableMediaId(message: EditableMedia & { message_id: number }): string | undefined {
  return message.photo?.at(-1)?.file_unique_id
    ?? message.video?.file_unique_id
    ?? message.document?.file_unique_id
    ?? message.animation?.file_unique_id
    ?? message.voice?.file_unique_id
    ?? message.audio?.file_unique_id;
}

function integerId(id: unknown): string | undefined {
  if (typeof id === 'bigint' || (typeof id === 'number' && Number.isSafeInteger(id))) return String(id);
  if (typeof id === 'string' && /^-?\d+$/.test(id)) return id;
  return undefined;
}

/** Retain only the fields of the upload handle that MSG_EDIT needs. */
function attachmentHandle(attach: Record<string, unknown>): Record<string, unknown> | undefined {
  const { _type, token, photoToken, duration } = attach;
  if (_type === 'PHOTO' && typeof photoToken === 'string' && photoToken) return { _type, photoToken };
  if (_type === 'FILE' && integerId(attach.fileId)) return { _type, fileId: integerId(attach.fileId) };
  if (_type === 'VIDEO' && integerId(attach.videoId) && typeof token === 'string' && token) {
    return { _type, videoId: integerId(attach.videoId), token };
  }
  if (_type === 'AUDIO' && integerId(attach.audioId) && typeof token === 'string' && token && typeof duration === 'number' && Number.isFinite(duration)) {
    return { _type, audioId: integerId(attach.audioId), token, duration };
  }
  return undefined;
}

function wireAttachment(handle: Record<string, unknown>): Record<string, unknown> {
  const attach = { ...handle };
  for (const key of ['fileId', 'videoId', 'audioId']) {
    const id = integerId(attach[key]);
    if (id !== undefined) attach[key] = BigInt(id);
  }
  return attach;
}

/** A link as stored, rebuilt from known fields only — anything else in the file is dropped. */
function normalizeLink(raw: unknown): Link | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const link = raw as Record<string, unknown>;
  const { accountId, chatId, topicId, telegramId, mediaId } = link;
  const maxId = integerId(link.maxId);
  if (!Number.isSafeInteger(accountId) || !Number.isSafeInteger(topicId) || !Number.isSafeInteger(telegramId)) return undefined;
  if (typeof chatId !== 'string' || integerId(chatId) === undefined || maxId === undefined) return undefined;
  const base = { accountId: accountId as number, chatId, topicId: topicId as number, telegramId: telegramId as number, maxId };
  if (link.deleteOnly === true) {
    const extra = Array.isArray(link.extraMaxIds) ? link.extraMaxIds.map(integerId).filter((id) => id !== undefined) : [];
    return { ...base, deleteOnly: true, ...(extra.length > 0 ? { extraMaxIds: extra } : {}) };
  }
  if (link.attachment == null) return base;
  const attachment = typeof link.attachment === 'object' ? attachmentHandle(link.attachment as Record<string, unknown>) : undefined;
  if (!attachment || typeof mediaId !== 'string' || !mediaId) return undefined;
  return { ...base, attachment, mediaId };
}

/**
 * An index of what this bridge sent to MAX, kept on disk so a Telegram edit, a 👎 or a /delete still
 * reaches MAX after a restart. Only those explicit actions read it: loading it cannot re-arm deletion
 * probes, reactions, or message relay.
 * Changes are kept in memory at once and written out in one go a moment later — a burst of sends
 * costs one write, and a send never waits for the disk. An unreadable file is set aside as
 * `*.corrupt` and the index starts empty, so a torn write can't switch edits off for good.
 */
export class OutgoingEdits {
  private entries = new Map<number, Link>();
  private readonly loaded: Promise<void>;
  private flushTimer: NodeJS.Timeout | null = null;
  private writes: Promise<void> = Promise.resolve();

  constructor(
    private readonly groupId: string,
    private readonly file = path.join(process.cwd(), '.data', 'outgoing-edits.json'),
    private readonly capacity = 2000,
    private readonly flushDelayMs = 1000,
  ) {
    this.loaded = this.load();
  }

  private async load(): Promise<void> {
    let raw: string;
    try {
      raw = await readFile(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logger.warn(`Could not read ${this.file}: ${(error as Error).message} — edits of earlier messages won't reach MAX`);
      return;
    }
    try {
      const data = JSON.parse(raw) as { version?: unknown; groupId?: unknown; links?: unknown } | null;
      if (!data || data.version !== 1 || !Array.isArray(data.links)) throw new Error('unknown format');
      if (data.groupId !== this.groupId) return;
      for (const item of data.links.slice(-this.capacity)) {
        const link = normalizeLink(item);
        if (link) this.entries.set(link.telegramId, link);
      }
    } catch (error) {
      logger.warn(`${this.file} is unreadable (${(error as Error).message}) — set aside as .corrupt, starting a new one`);
      await rename(this.file, `${this.file}.corrupt`).catch(() => undefined);
    }
  }

  async remember(raw: Link): Promise<void> {
    // An attachment without a usable upload handle can't be edited, but it can still be deleted.
    const link = normalizeLink(raw) ?? normalizeLink({ ...raw, deleteOnly: true });
    if (!link) return;
    await this.loaded;
    this.entries.delete(link.telegramId);
    this.entries.set(link.telegramId, link);
    while (this.entries.size > this.capacity) this.entries.delete(this.entries.keys().next().value!);
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => void this.flush(), this.flushDelayMs);
    this.flushTimer.unref?.();
  }

  /** Forgets every link and removes the file — /reboot and /kill. A send remembered after this call is kept. */
  async clear(): Promise<void> {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    await this.loaded;
    this.entries.clear();
    this.writes = this.writes.then(() => rm(this.file, { force: true })).catch((error) => {
      logger.warn(`Could not remove ${this.file}: ${(error as Error).message}`);
    });
    await this.writes;
  }

  /** Writes the index out now (also what the timer does); resolves when it is on disk. Never rejects. */
  flush(): Promise<void> {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.writes = this.writes.then(() => this.write()).catch((error) => {
      logger.warn(`Could not save ${this.file}: ${(error as Error).message}`);
    });
    return this.writes;
  }

  private async write(): Promise<void> {
    await this.loaded;
    const body = JSON.stringify({ version: 1, groupId: this.groupId, links: [...this.entries.values()] });
    await mkdir(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, body, { mode: 0o600, flag: 'wx' });
      await rename(temporary, this.file);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  /** The MAX message(s) a Telegram message became, if this account sent it — for a 👎 or a /delete after a restart. */
  async find(accountId: number, telegramId: number): Promise<{ chatId: string; topicId: number; maxId: bigint; extraMaxIds: bigint[] } | undefined> {
    await this.loaded;
    const link = this.entries.get(telegramId);
    if (!link || link.accountId !== accountId) return undefined;
    return {
      chatId: link.chatId,
      topicId: link.topicId,
      maxId: BigInt(link.maxId as string),
      extraMaxIds: (link.extraMaxIds ?? []).map((id) => BigInt(id as string)),
    };
  }

  /** Drops one message — it was deleted. */
  async forget(telegramId: number): Promise<void> {
    await this.loaded;
    if (this.entries.delete(telegramId)) this.scheduleFlush();
  }

  async relay(accountId: number, chatId: string, edit: Edit, request: EditRequest): Promise<EditOutcome> {
    if (String(edit.chat.id) !== this.groupId) return 'unlinked';
    await this.loaded;
    const link = this.entries.get(edit.message_id);
    if (!link) return 'unlinked';
    if (link.accountId !== accountId || link.chatId !== String(chatId) || link.topicId !== edit.message_thread_id) return 'mismatch';
    if (link.deleteOnly) return 'delete-only';
    const maxId = BigInt(link.maxId as string);

    if (link.attachment) {
      if (editableMediaId(edit) !== link.mediaId) return 'media-replaced';
      const caption = edit.caption ?? '';
      if (caption.length > MAX_TEXT_LIMIT) return 'too-long';
      await request(link.chatId, maxId, caption, [wireAttachment(link.attachment)], elementsForMax(caption, edit.caption_entities));
      return 'edited';
    }
    if (typeof edit.text !== 'string' || editableMediaId(edit)) return 'not-editable';
    if (edit.text.length > MAX_TEXT_LIMIT) return 'too-long';
    await request(link.chatId, maxId, edit.text, [], elementsForMax(edit.text, edit.entities));
    return 'edited';
  }
}
