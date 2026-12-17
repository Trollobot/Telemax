import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, stat, statfs } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { TelegramError, type Telegraf } from 'telegraf';

export const LOCAL_FILE_LIMIT = 2_000_000_000;
export const LOCAL_TRANSFER_TIMEOUT_MS = 60 * 60_000;
const DISK_RESERVE_BYTES = 512 * 1024 * 1024;

export function localBotApi(env = process.env) {
  const endpoint = env.TELEGRAM_LOCAL_API_URL?.trim();
  if (!endpoint) return undefined;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error('Invalid TELEGRAM_LOCAL_API_URL');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw new Error('TELEGRAM_LOCAL_API_URL must be an HTTP(S) origin');
  }
  const downloads = env.TELEGRAM_LOCAL_DOWNLOAD_DIR?.trim();
  const staging = env.TELEGRAM_LOCAL_TRANSFER_DIR?.trim();
  if (!downloads || !staging || !isAbsolute(downloads) || !isAbsolute(staging)) {
    throw new Error('Local Bot API requires absolute download and transfer directories');
  }
  return { url: url.origin, downloads, staging };
}

let tail: Promise<unknown> = Promise.resolve();

export function withLocalTransfer<T>(run: () => Promise<T>): Promise<T> {
  const next = tail.then(run);
  tail = next.catch(() => {});
  return next;
}

/** Only long file requests bypass Telegraf's fixed 500-second timeout. */
export async function callLocalFileApi<T>(
  bot: Telegraf, url: string, method: 'getFile' | 'sendDocument' | 'sendVideo' | 'sendVideoNote' | 'sendVoice' | 'sendAudio',
  payload: Record<string, unknown>,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${url}/bot${bot.telegram.token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(LOCAL_TRANSFER_TIMEOUT_MS),
      redirect: 'error',
    });
  } catch (error) {
    const cause = error as Error;
    throw new Error(`Local Bot API request failed (${cause.name})`, { cause });
  }
  const result = await response.json() as { ok: true; result: T } |
    { ok: false; error_code: number; description: string };
  if (!result.ok) throw new TelegramError(result);
  return result.result;
}

const localSendFields = {
  sendDocument: 'document', sendVideo: 'video', sendVideoNote: 'video_note', sendVoice: 'voice', sendAudio: 'audio',
} as const;

export function installLocalFileSends(bot: Telegraf, url: string): void {
  const original = bot.telegram.callApi.bind(bot.telegram);
  bot.telegram.callApi = ((method: keyof typeof localSendFields, payload: Record<string, unknown>, options?: object) => {
    const field = localSendFields[method];
    const value = payload?.[field];
    if (typeof value === 'string' && value.startsWith('file:///')) {
      return callLocalFileApi(bot, url, method, payload);
    }
    return original(method, payload as never, options);
  }) as typeof bot.telegram.callApi;
}

export class LocalFileTooLargeError extends Error {
  constructor() { super('Файл больше 2000 МБ'); }
}

export async function getLocalBotFile(bot: Telegraf, api: NonNullable<ReturnType<typeof localBotApi>>, fileId: string) {
  const { file_path: file } = await callLocalFileApi<{ file_path?: string }>(bot, api.url, 'getFile', { file_id: fileId });
  if (!file || !isAbsolute(file)) throw new Error('Local Bot API did not return an absolute file path');
  const root = await realpath(api.downloads);
  const filePath = await realpath(file);
  const child = relative(root, filePath);
  if (!child || isAbsolute(child) || child === '..' || child.startsWith(`..${sep}`)) {
    throw new Error('Bot API file is outside the configured download directory');
  }
  const info = await stat(filePath);
  if (!info.isFile()) throw new Error('Bot API path does not point to a regular file');
  if (info.size > LOCAL_FILE_LIMIT) throw new LocalFileTooLargeError();
  return { filePath, size: info.size };
}

export async function streamLocalFile(response: {
  headers: { get(name: string): string | null };
  body: ReadableStream<Uint8Array> | null;
}, staging: string, filename: string): Promise<string> {
  let folder: string | undefined;
  try {
    const length = Number(response.headers.get('content-length')) || 0;
    if (length > LOCAL_FILE_LIMIT) throw new LocalFileTooLargeError();
    if (!response.body) throw new Error('Empty MAX download response');

    await mkdir(staging, { recursive: true, mode: 0o700 });
    const disk = await statfs(staging);
    // File size is bounded below even when the response has no Content-Length or lies about it.
    if (disk.bavail * disk.bsize < LOCAL_FILE_LIMIT + DISK_RESERVE_BYTES) {
      throw new Error('Недостаточно места для прямой передачи файла');
    }
    folder = await mkdtemp(join(staging, 'relay-'));
    const safeName = filename.replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '_').replace(/[. ]+$/, '');
    let name = '';
    for (const character of safeName) {
      if (Buffer.byteLength(name + character) > 180) break;
      name += character;
    }
    const filenameOnDisk = join(folder, name || 'file');
    let bytes = 0;
    await pipeline(
      Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
      new Transform({
        transform(chunk: Buffer, _encoding, done) {
          bytes += chunk.length;
          if (bytes > LOCAL_FILE_LIMIT) done(new LocalFileTooLargeError());
          else done(null, chunk);
        },
      }),
      createWriteStream(filenameOnDisk, { flags: 'wx', mode: 0o600 }),
    );
    return filenameOnDisk;
  } catch (error) {
    await response.body?.cancel().catch(() => {});
    if (folder) await rm(folder, { recursive: true, force: true });
    throw error;
  }
}

export function localFileUri(filePath: string): string {
  return pathToFileURL(filePath).href;
}

export async function removeLocalTransfer(filePath: string): Promise<void> {
  await rm(dirname(filePath), { recursive: true, force: true });
}
