/**
 * Big files through links — what the Bot API can't carry. A bot may DOWNLOAD from Telegram only
 * ≤20 MB (getFile) and SEND only ≤50 MB, while MAX takes up to 4 GB. So:
 *   - Telegram → MAX over 20 MB: the topic gets a one-time UPLOAD link; the file arrives through a
 *     browser, then goes to MAX as a normal file (≤4 GB) or as a download link (bigger);
 *   - MAX → Telegram over 50 MB: the bridge saves the file and the topic gets a DOWNLOAD link.
 *
 * The links are served by ONE shared service per host (files-service/: Caddy + a small Node app),
 * which the host's update dispatcher starts only while some bridge has a live link and stops when
 * none is left — so ports 80/443 are open only then. The bridge (non-root, no Docker access) talks
 * to it through files on the shared `.data/files` volume:
 *   active          — exists while this bridge has a live link (the host reads it every minute);
 *   service.json    — written by the host: {state, url, at, detail};
 *   tokens/<t>.json — what a link may do (download a stored file / receive one upload);
 *   items/<id>/…    — stored files, deleted when their link expires;
 *   incoming/<t>/…  — uploads written by the service (`done.json` once complete).
 */
import path from 'node:path';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, statfs, unlink, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Readable, Transform } from 'node:stream';
import { createLogger } from '../logger.js';
import { parseEnvBool } from '../env.js';
import type { MaxElement } from '../max/client.js';

const logger = createLogger('files');

/** Bot API getFile refuses bigger files with "400: Bad Request: file is too big". */
export const TELEGRAM_BOT_DOWNLOAD_LIMIT = 20 * 1024 * 1024;
/** MAX's own limit for one file (the user's number, 2026-10-09); bigger goes to MAX as a link. */
export const MAX_FILE_LIMIT = 4_000_000_000;

export interface StoredFile {
  id: string;
  name: string;
  size: number;
  /** max2tg: saved from MAX for the topic; tg2max: uploaded for MAX but not sent; stored: put on the server through the panel to share by link. */
  direction: 'max2tg' | 'tg2max' | 'stored';
  token: string;
  createdAt: number;
  expiresAt: number;
  /** tg2max: where it was going — lets the panel send it to MAX again (a failed send keeps the file). */
  target?: { maxChatId: string; topicId: number; telegramMessageId: number; caption?: string; captionElements?: MaxElement[] };
}

export interface UploadTicket {
  /** 'store': the panel's «📤 Загрузить файл» — kept on the server for a link, not sent anywhere. */
  purpose?: 'max' | 'store';
  token: string;
  maxChatId: string;
  topicId: number;
  /** The Telegram message with the too-big file — the MAX copy gets linked to it. */
  telegramMessageId: number;
  /** The bot's «загрузите по ссылке» message, edited as the upload progresses. */
  promptMessageId?: number;
  caption?: string;
  /** The caption's formatting, as MAX takes it (markup.ts). */
  captionElements?: MaxElement[];
  name: string;
  expectedSize: number;
  createdAt: number;
  expiresAt: number;
}

interface Index {
  files: StoredFile[];
  tickets: UploadTicket[];
}

export type ServiceResult = { ok: true; url: string } | { ok: false; reason: string };

/** What the host writes into service.json. */
interface ServiceState {
  state?: string;
  url?: string;
  /** Unix seconds. */
  at?: number;
  detail?: string;
}

export interface FileShareOptions {
  enabled: boolean;
  /** How long a file with a download link is kept (from its last link). */
  ttlMs: number;
  /**
   * How long an UNUSED upload link lives. Shorter than a file: an abandoned link keeps the service
   * (and on an own-Caddy install ports 80/443) up for nothing — 3 days of it was seen live 2026-10-11.
   */
  uploadTtlMs: number;
  /** Kept free on top of any file: an update needs ~1.5 GB, a full disk would block it. */
  reserveBytes: number;
}

export function fileShareOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): FileShareOptions {
  const hours = (raw: string | undefined, dflt: number) => {
    const n = Number(raw);
    return (Number.isFinite(n) && n > 0 ? n : dflt) * 3600_000;
  };
  const reserveMb = Number(env.FILES_RESERVE_MB);
  return {
    enabled: parseEnvBool(env.FILES) !== false,
    ttlMs: hours(env.FILES_TTL_HOURS, 72),
    uploadTtlMs: hours(env.FILES_UPLOAD_TTL_HOURS, 24),
    reserveBytes: (Number.isFinite(reserveMb) && reserveMb >= 0 ? reserveMb : 1536) * 1024 * 1024,
  };
}

/**
 * A file name safe for a path segment and a Content-Disposition: no separators, no control
 * characters, no leading dots, at most 180 UTF-16 units (extension kept). Pure + exported for tests.
 */
export function safeFileName(raw: string | undefined): string {
  let name = (raw ?? '').replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, '_').trim();
  name = name.replace(/^\.+/, '').trim();
  if (!name) return 'file';
  if (name.length > 180) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : '';
    name = name.slice(0, 180 - ext.length) + ext;
  }
  return name;
}

const newToken = (): string => randomBytes(18).toString('base64url');
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** How long service.json stays believable: the host rewrites it every minute while it matters. */
const SERVICE_STATE_FRESH_MS = 150_000;
const SERVICE_WAIT_MS = 150_000;
const HEARTBEAT_STALE_MS = 5 * 60_000;
/**
 * The files service holds `incoming/<token>/.lock` while an upload is streaming in: such a ticket
 * outlives its expiry (a 4 GB upload over a slow line takes hours). A lock this old is a crash leftover.
 */
const UPLOAD_LOCK_STALE_MS = 12 * 3600_000;
/**
 * A files-service problem told the way the user asked for (2026-10-11): the CAUSE first — white IP,
 * ports or domain, so it's clear at a glance which one — then a plain «why», then what to do.
 * Callers write «… не удалось — <this>.», so it ends without a full stop.
 */
const explain = (cause: string, why: string, todo: string) => `${cause}.\n\nПочему это мешает: ${why}.\n\nЧто сделать: ${todo}`;
const explainBase = explain;
const WHY_PAGE = 'большие файлы передаются через страницу на вашем сервере';
/** What the page needs from the server — the yardstick every cause below is measured against. */
const WHY_REACH = `${WHY_PAGE}, и она должна открываться из интернета — по белому IP-адресу сервера, на портах 80 и 443`;
const NO_FILES = 'а если большие файлы не нужны — выключите их: FILES=off в .env';

/** Behind a router: reconcile.sh saw a private address on the server itself (its «nat» tag). */
const NO_WHITE_IP = 'у сервера нет белого IP-адреса';
const NAT_WHY = `${WHY_REACH}. А этот сервер стоит за роутером, и из интернета до него не достучаться`;
const NAT_TODO = `если у роутера белый IP — пробросьте на сервер порты 80 и 443 в настройках роутера. Если белого IP нет (провайдер выдаёт серый) — проброс не поможет: подключите белый IP у провайдера или поставьте мост на VPS; ${NO_FILES}`;
const PORTS_CLOSED = 'закрыты порты 80 и 443';
const PORTS_WHY = `${WHY_REACH}. Белый IP у сервера есть, но порты 80 и 443 из интернета не открываются — обычно их закрывает файрвол хостинга`;
const PORTS_TODO = `откройте порты 80 и 443 в панели хостинга; ${NO_FILES}`;
const LOG_HINT = 'Подробности — в /var/lib/telemax-files/reconcile.log на сервере';

export const SERVICE_TIMEOUT_TEXT = explain(
  'сервер не стал доступен из интернета за 2,5 минуты',
  `${WHY_REACH}. Чаще всего мешает одно из двух: у сервера нет белого IP-адреса (он дома за роутером) или закрыты порты 80 и 443 (их закрывает файрвол хостинга)`,
  `если сервер за роутером — нужен белый IP у роутера и проброс портов 80 и 443 на сервер; если это VPS — откройте порты в панели хостинга; ${NO_FILES}. ${LOG_HINT}`,
);
export const SERVICE_TIMEOUT_NAT_TEXT = explain(NO_WHITE_IP, NAT_WHY, `${NAT_TODO}. ${LOG_HINT}`);
/** The service is started by the update watcher — the systemd timer ./setup.sh installs as root. A manual docker compose install, or setup.sh without root, has none (item 21, reported on 1.3.3–1.3.11). */
export const NO_AUTO_UPDATE_TEXT = explain(
  'на этом сервере не работает автообновление Телемакса',
  'службу больших файлов запускает автообновление — его ставит ./setup.sh, запущенный от root. Без него служба не поднимается, а сам мост её запустить не может',
  'в папке моста на сервере выполните sudo ./setup.sh — он поставит автообновление, и большие файлы заработают. Мост, поставленный вручную через docker compose без setup.sh, автообновления не получит — тогда выключите большие файлы: FILES=off в .env',
);
/** The portable Windows build (src/portable): no files service next to it, and a home PC rarely has what it needs anyway. */
export const PORTABLE_NO_FILES_TEXT = explain(
  'в портативной версии для Windows большие файлы по ссылкам не работают',
  `${WHY_PAGE}, а для неё нужен сервер с белым IP-адресом и открытыми портами 80 и 443 — у домашнего компьютера их обычно нет`,
  'обычные файлы ходят как всегда. Для больших поставьте мост на сервер (VPS) — туда можно перенести эту же папку с настройками',
);

export class FileShare {
  readonly dir: string;
  private readonly indexPath: string;
  private index: Index = { files: [], tickets: [] };
  private chain: Promise<unknown> = Promise.resolve();
  private uploadHandler: ((t: UploadTicket, filePath: string, size: number, name: string) => Promise<void>) | null = null;
  private expiredHandler: ((t: UploadTicket) => Promise<void>) | null = null;
  private busyTokens = new Set<string>();
  /** Files being saved from MAX right now — the panel lists them before they're done. */
  private saving = new Map<string, { name: string; size: number; written: number }>();

  constructor(
    dataDir: string,
    readonly opts: FileShareOptions,
  ) {
    this.dir = path.join(dataDir, 'files');
    this.indexPath = path.join(this.dir, 'index.json');
  }

  get enabled(): boolean {
    return this.opts.enabled;
  }

  async init(): Promise<void> {
    await mkdir(path.join(this.dir, 'items'), { recursive: true });
    await mkdir(path.join(this.dir, 'tokens'), { recursive: true });
    await mkdir(path.join(this.dir, 'incoming'), { recursive: true });
    try {
      const parsed = JSON.parse(await readFile(this.indexPath, 'utf8')) as Partial<Index>;
      this.index = { files: Array.isArray(parsed.files) ? parsed.files : [], tickets: Array.isArray(parsed.tickets) ? parsed.tickets : [] };
    } catch {
      this.index = { files: [], tickets: [] };
    }
    await this.sweep();
  }

  /** Serialized: index writes and the token files they imply never interleave. */
  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {});
    return run;
  }

  private async save(): Promise<void> {
    const tmp = `${this.indexPath}.tmp`;
    await writeFile(tmp, JSON.stringify(this.index, null, 2), 'utf8');
    await rename(tmp, this.indexPath);
    await this.syncActiveMarker();
  }

  /** `active` exists exactly while a link is alive — the host opens ports 80/443 only then. */
  /**
   * The host watches this file (a systemd .path unit, files-service/reconcile.sh) and starts the
   * service the moment it is written — so it's written only when it appears, or when `poke` asks
   * the host to look again (ensureService), not on every index change.
   */
  private async syncActiveMarker(poke = false): Promise<void> {
    const marker = path.join(this.dir, 'active');
    if (this.index.files.length + this.index.tickets.length > 0) {
      const exists = await stat(marker).then(() => true, () => false);
      if (poke || !exists) await writeFile(marker, new Date().toISOString(), 'utf8');
    } else {
      await unlink(marker).catch(() => {});
    }
  }

  private async writeToken(token: string, body: Record<string, unknown>): Promise<void> {
    const file = path.join(this.dir, 'tokens', `${token}.json`);
    await writeFile(`${file}.tmp`, JSON.stringify({ v: 1, ...body }), 'utf8');
    await rename(`${file}.tmp`, file);
  }

  private async dropToken(token: string): Promise<void> {
    await unlink(path.join(this.dir, 'tokens', `${token}.json`)).catch(() => {});
  }

  list(): StoredFile[] {
    return [...this.index.files].sort((a, b) => b.createdAt - a.createdAt);
  }

  /** Where a stored file lies on disk. */
  pathOf(file: StoredFile): string {
    return path.join(this.dir, 'items', file.id, file.name);
  }

  get(id: string): StoredFile | undefined {
    return this.index.files.find((f) => f.id === id);
  }

  getTicket(token: string): UploadTicket | undefined {
    return this.index.tickets.find((t) => t.token === token);
  }

  /** Files still being saved from MAX: name, declared size, bytes so far. */
  inProgress(): Array<{ name: string; size: number; written: number }> {
    return [...this.saving.values()];
  }

  /** Upload links not used yet (or with an upload still streaming in), oldest first. */
  pendingUploads(): UploadTicket[] {
    return [...this.index.tickets];
  }

  /** Free bytes left for a file of `size` after the reserve; negative when it won't fit. */
  async roomFor(size: number): Promise<{ fits: boolean; freeBytes: number }> {
    const s = await statfs(this.dir);
    const freeBytes = Number(s.bavail) * Number(s.bsize);
    return { fits: freeBytes - this.opts.reserveBytes >= size, freeBytes };
  }

  // --- Telegram → MAX ---------------------------------------------------------------------

  async createUploadTicket(t: Omit<UploadTicket, 'token' | 'createdAt' | 'expiresAt'>): Promise<UploadTicket> {
    return this.locked(async () => {
      const now = Date.now();
      const ticket: UploadTicket = { ...t, token: newToken(), createdAt: now, expiresAt: now + this.opts.uploadTtlMs };
      await this.writeToken(ticket.token, {
        kind: 'upload',
        purpose: ticket.purpose ?? 'max',
        name: ticket.name,
        expectedSize: ticket.expectedSize,
        expiresAt: ticket.expiresAt,
        reserveBytes: this.opts.reserveBytes,
        // The MAX limit only matters for a file going to MAX; the panel's store is bounded by the disk.
        ...(ticket.purpose === 'store' ? {} : { maxFileBytes: MAX_FILE_LIMIT }),
      });
      this.index.tickets.push(ticket);
      await this.save();
      return ticket;
    });
  }

  async setPromptMessage(token: string, messageId: number): Promise<void> {
    await this.locked(async () => {
      const t = this.index.tickets.find((x) => x.token === token);
      if (!t) return;
      t.promptMessageId = messageId;
      await this.save();
    });
  }

  async dropTicket(token: string): Promise<void> {
    await this.locked(async () => {
      this.index.tickets = this.index.tickets.filter((t) => t.token !== token);
      await this.dropToken(token);
      await rm(path.join(this.dir, 'incoming', token), { recursive: true, force: true });
      await this.save();
    });
  }

  /** Moves a finished upload into storage (a file over MAX's limit lives on as a download link). */
  async adoptUpload(ticket: UploadTicket, filePath: string, size: number, name: string): Promise<StoredFile> {
    const file = await this.locked(async () => {
      const id = newToken();
      await mkdir(path.join(this.dir, 'items', id), { recursive: true });
      const target = path.join(this.dir, 'items', id, safeFileName(name));
      await rename(filePath, target);
      if (ticket.purpose === 'store') return this.addFile(id, safeFileName(name), size, 'stored');
      return this.addFile(id, safeFileName(name), size, 'tg2max', {
        maxChatId: ticket.maxChatId,
        topicId: ticket.topicId,
        telegramMessageId: ticket.telegramMessageId,
        caption: ticket.caption,
        captionElements: ticket.captionElements,
      });
    });
    await this.dropTicket(ticket.token);
    return file;
  }

  /** Called with each finished upload; the bridge sends it to MAX. */
  /** Told about every upload link the sweep drops unused — so its «загрузите по ссылке» message can say so. */
  onTicketExpired(handler: (t: UploadTicket) => Promise<void>): void {
    this.expiredHandler = handler;
  }

  onUpload(handler: (t: UploadTicket, filePath: string, size: number, name: string) => Promise<void>): void {
    this.uploadHandler = handler;
  }

  // --- MAX → Telegram ---------------------------------------------------------------------

  /**
   * Streams `body` into storage and opens a download link for it. Throws when the stream fails or
   * runs past `size` + the free space (the partial file is removed either way).
   */
  async storeStream(body: Readable, name: string, size: number, onProgress?: (written: number) => void): Promise<StoredFile> {
    const id = newToken();
    const safe = safeFileName(name);
    const dir = path.join(this.dir, 'items', id);
    // Registered BEFORE the directory exists: sweep() deletes item directories the index doesn't
    // know, and a file being saved isn't in the index yet (a 2.7 GB ISO was deleted mid-download
    // that way, live 2026-10-09).
    const progress = { name: safe, size, written: 0 };
    this.saving.set(id, progress);
    await mkdir(dir, { recursive: true });
    const part = path.join(dir, `${safe}.part`);
    let written = 0;
    const limit = Math.max(size, 0) + 1024 * 1024; // the declared size, a little slack
    const guard = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        written += chunk.length;
        progress.written = written;
        onProgress?.(written);
        if (written > limit) cb(new Error(`file grew past its declared ${size} bytes`));
        else cb(null, chunk);
      },
    });
    try {
      await pipeline(body, guard, createWriteStream(part));
      await rename(part, path.join(dir, safe));
    } catch (err) {
      await rm(dir, { recursive: true, force: true });
      throw err;
    } finally {
      this.saving.delete(id);
    }
    return this.locked(() => this.addFile(id, safe, written, 'max2tg'));
  }

  private async addFile(id: string, name: string, size: number, direction: StoredFile['direction'], target?: StoredFile['target']): Promise<StoredFile> {
    const now = Date.now();
    const file: StoredFile = { id, name, size, direction, token: newToken(), createdAt: now, expiresAt: now + this.opts.ttlMs, ...(target ? { target } : {}) };
    await this.writeToken(file.token, { kind: 'download', name, size, path: `items/${id}/${name}`, expiresAt: file.expiresAt });
    this.index.files.push(file);
    await this.save();
    return file;
  }

  // --- the panel ----------------------------------------------------------------------------

  /** A fresh link (the old one stops working) and a fresh TTL. */
  async renew(id: string): Promise<StoredFile | undefined> {
    return this.locked(async () => {
      const file = this.index.files.find((f) => f.id === id);
      if (!file) return undefined;
      await this.dropToken(file.token);
      file.token = newToken();
      file.expiresAt = Date.now() + this.opts.ttlMs;
      await this.writeToken(file.token, { kind: 'download', name: file.name, size: file.size, path: `items/${id}/${file.name}`, expiresAt: file.expiresAt });
      await this.save();
      return file;
    });
  }

  async remove(id: string): Promise<boolean> {
    return this.locked(async () => {
      const file = this.index.files.find((f) => f.id === id);
      if (!file) return false;
      this.index.files = this.index.files.filter((f) => f.id !== id);
      await this.dropToken(file.token);
      await rm(path.join(this.dir, 'items', id), { recursive: true, force: true });
      await this.save();
      return true;
    });
  }

  // --- the host service -----------------------------------------------------------------------

  /**
   * Waits (≤2.5 min: the host checks once a minute, then Caddy may need a certificate) until the
   * shared files service answers for this bridge. Call AFTER creating the link — its `active`
   * marker is what makes the host start the service.
   */
  async ensureService(waitMs = SERVICE_WAIT_MS): Promise<ServiceResult> {
    if (!this.opts.enabled) return { ok: false, reason: 'пересылка больших файлов отключена в настройках (FILES=off)' };
    await this.syncActiveMarker(true);
    const deadline = Date.now() + waitMs;
    let heartbeatChecked = false;
    for (;;) {
      const st = await this.readServiceState();
      const fresh = st?.at != null && Date.now() - st.at * 1000 < SERVICE_STATE_FRESH_MS;
      if (fresh && st?.state === 'up' && st.url) return { ok: true, url: st.url.replace(/\/+$/, '') };
      if (fresh && st?.state && st.state !== 'up' && st.state !== 'starting' && st.state !== 'down') {
        return { ok: false, reason: describeServiceProblem(st ?? {}) };
      }
      if (!heartbeatChecked) {
        heartbeatChecked = true;
        if (!(await this.watcherAlive())) {
          return {
            ok: false,
            reason: process.env.TELEMAX_PORTABLE ? PORTABLE_NO_FILES_TEXT : NO_AUTO_UPDATE_TEXT,
          };
        }
      }
      if (Date.now() >= deadline) return { ok: false, reason: st?.detail === 'nat' ? SERVICE_TIMEOUT_NAT_TEXT : SERVICE_TIMEOUT_TEXT };
      await sleep(2000);
    }
  }

  private async readServiceState(): Promise<ServiceState | null> {
    try {
      return JSON.parse(await readFile(path.join(this.dir, 'service.json'), 'utf8')) as ServiceState;
    } catch {
      return null;
    }
  }

  private async watcherAlive(): Promise<boolean> {
    try {
      const s = await stat(path.join(this.dir, '..', 'watcher-heartbeat'));
      return Date.now() - s.mtimeMs < HEARTBEAT_STALE_MS;
    } catch {
      return false;
    }
  }

  // --- housekeeping ---------------------------------------------------------------------------

  /** Drops expired links with their files, and anything on disk the index no longer knows. */
  async sweep(): Promise<void> {
    let dropped: UploadTicket[] = [];
    await this.locked(async () => {
      const now = Date.now();
      const expiredFiles = this.index.files.filter((f) => f.expiresAt <= now);
      const expiredTickets: UploadTicket[] = [];
      for (const t of this.index.tickets) {
        if (t.expiresAt > now || this.busyTokens.has(t.token)) continue;
        if (await this.uploadStreaming(t.token, now)) continue; // never cut an upload that is still coming in
        expiredTickets.push(t);
      }
      dropped = expiredTickets;
      for (const t of expiredTickets) logger.info(`Upload link${t.name ? ` for «${t.name}»` : ''} expired unused — dropped`);
      this.index.files = this.index.files.filter((f) => f.expiresAt > now);
      this.index.tickets = this.index.tickets.filter((t) => !expiredTickets.includes(t));
      for (const f of expiredFiles) logger.info(`File «${f.name}» expired — deleted`);
      const liveTokens = new Set([...this.index.files.map((f) => f.token), ...this.index.tickets.map((t) => t.token)]);
      const liveItems = new Set(this.index.files.map((f) => f.id));
      for (const name of await readdir(path.join(this.dir, 'tokens')).catch(() => [] as string[])) {
        if (!liveTokens.has(name.replace(/\.json(\.tmp)?$/, ''))) await unlink(path.join(this.dir, 'tokens', name)).catch(() => {});
      }
      for (const name of await readdir(path.join(this.dir, 'items')).catch(() => [] as string[])) {
        if (!liveItems.has(name) && !this.saving.has(name)) await rm(path.join(this.dir, 'items', name), { recursive: true, force: true });
      }
      for (const name of await readdir(path.join(this.dir, 'incoming')).catch(() => [] as string[])) {
        if (!liveTokens.has(name)) await rm(path.join(this.dir, 'incoming', name), { recursive: true, force: true });
      }
      await this.save();
    });
    for (const t of dropped) await this.expiredHandler?.(t).catch((err) => logger.error('Expired upload link notice failed', err));
  }

  /** True while the files service is still receiving this ticket's upload (its fresh `.lock`). */
  private async uploadStreaming(token: string, now: number): Promise<boolean> {
    try {
      const s = await stat(path.join(this.dir, 'incoming', token, '.lock'));
      return now - s.mtimeMs < UPLOAD_LOCK_STALE_MS;
    } catch {
      return false;
    }
  }

  /** Hands every finished upload to the handler, one at a time. */
  async pollUploads(): Promise<void> {
    if (!this.uploadHandler) return;
    for (const ticket of [...this.index.tickets]) {
      if (this.busyTokens.has(ticket.token)) continue;
      const dir = path.join(this.dir, 'incoming', ticket.token);
      let done: { name?: string; size?: number; file?: string } | null;
      try {
        done = JSON.parse(await readFile(path.join(dir, 'done.json'), 'utf8')) as typeof done;
      } catch {
        continue;
      }
      const name = safeFileName(done?.name ?? ticket.name);
      const filePath = path.join(dir, done?.file ?? name);
      this.busyTokens.add(ticket.token);
      try {
        const size = (await stat(filePath)).size;
        logger.info(`Upload for «${name}» (${size} bytes) arrived — sending it on`);
        await this.uploadHandler(ticket, filePath, size, name);
      } catch (err) {
        logger.error(`Processing the upload «${name}» failed`, err);
      } finally {
        this.busyTokens.delete(ticket.token);
      }
    }
  }

  /** Upload polling every 5 s, sweeping every 10 min. Timers are unref'd. */
  startBackground(): void {
    const poll = setInterval(() => void this.pollUploads().catch((err) => logger.error('pollUploads failed', err)), 5000);
    poll.unref();
    const sweep = setInterval(() => void this.sweep().catch((err) => logger.error('sweep failed', err)), 10 * 60_000);
    sweep.unref();
  }
}

/**
 * service.json → the cause, why it matters, what to do (see explain). reconcile.sh passes Caddy's ACME
 * error through as «acme: [nat: ]urn:ietf:params:acme:error:<type> - …» (English, maybe cut): the
 * type decides first, the wording second. Pure + exported for tests.
 */
export function describeServiceProblem(st: { state?: string; detail?: string }): string {
  if (st.state === 'ports-busy') {
    return explain(
      'порты 80 и 443 заняты другим веб-сервером',
      `${WHY_PAGE}, и ей нужны эти порты`,
      `пустите файлы через ваш веб-сервер — FILES_PUBLIC_URL и FILES_LISTEN в .env (пример в README); ${NO_FILES}`,
    );
  }
  if (st.state === 'no-ip') {
    return explain('не удалось узнать белый IP-адрес сервера', `${WHY_PAGE}, а ссылка на неё строится по IP-адресу сервера`, 'укажите свой домен — FILES_DOMAIN в .env');
  }
  const detail = (st.detail ?? '').trim();
  if (/^acme:/i.test(detail)) {
    const behindNat = /^acme:\s*nat:/i.test(detail);
    // reconcile.sh flags a rate limit that followed the real failure («…:connection+rateLimited»):
    // the cause stays the message, the limit becomes a note on when to try again.
    const limitNote = /\+ratelimited/i.test(detail) ? ". Let's Encrypt к тому же временно ограничил попытки для этого адреса — после того как исправите, подождите час" : '';
    const explain = (cause: string, why: string, todo: string) => explainBase(cause, why, todo + limitNote);
    const unreachable = /acme:error:(connection|tls)\b|timeout during connect|firewall|connection refused|connection reset|no route to host|network unreachable/i.test(detail);
    const wrongAnswer = /acme:error:(unauthorized|incorrectresponse)\b|invalid response|status code 404|403 forbidden/i.test(detail);
    // A home server: no white IP of its own — the fix depends on the router and the provider.
    if (behindNat && (unreachable || wrongAnswer)) return explain(NO_WHITE_IP, NAT_WHY, NAT_TODO);
    if (unreachable) return explain(PORTS_CLOSED, PORTS_WHY, PORTS_TODO);
    if (wrongAnswer) {
      return explain(
        'по IP-адресу сервера отвечает другой сервер',
        `${WHY_REACH}. Но на этих портах отвечает не ваш сервер — например, если он выходит в интернет через VPN, его внешний адрес определился не тот`,
        `проверьте, что внешний IP-адрес ведёт именно на этот сервер; ${NO_FILES}`,
      );
    }
    if (/acme:error:dns\b|nxdomain|no valid a records|no such host|dns problem/i.test(detail)) {
      return explain(
        'домен из FILES_DOMAIN указывает не на этот сервер',
        `${WHY_PAGE}, и ссылки на неё строятся на домене из настройки FILES_DOMAIN. Но домен не ведёт на ваш сервер, поэтому Let's Encrypt не выдал для него HTTPS-сертификат`,
        'проверьте A-запись домена или уберите FILES_DOMAIN из .env — тогда ссылки пойдут по IP-адресу сервера',
      );
    }
    if (/acme:error:ratelimited\b|ratelimit|rate limit|too many/i.test(detail)) {
      return explain(
        "Let's Encrypt временно не выдаёт сертификат",
        'страница для больших файлов работает по HTTPS, а сертификат для этого адреса запрашивали слишком часто',
        'подождите час и попробуйте снова',
      );
    }
    return explain(
      "Let's Encrypt не выдал HTTPS-сертификат",
      `страница для больших файлов работает по HTTPS. Ответ Let's Encrypt: ${detail.replace(/^acme:\s*(nat:\s*)?/i, '')}`,
      `${LOG_HINT.replace('Подробности — в', 'посмотрите')}; ${NO_FILES}`,
    );
  }
  return `служба файлов не запустилась${detail ? `: ${detail}` : ''}`;
}

/** Readable from a WHATWG stream (undici's Response.body). */
export function nodeReadable(body: ReadableStream<Uint8Array>): Readable {
  return Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]);
}
