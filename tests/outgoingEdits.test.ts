import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OutgoingEdits } from '../src/bridge/outgoingEdits.js';
import { MaxClient } from '../src/max/client.js';
import { DIR, OPCODES } from '../src/max/opcodes.js';

const original = { accountId: 7, chatId: '-41', topicId: 17, telegramId: 42, maxId: 9223372036854775801n };
const edited = { chat: { id: -100200 }, message_id: 42, message_thread_id: 17, text: 'Новый текст' };

async function saved(groupId: string, file: string, link: Parameters<OutgoingEdits['remember']>[0]): Promise<void> {
  const edits = new OutgoingEdits(groupId, file);
  await edits.remember(link);
  await edits.flush();
}

class FakeMaxClient extends MaxClient {
  readonly frames: unknown[][] = [];
  override send(opcode: number, payload?: unknown): void {
    const seq = this.frames.push([opcode, payload]);
    queueMicrotask(() => this.emit('message', { dir: DIR.OK, seq, opcode, payload: {}, length: 0 }));
  }
}

describe('Telegram edits after a bridge restart', () => {
  let directory: string;
  let file: string;
  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'telemax-outgoing-edits-'));
    file = path.join(directory, 'edits.json');
  });
  afterEach(async () => rm(directory, { recursive: true, force: true }));

  it('uses the original MAX message ID from disk after restart', async () => {
    await saved('-100200', file, original);
    const request = vi.fn(async () => {});
    await new OutgoingEdits('-100200', file).relay(7, '-41', edited, request);
    expect(request).toHaveBeenCalledExactlyOnceWith('-41', original.maxId, 'Новый текст', [], []);
  });

  it('reuses the original attachment when editing or removing its caption after restart', async () => {
    const attachment = { _type: 'FILE', fileId: 9223372036854775800n };
    const media = { document: { file_unique_id: 'doc-1' } };
    await saved('-100200', file, {
      ...original, attachment: { ...attachment, url: 'https://storage.example/private' }, mediaId: 'doc-1',
    });
    const client = new FakeMaxClient();
    const restarted = new OutgoingEdits('-100200', file);
    await restarted.relay(7, '-41', { ...edited, text: undefined, ...media, caption: 'Подпись' }, client.editMessage.bind(client));
    await restarted.relay(7, '-41', { ...edited, text: undefined, ...media }, client.editMessage.bind(client));
    const payload = { chatId: -41n, messageId: original.maxId, elements: [], attachments: [attachment] };
    expect(client.frames).toEqual([
      [OPCODES.MSG_EDIT, { ...payload, text: 'Подпись' }],
      [OPCODES.MSG_EDIT, { ...payload, text: '' }],
    ]);
    const stored = await readFile(file, 'utf8');
    expect(stored).not.toContain('Подпись');
    expect(stored).not.toContain('https://');
  });

  it('ignores a different account, group, chat, topic, unlinked message or replaced attachment', async () => {
    await saved('-100200', file, original);
    await saved('-100200', file, {
      ...original, telegramId: 43, attachment: { _type: 'PHOTO', photoToken: 'original' }, mediaId: 'photo-1',
    });
    const request = vi.fn(async () => {});
    const restarted = new OutgoingEdits('-100200', file);
    await restarted.relay(8, '-41', edited, request);
    await restarted.relay(7, '-42', edited, request);
    await restarted.relay(7, '-41', { ...edited, chat: { id: -100201 } }, request);
    await restarted.relay(7, '-41', { ...edited, message_thread_id: 18 }, request);
    await restarted.relay(7, '-41', { ...edited, message_id: 800 }, request);
    await new OutgoingEdits('-100201', file).relay(7, '-41', { ...edited, chat: { id: -100201 } }, request);
    await restarted.relay(7, '-41', { ...edited, text: undefined, message_id: 43, photo: [{ file_unique_id: 'photo-2' }] }, request);
    expect(request).not.toHaveBeenCalled();
  });

  it('sets an unreadable file aside and keeps working', async () => {
    await writeFile(file, '{"version":1,"groupId":"-100200","links":[{"telegr');
    const edits = new OutgoingEdits('-100200', file);
    const request = vi.fn(async () => {});
    expect(await edits.relay(7, '-41', edited, request)).toBe('unlinked');
    expect(await readFile(`${file}.corrupt`, 'utf8')).toContain('telegr');
    await edits.remember(original);
    expect(await edits.relay(7, '-41', edited, request)).toBe('edited');
    await edits.flush();
    expect(JSON.parse(await readFile(file, 'utf8')).links).toHaveLength(1);
  });

  it('drops malformed entries from the file instead of trusting them', async () => {
    const maxId = String(original.maxId);
    await writeFile(file, JSON.stringify({ version: 1, groupId: '-100200', links: [
      { ...original, maxId: '1; drop', telegramId: 1 },
      { ...original, maxId, chatId: 'x', telegramId: 2 },
      { ...original, maxId, attachment: { _type: 'PHOTO' }, mediaId: 'p', telegramId: 3 },
      { ...original, maxId },
    ] }));
    const edits = new OutgoingEdits('-100200', file);
    const request = vi.fn(async () => {});
    for (const id of [1, 2, 3]) expect(await edits.relay(7, '-41', { ...edited, message_id: id }, request)).toBe('unlinked');
    expect(await edits.relay(7, '-41', edited, request)).toBe('edited');
    expect(request).toHaveBeenCalledOnce();
  });

  it('writes a burst of sends to disk once, a moment later', async () => {
    const edits = new OutgoingEdits('-100200', file, 2000, 20);
    for (let id = 1; id <= 50; id++) await edits.remember({ ...original, telegramId: id });
    await expect(readFile(file, 'utf8')).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(JSON.parse(await readFile(file, 'utf8')).links).toHaveLength(50);
  });

  it('does not send a caption MAX would refuse as too long', async () => {
    await saved('-100200', file, { ...original, attachment: { _type: 'PHOTO', photoToken: 't' }, mediaId: 'photo-1' });
    const request = vi.fn(async () => {});
    const edit = { ...edited, text: undefined, photo: [{ file_unique_id: 'photo-1' }], caption: 'я'.repeat(4001) };
    expect(await new OutgoingEdits('-100200', file).relay(7, '-41', edit, request)).toBe('too-long');
    expect(request).not.toHaveBeenCalled();
  });

  it('clears behind a pending send and keeps only links remembered after it', async () => {
    await saved('-100200', file, original);
    const index = new OutgoingEdits('-100200', file);
    const pending = index.remember({ ...original, telegramId: 43 });
    const clearing = index.clear();
    const newLink = index.remember({ ...original, telegramId: 44 });
    await Promise.all([pending, clearing, newLink]);
    await index.flush();
    const request = vi.fn(async () => {});
    const restarted = new OutgoingEdits('-100200', file);
    expect(await restarted.relay(7, '-41', edited, request)).toBe('unlinked');
    expect(await restarted.relay(7, '-41', { ...edited, message_id: 43 }, request)).toBe('unlinked');
    expect(await restarted.relay(7, '-41', { ...edited, message_id: 44 }, request)).toBe('edited');
    expect(request).toHaveBeenCalledOnce();
  });

  it('a clear cancels a pending write, so the cleared links do not come back', async () => {
    const index = new OutgoingEdits('-100200', file, 2000, 20);
    await index.remember(original);
    await index.clear();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await expect(readFile(file, 'utf8')).rejects.toThrow();
  });

  it('keeps a message without an editable attachment for deletion only', async () => {
    await saved('-100200', file, { ...original, attachment: { _type: 'STICKER', stickerId: 5 }, mediaId: 's' });
    const request = vi.fn(async () => {});
    const restarted = new OutgoingEdits('-100200', file);
    expect(await restarted.relay(7, '-41', edited, request)).toBe('delete-only');
    expect(request).not.toHaveBeenCalled();
    expect(await restarted.find(7, original.telegramId)).toEqual({ chatId: '-41', topicId: 17, maxId: original.maxId, extraMaxIds: [] });
  });
});
