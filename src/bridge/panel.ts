import path from 'node:path';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { Markup, type Telegraf, type Context } from 'telegraf';
import type { InlineKeyboardButton } from 'telegraf/types';
import { isAddedContact, isMaxServerError, type MaxClient, type MaxContactInfo, type MaxLinkChat } from '../max/client.js';
import { getAppVersion } from './version.js';
import { formatBytes, maskPhone } from './status.js';
import { keepPanelBack } from './panelBack.js';
import { HISTORY_DAY_CHOICES, historyChoiceKeyboard, historyDaysLabel } from './history.js';
import { createLogger } from '../logger.js';
import { truncateCodePoints, truncateUtf16 } from './text.js';
import { formatExpiry } from './bigFiles.js';
import { MAX_FILE_LIMIT, type FileShare, type ServiceResult, type StoredFile, type UploadTicket } from './fileShare.js';

const logger = createLogger('panel');

/** One of the reused command outputs (help, version, ban/unban list): text plus its own button rows. The panel draws it in place and adds «◀️ Назад». */
export type LeafView = { text: string; rows: InlineKeyboardButton[][] };
type LeafBuilder = () => Promise<LeafView>;

export interface ControlPanelDeps {
  bot: Telegraf;
  targetGroupId: string;
  max: MaxClient;
  getActivePhone: () => string;
  triggerFullResync: () => Promise<void>;
  /** Reused slash-command bodies — the panel shows the same output in its own message. */
  leaves: {
    help: LeafBuilder;
    version: LeafBuilder;
    banList: LeafBuilder;
    unbanList: LeafBuilder;
  };
  /** Reuses or creates a MAX dialog with the contact and its Telegram topic; returns a deep link to open it. */
  startDialog: (
    recipientUserId: string,
    name: string,
  ) => Promise<{ ok: boolean; error?: string; topicName: string; chatLink?: string; existed?: boolean }>;
  /** Resolves a display name for a MAX user id from the WARM contact-profile cache only (undefined on a
   * miss). Lets the group-roster "Открыть личку" name a participant without a blocking CONTACT_INFO
   * round-trip — the same instant-name behaviour the search path gets from its own card cache. */
  resolveContactName?: (uid: string) => string | undefined;
  /** Builds the «📊 Статус» text; `pausedLabel` is the pause state (null when not paused). */
  getStatus?: (pausedLabel: string | null) => Promise<string>;
  /** The MAX pause (server/maxSession.ts owns it): a deliberate disconnect with no auto-reconnect until resumed or the timer fires. */
  pause: PauseControl;
  /** Big files kept for download links — the «📁 Файлы» section. */
  files?: FileShare;
  /** «📤 Загрузить файл»: an upload link into the server store, drawn in the panel message (bigFiles.ts). */
  offerStore?: (panelMessageId: number) => Promise<void>;
  /** «📤 Отправить в MAX» for a stored file that didn't make it (bigFiles.ts). */
  resendToMax?: (id: string) => Promise<{ ok: boolean; text: string }>;
  /** «🔁 Перезапустить мост»: ends the process for Docker to start it again (server/app.ts); `where` = the panel message to put back afterwards. */
  restart?: (where: { chatId: number; messageId: number }) => void;
  /** «🚪 Выйти из MAX»: ends the session on MAX and here, topics stay (server/app.ts logoutMax). */
  logout?: () => Promise<{ endedOnMax: boolean }>;
  /** «📢 Подписаться» / «➕ Вступить»: a joined group or channel gets its topic at once (sync.ts openJoinedChat). */
  openJoinedChat?: (chat: MaxLinkChat) => Promise<{ ok: boolean; error?: string; topicName: string; chatLink?: string }>;
  /** «📜 История»: how far back a topic filled from scratch reaches (days, 0 = all) — settings.json via sync.ts. */
  historyDepth?: { get: () => number; set: (days: number) => Promise<void> };
  /** «👀 Отметка о прочтении» on/off — settings.json via sync.ts (readReceipts.ts). */
  readMarks?: { get: () => boolean; set: (on: boolean) => Promise<void> };
  /** «🌐 Прокси для MAX» (server/app.ts). */
  maxProxy?: MaxProxyControl;
}

/** The MAX proxy as the panel sees it (GitHub #23). */
export interface MaxProxyControl {
  /** The proxy in force, its password hidden, and where it comes from. */
  current(): { shown: string; source: 'panel' | 'env' | 'none' };
  /** Checks MAX through `url` before anything is saved; null removes the panel's setting. Reconnects MAX on success. */
  apply(url: string | null): Promise<{ ok: boolean; text: string }>;
}

export interface PauseControl {
  /** Disconnects MAX for `seconds` (0 = until stop()). */
  start(seconds: number): void;
  /** Reconnects; false when not paused (a stale button). */
  stop(): boolean;
  /** Epoch ms the pause ends at (Number.POSITIVE_INFINITY = until stop()); null when not paused. */
  until(): number | null;
}

// The panel message id is remembered in ./data so the same pinned message is edited
// across restarts instead of spamming a new one each time (mirrors the welcome-sent
// marker in server/app.ts).
const PANEL_MARKER = path.join(process.cwd(), '.data', 'panel-message');

/** «до возобновления…» / «~N мин» for a pause ending at `until`; null when not paused. Pause lives in memory only: any container restart — including an auto-update — resumes MAX, so «навсегда» was a promise the code never kept. */
function pauseLabel(until: number | null): string | null {
  if (until == null) return null;
  return until === Number.POSITIVE_INFINITY ? 'до возобновления или перезапуска моста' : `~${Math.max(0, Math.round((until - Date.now()) / 60000))} мин`;
}

// --- Contact-search prompt correlation -----------------------------------------------
type SearchMode = 'phone' | 'nick' | 'id';
// Keyed by the panel message that shows the prompt; `at` tells a re-opened prompt from an old timer.
const pendingSearch = new Map<number, { mode: SearchMode; requesterId: number; at: number }>();
// Who pressed a search button and is expected to type the query next (no reply needed).
const pendingByUser = new Map<number, { mode: SearchMode; promptId: number; at: number }>();
const SEARCH_WAIT_MS = 10 * 60_000;
// Contacts shown with a "Начать чат" button, so the tap knows the display name / MAX
// membership without re-fetching. Keyed by userId (string). `phone` (+digits) and `saveAs` (the
// name from a shared Telegram contact card) serve «➕ В контакты MAX»; `added` = already in the
// account's MAX address book, so the card offers no add button.
export type ShownContact = { name: string; onMax: boolean; bot?: boolean; added?: boolean; phone?: string; saveAs?: SaveAs };
export type SaveAs = { firstName: string; lastName?: string };
const shownContacts = new Map<string, ShownContact>();

// Both maps live for the whole process and only ever grew (an abandoned search prompt,
// every contact ever shown) — bound them FIFO so months of uptime can't leak memory.
const PANEL_MAP_CAP = 200;
function boundedSet<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (!map.has(key) && map.size >= PANEL_MAP_CAP) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function contactName(c: MaxContactInfo): string {
  const names = c.names ?? [];
  const primary = names.find((n) => n.type === 'ONEME') ?? names[0];
  const full = [primary?.firstName, primary?.lastName].filter(Boolean).join(' ').trim();
  // Surrogate-safe cut: a lone half of an emoji makes Telegram refuse the whole button list.
  return truncateUtf16(primary?.name || full || `MAX ${String(c.id)}`, 120);
}
function isOnMax(c: MaxContactInfo): boolean {
  return Array.isArray(c.options) && c.options.includes('ONEME');
}
/** The person's own MAX name as first/last — what «➕ В контакты MAX» saves when no Telegram card named them. */
export function profileName(c: MaxContactInfo): SaveAs {
  const names = c.names ?? [];
  const primary = names.find((n) => n.type === 'ONEME') ?? names[0];
  if (primary?.firstName) return { firstName: primary.firstName, lastName: primary.lastName || undefined };
  const [first, ...rest] = contactName(c).split(' ');
  return { firstName: first || contactName(c), lastName: rest.join(' ') || undefined };
}
// Group/channel links shown on cards and search lists: callback data can't hold a URL (64 bytes),
// so the buttons carry a short key. Bounded like the other panel maps.
const shownLinks = new Map<string, { link: string; chat?: MaxLinkChat }>();
let linkKeySeq = 0;
function rememberLink(link: string, chat?: MaxLinkChat): string {
  const key = String(++linkKeySeq);
  boundedSet(shownLinks, key, { link, chat });
  return key;
}

/** A pasted max.ru link → its canonical https form (null when it isn't one). Pure + exported for unit testing. */
export function maxLinkOf(raw: string): string | null {
  const m = /^(?:https?:\/\/)?(?:www\.)?max\.ru\/(\S+)$/i.exec(raw.trim());
  return m ? `https://max.ru/${m[1]!.replace(/\/+$/, '')}` : null;
}

/** «12 подписчиков» / «3 участника»: the Russian form for the number. */
export function countRu(n: number, forms: [string, string, string]): string {
  const d = n % 10;
  const dd = n % 100;
  const form = d === 1 && dd !== 11 ? forms[0] : d >= 2 && d <= 4 && (dd < 12 || dd > 14) ? forms[1] : forms[2];
  return `${n} ${form}`;
}

/** A group or channel found by link or nick: what it is and «📢 Подписаться» / «➕ Вступить». Pure + exported for unit testing. */
export function chatCardView(chat: MaxLinkChat, key: string): View {
  const channel = chat.type === 'CHANNEL';
  const lines = [`${channel ? '📢' : '👥'} ${chat.title || (channel ? 'Канал' : 'Группа')}`];
  if (typeof chat.participantsCount === 'number') {
    lines.push(countRu(chat.participantsCount, channel ? ['подписчик', 'подписчика', 'подписчиков'] : ['участник', 'участника', 'участников']));
  }
  if (chat.description) lines.push('', truncateCodePoints(chat.description, 400, '…'));
  lines.push('', channel ? 'Подпишитесь — канал появится темой: последние посты сразу, новые — по мере выхода. Писать в чужой канал нельзя.' : 'Вступите — группа появится темой, как остальные чаты.');
  const rows = [
    [Markup.button.callback(channel ? '📢 Подписаться' : '➕ Вступить', `tlmx_panel:join:${key}`)],
    ...(chat.link ? [[Markup.button.url('🔗 Открыть в MAX', chat.link)]] : []),
    [Markup.button.callback('◀️ Готово', 'tlmx_panel:dismiss')],
  ];
  return { text: lines.join('\n'), markup: Markup.inlineKeyboard(rows).reply_markup };
}

/** The search card's buttons: «Начать чат», and «➕ В контакты MAX» for a person not in the address book yet (bots aren't added). */
export function cardButtons(uid: string, info: ShownContact): InlineKeyboardButton.CallbackButton[] {
  if (!info.onMax) return [Markup.button.callback('◀️ Готово', 'tlmx_panel:dismiss')];
  return [
    Markup.button.callback('💬 Начать чат', `tlmx_panel:startchat:${uid}`),
    ...(info.bot || info.added ? [] : [Markup.button.callback('➕ В контакты MAX', `tlmx_panel:addcontact:${uid}`)]),
    Markup.button.callback('◀️ Готово', 'tlmx_panel:dismiss'),
  ];
}
/**
 * «➕ В контакты MAX» — the search card's and the /info card's: saves the person into the account's
 * MAX address book (it shows on the phone too). With a phone it is what MAX's own «Добавить контакт»
 * form sends, under `saveAs` (a shared Telegram card's name or their MAX name); without one (an ID
 * search may hide it) the person is added by id and MAX keeps their own name. `line` is what the card shows.
 */
export async function addToMaxContacts(
  max: Pick<MaxClient, 'addContactByPhone' | 'addContactById'>,
  uid: string,
  opts: { phone?: string; saveAs?: SaveAs },
): Promise<{ ok: boolean; line: string }> {
  try {
    if (opts.phone && opts.saveAs) {
      const { isNew } = await max.addContactByPhone(opts.phone, opts.saveAs.firstName, opts.saveAs.lastName);
      const as = [opts.saveAs.firstName, opts.saveAs.lastName].filter(Boolean).join(' ');
      logger.info(`MAX contact ${uid} added by phone${isNew ? '' : ' (was there already)'}`);
      return { ok: true, line: isNew ? `✅ Добавлен в контакты MAX как «${as}».` : '📒 Уже был в ваших контактах MAX.' };
    }
    await max.addContactById(uid);
    logger.info(`MAX contact ${uid} added by id`);
    return { ok: true, line: '✅ Добавлен в контакты MAX.' };
  } catch (err) {
    logger.error(`Adding MAX contact ${uid} failed`, err);
    return { ok: false, line: contactAddFailure(err) };
  }
}
/** What the card says when MAX refused to add the person (CONTACT_ADD / CONTACT_UPDATE error codes). */
export function contactAddFailure(err: unknown): string {
  const code = isMaxServerError(err) ? err.serverCode : undefined;
  if (code === 'user.not.found') return '❌ MAX не нашёл этого человека — в контакты не добавить.';
  if (code === 'error.add.self') return '❌ Это ваш собственный номер — себя в контакты не добавить.';
  if (code === 'error.invalid-phone') return '❌ MAX считает этот номер неверным — в контакты не добавить.';
  return `❌ Не удалось добавить в контакты: ${err instanceof Error ? err.message : 'ошибка'}`;
}
function isBot(c: MaxContactInfo): boolean {
  return Array.isArray(c.options) && c.options.includes('BOT');
}
/** `maxbot` from `https://max.ru/maxbot`; undefined for a profile without a public link. */
function linkSlug(link: string | undefined): string | undefined {
  const m = link ? /max\.ru\/([^/?#]+)\/?$/i.exec(link) : null;
  return m?.[1];
}

/**
 * What the user typed into the nick search → the PUBLIC_SEARCH query. Accepts `@nick`, `nick` and a
 * pasted `max.ru/nick` link (MAX finds nothing for a query with «@»). A link with a deeper path
 * (`max.ru/u/…`, `max.ru/join/…`) is a personal or invite link, which the catalog can't resolve.
 */
export function normalizeNickQuery(raw: string): { query: string } | { personalLink: true } | null {
  let q = raw.trim();
  const link = /^(?:https?:\/\/)?(?:www\.)?max\.ru\/(.*)$/i.exec(q);
  if (link) {
    const path = link[1]!.split(/[?#]/)[0]!.replace(/\/+$/, '');
    if (path.includes('/')) return { personalLink: true };
    q = path;
  }
  q = q.replace(/^@+/, '').trim();
  return q ? { query: q } : null;
}

/**
 * A typed number or a shared Telegram contact → the number for the MAX lookup. Spaces, dashes and
 * brackets go (a phone book keeps «8 (916) 123-45-67»), the Russian trunk «8» and a bare 10-digit
 * «9…» become «+7…». Fewer than 10 or more than 15 digits isn't a phone number → null.
 */
export function normalizePhoneQuery(raw: string): string | null {
  const international = raw.trim().startsWith('+');
  let digits = raw.replace(/\D/g, '');
  if (!international && digits.length === 11 && digits.startsWith('8')) digits = `7${digits.slice(1)}`;
  else if (!international && digits.length === 10 && digits.startsWith('9')) digits = `7${digits}`;
  return digits.length >= 10 && digits.length <= 15 ? `+${digits}` : null;
}

type View = { text: string; markup: ReturnType<typeof Markup.inlineKeyboard>['reply_markup'] };

function rootView(phone: string, pausedUntil: number | null): View {
  const version = getAppVersion();
  const paused = pauseLabel(pausedUntil);
  let status: string;
  if (paused) {
    status = `⏸ MAX на паузе (${paused})`;
  } else if (!phone) {
    // No session yet (fresh install, or after /kill): must not look green — the user read it as "ok".
    status = '🔴 MAX: не авторизован — /login';
  } else {
    // The panel card is pinned in a group every member can read, and status.ts already decided the
    // full number shouldn't be on display — same rule here.
    status = `🟢 MAX: ${maskPhone(phone)}`;
  }
  return {
    text: `🎛 Telemax — пульт\n${status} · версия ${version}`,
    markup: Markup.inlineKeyboard([
      [Markup.button.callback('👤 Найти контакт', 'tlmx_panel:contacts'), Markup.button.callback('🚫 Чаты', 'tlmx_panel:chats')],
      [Markup.button.callback('🔐 Вход в MAX', 'tlmx_panel:web'), Markup.button.callback('⚙️ Система', 'tlmx_panel:system')],
      [Markup.button.callback('📁 Файлы', 'tlmx_panel:files')],
    ]).reply_markup,
  };
}

/** 72 h → «3 дня», 12 h → «12 ч». */
function ttlText(ms: number): string {
  const hours = Math.round(ms / 3600_000);
  if (hours % 24 !== 0) return `${hours} ч`;
  const d = hours / 24;
  const word = d % 10 === 1 && d % 100 !== 11 ? 'день' : [2, 3, 4].includes(d % 10) && ![12, 13, 14].includes(d % 100) ? 'дня' : 'дней';
  return `${d} ${word}`;
}

function filesView(files: FileShare): View {
  const back = [Markup.button.callback('◀️ Назад', 'tlmx_panel:root')];
  if (!files.enabled) {
    return { text: '📁 Пересылка больших файлов отключена: FILES=off в .env.', markup: Markup.inlineKeyboard([back]).reply_markup };
  }
  const list = files.list();
  const saving = files.inProgress();
  const pending = files.pendingUploads();
  const ttl = ttlText(files.opts.ttlMs);
  const savingLines = saving.map((x) => `⏳ Сохраняется: ${x.name} — ${formatBytes(x.written)} из ${formatBytes(x.size)}`);
  // Each waiting upload link is a row with its own card (open the page or cancel) — a bare count
  // gave no way to do either (seen live 2026-10-11).
  const pendingLines = pending.map((t) => `⏳ ${ticketLabel(t)} — ждёт загрузки до ${formatExpiry(t.expiresAt)}`);
  const pendingButtons = pending.slice(0, 10).map((t) => [Markup.button.callback(`⏳ ${truncateUtf16(ticketLabel(t), 48)}`, `tlmx_panel:tkt:${t.token}`)]);
  const footer =
    'Здесь хранятся файлы, которые мост держит на сервере для скачивания по ссылке:\n' +
    '• файлы из MAX больше 50 МБ — Telegram не принимает от ботов такие файлы напрямую;\n' +
    '• загруженные для отправки в MAX, но не ушедшие из-за ошибки — их можно отправить ещё раз;\n' +
    '• загруженные вами через «📤 Загрузить файл» — чтобы делиться ссылкой.\n\n' +
    'Файлы, которые уже ушли в MAX, на сервере не остаются.\n' +
    `Файлы со ссылкой хранятся ${ttl} от последней выданной ссылки, потом удаляются. Ссылка на загрузку действует ${ttlText(files.opts.uploadTtlMs)}.`;
  const extra = [...savingLines, ...pendingLines].filter(Boolean).join('\n');
  if (list.length === 0) {
    return {
      text: `📁 Файлов нет.${extra ? `\n\n${extra}` : ''}\n\n${footer}`,
      markup: Markup.inlineKeyboard([...pendingButtons, [Markup.button.callback('📤 Загрузить файл', 'tlmx_panel:fupload')], [Markup.button.callback('🔄 Обновить', 'tlmx_panel:files')], back]).reply_markup,
    };
  }
  const total = list.reduce((s, f) => s + f.size, 0);
  const icon = (f: StoredFile) => (f.direction === 'max2tg' ? '⬇️' : f.direction === 'stored' ? '📦' : '⬆️');
  const lines = list.map((f, i) => `${i + 1}. ${icon(f)} ${f.name} — ${formatBytes(f.size)}, до ${formatExpiry(f.expiresAt)}`);
  return {
    text: `📁 Файлы на сервере: ${list.length}, всего ${formatBytes(total)}.\n⬇️ — из MAX, ⬆️ — не ушли в MAX, 📦 — загружены вами.\n\n${lines.join('\n')}${extra ? `\n\n${extra}` : ''}\n\n${footer}`,
    markup: Markup.inlineKeyboard([
      ...list.slice(0, 20).map((f, i) => [Markup.button.callback(`${i + 1}. ${truncateUtf16(f.name, 48)}`, `tlmx_panel:file:${f.id}`)]),
      ...pendingButtons,
      [Markup.button.callback('📤 Загрузить файл', 'tlmx_panel:fupload')],
      [Markup.button.callback('🔄 Обновить', 'tlmx_panel:files')],
      back,
    ]).reply_markup,
  };
}

/** «Загрузка в файлообменник» / «Загрузка в MAX: name» — what a waiting upload link is for. */
export function ticketLabel(t: UploadTicket): string {
  if (t.purpose === 'store') return 'Загрузка в файлообменник';
  return t.name ? `Загрузка в MAX: ${t.name}` : 'Загрузка в MAX';
}

/** A waiting upload link: open its page or cancel it. `svc` decides whether the page button can be offered. */
export function ticketCardView(t: UploadTicket, svc: ServiceResult): View {
  const rows = [];
  if (svc.ok) rows.push([Markup.button.url('📤 Открыть страницу загрузки', `${svc.url}/f/${t.token}`)]);
  rows.push([Markup.button.callback('✖️ Отменить ссылку', `tlmx_panel:fcancel:${t.token}`)]);
  rows.push([Markup.button.callback('◀️ К файлам', 'tlmx_panel:files')]);
  const where = t.purpose === 'store' ? 'в файлообменник на сервере — потом им можно делиться по ссылке' : `в чат MAX${t.name ? `, файл «${t.name}»` : ''}`;
  const text =
    `⏳ ${ticketLabel(t)}\n\nКуда: ${where}.\nСсылка действует до ${formatExpiry(t.expiresAt)}.\n\n` +
    (svc.ok ? 'Откройте страницу и выберите файл — или отмените ссылку, если она больше не нужна.' : `⚠️ Страница загрузки сейчас недоступна: ${svc.reason}.`);
  return { text, markup: Markup.inlineKeyboard(rows).reply_markup };
}

function fileCardView(f: StoredFile, files: FileShare, link?: string, canResend = false): View {
  const where = f.direction === 'max2tg' ? 'пришёл из MAX' : f.direction === 'stored' ? 'загружен вами для ссылки' : 'загружен для MAX, но не ушёл';
  const linkLine = link ? `\n\n🔗 ${link}\nСсылку можно переслать — по ней откроется страница со скачиванием.` : '';
  return {
    text: `📄 ${f.name}\n${formatBytes(f.size)} · ${where}\nХранится до ${formatExpiry(f.expiresAt)}, потом удалится.${linkLine}`,
    markup: Markup.inlineKeyboard([
      ...(link ? [[Markup.button.url('⬇️ Открыть ссылку', link)]] : []),
      ...(canResend && f.direction === 'tg2max' && f.target ? [[Markup.button.callback('📤 Отправить в MAX', `tlmx_panel:fsend:${f.id}`)]] : []),
      // Any other file MAX would take goes to a chat from that chat's topic: /file lists it there.
      ...(!(f.direction === 'tg2max' && f.target) && f.size <= MAX_FILE_LIMIT ? [[Markup.button.callback('📤 Отправить в чат MAX', 'tlmx_panel:fhow')]] : []),
      [Markup.button.callback(`🔗 Новая ссылка (+${ttlText(files.opts.ttlMs)})`, `tlmx_panel:frenew:${f.id}`)],
      [Markup.button.callback('🗑 Удалить', `tlmx_panel:fdel:${f.id}`)],
      [Markup.button.callback('◀️ К файлам', 'tlmx_panel:files')],
    ]).reply_markup,
  };
}
function contactsView(): View {
  return {
    text: '👤 Найти контакт в MAX — найденному можно начать чат или добавить его в контакты MAX.\nИли перешлите сюда контакт из Telegram — найду по номеру, а в контакты MAX сохраню под тем же именем.',
    markup: Markup.inlineKeyboard([
      [Markup.button.callback('🔢 По номеру', 'tlmx_panel:find:phone'), Markup.button.callback('@ По нику', 'tlmx_panel:find:nick')],
      [Markup.button.callback('🆔 По ID', 'tlmx_panel:find:id')],
      [Markup.button.callback('◀️ Назад', 'tlmx_panel:root')],
    ]).reply_markup,
  };
}
function chatsView(): View {
  return {
    text: '🚫 Управление чатами:',
    markup: Markup.inlineKeyboard([
      [Markup.button.callback('🚫 Забанить', 'tlmx_panel:ban'), Markup.button.callback('✅ Разбанить', 'tlmx_panel:unban')],
      [Markup.button.callback('◀️ Назад', 'tlmx_panel:root')],
    ]).reply_markup,
  };
}
function webView(botUsername?: string, loggedInAs?: string): View {
  // Auth is a deep link into the bot's DM (t.me/<bot>?start=login) — SMS code and 2FA password
  // are entered privately there, never in the group. Button shown only once we know the username.
  const rows = [
    ...(botUsername ? [[Markup.button.url(loggedInAs ? '🔐 Войти другим номером' : '🔐 Войти в MAX', `https://t.me/${botUsername}?start=login`)]] : []),
    ...(loggedInAs ? [[Markup.button.callback('🚪 Выйти из MAX', 'tlmx_panel:logout')]] : []),
    [Markup.button.callback('◀️ Назад', 'tlmx_panel:root')],
  ];
  const head = loggedInAs ? `🔐 Вход в MAX: сейчас ${loggedInAs}.\n` : '';
  return {
    text:
      head +
      (botUsername
        ? '🔐 Вход в MAX — в личке бота:\nнажмите кнопку (или напишите боту в личку /login). Код и пароль не попадут в группу.'
        : '🔐 Вход в MAX: напишите боту в личку /login.'),
    markup: Markup.inlineKeyboard(rows).reply_markup,
  };
}
/** «🚪 Выйти из MAX» — asked first, in the panel or under /logout; `back` is where «Отмена» goes. */
export function logoutConfirmView(phone: string, back: { text: string; data: string }): View {
  return {
    text:
      `🚪 Выйти из MAX${phone ? ` (${phone})` : ''}?\n` +
      'Сессия завершится и в самом MAX — пропадёт из «Настройки → Устройства». Темы, история и настройки останутся: войдёте снова (/login в личке бота) — всё продолжится в тех же темах.\n' +
      'Другой номер — другой аккаунт: старые темы останутся в группе, убрать их — /reboot.',
    markup: Markup.inlineKeyboard([[Markup.button.callback('🚪 Да, выйти', 'tlmx_panel:logout:go')], [Markup.button.callback(back.text, back.data)]]).reply_markup,
  };
}
/** «⚙️ Система» — exported for the bridge that comes back from «🔁 Перезапустить мост» (server/app.ts), with `note` under the title. */
export function systemView(paused: boolean, note?: string, historyDays?: number, readMarksOn?: boolean): View {
  const pauseBtn = paused
    ? Markup.button.callback('▶️ Возобновить MAX', 'tlmx_panel:resume')
    : Markup.button.callback('⏸ Пауза MAX', 'tlmx_panel:pause');
  return {
    text: note ? `⚙️ Система:\n${note}` : '⚙️ Система:',
    markup: Markup.inlineKeyboard([
      [Markup.button.callback('📊 Статус', 'tlmx_panel:status')],
      [pauseBtn, Markup.button.callback('⬆️ Обновление', 'tlmx_panel:update')],
      [Markup.button.callback('🔄 Пересинхронизация', 'tlmx_panel:resync'), Markup.button.callback('📋 Команды', 'tlmx_panel:help')],
      ...(historyDays != null ? [[Markup.button.callback(`📜 История: ${historyDaysLabel(historyDays)}`, 'tlmx_panel:history')]] : []),
      ...(readMarksOn != null ? [[Markup.button.callback(`👀 Отметка о прочтении: ${readMarksOn ? 'вкл' : 'выкл'}`, 'tlmx_panel:readmarks')]] : []),
      [Markup.button.callback('🌐 Прокси для MAX', 'tlmx_panel:mproxy')],
      [Markup.button.callback('🔁 Перезапустить мост', 'tlmx_panel:restart')],
      [Markup.button.callback('◀️ Назад', 'tlmx_panel:root')],
    ]).reply_markup,
  };
}

/** «🌐 Прокси для MAX»: what is in force and where from; `note` — the last action's result. Exported for tests. */
export function maxProxyView(current: { shown: string; source: 'panel' | 'env' | 'none' }, note?: string): View {
  const where =
    current.source === 'panel'
      ? `через прокси ${current.shown} (задан здесь, в пульте)`
      : current.source === 'env'
        ? `через прокси ${current.shown} (из MAX_PROXY в .env)`
        : 'напрямую, без прокси';
  const rows = [[Markup.button.callback(current.source === 'none' ? '✏️ Задать прокси' : '✏️ Сменить прокси', 'tlmx_panel:mproxy:set')]];
  if (current.source === 'panel') rows.push([Markup.button.callback('🗑 Убрать прокси', 'tlmx_panel:mproxy:clear')]);
  rows.push([Markup.button.callback('◀️ Назад', 'tlmx_panel:system')]);
  return {
    text:
      `🌐 Прокси для MAX${note ? `\n${note}` : ''}\n\nСейчас мост подключается к MAX ${where}.\n\n` +
      'Прокси нужен, если сервер моста за рубежом и MAX с него недоступен. Подойдёт SOCKS5 или HTTP-прокси в России. Через него пойдёт и соединение с MAX, и файлы; сертификат MAX проверяется как обычно.',
    markup: Markup.inlineKeyboard(rows).reply_markup,
  };
}

/** «📜 История»: the depth of a topic filled from scratch, the current one ticked. */
export function historyDepthView(current: number): View {
  return {
    text: [
      `📜 История: ${historyDaysLabel(current)}`,
      'Сколько переписки переносить в тему, которая заполняется с нуля: новый чат, восстановленная тема, /reboot. Уже заполненные темы это не трогает.',
      'Telegram пускает около 20 сообщений в минуту — большой чат за всю историю заливается часами.',
    ].join('\n\n'),
    markup: { inline_keyboard: [...historyChoiceKeyboard(current, 'tlmx_panel:history:'), [Markup.button.callback('◀️ Назад', 'tlmx_panel:system')]] },
  };
}
function restartConfirmView(): View {
  return {
    text:
      '🔁 Перезапустить мост?\nКонтейнер перезапустится без пересборки — примерно за 10–20 секунд. Переписка не пострадает: что придёт за это время, догрузится само. Загрузка большого файла, если она идёт прямо сейчас, прервётся.\nПомогает, если мост ведёт себя странно. Не помог — пришлите /panel → 📊 Статус и логи разработчику.',
    markup: Markup.inlineKeyboard([
      [Markup.button.callback('🔁 Да, перезапустить', 'tlmx_panel:restart:go')],
      [Markup.button.callback('◀️ Назад', 'tlmx_panel:system')],
    ]).reply_markup,
  };
}
function pauseView(): View {
  return {
    text: '⏸ На сколько поставить MAX на паузу? Приём/отправка остановятся, авто-возобновление по таймеру.\nПауза живёт в памяти: перезапуск моста (в том числе автообновление) снимет её в любом случае.',
    markup: Markup.inlineKeyboard([
      [Markup.button.callback('10 минут', 'tlmx_panel:pause:600'), Markup.button.callback('1 час', 'tlmx_panel:pause:3600')],
      [Markup.button.callback('1 сутки', 'tlmx_panel:pause:86400'), Markup.button.callback('До перезапуска', 'tlmx_panel:pause:0')],
      [Markup.button.callback('◀️ Назад', 'tlmx_panel:system')],
    ]).reply_markup,
  };
}

export function wireControlPanel(deps: ControlPanelDeps): void {
  const { bot, targetGroupId, max, getActivePhone, triggerFullResync, leaves, startDialog, resolveContactName, getStatus, pause, files, resendToMax, offerStore, restart, logout, openJoinedChat, historyDepth, maxProxy, readMarks } = deps;
  const card = (f: StoredFile, link?: string): View => fileCardView(f, files!, link, Boolean(resendToMax));
  const root = (): View => rootView(getActivePhone(), pause.until());
  const system = (note?: string): View => systemView(pause.until() != null, note, historyDepth?.get(), readMarks?.get());

  const edit = (ctx: Context, view: View) =>
    ctx.editMessageText(view.text, { reply_markup: view.markup }).catch((err) => {
      // «not modified» is a no-op; anything else used to vanish here without a trace.
      if (!/not modified/i.test((err as Error)?.message ?? '')) logger.error('Panel edit failed', err);
    });
  const chatIdOf = (ctx: Context): number => ctx.chat?.id ?? Number(targetGroupId);

  // --- Startup: edit the remembered pinned panel, or post + pin a fresh one -----------
  async function postAndPin(): Promise<void> {
    const { text, markup } = root();
    const sent = await bot.telegram.sendMessage(targetGroupId, text, { reply_markup: markup });
    await bot.telegram.pinChatMessage(targetGroupId, sent.message_id, { disable_notification: true }).catch(() => {});
    await mkdir(path.dirname(PANEL_MARKER), { recursive: true }).catch(() => {});
    await writeFile(PANEL_MARKER, String(sent.message_id), 'utf8').catch(() => {});
  }
  async function restoreOrPost(): Promise<void> {
    let stored: number | null = null;
    try {
      stored = Number((await readFile(PANEL_MARKER, 'utf8')).trim()) || null;
    } catch {
      stored = null;
    }
    if (stored != null) {
      const { text, markup } = root();
      try {
        await bot.telegram.editMessageText(targetGroupId, stored, undefined, text, { reply_markup: markup });
        await bot.telegram.pinChatMessage(targetGroupId, stored, { disable_notification: true }).catch(() => {});
        return;
      } catch (err) {
        // "message is not modified" means the panel already exists and is current — Telegram just
        // refuses a no-op edit (the panel text is unchanged since last start). Re-pin the existing
        // one and keep it, instead of posting a FRESH panel — which notifies the group AND piles up
        // a duplicate pinned panel on every restart/update (each update.sh restart hit this).
        // Only a genuinely deleted/uneditable message falls through to a fresh post.
        if (/not modified/i.test((err as Error)?.message ?? '')) {
          await bot.telegram.pinChatMessage(targetGroupId, stored, { disable_notification: true }).catch(() => {});
          return;
        }
        // Message was deleted / uneditable — fall through and post a fresh one.
      }
    }
    await postAndPin().catch((err) => logger.error('Failed to post control panel', err));
  }
  // Fire-and-forget on wire-up; a small delay lets the bot finish coming up first.
  // unref (as with every maintenance timer): must not hold the process open during shutdown.
  setTimeout(() => void restoreOrPost(), 4000).unref();

  // Search prompts used to be force_reply messages, which Telegram Desktop keeps resurrecting as
  // «В ответ …» above the input field — even after they're deleted. Only a newer bot message with
  // remove_keyboard clears that (confirmed live 2026-10-10), so every install gets one, once.
  const SEARCH_PROMPTS_CLEARED = path.join(process.cwd(), '.data', 'search-prompts-cleared');
  setTimeout(() => {
    void (async () => {
      try {
        await readFile(SEARCH_PROMPTS_CLEARED, 'utf8');
        return; // already done
      } catch {
        /* not yet */
      }
      await bot.telegram.sendMessage(targetGroupId, '🧹 Убрал зависшую подсказку поиска внизу чата, если она мешала. Поиск в пульте теперь просто ждёт следующее сообщение.', {
        reply_markup: { remove_keyboard: true },
        disable_notification: true,
      });
      await writeFile(SEARCH_PROMPTS_CLEARED, new Date().toISOString(), 'utf8');
    })().catch((err) => logger.error('Clearing stale search prompts failed', err));
  }, 6000).unref();

  bot.command('panel', async (ctx) => {
    await postAndPin().catch((err) => logger.error('Failed to post control panel (/panel)', err));
    await ctx.deleteMessage().catch(() => {}); // remove the "/panel" command message
  });

  // --- Navigation ---------------------------------------------------------------------
  bot.action('tlmx_panel:root', async (ctx) => {
    await ctx.answerCbQuery();
    await edit(ctx, root());
  });
  bot.action('tlmx_panel:contacts', async (ctx) => {
    await ctx.answerCbQuery();
    await edit(ctx, contactsView());
  });
  bot.action('tlmx_panel:chats', async (ctx) => {
    await ctx.answerCbQuery();
    await edit(ctx, chatsView());
  });
  bot.action('tlmx_panel:web', async (ctx) => {
    await ctx.answerCbQuery();
    const phone = getActivePhone();
    await edit(ctx, webView(ctx.botInfo?.username, phone && logout ? maskPhone(phone) : undefined));
  });

  // «🚪 Выйти из MAX» (also /logout, sync.ts): asked first, then the session ends on MAX and here —
  // the topics stay. Before 1.3.7 only /kill logged out, and it wiped every topic on the way.
  bot.action('tlmx_panel:logout', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    await edit(ctx, logoutConfirmView(maskPhone(getActivePhone()), { text: '◀️ Назад', data: 'tlmx_panel:web' }));
  });
  bot.action('tlmx_panel:logout:go', async (ctx) => {
    if (!logout) {
      await ctx.answerCbQuery('Выход отсюда недоступен', { show_alert: true }).catch(() => {});
      return;
    }
    await ctx.answerCbQuery('Выхожу из MAX…').catch(() => {});
    const back = keepPanelBack(ctx);
    let text: string;
    try {
      const { endedOnMax } = await logout();
      text = endedOnMax
        ? '🚪 Вы вышли из MAX — сессия завершена и в самом MAX. Темы и настройки на месте. Войти снова: /login в личке бота.'
        : '🚪 Мост вышел из MAX здесь, но завершить сессию в самом MAX не удалось — закройте её в приложении MAX (Настройки → Устройства). Темы и настройки на месте. Войти снова: /login в личке бота.';
    } catch (err) {
      logger.error('Logout from MAX failed', err);
      text = `❌ Не удалось выйти из MAX: ${(err as Error).message}`;
    }
    await ctx.editMessageText(text, back).catch(() => {});
  });
  bot.action('tlmx_panel:system', async (ctx) => {
    await ctx.answerCbQuery();
    await edit(ctx, system());
  });
  // --- «🌐 Прокси для MAX» -------------------------------------------------------------------
  // The next text of the admin who pressed «✏️», in General, is the proxy — deleted at once (it may
  // carry a password), checked against MAX, and only then saved.
  const pendingProxy = new Map<number, { panelId: number; at: number }>();
  bot.action('tlmx_panel:mproxy', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    if (!maxProxy) return;
    await edit(ctx, maxProxyView(maxProxy.current()));
  });
  bot.action('tlmx_panel:mproxy:set', async (ctx) => {
    await ctx.answerCbQuery('✍️ Пришлите адрес прокси в чат').catch(() => {});
    const panelId = ctx.callbackQuery?.message?.message_id;
    if (!maxProxy || panelId == null || !ctx.from) return;
    pendingProxy.set(ctx.from.id, { panelId, at: Date.now() });
    await edit(ctx, {
      text:
        '🌐 Прокси для MAX\nПришлите адрес прокси следующим сообщением, например:\nsocks5://логин:пароль@адрес:1080\nhttp://адрес:3128\n\n' +
        'Я сразу удалю это сообщение из группы (в нём может быть пароль), проверю через прокси связь с MAX и только тогда сохраню.',
      markup: Markup.inlineKeyboard([[Markup.button.callback('✖️ Отмена', 'tlmx_panel:mproxy:cancel')]]).reply_markup,
    });
  });
  bot.action('tlmx_panel:mproxy:cancel', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    if (ctx.from) pendingProxy.delete(ctx.from.id);
    if (maxProxy) await edit(ctx, maxProxyView(maxProxy.current()));
  });
  bot.action('tlmx_panel:mproxy:clear', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    if (!maxProxy) return;
    const result = await maxProxy.apply(null);
    await edit(ctx, maxProxyView(maxProxy.current(), result.text));
  });
  bot.on('message', async (ctx, next) => {
    const msg = ctx.message as { text?: string; message_thread_id?: number; message_id: number };
    const open = ctx.from ? pendingProxy.get(ctx.from.id) : undefined;
    if (!open || !maxProxy || msg.message_thread_id != null || msg.text == null || msg.text.startsWith('/')) return next();
    pendingProxy.delete(ctx.from!.id);
    if (Date.now() - open.at > SEARCH_WAIT_MS) return next();
    // Out of the group first — whatever the check says.
    await ctx.deleteMessage(msg.message_id).catch((err) => logger.warn('Could not delete the message with the MAX proxy', err));
    const chatId = chatIdOf(ctx);
    const show = (view: View) =>
      bot.telegram.editMessageText(chatId, open.panelId, undefined, view.text, { reply_markup: view.markup }).catch((err) => {
        if (!/not modified/i.test((err as Error)?.message ?? '')) logger.error('Panel edit failed', err);
      });
    await show({ text: '🌐 Прокси для MAX\n⏳ Проверяю связь с MAX через прокси…', markup: Markup.inlineKeyboard([]).reply_markup });
    const result = await maxProxy.apply(msg.text.trim());
    await show(maxProxyView(maxProxy.current(), result.text));
    // consumed — do NOT call next()
  });

  bot.action('tlmx_panel:history', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    if (historyDepth) await edit(ctx, historyDepthView(historyDepth.get()));
  });
  bot.action(/^tlmx_panel:history:(\d+)$/, async (ctx) => {
    const days = Number(ctx.match[1]);
    if (!historyDepth || !HISTORY_DAY_CHOICES.includes(days as (typeof HISTORY_DAY_CHOICES)[number])) {
      await ctx.answerCbQuery().catch(() => {});
      return;
    }
    await historyDepth.set(days);
    await ctx.answerCbQuery(`📜 ${historyDaysLabel(days)}`).catch(() => {});
    await edit(ctx, system(`📜 История для новых тем: ${historyDaysLabel(days)}.`));
  });
  bot.action('tlmx_panel:readmarks', async (ctx) => {
    if (!readMarks) {
      await ctx.answerCbQuery().catch(() => {});
      return;
    }
    const on = !readMarks.get();
    await readMarks.set(on);
    await ctx.answerCbQuery(on ? '👀 Включено' : '👀 Выключено').catch(() => {});
    await edit(
      ctx,
      system(
        on
          ? '👀 Отметка о прочтении включена: в личных чатах на вашем последнем сообщении 👀, пока собеседник не прочитает его в MAX.'
          : '👀 Отметка о прочтении выключена — снял 👀 с сообщений.',
      ),
    );
  });
  bot.action('tlmx_panel:pause', async (ctx) => {
    await ctx.answerCbQuery();
    await edit(ctx, pauseView());
  });
  // --- Big files («📁 Файлы»): list, a fresh link (+TTL), delete ------------------------------
  bot.action('tlmx_panel:files', async (ctx) => {
    await ctx.answerCbQuery();
    if (files) await edit(ctx, filesView(files));
  });
  bot.action(/^tlmx_panel:file:(.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const f = files?.get(ctx.match[1] ?? '');
    if (!files || !f) {
      if (files) await edit(ctx, filesView(files));
      return;
    }
    await edit(ctx, card(f));
  });
  // «📤 Отправить в чат MAX» on a file card: the chat is picked by where /file is typed — a list of
  // every chat here would be long and easy to miss on.
  bot.action('tlmx_panel:fhow', async (ctx) => {
    await ctx
      .answerCbQuery('Откройте тему нужного чата и напишите там /file — этот файл будет в списке под ссылкой. Нажмёте — уйдёт в MAX прямо с сервера.', { show_alert: true })
      .catch(() => {});
  });
  // A waiting upload link («⏳» row): its page and a cancel button. The cancel itself is bigFiles'
  // «✖️» handler — it also updates the message that first offered the link.
  bot.action(/^tlmx_panel:tkt:(.+)$/, async (ctx) => {
    const t = files?.getTicket(ctx.match[1] ?? '');
    await ctx.answerCbQuery(t ? '' : 'Ссылка уже не действует').catch(() => {});
    if (!files) return;
    if (!t) {
      await edit(ctx, filesView(files));
      return;
    }
    // A live link keeps the service wanted, so this is normally instant.
    await edit(ctx, ticketCardView(t, await files.ensureService(30_000)));
  });
  bot.action(/^tlmx_panel:frenew:(.+)$/, async (ctx) => {
    const id = ctx.match[1] ?? '';
    // Answered first: the service may take a minute or two to start, far past the callback's life.
    await ctx.answerCbQuery('Готовлю ссылку…').catch(() => {});
    const f = files ? await files.renew(id) : undefined;
    if (!files || !f) {
      if (files) await edit(ctx, filesView(files));
      return;
    }
    const logFail = (err: unknown) => logger.error(`Panel: editing the file card of «${f.name}» failed`, err);
    await ctx.editMessageText(`⏳ Готовлю ссылку на «${f.name}»… Если служба файлов не запущена, это займёт до пары минут.`).catch(logFail);
    const svc = await files.ensureService();
    logger.info(`Panel: new link for «${f.name}» — service ${svc.ok ? `up at ${svc.url}` : `unavailable: ${svc.reason}`}`);
    if (!svc.ok) {
      const c = card(f);
      await ctx.editMessageText(`${c.text}\n\n⚠️ Ссылку подготовить не удалось: ${svc.reason}.`, { reply_markup: c.markup }).catch(logFail);
      return;
    }
    await edit(ctx, card(f, `${svc.url}/f/${f.token}`));
  });
  bot.action(/^tlmx_panel:fsend:(.+)$/, async (ctx) => {
    const f = files?.get(ctx.match[1] ?? '');
    await ctx.answerCbQuery(f ? 'Отправляю в MAX…' : 'Файла уже нет').catch(() => {});
    if (!files || !f || !resendToMax) return;
    await ctx.editMessageText(`⏳ Отправляю «${f.name}» в MAX… Большой файл MAX обрабатывает несколько минут — сообщение обновится само.`).catch(() => {});
    const r = await resendToMax(f.id);
    const back = Markup.inlineKeyboard([[Markup.button.callback('◀️ К файлам', 'tlmx_panel:files')]]).reply_markup;
    await ctx.editMessageText(r.text, { reply_markup: back }).catch(() => {});
  });
  bot.action('tlmx_panel:fupload', async (ctx) => {
    await ctx.answerCbQuery('Готовлю ссылку для загрузки…').catch(() => {});
    const panelId = ctx.callbackQuery.message?.message_id;
    if (offerStore && panelId != null) void offerStore(panelId).catch((err) => logger.error('Panel store upload failed', err));
  });
  bot.action(/^tlmx_panel:fdel:(.+)$/, async (ctx) => {
    const name = files?.get(ctx.match[1] ?? '')?.name;
    const removed = files ? await files.remove(ctx.match[1] ?? '') : false;
    if (removed) logger.info(`Panel: file «${name}» deleted`);
    await ctx.answerCbQuery(removed ? 'Файл удалён' : 'Файла уже нет').catch(() => {});
    if (files) await edit(ctx, filesView(files));
  });

  bot.action('tlmx_panel:dismiss', async (ctx) => {
    await ctx.answerCbQuery();
    await ctx.deleteMessage().catch(() => {});
  });

  // --- Leaves: the slash-command output, drawn IN the panel ---------------------------
  // The admin is looking at the panel (often scrolled up to the pin): a list or a button posted at
  // the bottom of the chat went unseen (2026-10-11). «◀️ Назад» returns to the menu, and a press
  // inside the leaf keeps it (keepPanelBack in panelBack.ts).
  async function showLeaf(ctx: Context, build: LeafBuilder, back: string): Promise<void> {
    let view: LeafView;
    try {
      view = await build();
    } catch (err) {
      logger.error('Panel leaf failed', err);
      view = { text: '❌ Не получилось — смотрите логи контейнера.', rows: [] };
    }
    await edit(ctx, { text: view.text, markup: Markup.inlineKeyboard([...view.rows, [Markup.button.callback('◀️ Назад', back)]]).reply_markup });
  }
  bot.action('tlmx_panel:help', async (ctx) => {
    await ctx.answerCbQuery();
    await showLeaf(ctx, leaves.help, 'tlmx_panel:system');
  });
  bot.action('tlmx_panel:update', async (ctx) => {
    await ctx.answerCbQuery('Проверяю обновления…');
    await showLeaf(ctx, leaves.version, 'tlmx_panel:system');
  });
  bot.action('tlmx_panel:ban', async (ctx) => {
    await ctx.answerCbQuery();
    await showLeaf(ctx, leaves.banList, 'tlmx_panel:chats');
  });
  bot.action('tlmx_panel:unban', async (ctx) => {
    await ctx.answerCbQuery();
    await showLeaf(ctx, leaves.unbanList, 'tlmx_panel:chats');
  });
  bot.action('tlmx_panel:resync', async (ctx) => {
    // Without a MAX session CHATS_LIST is rejected ("Недопустимое состояние сессии") and the only
    // trace was a stack in the log while the user read "запущена" (hit live 2026-09-11 right after a
    // fresh install). Say it plainly instead; after /login the sync starts by itself anyway.
    if (!getActivePhone()) {
      await ctx.answerCbQuery('MAX не авторизован — сначала /login').catch(() => {});
      await ctx.reply('⛔ MAX не авторизован — сначала войдите: /login в личке бота. После входа синхронизация запустится сама.').catch(() => {});
      return;
    }
    await ctx.answerCbQuery('Пересинхронизация запущена');
    await ctx.reply('🔄 Пересинхронизация запущена…').catch(() => {});
    void triggerFullResync().catch((err) => logger.error('panel resync failed', err));
  });

  // «🔁 Перезапустить мост»: the process ends and Docker starts it again — no rebuild, no SSH. The
  // way to unstick a bridge while it still answers (a user asked for one after a host reboot,
  // 2026-10-13); a deaf one is the polling watchdog's job (server/app.ts).
  bot.action('tlmx_panel:restart', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    await edit(ctx, restartConfirmView());
  });
  bot.action('tlmx_panel:restart:go', async (ctx) => {
    const chatId = ctx.callbackQuery.message?.chat.id;
    const messageId = ctx.callbackQuery.message?.message_id;
    if (!restart || chatId == null || messageId == null) {
      await ctx.answerCbQuery('Перезапуск отсюда недоступен — docker compose restart в папке моста', { show_alert: true }).catch(() => {});
      return;
    }
    await ctx.answerCbQuery('Перезапускаю…').catch(() => {});
    await ctx.editMessageText('🔁 Перезапускаю мост… Вернусь через 10–20 секунд — этот пульт обновится сам.').catch(() => {});
    restart({ chatId, messageId });
  });

  // «📊 Статус»: server/bridge health in one card (see status.ts for what is and isn't visible).
  bot.action('tlmx_panel:status', async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    if (!getStatus) return;
    let text: string;
    try {
      text = await getStatus(pauseLabel(pause.until()));
    } catch (err) {
      logger.error('panel status failed', err);
      text = '❌ Не удалось собрать статус — смотрите логи контейнера.';
    }
    await ctx
      .editMessageText(text, {
        reply_markup: Markup.inlineKeyboard([[Markup.button.callback('🔄 Обновить', 'tlmx_panel:status'), Markup.button.callback('◀️ Назад', 'tlmx_panel:system')]]).reply_markup,
      })
      .catch(() => {});
  });

  // --- Pause / resume -----------------------------------------------------------------
  bot.action('tlmx_panel:resume', async (ctx) => {
    // A stale button (the pause already ended: its timer, /login, /kill) must not tear down the
    // live socket — an auth chain may be running on it.
    await ctx.answerCbQuery(pause.stop() ? 'MAX возобновлён' : 'MAX не на паузе').catch(() => {});
    await edit(ctx, system());
  });
  bot.action(/^tlmx_panel:pause:(\d+)$/, async (ctx) => {
    pause.start(Number(ctx.match[1]));
    await ctx.answerCbQuery('MAX на паузе');
    await edit(ctx, system());
  });

  // --- Contact search -----------------------------------------------------------------
  async function promptSearch(ctx: Context, mode: SearchMode): Promise<void> {
    // The MAX catalog holds public bots and channels only (probed live 2026-10-05) — say so up front,
    // or a person's nick (or a Telegram @username) just ends in «Ничего не найдено».
    const text =
      mode === 'phone'
        ? '🔎 Поиск по номеру\nНапишите номер в чат следующим сообщением — с + или без, можно с пробелами, скобками и тире.'
        : mode === 'id'
          ? '🔎 Поиск по MAX ID\nНапишите MAX ID в чат следующим сообщением (число — например, из карточки группы или из сообщения о выходе участника).'
          : '🔎 Поиск по нику\nНапишите в чат следующим сообщением ник бота или канала MAX, ссылку max.ru/… (приглашение в группу или канал — тоже) или их название. На канал можно подписаться прямо отсюда.\nЛюдей по нику не найти — их ищите по номеру или MAX ID. Ник из Telegram тоже не подойдёт.';
    const toast = mode === 'phone' ? '✍️ Напишите номер в чат' : mode === 'id' ? '✍️ Напишите MAX ID в чат' : '✍️ Напишите ник или название в чат';
    await ctx.answerCbQuery(toast);
    // The prompt replaces the panel IN PLACE: the admin is looking at the panel (often scrolled up to
    // the pin), and a prompt posted at the bottom of the chat went unseen (2026-10-11). Sending the
    // answer scrolls the chat down, so the result lands in view. No force_reply: Telegram Desktop
    // keeps such a prompt as the chat's "keyboard" and keeps popping «В ответ …» up long after it's
    // gone (seen live 2026-10-09). The next text of the same admin in General is the answer (a reply
    // to the panel works too).
    const panelId = ctx.callbackQuery?.message?.message_id;
    if (panelId == null) return;
    await edit(ctx, { text, markup: Markup.inlineKeyboard([[Markup.button.callback('✖️ Отмена', 'tlmx_panel:findcancel')]]).reply_markup });
    const requesterId = ctx.from?.id ?? 0;
    const at = Date.now();
    const chatId = chatIdOf(ctx);
    boundedSet(pendingSearch, panelId, { mode, requesterId, at });
    pendingByUser.set(requesterId, { mode, promptId: panelId, at });
    setTimeout(() => {
      if (pendingByUser.get(requesterId)?.at === at) pendingByUser.delete(requesterId);
      if (pendingSearch.get(panelId)?.at !== at) return; // answered, cancelled or re-opened since
      pendingSearch.delete(panelId);
      void restorePanel(chatId, panelId);
    }, SEARCH_WAIT_MS).unref();
  }
  /** Puts the panel back to «Найти контакт» once its search prompt is answered, cancelled or expired. */
  function restorePanel(chatId: number, panelId: number): Promise<unknown> {
    const { text, markup } = contactsView();
    return bot.telegram.editMessageText(chatId, panelId, undefined, text, { reply_markup: markup }).catch((err) => {
      if (!/not modified/i.test((err as Error)?.message ?? '')) logger.error('Panel restore after a search failed', err);
    });
  }
  /** Ends this admin's open search prompt, if any (a contact card answers it too). */
  async function endPrompt(chatId: number, userId: number): Promise<void> {
    const open = pendingByUser.get(userId);
    if (!open) return;
    pendingByUser.delete(userId);
    if (pendingSearch.delete(open.promptId)) await restorePanel(chatId, open.promptId);
  }
  bot.action('tlmx_panel:find:phone', (ctx) => promptSearch(ctx, 'phone'));
  bot.action('tlmx_panel:find:nick', (ctx) => promptSearch(ctx, 'nick'));
  bot.action('tlmx_panel:find:id', (ctx) => promptSearch(ctx, 'id'));
  bot.action('tlmx_panel:findcancel', async (ctx) => {
    await ctx.answerCbQuery();
    const panelId = ctx.callbackQuery.message?.message_id;
    if (panelId != null) {
      const open = pendingSearch.get(panelId);
      pendingSearch.delete(panelId);
      if (open && pendingByUser.get(open.requesterId)?.at === open.at) pendingByUser.delete(open.requesterId);
    }
    await edit(ctx, contactsView());
  });

  /** `saveAs`: the name on a Telegram contact card the admin shared — «➕ В контакты MAX» saves the person under it. */
  async function sendCard(chatId: number, c: MaxContactInfo, saveAs?: SaveAs): Promise<void> {
    const uid = String(c.id);
    const name = contactName(c);
    const onMax = isOnMax(c);
    const digits = c.phone != null ? String(c.phone).replace(/\D/g, '') : '';
    const info: ShownContact = { name, onMax, bot: isBot(c), added: isAddedContact(c), phone: digits ? `+${digits}` : undefined, saveAs: saveAs ?? profileName(c) };
    boundedSet(shownContacts, uid, info);
    const phone = c.phone != null ? ` · ${String(c.phone)}` : '';
    const country = c.country ? ` · ${c.country}` : '';
    const slug = linkSlug(c.link);
    const nick = slug ? ` · @${slug}` : '';
    const status = !onMax
      ? '\n⚠️ Контакт не в MAX — начать чат нельзя.'
      : info.added
        ? '\n📒 Уже в ваших контактах MAX.'
        : saveAs && !info.bot
          ? `\n➕ В контакты MAX сохранится как «${[saveAs.firstName, saveAs.lastName].filter(Boolean).join(' ')}» — как в вашем Telegram.`
          : '';
    const text = `${info.bot ? '🤖' : '👤'} ${name}\nID ${uid}${nick}${phone}${country}${status}`;
    await bot.telegram.sendMessage(chatId, text, { reply_markup: Markup.inlineKeyboard(cardButtons(uid, info), { columns: 1 }).reply_markup });
  }

  async function runSearch(chatId: number, mode: SearchMode, query: string, saveAs?: SaveAs): Promise<void> {
    try {
      if (mode === 'phone') {
        const phone = normalizePhoneQuery(query);
        if (!phone) {
          await bot.telegram.sendMessage(chatId, '❌ Это не похоже на номер телефона. Пример: +7 916 123-45-67.');
          return;
        }
        const contact = await max.searchContactByPhone(phone);
        logger.info(`Phone search ${maskPhone(phone)}: ${contact ? `found${isAddedContact(contact) ? ', in contacts' : ''}` : 'not found'}`);
        if (!contact) {
          // MAX answers the same «not found» when the person limited search by number in their privacy
          // settings — then nobody can find them, the MAX app included; only a message from them opens the chat.
          await bot.telegram.sendMessage(
            chatId,
            `❌ Номер ${phone} в MAX не найден. Либо его нет в MAX, либо человек ограничил поиск по номеру в настройках приватности. Тогда попросите его написать вам в MAX первым — чат сам появится здесь отдельной темой.`,
          );
          return;
        }
        await sendCard(chatId, contact, saveAs);
        return;
      }
      if (mode === 'id') {
        // Any MAX ID the bridge prints (roster card, member events) can be pasted here to open a chat.
        const id = Number(query.replace(/\D/g, ''));
        if (!Number.isInteger(id) || id <= 0) {
          await bot.telegram.sendMessage(chatId, '❌ MAX ID — это число, например 123456789.');
          return;
        }
        const [contact] = await max.getContactInfo([id]);
        if (!contact) {
          await bot.telegram.sendMessage(chatId, '❌ Контакт с таким MAX ID не найден.');
          return;
        }
        await sendCard(chatId, contact);
        return;
      }
      const parsed = normalizeNickQuery(query);
      if (parsed == null) {
        await bot.telegram.sendMessage(chatId, 'Пусто — отмена.');
        return;
      }
      // An invite or any other max.ru link: MAX says what it points at — a group or channel gets its
      // card with «Вступить»/«Подписаться», a person their contact card (before 1.3.8: «не открывает»).
      if ('personalLink' in parsed) {
        await sendLinkCard(chatId, maxLinkOf(query) ?? query);
        return;
      }
      const { contacts, channels: allChannels } = await max.publicSearch(parsed.query, 8);
      const channels = allChannels.filter((ch) => ch.link);
      logger.info(`Nick search "${parsed.query}": ${contacts.length} contact(s), ${channels.length} channel(s)`);
      // An exact nick wins over everything the catalog matched by title.
      const exact = contacts.filter((c) => linkSlug(c.link)?.toLowerCase() === parsed.query.toLowerCase());
      if (exact.length === 1 || (contacts.length === 1 && channels.length === 0)) {
        await sendCard(chatId, exact[0] ?? contacts[0]!);
        return;
      }
      const exactChannel = channels.filter((ch) => linkSlug(ch.link)?.toLowerCase() === parsed.query.toLowerCase());
      if ((exactChannel.length === 1 && exact.length === 0) || (channels.length === 1 && contacts.length === 0)) {
        await sendLinkCard(chatId, (exactChannel[0] ?? channels[0]!).link!);
        return;
      }
      if (contacts.length === 0 && channels.length === 0) {
        await bot.telegram.sendMessage(chatId, '❌ Ничего не найдено. По нику находятся только боты и каналы MAX; людей ищите по номеру или MAX ID.');
        return;
      }
      for (const c of contacts) boundedSet(shownContacts, String(c.id), { name: contactName(c), onMax: isOnMax(c), bot: isBot(c), added: isAddedContact(c) });
      const buttons = [
        ...contacts.map((c) =>
          Markup.button.callback(`${isBot(c) ? '🤖 ' : ''}${contactName(c)}${isOnMax(c) ? '' : ' (не в MAX)'}`, `tlmx_panel:pick:${String(c.id)}`),
        ),
        ...channels.map((ch) => Markup.button.callback(`📢 ${truncateUtf16(ch.title, 120)}`, `tlmx_panel:chat:${rememberLink(ch.link!)}`)),
      ].slice(0, 8);
      const hint = channels.length ? '\n📢 — каналы: откройте, чтобы подписаться.' : '';
      await bot.telegram.sendMessage(chatId, `Нашёл ${buttons.length}. Выберите:${hint}`, {
        reply_markup: Markup.inlineKeyboard(buttons, { columns: 1 }).reply_markup,
      });
    } catch (err) {
      logger.error('panel contact search failed', err);
      await bot.telegram.sendMessage(chatId, `❌ Поиск не удался: ${(err as Error).message}`).catch(() => {});
    }
  }

  // --- Groups and channels by link: a card, then «📢 Подписаться» / «➕ Вступить» ----------------
  // LINK_INFO tells what a max.ru link is, CHAT_JOIN joins it (both read from MAX's web client); the
  // joined chat's topic opens at once with its recent posts (sync.ts openJoinedChat).
  async function sendLinkCard(chatId: number, link: string): Promise<void> {
    let info: Awaited<ReturnType<MaxClient['linkInfo']>>;
    try {
      info = await max.linkInfo(link);
    } catch (err) {
      logger.error(`LINK_INFO for a pasted link failed`, err);
      await bot.telegram.sendMessage(chatId, `❌ MAX не открыл эту ссылку: ${(err as Error).message}`).catch(() => {});
      return;
    }
    if (info.contact) {
      await sendCard(chatId, info.contact);
      return;
    }
    if (!info.chat) {
      await bot.telegram.sendMessage(chatId, '❌ По этой ссылке MAX ничего не нашёл — проверьте её.').catch(() => {});
      return;
    }
    const { text, markup } = chatCardView(info.chat, rememberLink(link, info.chat));
    await bot.telegram.sendMessage(chatId, text, { reply_markup: markup });
  }
  bot.action(/^tlmx_panel:chat:(\d+)$/, async (ctx) => {
    await ctx.answerCbQuery().catch(() => {});
    const item = shownLinks.get(ctx.match[1]!);
    if (!item) {
      await ctx.editMessageText('Список устарел — повторите поиск.').catch(() => {});
      return;
    }
    try {
      const { chat } = await max.linkInfo(item.link);
      if (!chat) throw new Error('MAX не узнал ссылку');
      item.chat = chat;
      const { text, markup } = chatCardView(chat, ctx.match[1]!);
      await ctx.editMessageText(text, { reply_markup: markup }).catch(() => {});
    } catch (err) {
      logger.error('LINK_INFO for a found channel failed', err);
      await ctx.editMessageText(`❌ Не удалось открыть канал: ${(err as Error).message}`).catch(() => {});
    }
  });
  bot.action(/^tlmx_panel:join:(\d+)$/, async (ctx) => {
    const item = shownLinks.get(ctx.match[1]!);
    if (!item) {
      await ctx.answerCbQuery('Карточка устарела — повторите поиск.', { show_alert: true }).catch(() => {});
      return;
    }
    const channel = item.chat?.type === 'CHANNEL';
    await ctx.answerCbQuery(channel ? 'Подписываюсь…' : 'Вступаю…').catch(() => {});
    let text: string;
    let markup: ReturnType<typeof Markup.inlineKeyboard>['reply_markup'] | undefined;
    try {
      const joined = await max.joinChat(item.link);
      const chat = { ...item.chat, ...(joined ?? {}) };
      logger.info(`Joined MAX ${channel ? 'channel' : 'chat'} ${String(chat.id)} by link`);
      const res = openJoinedChat ? await openJoinedChat(chat) : { ok: false, error: 'тема появится с первым новым сообщением', topicName: chat.title ?? '' };
      const done = channel ? `✅ Вы подписались на канал «${res.topicName}».` : `✅ Вы вступили в «${res.topicName}».`;
      text = res.ok ? `${done} Тема открыта${channel ? ' — последние посты подгружаются (около 20 в минуту), новые будут приходить сами' : ''}.` : `${done} Тема пока не открылась: ${res.error}.`;
      if (res.chatLink) markup = Markup.inlineKeyboard([[Markup.button.url('➡️ Открыть тему', res.chatLink)]]).reply_markup;
    } catch (err) {
      logger.error('CHAT_JOIN failed', err);
      text = `❌ Не удалось ${channel ? 'подписаться' : 'вступить'}: ${(err as Error).message}`;
    }
    await ctx.editMessageText(text, markup ? { reply_markup: markup } : {}).catch(() => {});
  });

  bot.action(/^tlmx_panel:pick:(.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const uid = ctx.match?.[1];
    if (!uid) return;
    const info = shownContacts.get(uid);
    if (!info) {
      await ctx.editMessageText('Список устарел — повторите поиск.').catch(() => {});
      return;
    }
    const text = `${info.bot ? '🤖' : '👤'} ${info.name}\nID ${uid}${info.onMax ? (info.added ? '\n📒 Уже в ваших контактах MAX.' : '') : '\n⚠️ Не в MAX — начать чат нельзя.'}`;
    await ctx.editMessageText(text, { reply_markup: Markup.inlineKeyboard(cardButtons(uid, info), { columns: 1 }).reply_markup }).catch(() => {});
  });

  // «➕ В контакты MAX» on a search card (the /info card has its own button in sync.ts — same addToMaxContacts).
  bot.action(/^tlmx_panel:addcontact:(.+)$/, async (ctx) => {
    const uid = ctx.match?.[1];
    if (!uid) return;
    const info = shownContacts.get(uid);
    if (!info) {
      await ctx.answerCbQuery('Карточка устарела — повторите поиск.', { show_alert: true }).catch(() => {});
      return;
    }
    // Answer first: a MAX round-trip can outlast Telegram's callback window (see startchat below).
    await ctx.answerCbQuery('Добавляю в контакты MAX…').catch(() => {});
    const { ok, line } = await addToMaxContacts(max, uid, info);
    if (ok) info.added = true;
    // The card's first two lines are the name and the ID line; the status line below them is replaced.
    const card = (ctx.callbackQuery.message as { text?: string } | undefined)?.text?.split('\n').slice(0, 2).join('\n') ?? `👤 ${info.name}`;
    await ctx.editMessageText(`${card}\n${line}`, { reply_markup: Markup.inlineKeyboard(cardButtons(uid, info), { columns: 1 }).reply_markup }).catch(() => {});
  });

  bot.action(/^tlmx_panel:startchat:(.+)$/, async (ctx) => {
    const uid = ctx.match?.[1];
    if (!uid) return;
    // Name from a WARM cache first (search card → shownContacts; group roster → the contact-profile
    // cache buildRoster already filled), so we normally skip MAX entirely — exactly what the search
    // path does. CRITICAL: answer the callback BEFORE any MAX round-trip. A CONTACT_INFO lookup can
    // take up to its 20s timeout, well past Telegram's ~15s callback expiry — so awaiting it first
    // killed the handler before startDialog ran, and the group-roster "Открыть личку" did "вообще
    // ничего" for a stranger (reported live 2026-08-24). Search never hit this: its name was cached.
    let name = shownContacts.get(uid)?.name ?? resolveContactName?.(uid);
    await ctx.answerCbQuery('Открываю чат…').catch(() => {});
    if (!name) {
      // Cache miss (rare for a roster button) — now safe to hit MAX; the callback is already answered.
      try {
        const contacts = await max.getContactInfo([Number(uid)]);
        if (contacts[0]) name = contactName(contacts[0]);
      } catch (err) {
        logger.error(`Failed to resolve contact ${uid} for startchat`, err);
      }
      name = name ?? `MAX ${uid}`;
    }
    const res = await startDialog(uid, name).catch((err) => ({
      ok: false,
      error: (err as Error).message,
      topicName: name,
      chatLink: undefined as string | undefined,
      existed: false,
    }));
    if (res.ok) {
      const verb = res.existed ? 'уже был — открыл' : 'создан';
      const markup = res.chatLink ? Markup.inlineKeyboard([Markup.button.url('➡️ Открыть чат', res.chatLink)]).reply_markup : undefined;
      await ctx.editMessageText(`✅ Чат с «${res.topicName}» ${verb}.`, markup ? { reply_markup: markup } : {}).catch(() => {});
    } else {
      await ctx.editMessageText(`❌ Не удалось создать чат: ${res.error ?? 'ошибка'}`).catch(() => {});
    }
  });

  // A Telegram contact card shared into the group's General topic (no thread) = "find this person in
  // MAX". The bot cannot read anyone's Telegram contact list (Bot API grants no such access — by
  // design), but a card the admin shares carries the phone, and THAT is matchable: it reuses the
  // phone search → same result card → «Начать чат». Inside a chat topic (thread id present) a contact
  // still relays to MAX as content, untouched. Admin-only, like every other panel action.
  bot.on('message', async (ctx, next) => {
    const m = ctx.message as { contact?: { phone_number?: string; first_name?: string; last_name?: string }; message_thread_id?: number };
    const phone = m.contact?.phone_number;
    if (!phone || m.message_thread_id != null) return next();
    const userId = ctx.from?.id;
    if (userId == null) return;
    try {
      const member = await ctx.telegram.getChatMember(targetGroupId, userId);
      if (member.status !== 'creator' && member.status !== 'administrator') {
        logger.info(`Contact card in General from a non-admin (user ${userId}, ${member.status}) — ignored`);
        return;
      }
    } catch (err) {
      logger.error('Contact card: could not check admin status', err);
      return;
    }
    await endPrompt(chatIdOf(ctx), userId);
    const who = [m.contact?.first_name, m.contact?.last_name].filter(Boolean).join(' ').trim();
    await ctx.reply(`📇 Контакт из Telegram${who ? ` «${who}»` : ''} — ищу в MAX по номеру…`).catch(() => {});
    // The card's name is how the admin knows this person — «➕ В контакты MAX» saves them under it.
    const firstName = m.contact?.first_name?.trim();
    const saveAs = firstName ? { firstName, lastName: m.contact?.last_name?.trim() || undefined } : undefined;
    await runSearch(chatIdOf(ctx), 'phone', phone, saveAs);
  });

  // Force-reply answers to a search prompt. Registered here (early in wireBridge) so it
  // runs before the main relay handler; anything that isn't a reply to one of our
  // prompts is passed straight through with next().
  bot.on('message', async (ctx, next) => {
    const msg = ctx.message as { reply_to_message?: { message_id: number }; text?: string; message_thread_id?: number };
    let promptId = msg.reply_to_message?.message_id;
    if (promptId == null || !pendingSearch.has(promptId)) {
      // Not a reply: the next text of the admin who pressed the button, in General, within the wait.
      const byUser = ctx.from ? pendingByUser.get(ctx.from.id) : undefined;
      const inGeneral = msg.message_thread_id == null;
      if (!byUser || !inGeneral || msg.text == null || msg.text.startsWith('/') || Date.now() - byUser.at > SEARCH_WAIT_MS) return next();
      promptId = byUser.promptId;
    }
    const pending = pendingSearch.get(promptId);
    if (!pending || ctx.from?.id !== pending.requesterId) return next();
    pendingSearch.delete(promptId);
    if (ctx.from) pendingByUser.delete(ctx.from.id);
    await restorePanel(chatIdOf(ctx), promptId);
    const query = (msg.text ?? '').trim();
    if (!query) {
      await ctx.reply('Пусто — отмена.').catch(() => {});
      return;
    }
    await runSearch(chatIdOf(ctx), pending.mode, query);
    // consumed — do NOT call next()
  });
}
