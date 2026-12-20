import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OutgoingEdits } from '../src/bridge/outgoingEdits.js';
import { MaxClient } from '../src/max/client.js';
import { DIR, OPCODES } from '../src/max/opcodes.js';

const original = { accountId: 7, chatId: '-41', topicId: 17, telegramId: 42, maxId: 9223372036854775801n };
const edited = { chat: { id: -100200 }, message_id: 42, message_thread_id: 17, text: 'Новый текст' };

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
    await new OutgoingEdits('-100200', file).remember(original);
    const request = vi.fn(async () => {});
    await new OutgoingEdits('-100200', file).relay(7, '-41', edited, request);
    expect(request).toHaveBeenCalledExactlyOnceWith('-41', original.maxId, 'Новый текст', []);
  });

  it('reuses the original attachment when editing or removing its caption after restart', async () => {
    const attachment = { _type: 'FILE', fileId: 9223372036854775800n };
    const media = { document: { file_unique_id: 'doc-1' } };
    await new OutgoingEdits('-100200', file).remember({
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

  it('orders a clear after pending writes and only keeps links written after it', async () => {
    await new OutgoingEdits('-100200', file).remember(original);
    const index = new OutgoingEdits('-100200', file);
    const pending = index.remember({ ...original, telegramId: 43 });
    const clearing = index.clear();
    const request = vi.fn(async () => {});
    const reading = index.relay(7, '-41', edited, request);
    const newLink = index.remember({ ...original, telegramId: 44 });
    await Promise.all([pending, clearing, reading, newLink]);

    const restarted = new OutgoingEdits('-100200', file);
    await restarted.relay(7, '-41', edited, request);
    await restarted.relay(7, '-41', { ...edited, message_id: 43 }, request);
    expect(request).not.toHaveBeenCalled();
    await restarted.relay(7, '-41', { ...edited, message_id: 44 }, request);
    expect(request).toHaveBeenCalledExactlyOnceWith('-41', original.maxId, edited.text, []);
  });

  it('can clear after a bad index load and save again', async () => {
    await writeFile(file, '{');
    const index = new OutgoingEdits('-100200', file);
    await index.clear();
    await index.remember(original);
    const request = vi.fn(async () => {});
    await new OutgoingEdits('-100200', file).relay(7, '-41', edited, request);
    expect(request).toHaveBeenCalledExactlyOnceWith('-41', original.maxId, edited.text, []);
  });

  it('ignores a different account, group, chat, topic, unlinked message or replaced attachment', async () => {
    await new OutgoingEdits('-100200', file).remember(original);
    await new OutgoingEdits('-100200', file).remember({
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
});
