/**
 * Telegram -> MAX attachment upload. Protocol details (opcodes, upload-slot
 * shapes, Content-Range requirement, the empirical 3s processing delay for
 * FILE, the video-ready signal) supplied by the user from their own
 * reverse-engineering on 2026-08-07 — not in max-protocol-full.md.
 */
import { gzipSync } from 'node:zlib';
import https from 'node:https';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { Agent } from 'node:http';
import type { Telegraf } from 'telegraf';
// undici's own FormData, not the global one: maxFetch runs on undici's fetch, and
// the npm package's types are nominally incompatible with @types/node's bundled
// undici-types copy behind the global — same class at runtime either way.
import { FormData } from 'undici';
import { MaxConnectionLostError, type MaxClient } from '../max/client.js';
import { maxFetch, maxFetchBig } from '../max/ca.js';
import { createLogger } from '../logger.js';
import { networkFailureName } from './attachments.js';
import { isConnectFailure } from './transient.js';
import { getLocalBotFile, localBotApi, withLocalTransfer } from '../telegram/localApi.js';
import { TELEGRAM_BOT_DOWNLOAD_LIMIT } from './fileShare.js';
import { getTelegramProxyAgent } from '../telegram/proxy.js';
import { renderTgsToWebm, webpToPng } from './lottie.js';
import { parseEnvBool } from '../env.js';
import { zipSingleFile } from './zip.js';

const logger = createLogger('upload');
const CONNECT_RETRY_MS = 3000;

/**
 * maxFetch for an upload POST, tried once more (after 3 s) when the connection itself failed —
 * nothing reached the upload server, so the slot is unused. A connect timeout to all three of its
 * addresses lost a file live (prod, 2026-10-14). Not for a stream body (it is gone after one try).
 */
async function postToMax(url: string, init: Parameters<typeof maxFetch>[1]): ReturnType<typeof maxFetch> {
  try {
    return await maxFetch(url, init);
  } catch (err) {
    if (!isConnectFailure(err)) throw err;
    logger.info(`MAX upload server not reached (${networkFailureName(err) || (err as Error).message}) — trying once more in ${CONNECT_RETRY_MS / 1000} s`);
    await new Promise((resolve) => setTimeout(resolve, CONNECT_RETRY_MS));
    return maxFetch(url, init);
  }
}

/**
 * How long MAX may take to say an uploaded video (or voice) is ready. Counted from BEFORE the POST —
 * the upload itself is in it, then MAX's processing. A flat 15 s lost a video on prod (2026-10-23:
 * timed out after 19 s, the resend went through): a minute, plus 3 s per MB, 5 minutes at most.
 * Pure + exported for unit testing.
 */
export function uploadReadyTimeoutMs(bytes: number): number {
  return Math.min(5 * 60_000, 60_000 + Math.ceil(Math.max(0, bytes) / 1_048_576) * 3000);
}

/** How long a second ask for an upload slot waits for the MAX connection to come back. */
const SLOT_RETRY_LOGIN_WAIT_MS = 30_000;

/**
 * An upload slot from MAX, asked once more when MAX gave no answer in time or the connection dropped
 * meanwhile — nothing is uploaded yet, so a second ask is safe. An album's two photos both timed out
 * waiting for PHOTO_UPLOAD on a user's 1.3.12 (2026-10-26) while MAX was silent; one more ask after
 * the reconnect would have carried them.
 */
async function uploadSlot<T>(max: MaxClient, ask: () => Promise<T>): Promise<T> {
  try {
    return await ask();
  } catch (err) {
    const message = String((err as Error | null)?.message ?? err);
    if (!message.startsWith('Timed out waiting for 0x') && !(err instanceof MaxConnectionLostError)) throw err;
    logger.info(`MAX gave no upload slot (${message}) — asking once more`);
    await max.waitForLogin(SLOT_RETRY_LOGIN_WAIT_MS);
    return ask();
  }
}

async function fetchTelegramFile(bot: Telegraf, fileId: string): Promise<Buffer> {
  // getFileLink is a Bot API call — it already goes through Telegraf's (possibly
  // proxied) client. Only the download of the returned api.telegram.org/file/… URL
  // bypasses Telegraf, so it's the one spot that needs the proxy applied by hand.
  const link = await bot.telegram.getFileLink(fileId);
  const agent = getTelegramProxyAgent();
  if (!agent) {
    // Bounded like the proxied branch below (its https.get carries timeout: 30_000) —
    // a hung CDN response must not stall the relay handler forever.
    const res = await fetch(link.toString(), { signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`Failed to download Telegram file: ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }
  // Native fetch (undici) can't take an http.Agent, so when a proxy is configured we
  // pull the file through node's https with the same agent Telegraf uses.
  return downloadViaAgent(link.toString(), agent);
}

function downloadViaAgent(url: string, agent: Agent): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { agent, timeout: 30_000 }, (res) => {
      if (res.statusCode && res.statusCode >= 400) {
        res.resume();
        reject(new Error(`Failed to download Telegram file: ${res.statusCode}`));
        return;
      }
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c as Buffer));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('Telegram file download timed out')));
    req.on('error', reject);
  });
}

/**
 * MAX's upload endpoint URL-DECODES the value after `filename=` and reads it as
 * UTF-8 — nothing else works. Established empirically across three live rounds
 * (2026-08-15):
 *   - quoted/RFC 5987 forms: no parsing at all, the boilerplate got glued into
 *     the stored name (`"file"_ filename__UTF-8__Доплаты.xlsx`) — but crucially
 *     the percent-encoded part came back as readable Cyrillic WITH spaces, which
 *     is what gave the decoding behavior away;
 *   - raw UTF-8 bytes (latin1-smuggled past undici's ByteString check): stored
 *     as Latin-1 mojibake (`ÐÐ_Ñ_Ð²...`).
 * Percent-encoding is also plain ASCII, so undici's header validation is happy
 * without any tricks. encodeURIComponent leaves `(1)`-style parens intact and
 * MAX decodes %20 back to spaces — ASCII names round-trip unchanged.
 */
function contentDispositionFor(filename: string): string {
  const clean = filename.replace(/[\r\n"\\]/g, '_');
  return `attachment; filename=${encodeURIComponent(clean)}`;
}

async function uploadPhotoToMax(max: MaxClient, buffer: Buffer): Promise<{ _type: 'PHOTO'; photoToken: string }> {
  const { url } = await uploadSlot(max, () => max.requestPhotoUpload());
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: 'image/jpeg' }), 'photo.jpg');
  const res = await postToMax(url, {
    method: 'POST',
    headers: {
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      Accept: '*/*',
    },
    body: form,
  });
  if (!res.ok) {
    throw new MaxUploadRefusedError(res.status, 'Photo', await res.text().catch(() => ''));
  }
  const body = (await res.json()) as { photos?: Record<string, { token: string }> };
  const first = body.photos ? Object.values(body.photos)[0] : undefined;
  if (!first) throw new Error('Photo upload response had no photos');
  return { _type: 'PHOTO', photoToken: first.token };
}

/**
 * MAX's upload server said no (a 4xx/5xx answer to the POST itself). Its body is an HTML error page
 * — the message keeps only the status and the page's title: the whole page landed in the group once
 * (an .html refused with 415, 2026-11-21).
 */
export class MaxUploadRefusedError extends Error {
  constructor(
    readonly status: number,
    what: string,
    body: string,
  ) {
    super(`${what} upload POST failed: ${status} ${uploadRefusalTitle(body)}`.trim());
    this.name = 'MaxUploadRefusedError';
  }
}

/** The readable part of an upload server's error body: an HTML page's <title>, else its first line, short. Exported for tests. */
export function uploadRefusalTitle(body: string): string {
  const title = /<title[^>]*>([^<]*)<\/title>/i.exec(body)?.[1];
  const text = (title ?? body.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
  return text.slice(0, 120);
}

// Attaches that went to MAX as a .zip because MAX refused the file itself (see uploadTelegramAttachmentToMax).
const zippedAttaches = new WeakSet<object>();

/** Whether this attach is the .zip made because MAX refused the original file — the sender is told so. */
export function wasZipped(attach: object): boolean {
  return zippedAttaches.has(attach);
}

async function uploadFileToMax(max: MaxClient, buffer: Buffer, filename: string): Promise<{ _type: 'FILE'; fileId: unknown }> {
  const slot = await uploadSlot(max, () => max.requestFileUpload());
  const res = await postToMax(slot.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Range': `bytes 0-${buffer.length - 1}/${buffer.length}`,
      'Content-Length': String(buffer.length),
      'Content-Disposition': contentDispositionFor(filename),
    },
    body: buffer,
  });
  if (!res.ok) {
    throw new MaxUploadRefusedError(res.status, 'File', await res.text().catch(() => ''));
  }
  // Empirically observed: MAX needs a moment to finish processing the upload
  // server-side before the resulting fileId is valid to reference in MSG_SEND.
  await new Promise((resolve) => setTimeout(resolve, 3000));
  return { _type: 'FILE', fileId: slot.fileId };
}

/**
 * uploadFileToMax for a file on disk, streamed — a multi-gigabyte upload (fileShare.ts) must not
 * pass through memory. Same slot, headers and Content-Range shape as the buffered version.
 */
export async function uploadFileFromDiskToMax(max: MaxClient, filePath: string, size: number, filename: string): Promise<{ _type: 'FILE'; fileId: unknown }> {
  const slot = await uploadSlot(max, () => max.requestFileUpload());
  const res = await maxFetchBig(slot.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Range': `bytes 0-${size - 1}/${size}`,
      'Content-Length': String(size),
      'Content-Disposition': contentDispositionFor(filename),
    },
    body: createReadStream(filePath),
    duplex: 'half',
  });
  if (!res.ok) {
    throw new MaxUploadRefusedError(res.status, 'File', await res.text().catch(() => ''));
  }
  await res.body?.cancel().catch(() => {});
  // The buffered path's 3 s, plus time for MAX to digest a big file before MSG_SEND may use it
  // (a guess: +1 s per 100 MB, capped at a minute).
  await new Promise((resolve) => setTimeout(resolve, 3000 + Math.min(60_000, Math.floor(size / (100 * 1024 * 1024)) * 1000)));
  return { _type: 'FILE', fileId: slot.fileId };
}

/**
 * Voice notes go through the SAME upload opcode as video (0x52, `type: 2`), not
 * FILE_UPLOAD — confirmed live by the user 2026-08-13 after two earlier guesses
 * (FILE_UPLOAD+sleep, then FILE_UPLOAD+VOICE_READY-wait) both failed. Two other
 * details matter and are easy to get wrong by copying uploadFileToMax's headers:
 * plain `application/octet-stream` (not the real audio mime type — that guess
 * also failed), and `Content-Range` WITHOUT the `bytes ` prefix every other
 * upload here uses. `audioId` in the resulting attach is the same id as the
 * upload slot's `videoId` — MAX just names it differently depending on the
 * attach type it ends up in.
 */
async function uploadVoiceToMax(max: MaxClient, buffer: Buffer, filename: string, duration: number): Promise<{ _type: 'AUDIO'; audioId: unknown; token: string; duration: number }> {
  const slot = await uploadSlot(max, () => max.requestVoiceUploadSlot());
  // Keyed on this slot's id: the voice's audioId IS the slot's videoId (see above).
  const readyPromise = max.waitForAudioReady(slot.videoId, uploadReadyTimeoutMs(buffer.length)); // start listening before the POST so the push can't arrive unheard
  // If the POST throws first, this wait must not turn into an unhandled rejection later (a false
  // "internal bridge error"); the await below still sees its outcome.
  readyPromise.catch(() => {});
  const res = await postToMax(slot.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Range': `0-${buffer.length - 1}/${buffer.length}`,
      'Content-Length': String(buffer.length),
      'Content-Disposition': contentDispositionFor(filename),
    },
    body: buffer,
  });
  if (!res.ok) {
    const bodyText = await res.text().catch(() => '<unreadable>');
    throw new Error(`Voice upload POST failed: ${res.status} ${res.statusText} — ${bodyText}`);
  }
  await readyPromise;
  return { _type: 'AUDIO', audioId: slot.videoId, token: slot.token, duration };
}

async function uploadVideoToMax(
  max: MaxClient,
  buffer: Buffer,
  filename: string,
  contentType = 'video/mp4',
): Promise<{ _type: 'VIDEO'; videoId: unknown; token: string }> {
  const slot = await uploadSlot(max, () => max.requestVideoUpload());
  const readyPromise = max.waitForVideoReady(slot.videoId, uploadReadyTimeoutMs(buffer.length)); // start listening before the POST so the push can't arrive unheard
  // If the POST throws first, this wait must not turn into an unhandled rejection later (a false
  // "internal bridge error"); the await below still sees its outcome.
  readyPromise.catch(() => {});
  const res = await postToMax(slot.url, {
    method: 'POST',
    headers: {
      'Content-Type': contentType,
      'Content-Range': `bytes 0-${buffer.length - 1}/${buffer.length}`,
      'Content-Length': String(buffer.length),
      'Content-Disposition': contentDispositionFor(filename),
    },
    body: buffer,
  });
  if (!res.ok) {
    const bodyText = await res.text().catch(() => '<unreadable>');
    throw new Error(`Video upload POST failed: ${res.status} ${res.statusText} — ${bodyText}`);
  }
  await readyPromise;
  return { _type: 'VIDEO', videoId: slot.videoId, token: slot.token };
}

/** NATIVE_STICKERS=off (0/false/no): static Telegram stickers go to MAX as photos again, as before 1.4.2. Exported for tests. */
export function nativeStickersEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseEnvBool(env.NATIVE_STICKERS) !== false;
}

/** The token out of MAX's answer to a sticker image upload: `[{"token":"…"}]`, or an error as `null&errorId=…&details=…`. Exported for tests. */
export function stickerUploadToken(body: string): string {
  try {
    const first = (JSON.parse(body) as Array<{ token?: unknown }> | null)?.[0];
    if (typeof first?.token === 'string' && first.token) return first.token;
  } catch {
    // not JSON — MAX's own error form, quoted below
  }
  const error = /errorId=([^&\s]+)/.exec(body)?.[1];
  throw new Error(`Sticker upload was refused${error ? `: ${error}` : ''}`);
}

/**
 * A PNG as the account's own MAX sticker — the attach for MSG_SEND (see OPCODES.STICKER_UPLOAD). The
 * sticker is drawn by MAX itself, so its transparency survives; a sticker sent as a photo or as a
 * video does not keep it.
 */
async function uploadStickerToMax(max: MaxClient, png: Buffer): Promise<{ _type: 'STICKER'; stickerId: unknown }> {
  const { url } = await uploadSlot(max, () => max.requestStickerUpload());
  const form = new FormData();
  form.append('file', new Blob([png], { type: 'image/png' }), 'sticker.png');
  const res = await postToMax(url, {
    method: 'POST',
    headers: {
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      Accept: '*/*',
    },
    body: form,
  });
  const body = await res.text().catch(() => '');
  if (!res.ok) throw new Error(`Sticker upload POST failed: ${res.status} ${res.statusText}`);
  const { stickerId } = await max.createSticker(stickerUploadToken(body));
  return { _type: 'STICKER', stickerId };
}

export type UploadKind = 'photo' | 'document' | 'video' | 'voice' | 'sticker_animated' | 'sticker_static';

/** Downloads a Telegram attachment and uploads it to MAX, returning the attach object for MSG_SEND. `duration` (seconds) is only used for 'voice'. */
export async function uploadTelegramAttachmentToMax(
  bot: Telegraf,
  max: MaxClient,
  telegramFileId: string,
  kind: UploadKind,
  filename = 'file',
  duration = 0,
): Promise<Record<string, unknown>> {
  const local = localBotApi();
  if (local) {
    return withLocalTransfer(async () => {
      const { filePath, size } = await getLocalBotFile(bot, local, telegramFileId);
      // The existing FILE endpoint preserves original bytes and has a long, streamed upload.
      if (size > TELEGRAM_BOT_DOWNLOAD_LIMIT) return uploadFileFromDiskToMax(max, filePath, size, filename);
      return uploadTelegramBufferToMax(max, await readFile(filePath), kind, filename, duration);
    });
  }
  return uploadTelegramBufferToMax(max, await fetchTelegramFile(bot, telegramFileId), kind, filename, duration);
}

async function uploadTelegramBufferToMax(
  max: MaxClient, buffer: Buffer, kind: UploadKind, filename: string, duration: number,
): Promise<Record<string, unknown>> {

  if (kind === 'sticker_animated') {
    // No confirmed native MAX sticker-upload opcode — render the Lottie to a short
    // WebM and send it through the ordinary (proven) video pipeline instead. MAX's
    // own animated stickers arrive as autoplaying VIDEO attaches, so this gets the
    // same "plays in the feed" result without needing MAX's real sticker format.
    const webm = await renderTgsToWebm(buffer);
    return uploadVideoToMax(max, webm, 'sticker.webm', 'video/webm');
  }

  if (kind === 'sticker_static') return uploadStickerToMax(max, await webpToPng(buffer));

  let uploadBuffer = buffer;
  if (filename.endsWith('.tgs') && !(buffer[0] === 0x1f && buffer[1] === 0x8b)) {
    // A .tgs sticker is itself gzip-compressed Lottie JSON, but Telegram's CDN may or
    // may not additionally mark the HTTP response Content-Encoding: gzip — if it does,
    // fetch() silently auto-decompresses it, leaving us with raw JSON under a `.tgs`
    // name instead of a real gzip file (same bug hit on the MAX -> Telegram direction
    // 2026-08-13, where MAX's CDN does set that header). Detect via the gzip magic
    // bytes rather than assuming either way, and re-gzip only when they're missing.
    uploadBuffer = gzipSync(buffer);
  }
  if (kind === 'photo') return uploadPhotoToMax(max, uploadBuffer);
  if (kind === 'video') return uploadVideoToMax(max, uploadBuffer, filename);
  if (kind === 'voice') return uploadVoiceToMax(max, uploadBuffer, filename, duration);
  try {
    return await uploadFileToMax(max, uploadBuffer, filename);
  } catch (err) {
    if (!(err instanceof MaxUploadRefusedError) || err.status !== 415) throw err;
    // MAX will not take this file as it is (an .html, 2026-11-21) — a .zip of it goes through.
    logger.info(`MAX refused ${filename} (415) — sending it as ${filename}.zip`);
    const zipped = await uploadFileToMax(max, zipSingleFile(filename, uploadBuffer), `${filename}.zip`);
    zippedAttaches.add(zipped);
    return zipped;
  }
}
