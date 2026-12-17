import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createReadReceipts, markTime, READ_PENDING_EMOJI, type ReadReceiptDeps } from '../src/bridge/readReceipts.js';

const ME = 100;
const PEER = 200;
const DIALOG = '-5001';
const GROUP = '-7001';

let made: Array<{ saved(): Promise<void> }> = [];
function track<T extends { saved(): Promise<void> }>(rr: T): T {
  made.push(rr);
  return rr;
}

function world(overrides: Partial<ReadReceiptDeps> = {}) {
  const reactions = new Map<number, string | null>();
  const marked: Array<{ chatId: string; mark: number }> = [];
  const listMarks = new Map<string, number>();
  let enabled = true;
  let refuse = false;
  return {
    reactions,
    marked,
    listMarks,
    setEnabled: (on: boolean) => (enabled = on),
    refuseReactions: () => (refuse = true),
    deps: (filePath: string): ReadReceiptDeps => ({
      setReaction: async (id, emoji) => {
        if (refuse && emoji) throw new Error('400: Bad Request: REACTION_INVALID');
        reactions.set(id, emoji);
      },
      markChatRead: async (chatId, mark) => {
        marked.push({ chatId, mark });
      },
      dialogPeer: (chatId) => (chatId === DIALOG ? PEER : null),
      cachedReadMark: (chatId, userId) => (userId === PEER ? listMarks.get(chatId) : undefined),
      myAccountId: () => ME,
      enabled: () => enabled,
      filePath,
      ...overrides,
    }),
  };
}

describe('read receipts', () => {
  let dir: string;
  let file: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'read-receipts-'));
    file = path.join(dir, 'read-watch.json');
  });
  afterEach(async () => {
    for (const rr of made) await rr.saved();
    made = [];
    await rm(dir, { recursive: true, force: true });
  });

  it('marks the chat read in MAX on every own send, groups included', async () => {
    const w = world();
    const rr = track(createReadReceipts(w.deps(file)));
    await rr.ownSend(GROUP, 10, 1_000);
    await rr.ownSend(DIALOG, 11, 2_000);
    expect(w.marked).toEqual([
      { chatId: GROUP, mark: 1_000 },
      { chatId: DIALOG, mark: 2_000 },
    ]);
    // 👀 only in the 1:1
    expect(w.reactions.get(10)).toBeUndefined();
    expect(w.reactions.get(11)).toBe(READ_PENDING_EMOJI);
  });

  it('keeps one 👀 per chat: it moves to the newest message', async () => {
    const w = world();
    const rr = track(createReadReceipts(w.deps(file)));
    await rr.ownSend(DIALOG, 11, 2_000);
    await rr.ownSend(DIALOG, 12, 3_000);
    expect(w.reactions.get(12)).toBe(READ_PENDING_EMOJI);
    expect(w.reactions.get(11)).toBeNull();
  });

  it('takes the 👀 off once the other person read up to the message', async () => {
    const w = world();
    const rr = track(createReadReceipts(w.deps(file)));
    await rr.ownSend(DIALOG, 11, 2_000);
    await rr.onReadMark({ chatId: Number(DIALOG), userId: PEER, mark: 1_999 }); // an older message
    expect(w.reactions.get(11)).toBe(READ_PENDING_EMOJI);
    await rr.onReadMark({ chatId: Number(DIALOG), userId: ME, mark: 5_000 }); // the owner's own reading
    expect(w.reactions.get(11)).toBe(READ_PENDING_EMOJI);
    await rr.onReadMark({ chatId: Number(DIALOG), userId: PEER, mark: 2_000 });
    expect(w.reactions.get(11)).toBeNull();
    expect(rr.pendingEmoji(11)).toBeUndefined();
  });

  it('a mark set as unread does not count as read', async () => {
    const w = world();
    const rr = track(createReadReceipts(w.deps(file)));
    await rr.ownSend(DIALOG, 11, 2_000);
    await rr.onReadMark({ chatId: DIALOG, userId: PEER, mark: 9_000, setAsUnread: true });
    expect(w.reactions.get(11)).toBe(READ_PENDING_EMOJI);
  });

  it('the sweep clears what the chat list already shows as read, and the watch survives a restart', async () => {
    const w = world();
    const rr = track(createReadReceipts(w.deps(file)));
    await rr.ownSend(DIALOG, 11, 2_000);
    await rr.saved();
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual([{ maxChatId: DIALOG, telegramMessageId: 11, time: 2_000 }]);

    const again = track(createReadReceipts(w.deps(file)));
    await again.load();
    expect(again.pendingEmoji(11)).toBe(READ_PENDING_EMOJI);
    w.listMarks.set(DIALOG, 1_500);
    await again.sweep();
    expect(again.pendingEmoji(11)).toBe(READ_PENDING_EMOJI);
    w.listMarks.set(DIALOG, 2_500);
    await again.sweep();
    expect(w.reactions.get(11)).toBeNull();
    expect(again.pendingEmoji(11)).toBeUndefined();
  });

  it('a MAX reaction replaces the 👀 without being cleared', async () => {
    const w = world();
    const rr = track(createReadReceipts(w.deps(file)));
    await rr.ownSend(DIALOG, 11, 2_000);
    w.reactions.set(11, '👍'); // relayed from MAX
    rr.replacedByReaction(11);
    await rr.onReadMark({ chatId: DIALOG, userId: PEER, mark: 9_000 });
    expect(w.reactions.get(11)).toBe('👍');
  });

  it('switched off: no 👀, and clearAll takes the existing ones off — the chat is still marked read', async () => {
    const w = world();
    const rr = track(createReadReceipts(w.deps(file)));
    await rr.ownSend(DIALOG, 11, 2_000);
    w.setEnabled(false);
    await rr.clearAll();
    expect(w.reactions.get(11)).toBeNull();
    await rr.ownSend(DIALOG, 12, 3_000);
    expect(w.reactions.get(12)).toBeUndefined();
    expect(w.marked.at(-1)).toEqual({ chatId: DIALOG, mark: 3_000 });
  });

  it('a group that refuses 👀 leaves nothing to watch', async () => {
    const w = world();
    w.refuseReactions();
    const rr = track(createReadReceipts(w.deps(file)));
    await rr.ownSend(DIALOG, 11, 2_000);
    expect(rr.pendingEmoji(11)).toBeUndefined();
  });

  it('a known peer (a dialog opened by this very message) gets the 👀 before the chat is cached', async () => {
    const w = world();
    const rr = track(createReadReceipts({ ...w.deps(file), dialogPeer: () => null }));
    await rr.ownSend('-9001', 11, 2_000, PEER);
    expect(w.reactions.get(11)).toBe(READ_PENDING_EMOJI);
  });

  it('reads marks as numbers', () => {
    expect(markTime(5)).toBe(5);
    expect(markTime(5n)).toBe(5);
    expect(markTime('17')).toBe(17);
    expect(markTime(null)).toBeUndefined();
    expect(markTime('x')).toBeUndefined();
  });

  it('stops marking chats read after MAX refused once (a refusal costs the connection)', async () => {
    const w = world();
    let calls = 0;
    const rr = track(
      createReadReceipts({
        ...w.deps(file),
        markChatRead: async () => {
          calls++;
          throw new Error('Ошибка валидации');
        },
      }),
    );
    await rr.ownSend(GROUP, 10, 1_000);
    await new Promise((r) => setTimeout(r, 0));
    await rr.ownSend(GROUP, 11, 2_000);
    expect(calls).toBe(1);
    // the 👀 side carries on
    await rr.ownSend(DIALOG, 12, 3_000);
    expect(w.reactions.get(12)).toBe(READ_PENDING_EMOJI);
  });

  it('marks a chat read on request (a reaction in its topic), with no 👀 involved', async () => {
    const w = world();
    const rr = track(createReadReceipts(w.deps(file)));
    rr.markRead(DIALOG, 4_000);
    await new Promise((r) => setTimeout(r, 0));
    expect(w.marked).toEqual([{ chatId: DIALOG, mark: 4_000 }]);
    expect(w.reactions.size).toBe(0);
  });
});
