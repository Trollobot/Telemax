import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { MAX_TEXT_LIMIT } from './text.js';

type Link = {
  accountId: number;
  chatId: string;
  topicId: number;
  telegramId: number;
  maxId: unknown;
  attachment?: Record<string, unknown>;
  mediaId?: string;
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
  caption?: string;
};
type EditRequest = (chatId: string, messageId: bigint, text: string, attachments: Record<string, unknown>[]) => Promise<void>;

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

/** An edit-only index. Loading it cannot re-arm deletion probes, reactions, or message relay. */
export class OutgoingEdits {
  private entries = new Map<number, Link>();
  private loaded: Promise<void>;
  private writes = Promise.resolve();

  constructor(
    private readonly groupId: string,
    private readonly file = path.join(process.cwd(), '.data', 'outgoing-edits.json'),
    private readonly capacity = 2000,
  ) {
    this.loaded = this.load();
    void this.loaded.catch(() => undefined);
  }

  private async load(): Promise<void> {
    let data: { version: number; groupId: string; links: Link[] };
    try {
      data = JSON.parse(await readFile(this.file, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    if (data.version !== 1 || !Array.isArray(data.links)) throw new Error('Invalid outgoing edit index');
    if (data.groupId !== this.groupId) return;
    for (const link of data.links.slice(-this.capacity)) {
      if (link && Number.isSafeInteger(link.telegramId)) this.entries.set(link.telegramId, link);
    }
  }

  private enqueueWrite(update: () => Promise<void>): Promise<void> {
    const operation = this.writes.then(update);
    this.writes = operation.catch(() => undefined);
    return operation;
  }

  /** Remove the index behind any writes already queued, including the initial load. */
  clear(): Promise<void> {
    return this.enqueueWrite(async () => {
      // An explicit wipe can remove an unreadable index, too.
      await this.loaded.catch(() => undefined);
      await rm(this.file, { force: true });
      this.entries.clear();
      this.loaded = Promise.resolve();
    });
  }

  async remember(link: Link): Promise<void> {
    const maxId = integerId(link.maxId);
    const attachment = link.attachment && attachmentHandle(link.attachment);
    if (maxId == null || (link.attachment && (!attachment || !link.mediaId))) return;
    return this.enqueueWrite(async () => {
      await this.loaded;
      const next = new Map(this.entries);
      next.delete(link.telegramId);
      next.set(link.telegramId, { ...link, maxId, attachment });
      while (next.size > this.capacity) next.delete(next.keys().next().value!);
      await mkdir(path.dirname(this.file), { recursive: true });
      const temporary = `${this.file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify({ version: 1, groupId: this.groupId, links: [...next.values()] }), { mode: 0o600, flag: 'wx' });
        await rename(temporary, this.file);
      } finally {
        await rm(temporary, { force: true });
      }
      this.entries = next;
    });
  }

  async relay(accountId: number, chatId: string, edit: Edit, request: EditRequest): Promise<void> {
    if (String(edit.chat.id) !== this.groupId) return;
    await this.writes;
    await this.loaded;
    const link = this.entries.get(edit.message_id);
    if (!link || link.accountId !== accountId || link.chatId !== chatId || link.topicId !== edit.message_thread_id) return;
    const maxId = integerId(link.maxId);
    if (maxId == null) return;

    if (link.attachment) {
      const handle = attachmentHandle(link.attachment);
      if (!handle || !link.mediaId || editableMediaId(edit) !== link.mediaId) return;
      await request(chatId, BigInt(maxId), edit.caption ?? '', [wireAttachment(handle)]);
    } else if (typeof edit.text === 'string' && edit.text.length <= MAX_TEXT_LIMIT && !editableMediaId(edit)) {
      await request(chatId, BigInt(maxId), edit.text, []);
    }
  }
}
