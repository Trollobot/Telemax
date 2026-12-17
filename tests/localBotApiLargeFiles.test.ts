import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { Telegraf } from 'telegraf';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sendOneAttachment } from '../src/bridge/sync.js';
import { uploadTelegramAttachmentToMax } from '../src/bridge/upload.js';
import type { MaxClient } from '../src/max/client.js';
import {
  installLocalFileSends, LOCAL_FILE_LIMIT, LocalFileTooLargeError, localBotApi, streamLocalFile,
} from '../src/telegram/localApi.js';
import { installQuietSends, runQuietly } from '../src/telegram/quiet.js';

afterEach(() => vi.unstubAllEnvs());

async function fingerprint(input: Readable) {
  const sha256 = createHash('sha256');
  let bytes = 0;
  for await (const chunk of input) {
    bytes += chunk.length;
    sha256.update(chunk);
  }
  return { bytes, sha256: sha256.digest('hex') };
}

describe('local Bot API file relay', () => {
  it('uses the cloud defaults until a local endpoint is explicitly configured', () => {
    expect(localBotApi({})).toBeUndefined();
    expect(() => localBotApi({ TELEGRAM_LOCAL_API_URL: 'http://user:pass@localhost:8081' })).toThrow(/HTTP\(S\) origin/);
  });

  it('rejects a declared file one byte over the limit and cancels its body', async () => {
    const cancel = vi.fn();
    const response = {
      headers: new Headers({ 'Content-Length': String(LOCAL_FILE_LIMIT + 1) }),
      body: new ReadableStream<Uint8Array>({ cancel }),
    };
    await expect(streamLocalFile(response, tmpdir(), 'file.bin')).rejects.toBeInstanceOf(LocalFileTooLargeError);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('cleans partial staging files when the source stream fails', async () => {
    const root = await mkdtemp(join(tmpdir(), 'telemax-partial-'));
    try {
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) controller.error(new Error('source closed'));
          else {
            controller.enqueue(new Uint8Array([5, 6, 7]));
            sent = true;
          }
        },
      });
      await expect(streamLocalFile({ headers: new Headers(), body }, root, 'file.bin')).rejects.toThrow('source closed');
      expect(await readdir(root)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('relays the same bytes through both real bridge entry points', async () => {
    // CI verifies a file above the public Bot API's 50 MiB upload cap.
    // TELEMAX_TEST_2GB=1 runs the same scenario at the 2,000,000,000-byte boundary.
    const size = process.env.TELEMAX_TEST_2GB === '1' ? LOCAL_FILE_LIMIT : 51 * 1024 * 1024;
    const root = await mkdtemp(join(tmpdir(), 'telemax-local-api-'));
    const downloads = join(root, 'downloads');
    const staging = join(root, 'staging');
    const botFile = join(downloads, 'original.bin');
    const chunk = Buffer.alloc(512 * 1024, 0x5a);
    function* generate() {
      for (let offset = 0; offset < size; offset += chunk.length) {
        const block = Buffer.from(chunk.subarray(0, Math.min(chunk.length, size - offset)));
        block.writeUInt32LE(offset);
        yield block;
      }
    }
    const expected = await fingerprint(Readable.from(generate()));
    let sent: Awaited<ReturnType<typeof fingerprint>> | undefined;
    let received: Awaited<ReturnType<typeof fingerprint>> | undefined;
    let sendPayload: Record<string, unknown> | undefined;
    let receivedRange: string | undefined;
    let receivedLength: string | undefined;
    let getFilePath = botFile;
    let rejectSend = false;
    const respond = async (req: IncomingMessage, res: import('node:http').ServerResponse) => {
      if (req.url === '/max-download') {
        res.setHeader('Content-Length', size);
        await pipeline(Readable.from(generate()), res);
      } else if (req.url === '/bot1:test/sendDocument') {
        const parts = [];
        for await (const data of req) parts.push(data);
        sendPayload = JSON.parse(Buffer.concat(parts).toString()) as Record<string, unknown>;
        if (rejectSend) {
          res.end(JSON.stringify({ ok: false, error_code: 400, description: 'test refusal' }));
          return;
        }
        const file = fileURLToPath(String(sendPayload.document));
        await copyFile(file, botFile);
        sent = await fingerprint(createReadStream(botFile));
        res.end(JSON.stringify({ ok: true, result: { message_id: 73 } }));
      } else if (req.url === '/bot1:test/getFile') {
        req.resume();
        res.end(JSON.stringify({ ok: true, result: { file_path: getFilePath } }));
      } else if (req.url === '/max-upload') {
        receivedRange = req.headers['content-range'];
        receivedLength = req.headers['content-length'];
        received = await fingerprint(req);
        res.end();
      } else {
        res.writeHead(404).end();
      }
    };
    const server = createServer((req, res) => void respond(req, res).catch((err) => res.destroy(err)));
    try {
      await mkdir(downloads);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('test server did not start');
      const api = `http://127.0.0.1:${address.port}`;
      vi.stubEnv('MAX_HOST_CHECK', 'warn');
      vi.stubEnv('TELEGRAM_LOCAL_API_URL', api);
      vi.stubEnv('TELEGRAM_LOCAL_DOWNLOAD_DIR', downloads);
      vi.stubEnv('TELEGRAM_LOCAL_TRANSFER_DIR', staging);
      const bot = new Telegraf('1:test', { telegram: { apiRoot: api } });
      installLocalFileSends(bot, api);
      installQuietSends(bot.telegram as unknown as Parameters<typeof installQuietSends>[0]);
      const slot = vi.fn(async () => ({ url: `${api}/max-upload`, fileId: 99 }));
      const max = {
        requestFileUpload: slot,
        getFileDownloadUrl: async () => `${api}/max-download`,
      } as unknown as MaxClient;
      const relay = () => sendOneAttachment(bot, '-100123',
        { _type: 'FILE', fileId: 1, name: 'original.bin', size }, { max, chatId: 2, messageId: 3 },
        { message_thread_id: 42 });
      await expect(runQuietly(relay)).resolves.toMatchObject({ message_id: 73 });
      expect(sendPayload).toMatchObject({ message_thread_id: 42, disable_notification: true });
      expect(sent).toEqual(expected);
      expect(await readdir(staging)).toEqual([]);

      await expect(uploadTelegramAttachmentToMax(bot, max, 'file-id', 'document', 'original.bin'))
        .resolves.toEqual({ _type: 'FILE', fileId: 99 });
      expect(receivedRange).toBe(`bytes 0-${size - 1}/${size}`);
      expect(receivedLength).toBe(String(size));
      expect(received).toEqual(expected);
      if (process.env.TELEMAX_TEST_2GB === '1') console.info({ ...expected, peakRssKiB: process.resourceUsage().maxRSS });

      getFilePath = root;
      await expect(uploadTelegramAttachmentToMax(bot, max, 'file-id', 'document'))
        .rejects.toThrow('outside the configured download directory');
      expect(slot).toHaveBeenCalledOnce();

      // A definitive Telegram refusal still releases the staging directory.
      if (size < LOCAL_FILE_LIMIT) {
        rejectSend = true;
        await expect(relay()).rejects.toThrow('test refusal');
        expect(await readdir(staging)).toEqual([]);
      }
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      await rm(root, { recursive: true, force: true });
    }
  }, 180_000);
});
