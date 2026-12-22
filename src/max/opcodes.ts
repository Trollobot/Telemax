/**
 * MAX TCP protocol opcodes — see max-protocol-full.md (05.08.2026) §1.5.
 * Named constants so payload-shaping code never has to spell out a bare hex literal.
 */
export const OPCODES = {
  PING: 0x0001,
  INIT: 0x0006,
  START_AUTH: 0x0011,
  CHECK_CODE: 0x0012,
  LOGIN: 0x0013,
  // Read from MAX's web client 2026-10-13 (its «Выйти»: `send(20, {pushToken})`, pushToken = its
  // web-push subscription). Ends the session on MAX's side — it leaves «Настройки → Устройства».
  LOGOUT: 0x0014,
  // Not in max-protocol-full.md — supplied by the user 2026-08-14 from a live capture.
  // Sent instead of LOGIN when CHECK_CODE's response carries a `passwordChallenge`
  // instead of a login token (some MAX accounts have a password set as a second
  // factor on top of SMS). `{trackId, password}` (plaintext) -> the same 663-char
  // login token CHECK_CODE would have returned directly; from there it's an ordinary
  // LOGIN. trackId survives a wrong password (retry freely, error `password2fa.wrong`)
  // but burns on success — a fresh SMS is needed for the next login attempt after that.
  CHECK_PASSWORD: 0x0073,
  CONTACT_INFO: 0x0020,
  CONTACT_INFO_BY_PHONE: 0x002e,
  // Address book — read from MAX's web client 2026-10-12 (its «Добавить контакт» form and the
  // contact menu). CONTACT_ADD `{phone, firstName, lastName?}` -> `{contact, new}`; errors
  // `user.not.found`, `error.add.self`, `error.invalid-phone`. CONTACT_UPDATE `{contactId, action}`
  // with action ADD | REMOVE | BLOCK | UNBLOCK | UPDATE (+ firstName/lastName) -> `{contact}`.
  CONTACT_ADD: 0x0029,
  CONTACT_UPDATE: 0x0022,
  // Global directory search by name — CONTACT_SEARCH (0x0025) only hits the account's
  // LOCAL address book (empty book => total:0 even for existing users). Supplied by the
  // user 2026-08-16.
  PUBLIC_SEARCH: 0x003c,
  CHAT_HISTORY: 0x0031,
  // Not in max-protocol-full.md — supplied by the user 2026-08-10.
  CHAT_DELETE: 0x0034,
  CHATS_LIST: 0x0035,
  // Not in max-protocol-full.md — supplied by the user 2026-08-10. Renamed from their
  // "CHAT_UPDATE" to avoid colliding with the existing CHAT_UPDATE (0x0087) push, which
  // is a different, already-wired-up opcode (see its own comment below). This one updates
  // a group's title/description: `{chatId, title, description}`.
  CHAT_SET_INFO: 0x0037,
  // Not in max-protocol-full.md — supplied by the user 2026-08-10. `{chatId}`.
  CHAT_LEAVE: 0x003a,
  // Read from MAX's web client 2026-10-13. CHAT_JOIN `{link}` — its «Вступить»/«Подписаться» on a
  // group or channel link (a closed one turns into a join request) → `{chat}`. LINK_INFO `{link}` —
  // what a max.ru link points at → `{chat}` or `{user: {contact, presence}}` (its link preview).
  CHAT_JOIN: 0x0039,
  LINK_INFO: 0x0059,
  CHAT_MEMBERS: 0x003b,
  MSG_SEND: 0x0040,
  // `{chatId, messageIds: [...], forMe: bool}` — supplied by the user 2026-08-10.
  MSG_DELETE: 0x0042,
  MSG_EDIT: 0x0043,
  // A press of a bot keyboard's CALLBACK button: {callbackId, chatId, payload?} -> {success, unread,
  // mark}. Opcode and the first two fields confirmed live 2026-10-04; `payload` (the pressed
  // button's own) is the third parameter of libcore's SendCallback.
  MSG_CALLBACK: 0x0076,
  // Marks a chat read up to `mark` (a message time): {type: 'READ_MESSAGE', chatId, mark, messageId?}
  // -> {mark, unread}. Read from MAX's web client 2026-12-17 (it sends this as a chat is read; its
  // «прочитать все» leaves messageId out). Other types: SET_AS_UNREAD, READ_REACTION.
  CHAT_MARK: 0x0032,
  // Not in max-protocol-full.md — supplied by the user from their own reverse-engineering
  // (2026-08-07). {count} request; PHOTO/FILE return an upload slot {url, ...ids},
  // FILE_DOWNLOAD exchanges {chatId, messageId, fileId} for a signed {url}.
  PHOTO_UPLOAD: 0x0050,
  // Native stickers — worked out live on the test account, 2026-11-18. STICKER_UPLOAD {count: 1}
  // answers {url}: an image upload (multipart field `file`; a PNG with alpha is taken, WebP, GIF,
  // WebM and Lottie are not, an animated PNG becomes its first frame) that returns [{token}].
  // STICKER_CREATE {token} turns it into the account's own sticker: {sticker: {id, width, height, url,
  // type: 'STATIC', authorType: 'USER'}} — MAX shrinks it to 170 px. It is then sent as an attach
  // {_type: 'STICKER', stickerId}. A created sticker also lands in the account's «недавние»:
  // ASSETS_REMOVE {type: 'RECENT', ids: [id]} takes it out again, and the sent message keeps it.
  STICKER_UPLOAD: 0x0051,
  STICKER_CREATE: 0x00c1,
  ASSETS_REMOVE: 0x0103,
  VIDEO_UPLOAD: 0x0052,
  VIDEO_PLAY: 0x0053,
  FILE_UPLOAD: 0x0057,
  FILE_DOWNLOAD: 0x0058,
  PUSH_MESSAGE: 0x0080,
  PUSH_TYPING: 0x0081,
  // Not in max-protocol-full.md — a "chat updated" push carrying the full chat
  // object, `{chat: {...}}`. Initially mistaken (2026-08-07) for the reaction-push
  // mechanism because `lastReactedMessageId`/`lastReaction` on the chat object kept
  // showing up right after our own reaction tests — but the user later confirmed
  // MAX sends NO dedicated push for reactions (add or remove) through the normal
  // message channel; those fields are persistent chat state that also gets echoed on
  // unrelated resyncs. The NOTIF_MSG_* reaction pushes below never fired live either,
  // so bridge/sync.ts's handleMaxChatUpdate does use this push — for topic renames and,
  // deduplicated against those echoes, as the only signal of a reaction ADDITION.
  CHAT_UPDATE: 0x0087,
  EVENTS: 0x0088,
  // Not in max-protocol-full.md — supplied by the user 2026-08-09. Real-time incoming-call
  // push: `{caller, callId, chatId}`. We only relay the notification — actually placing or
  // joining a call needs WebRTC, out of scope for a Telegram Bot API bridge.
  NOTIF_CALL_START: 0x0089,
  // Not in max-protocol-full.md — supplied by the user 2026-08-10. Push sent when a
  // message is deleted. Live 2026-12-22, for the other side's deletion:
  // `{chat: {id, …, lastMessage}, messageIds: [BigInt], ttl: bool}`.
  NOTIF_MSG_DELETE: 0x008e,
  // Not in max-protocol-full.md — supplied by the user 2026-08-07, who described
  // messageId as a decimal string for MSG_REACTION specifically (int for the other
  // two). A live "Expected number" validation error at the exact byte the string
  // started contradicted that — all three actually want messageId packed as the
  // same integer (BigInt) type. Pass it through unconverted everywhere.
  MSG_REACTION: 0x00b2,
  MSG_CANCEL_REACTION: 0x00b3,
  // Not in max-protocol-full.md — supplied by the user 2026-08-08. The real reaction
  // push opcodes; only fire when ANOTHER user reacts to a message *you* sent (not for
  // your own reactions on others' messages, and apparently not for removals either —
  // unverified either way, payload shape unknown until tested live).
  NOTIF_MSG_REACTIONS_CHANGED: 0x009b,
  NOTIF_MSG_YOU_REACTED: 0x009c,
  // Not in max-protocol-full.md — supplied by the user 2026-08-08, for polling current
  // reaction state on a message (used to detect removal, since MAX sends no live push
  // for it — see bridge/sync.ts). Response shape assumed to match MSG_REACTION's
  // `{reactionInfo: {...}}`, unverified until tested live.
  MSG_GET_REACTIONS: 0x00b4,
  // Not in max-protocol-full.md — supplied by the user 2026-08-09. Poll creation
  // itself has no dedicated opcode — it's a MSG_SEND with an `_type: 'POLL'` attach
  // (see bridge/sync.ts for the shape). This one votes on an existing poll (its
  // sibling VOTERS_LIST_BY_ANSWER is among the reference-only opcodes below).
  SEND_VOTE: 0x0130,

  // ---- Reference-only: NOT used by the bridge. ----
  // Kept, not deleted: they document the protocol as far as it's known (so a finding
  // isn't "rediscovered" later), and every entry here also names its opcode in the
  // packet logs (formatOpcode) — the PUSH_* ones do arrive live and show up there by
  // name. Move an entry back up once the bridge sends or handles it.
  PROFILE: 0x0010,
  // Contact search — supplied by the user 2026-08-16. Search by name/nick ({query, count})
  // and lookup by phone ({phone} — field is `phone`, not phoneNumber; `+` optional).
  CONTACT_SEARCH: 0x0025,
  // Chats by id: {chatIds} → {chats} — read from MAX web 2026-10-14 (it asks for chats it has not got).
  CHAT_INFO: 0x0030,
  // Corrected 2026-08-09 (was 0x0041, an untested guess) — still unused: Telegram's
  // Bot API gives bots no way to detect a human typing, so there's nothing on the
  // Telegram side that could ever trigger sending this to MAX. Kept for reference.
  MSG_TYPING: 0x0065,
  // `{chatId, message: {cid, link: {type: 'FORWARD', messageId, chatId}, attaches: []}, notify}`
  // — supplied by the user 2026-08-10. `link.messageId` is a decimal STRING, not the usual int.
  FORWARD: 0x0046,
  MSG_GET: 0x0047,
  // A read mark moved: {chatId, userId, mark, unread?, setAsUnread?} — `userId` has read `chatId`
  // up to `mark` (a message time: a message is read by them when its time <= mark). Inferred live
  // 2026-08-06, shape confirmed from MAX's web client 2026-12-17 (its handler for push 130).
  PUSH_READ_MARK: 0x0082,
  PUSH_PRESENCE: 0x0084,
  VOTERS_LIST_BY_ANSWER: 0x0131,
} as const;

export type Opcode = (typeof OPCODES)[keyof typeof OPCODES];

const OPCODE_NAMES: Record<number, string> = Object.fromEntries(
  Object.entries(OPCODES).map(([name, code]) => [code, name]),
);

function opcodeName(opcode: number): string {
  return OPCODE_NAMES[opcode] ?? 'UNKNOWN';
}

export function formatOpcode(opcode: number): string {
  const hex = '0x' + opcode.toString(16).padStart(4, '0').toUpperCase();
  return `${hex} [${opcodeName(opcode)}]`;
}

/** Frame `cmd` byte (direction marker in the header). */
export const DIR = {
  TX: 0x00,
  OK: 0x01,
  ERR: 0x03,
} as const;

export const PROTOCOL_VERSION = 0x0b;
