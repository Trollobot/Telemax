import type { MessageEntity } from 'telegraf/types';
import { createLogger } from '../logger.js';
import type { MaxElement } from '../max/client.js';

const logger = createLogger('markup');

/**
 * Text formatting between MAX («elements») and Telegram («entities»): links hidden behind words,
 * bold, italic and so on. Both sides keep it apart from the text, as ranges in UTF-16 units (seen
 * live 2027-01-01 in public channels: a range after an emoji is right only counted that way), so a
 * range moves with the text: shiftEntities for a line put in front, cutEntities for a piece of it.
 *
 * MAX leaves `from` out when it is 0, puts several elements on one range (a heading that is bold and
 * a link), and turns a plain address into a LINK itself. It takes the same shape from us; a link it
 * does not like it drops without a word, the message still arrives.
 */
const TO_TELEGRAM = {
  STRONG: 'bold',
  HEADING: 'bold',
  EMPHASIZED: 'italic',
  UNDERLINE: 'underline',
  STRIKETHROUGH: 'strikethrough',
  MONOSPACED: 'code',
  CODE: 'pre',
  QUOTE: 'blockquote',
} as const;

const TO_MAX: Partial<Record<MessageEntity['type'] | 'expandable_blockquote', string>> = {
  bold: 'STRONG',
  italic: 'EMPHASIZED',
  underline: 'UNDERLINE',
  strikethrough: 'STRIKETHROUGH',
  code: 'MONOSPACED',
  pre: 'CODE',
  blockquote: 'QUOTE',
  expandable_blockquote: 'QUOTE',
};

/** The longest address worth passing on — what a button may carry too (maxKeyboardToTelegram). */
const URL_LIMIT = 2048;

/** Elements read per message — far more than Telegram shows (100), few enough to cost nothing. */
const ELEMENTS_LIMIT = 500;

/** A web address fit for a link, `https://` added when MAX left the scheme out; undefined for anything else: a tg:// link could switch the reader's proxy in one tap. */
function webLink(raw: unknown): string | undefined {
  const url = typeof raw === 'string' ? raw.trim() : '';
  if (!url || url.length > URL_LIMIT || /\s/.test(url)) return undefined;
  if (/^https?:\/\/./i.test(url)) return url;
  // «site.ru/page», «site.ru:8080» — but not «mailto:…», «tg://…», «user@site.ru».
  return /^[^/?#:@.]+\.[^/?#:@]+(?:[/?#:]|$)/.test(url) ? `https://${url}` : undefined;
}

/** `s` without the `chars` at its end. No regex: `/\/+$/` is quadratic on a long run of slashes, and the text is a stranger's. */
function trimTail(s: string, chars: string): string {
  let end = s.length;
  while (end > 0 && chars.includes(s[end - 1]!)) end--;
  return s.slice(0, end);
}

const bareAddress = (url: string): string => trimTail(url.trim().replace(/^https?:\/\//i, ''), '/').toLowerCase();

type LinkEntity = MessageEntity.TextLinkMessageEntity;
const isLink = (e: MessageEntity): e is LinkEntity => e.type === 'text_link';
/** A link on its own written-out address («site.ru» → https://site.ru/) — it hides nothing. */
const showsItself = (text: string, e: LinkEntity): boolean => bareAddress(text.slice(e.offset, e.offset + e.length)) === bareAddress(e.url);
const overlaps = (a: MessageEntity, b: MessageEntity): boolean => a.offset < b.offset + b.length && b.offset < a.offset + a.length;

const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/** The range inside the text, never through the middle of an emoji (Telegram refuses such a one); undefined when nothing is left of it. */
function fitRange(text: string, from: unknown, length: unknown): { start: number; end: number } | undefined {
  let start = Number(from ?? 0);
  let end = start + Number(length ?? 0);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0) return undefined;
  end = Math.min(end, text.length);
  if (end <= start) return undefined;
  if (isLowSurrogate(text.charCodeAt(start)) && start > 0) start--;
  if (end < text.length && isLowSurrogate(text.charCodeAt(end))) end++;
  return { start, end };
}

/** MAX `elements` of `text` as Telegram entities. Anything malformed or without a twin (a mention, an animated emoji) is left out. */
export function entitiesFromMax(text: string | undefined, elements: unknown): MessageEntity[] {
  if (!text || !Array.isArray(elements)) return [];
  const out: MessageEntity[] = [];
  const seen = new Set<string>();
  for (const el of elements.slice(0, ELEMENTS_LIMIT) as Array<MaxElement | null | undefined>) {
    // Strings and numbers only: String() of a map with a `toString` of its own throws.
    if (!el || typeof el.type !== 'string' || typeof (el.from ?? 0) === 'object' || typeof (el.length ?? 0) === 'object') continue;
    const range = fitRange(text, el.from, el.length);
    if (!range) continue;
    const place = { offset: range.start, length: range.end - range.start };
    let entity: MessageEntity | undefined;
    if (el.type === 'LINK') {
      const url = webLink(el.attributes?.url);
      const shown = text.slice(range.start, range.end);
      // An address written out is a link in Telegram by itself — and keeps its preview that way.
      if (url && !(/^https?:\/\//i.test(shown) && bareAddress(shown) === bareAddress(url))) entity = { type: 'text_link', url, ...place };
    } else {
      const type = Object.hasOwn(TO_TELEGRAM, el.type) ? TO_TELEGRAM[el.type as keyof typeof TO_TELEGRAM] : undefined;
      if (type) entity = { type, ...place } as MessageEntity;
    }
    const key = entity && `${entity.type}:${entity.offset}:${entity.length}`;
    if (!entity || seen.has(key!)) continue;
    seen.add(key!);
    out.push(entity);
  }
  // Telegram does not let «code» share its words with anything else: a link hidden there is worth
  // more, an address written out in the code is not.
  const isCode = (e: MessageEntity): boolean => e.type === 'code' || e.type === 'pre';
  const code = out.filter(isCode);
  const kept = code.length > 0 ? out.filter((e) => !isLink(e) || !showsItself(text, e) || !code.some((c) => overlaps(c, e))) : out;
  const links = kept.filter(isLink);
  return kept
    .filter((e) => !isCode(e) || !links.some((l) => overlaps(e, l)))
    .sort((a, b) => a.offset - b.offset || b.length - a.length);
}

/** Telegram entities of `text` as MAX `elements`. A written-out address needs none (MAX makes it a link); a spoiler or a mention has no twin there. */
export function elementsForMax(text: string, entities: readonly MessageEntity[] | undefined): MaxElement[] {
  const out: MaxElement[] = [];
  for (const e of entities ?? []) {
    const range = fitRange(text, e.offset, e.length);
    if (!range) continue;
    const place = { from: range.start, length: range.end - range.start };
    if (e.type === 'text_link') {
      const url = webLink(e.url);
      if (url) out.push({ type: 'LINK', ...place, attributes: { url } });
    } else {
      const type = TO_MAX[e.type];
      if (type) out.push({ type, ...place });
    }
  }
  return out;
}

/** Entities of a text that got `by` UTF-16 units put in front of it — or into it, at `at`: one that runs over that place grows. */
export function shiftEntities(entities: readonly MessageEntity[], by: number, at?: number): MessageEntity[];
export function shiftEntities(entities: readonly MessageEntity[] | undefined, by: number, at?: number): MessageEntity[] | undefined;
export function shiftEntities(entities: readonly MessageEntity[] | undefined, by: number, at = 0): MessageEntity[] | undefined {
  return entities?.map((e) => {
    if (e.offset >= at) return { ...e, offset: e.offset + by };
    return e.offset + e.length > at ? { ...e, length: e.length + by } : { ...e };
  });
}

/** The entities of `text.slice(start, end)`: one that runs over an edge is cut there. */
export function cutEntities(entities: readonly MessageEntity[] | undefined, start: number, end: number): MessageEntity[] {
  const out: MessageEntity[] = [];
  for (const e of entities ?? []) {
    const from = Math.max(e.offset, start);
    const to = Math.min(e.offset + e.length, end);
    if (to > from) out.push({ ...e, offset: from - start, length: to - from });
  }
  return out;
}

/**
 * What sendMessage / editMessageText needs beside the text: its entities, and no preview card when
 * every link is hidden behind words — a post with «Подписаться | Чат» at its end has none in MAX
 * either (a preview MAX does show comes as a SHARE, which puts the address into the text — see
 * absorbShares). An address the reader can see, «site.ru» included, keeps its preview: Telegram
 * would draw the first link of the message, so a hidden one before it must not take its place.
 */
export function textExtra(text: string, entities: readonly MessageEntity[] | undefined): { entities?: MessageEntity[]; link_preview_options?: { is_disabled: true } | { url: string } } {
  if (!entities?.length) return {};
  const preview = previewOptions(text, entities.filter(isLink));
  return { entities: [...entities], ...(preview ? { link_preview_options: preview } : {}) };
}

function previewOptions(text: string, links: readonly LinkEntity[]): { is_disabled: true } | { url: string } | undefined {
  const hidden = links.find((e) => !showsItself(text, e));
  if (!hidden) return undefined;
  const itself = links.find((e) => showsItself(text, e));
  let visible = itself && { at: itself.offset, url: itself.url };
  for (const m of text.matchAll(/https?:\/\/[^\s<>«»"]+/gi)) {
    if (visible && visible.at <= m.index) break;
    if (links.some((e) => e.offset <= m.index && m.index < e.offset + e.length)) continue;
    visible = { at: m.index, url: trimTail(m[0], '.,;:!?)]') };
  }
  if (!visible) return { is_disabled: true };
  return hidden.offset < visible.at && bareAddress(hidden.url) !== bareAddress(visible.url) ? { url: visible.url } : undefined;
}

/**
 * A refusal the formatting may be behind: 413 — many long links outgrow a request — or a 400. Its
 * wording varies, so any 400 counts but «not modified»: that text is there already, formatting and all.
 */
function mayBeFormatting(err: unknown): boolean {
  const r = (err as { response?: { error_code?: number; description?: string } } | null)?.response;
  return r?.error_code === 413 || (r?.error_code === 400 && !/message is not modified/i.test(r.description ?? ''));
}

/**
 * Sends with the formatting; if Telegram refuses the message, once more as plain text — formatting
 * must never cost a message. A refusal with another cause comes back from the second try the same.
 */
export async function withFormatting<T>(entities: readonly MessageEntity[] | undefined, send: (entities: readonly MessageEntity[] | undefined) => Promise<T>): Promise<T> {
  if (!entities?.length) return send(undefined);
  try {
    return await send(entities);
  } catch (err) {
    if (!mayBeFormatting(err)) throw err;
    const sent = await send(undefined);
    logger.warn(`Telegram refused the formatting of a message (${(err as Error).message}) — sent as plain text`);
    return sent;
  }
}
