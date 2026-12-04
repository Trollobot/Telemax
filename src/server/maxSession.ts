import { isMaxServerError, type VerifyCodeResult } from '../max/client.js';
import { OPCODES } from '../max/opcodes.js';
import type { MaxSession } from '../store/sessionStore.js';
import { RetryBackoff } from '../bridge/catchUp.js';
import { MaxAuthUnavailableError } from '../bridge/maxAuthFlow.js';
import { reportBridgeError, resetErrorKey } from '../bridge/errorReporter.js';
import { maskPhone } from '../bridge/status.js';
import { isCertificateErrorMessage, MAX_CERT_PROBLEM_TEXT } from '../max/ca.js';
import { getMaxProxy, MAX_PROXY_PROBLEM_TEXT } from '../max/proxy.js';
import { sleptDuring } from '../bridge/sleepWatch.js';
import { createLogger } from '../logger.js';

const logger = createLogger('max-session');

/**
 * The MAX leg's lifecycle — ONE state, moved in one place (setState), which also ends what only the
 * state being left waits on (the resume-retry timer, the pause timer, the outage window). Every
 * client event ('ready', 'disconnected'), every user action (/login's SMS/code/password, the panel's
 * pause/resume, /kill, shutdown) and every timer is a method here. (As a dozen separate flags and
 * timers they kept drifting out of step: a pause left "connected" true, /kill left a retry timer
 * that reconnected right back, a resume retry looped during a pause.)
 *
 *   stopped ──start()──▶ connecting ──'ready'──▶ ready       (no saved session: only /login logs in)
 *                            │                 └─▶ resuming  (saved session: LOGIN in flight)
 *                            │                        ├─OK──▶ loggedIn
 *                            │                        └─ERR─▶ resumeRetry ──timer──▶ connecting
 *                            │                                     (the 3rd server rejection wipes the session ─▶ ready)
 *                            ◀──'disconnected'── any live state (the client reconnects on its own)
 *   /login's LOGIN OK ─▶ loggedIn from ready / resumeRetry / resuming / loggedIn
 *   pause() ─▶ paused ──unpause() or timer──▶ connecting;   kill() / shutdown() ─▶ stopped
 */
export type MaxSessionState =
  | 'stopped' // before start(), after /kill or shutdown: socket closed on purpose, nothing pending
  | 'connecting' // socket down or INIT pending — the client reconnects on its own, 'ready' follows
  | 'ready' // INIT OK, no saved session: /login is the only way in
  | 'resuming' // INIT OK, the saved session's LOGIN is in flight
  | 'resumeRetry' // the resume LOGIN failed on this socket; one timer reconnects a fresh one
  | 'loggedIn' // LOGIN accepted — the bridge relays
  | 'paused'; // panel pause: socket closed on purpose until the panel or the pause timer resumes

/** What the controller needs from MaxClient (a narrow slice so tests can fake it). */
export interface SessionClient {
  readonly deviceId: string;
  useDeviceId?(id?: string): void;
  connect(): void;
  disconnect(): void;
  on(event: 'ready' | 'disconnected', listener: () => void): unknown;
  on(event: 'error', listener: (err: unknown) => void): unknown;
  once(event: 'ready', listener: () => void): unknown;
  off(event: 'ready', listener: () => void): unknown;
  login(token: string): Promise<{ sessionToken: string; payload: unknown }>;
  requestSms(phone: string): Promise<string>;
  verifyCode(authToken: string, code: string): Promise<VerifyCodeResult>;
  checkPassword(trackId: string, password: string): Promise<string>;
  logout(): Promise<void>;
}

export interface MaxSessionDeps {
  client: SessionClient;
  store: { save(session: MaxSession): Promise<void>; clear(): Promise<void> };
  /** Runs after every accepted LOGIN, fresh or resumed, with its payload (chat snapshot, account id). */
  onLogin: (payload: unknown) => Promise<void>;
  /** Posts the «session rejected» notice (with the login button) to the group. */
  postReauthNotice: (text: string) => Promise<unknown>;
  /** Anonymous error report (bridge/telemetry.ts) — gets the server's refusal text, nothing else. */
  reportError?: (report: { kind: 'session-rejected' | 'internal'; step?: string; error: string }) => unknown;
}

// The saved session is not wiped on the first resume miss: a fresh socket is reconnected and
// 'ready' retries, and only this many server REJECTIONS in a row (an ERR answer to LOGIN,
// MaxServerError) demand a fresh SMS. A timeout, a socket error or a bad frame says nothing about
// the token: those reconnect with backoff (resumeBackoff) and never wipe the session.
const MAX_RESUME_REJECTIONS = 3;
const RESUME_RETRY_DELAY_MS = 5_000;
// MAX refusing the resume for some reason of its own (not «the session is no good»): the session is
// kept and retried with backoff — but not forever, should that be a rejection worded in a way
// isSessionRejection does not know: after this long the session is given up on after all.
const REFUSAL_GIVE_UP_MS = 6 * 3600_000;

/**
 * MAX's word that the saved session is no good: «Ошибка входа. Пожалуйста, авторизируйтесь снова»
 * (11 installs, one at a time, in October 2026), or an error code about the token. Anything else MAX
 * answers a resume LOGIN with is MAX having trouble: «Ошибка загрузки. Попробуйте перезапустить
 * приложение» hit 3 installs within a minute on 2026-10-26 — deleting their sessions made the owners
 * log in again by SMS. Pure + exported for unit testing.
 */
export function isSessionRejection(err: { message?: string; serverCode?: string }): boolean {
  // `login.cred` + «FAIL_WRONG_PASSWORD» (2026-10-27, a 1.3.13 install): the credentials behind the
  // token are no longer valid — a real rejection that 1.3.13 missed and kept retrying for hours.
  if (/token|cred|password|unauthori[sz]ed|session\.(expired|invalid)/i.test(err.serverCode ?? '')) return true;
  return /авториз|войдите снова|выполните вход|сесси[яи] (устарел|истекл|недействительн|завершен)|WRONG_PASSWORD|FAIL_LOGIN/i.test(err.message ?? '');
}
const REAUTH_NOTICE_RETRY_MS = 60_000;

// Bounds how long an auth chain (START_AUTH -> CHECK_CODE -> LOGIN) defers a pending resume
// retry: an abandoned /login flow must not end the retries.
const AUTH_CHAIN_TTL_MS = 10 * 60_000;
// A brief MAX drop during a reconnect is normal — only an outage still on this long later earns
// an operator notice, paired with a «recovered» once it's back. "Back" means a LOGIN went through
// when there is a session, and INIT OK only without one (a LOGIN that never completes must not go
// on without any notice); never the TLS handshake alone.
const MAX_DOWN_NOTICE_MS = 60_000;
// After this long without MAX (and no proxy for it), the group is told about the MAX proxy once.
const MAX_LONG_DOWN_HINT_MS = 60 * 60_000;
export const MAX_LONG_DOWN_TEXT =
  '⚠️ MAX недоступен уже больше часа. Если сервер моста за рубежом — MAX мог перестать его пускать. Помочь может прокси для MAX в России: /panel → ⚙️ Система → 🌐 Прокси для MAX.';
const FRESH_CONNECT_TIMEOUT_MS = 15_000;

const SESSION_SAVE_FAILED_TEXT =
  '⚠️ Не удалось сохранить MAX-сессию на диск (нет места или нет прав на папку data?). Мост работает, но после перезапуска может понадобиться повторный вход. Подробности в логах контейнера (docker compose logs).';

type Timer = ReturnType<typeof setTimeout>;

export class MaxSessionController {
  private state_: MaxSessionState = 'stopped';
  // Bumped by every setState: an awaited LOGIN whose epoch moved on meanwhile (the socket dropped,
  // a pause, /kill) is stale — that transition already decided what happens next.
  private epoch = 0;
  private session: MaxSession | null = null;
  // The phone we last authenticated with. Unlike the session, SURVIVES a rejection so the /login
  // flow can offer «войти с +7999***9999?». Cleared only by /kill or a login with another number.
  private lastKnownPhone_ = '';
  private lastLoginAt: number | null = null; // every accepted LOGIN, fresh or resumed — the panel's status
  // The /login auth chain on the current socket.
  private pendingPhone = '';
  private pendingAuthToken: string | null = null;
  /** Set when verifyCode() comes back password_required — cleared only on a successful login, since the trackId survives a wrong password and can be retried (confirmed live 2026-08-14). */
  private pendingPasswordTrackId: string | null = null;
  private authChainStartedAt: number | null = null;
  private resumeRejections = 0;
  private readonly resumeBackoff = new RetryBackoff(RESUME_RETRY_DELAY_MS, 60_000);
  private resumeTimer: Timer | null = null;
  // Pause lives in memory only: any restart — including an auto-update — resumes MAX.
  private pausedUntil_: number | null = null; // Number.POSITIVE_INFINITY = until unpause()
  private pauseTimer: Timer | null = null;
  private downTimer: Timer | null = null;
  private downReported = false;
  // Set once the group was told the session was lost, so «восстановлена» only follows an actual loss — once.
  private sessionLostReported = false;
  // The MAX outage behind a «❌ Потеряна связь» notice: when it began and what the client said
  // first. Reported anonymously on recovery (noteUp) — while it lasts, the network is down anyway.
  private outageStartedAt: number | null = null;
  // When MAX began refusing the resume for a reason not about the session (see isSessionRejection).
  private refusedSince: number | null = null;
  private outageCause: string | null = null;
  private lastClientError: { at: number; message: string; fromMax?: boolean } | null = null;
  private usingSavedDeviceId = false;
  private outageDetail = '';

  constructor(private readonly deps: MaxSessionDeps) {}

  get state(): MaxSessionState {
    return this.state_;
  }

  /** The phone of the session an accepted LOGIN runs on ('' before the first LOGIN of this process, after a wipe, after /kill). */
  get activePhone(): string {
    return this.session && this.lastLoginAt != null ? this.session.phone : '';
  }

  get lastKnownPhone(): string {
    return this.lastKnownPhone_;
  }

  /** Epoch ms the panel pause ends at (Number.POSITIVE_INFINITY = until resumed); null when not paused. */
  get pausedUntil(): number | null {
    return this.pausedUntil_;
  }

  /** «📊 Статус»: connected = LOGIN accepted while a session exists (a socket whose LOGIN keeps failing must not read «🟢 подключён»), INIT OK without one. */
  status(): { connected: boolean; lastLoginAt: number | null; downSince: number | null } {
    return { connected: this.state_ === 'loggedIn' || this.state_ === 'ready', lastLoginAt: this.lastLoginAt, downSince: this.outageStartedAt };
  }

  /** Wires the client's events and opens the first socket; `session` is what the store loaded (null on a fresh install). */
  start(session: MaxSession | null): void {
    this.session = session;
    if (session) this.lastKnownPhone_ = session.phone;
    // The device MAX registered at login, not a new random one per restart (each showed up as one
    // more device in MAX's «Устройства»). Dropped again if MAX rejects a resume under it.
    if (session?.deviceId && this.deps.client.useDeviceId) {
      this.deps.client.useDeviceId(session.deviceId);
      // useDeviceId falls back to a random id for a malformed one — then there is nothing saved in use.
      this.usingSavedDeviceId = this.deps.client.deviceId === session.deviceId;
    }
    this.deps.client.on('ready', () => this.onReady());
    this.deps.client.on('disconnected', () => this.onDisconnected());
    // The client says why a socket died just before 'disconnected' (a missed PING, a reset…).
    this.deps.client.on('error', (err: unknown) => {
      const fromMax = isMaxServerError(err, OPCODES.INIT);
      this.lastClientError = { at: Date.now(), message: err instanceof Error ? err.message : String(err), fromMax };
      // MAX refused the very connection (INIT) under the saved device id: the client reconnects by
      // itself and would present that id forever — the next INIT goes out under a fresh one.
      if (fromMax) this.dropSavedDeviceId('connection refused');
    });
    this.connect();
  }

  // --- The one place the state moves ---------------------------------------------------------

  private setState(next: MaxSessionState): void {
    this.state_ = next;
    this.epoch += 1;
    // Only resumeRetry waits on the resume timer; only paused on the pause timer.
    if (next !== 'resumeRetry') this.resumeTimer = clearTimer(this.resumeTimer);
    if (next !== 'paused') {
      this.pauseTimer = clearTimer(this.pauseTimer);
      this.pausedUntil_ = null;
    }
    // Closed on purpose: no reconnect is coming, so «пытаюсь переподключиться» would be false —
    // and the auth chain died with the socket. Likewise on a new socket.
    if (next === 'paused' || next === 'stopped') {
      this.downTimer = clearTimer(this.downTimer);
      this.longDownTimer = clearTimer(this.longDownTimer);
      this.outageStartedAt = null; // on purpose — no outage to report
    }
    if (next === 'paused' || next === 'stopped' || next === 'connecting') this.authChainStartedAt = null;
  }

  /** Tears down whatever socket there is (ending a pause) and starts a fresh INIT; 'ready' follows. */
  private connect(): void {
    this.setState('connecting');
    this.deps.client.connect();
  }

  // --- Client events ---------------------------------------------------------------------------

  private onReady(): void {
    // A socket closed on purpose has no 'ready' (disconnect() drops the listeners) — and two 'ready'
    // events racing on one socket must not double-LOGIN.
    if (this.state_ === 'paused' || this.state_ === 'stopped' || this.state_ === 'resuming') return;
    if (this.session) {
      void this.loginWithSession(this.session);
      return;
    }
    this.setState('ready');
    this.noteUp();
  }

  private onDisconnected(): void {
    if (this.state_ === 'paused' || this.state_ === 'stopped') return;
    // The client reconnects on its own and 'ready' retries the LOGIN; a pending resume retry would only cut that short.
    this.setState('connecting');
    this.armDownNotice();
  }

  private async loginWithSession(session: MaxSession): Promise<void> {
    this.setState('resuming');
    const epoch = this.epoch;
    let login: { sessionToken: string; payload: unknown };
    try {
      login = await this.deps.client.login(session.sessionToken);
    } catch (err) {
      if (epoch === this.epoch) await this.onResumeFailed(err);
      return;
    }
    if (epoch !== this.epoch) return;
    // MAX rotates the session token on LOGIN and eventually invalidates the previous one, so a
    // resumed login persists the new token too — or every reconnect presents the ORIGINAL one
    // until MAX rejects it.
    // The device id it went through under: after a fallback to a fresh one, keeping the old id made
    // every restart present a device MAX had refused — a rejected LOGIN and one more device each time.
    const refreshed: MaxSession = { ...session, sessionToken: login.sessionToken, deviceId: this.deps.client.deviceId, savedAt: new Date().toISOString() };
    this.session = refreshed;
    this.lastKnownPhone_ = session.phone;
    this.noteLoginSucceeded();
    await this.saveSession(refreshed);
    logger.info(`Resumed session for ${maskPhone(session.phone)} (token ${login.sessionToken === session.sessionToken ? 'unchanged' : 'rotated'})`);
    if (this.sessionLostReported) {
      this.sessionLostReported = false;
      reportBridgeError('max-session-ok', '✅ MAX-авторизация восстановлена.');
    }
    try {
      await this.deps.onLogin(login.payload);
    } catch (err) {
      logger.error('Post-login refresh after a resumed session failed:', err);
    }
  }

  /** Back to a fresh random device id if the saved one is in use; false when it was not. */
  private dropSavedDeviceId(why: string): boolean {
    if (!this.usingSavedDeviceId) return false;
    this.usingSavedDeviceId = false;
    this.deps.client.useDeviceId?.();
    logger.warn(`MAX refused under the saved device id (${why}) — retrying under a new one`);
    return true;
  }

  /** The resume LOGIN threw while still current — see MAX_RESUME_REJECTIONS for which failures count. */
  private async onResumeFailed(err: unknown): Promise<void> {
    const msg = err instanceof Error ? err.message : String(err);
    // Whatever MAX answered under the saved device id — a rejection, or a refusal worded in a way
    // isSessionRejection does not know — one retry goes out under a fresh id first, as before #22,
    // instead of six hours on the saved one (or a wiped session) for a device MAX no longer takes.
    if (isMaxServerError(err) && this.dropSavedDeviceId(msg)) {
      this.armResumeRetry(RESUME_RETRY_DELAY_MS);
      return;
    }
    // MAX answered, but not «the session is no good»: MAX is having trouble — the session stays.
    const refused = isMaxServerError(err) && !isSessionRejection(err);
    if (refused && this.refusedSince == null) {
      this.refusedSince = Date.now();
      void this.deps.reportError?.({ kind: 'internal', step: 'max-refused-resume', error: msg });
    }
    const givingUp = refused && this.refusedSince != null && Date.now() - this.refusedSince >= REFUSAL_GIVE_UP_MS;
    if (!isMaxServerError(err) || (refused && !givingUp)) {
      // Timeout (an undecodable answer too), or a refusal not about the token: nothing is known
      // against the session, it stays. This loop (reconnect, INIT OK, LOGIN fails) never emits
      // 'disconnected', so the outage notice is armed here.
      const delay = this.resumeBackoff.next();
      logger.warn(`Resume login did not complete (${refused ? 'MAX refused, not about the session — kept' : 'not a rejection'}), reconnecting in ${Math.round(delay / 1000)}s: ${msg}`);
      this.armResumeRetry(delay);
      this.armDownNotice();
      return;
    }
    if (givingUp) logger.warn(`MAX has refused the resume for ${Math.round(REFUSAL_GIVE_UP_MS / 3600_000)} h — giving the session up`);
    else this.resumeRejections += 1;
    if (!givingUp && this.resumeRejections < MAX_RESUME_REJECTIONS) {
      // The socket stays up after a rejected LOGIN (no 'disconnected'): reconnect a fresh one and let 'ready' retry.
      logger.warn(`Resume login rejected (attempt ${this.resumeRejections}/${MAX_RESUME_REJECTIONS}), reconnecting to retry: ${msg}`);
      this.armResumeRetry(RESUME_RETRY_DELAY_MS);
      return;
    }
    this.resumeRejections = 0;
    this.refusedSince = null;
    logger.warn('Saved session was rejected after retries, clearing it:', msg);
    // lastKnownPhone deliberately kept — see its declaration.
    this.session = null;
    // The connection itself is up (the server answered) — the re-auth notice replaces an outage notice.
    this.setState('ready');
    this.noteUp();
    this.notifyReauthNeeded();
    void this.deps.reportError?.({ kind: 'session-rejected', error: msg });
    await this.deps.store.clear().catch((clearErr) => logger.error('Failed to delete the rejected session file', clearErr));
  }

  /**
   * Reconnects a fresh socket after `delayMs` so 'ready' retries the resume LOGIN. Stands down with
   * the state: a LOGIN going through, a pause, /kill or a dropped socket (the client is then already
   * reconnecting) all leave resumeRetry, and setState ends the timer with it.
   */
  private armResumeRetry(delayMs: number): void {
    this.setState('resumeRetry');
    this.resumeTimer = setTimeout(() => {
      this.resumeTimer = null;
      // A /login auth chain runs on this socket: look again later instead of tearing it down under
      // the user typing the SMS code — kept pending, for at most the chain's TTL.
      if (this.authChainStartedAt != null && Date.now() - this.authChainStartedAt < AUTH_CHAIN_TTL_MS) {
        this.armResumeRetry(delayMs);
        return;
      }
      this.connect();
    }, delayMs);
  }

  /** Bookkeeping shared by both accepted LOGIN paths (fresh auth and a resumed session). */
  private noteLoginSucceeded(): void {
    this.setState('loggedIn'); // a pending resume retry must not reconnect over this socket
    this.authChainStartedAt = null;
    this.resumeRejections = 0;
    this.refusedSince = null;
    this.resumeBackoff.reset();
    this.lastLoginAt = Date.now();
    this.noteUp(); // with a session, "MAX is up" means a LOGIN went through, not just INIT
  }

  /** A failed write (disk full, EACCES) is not a session failure: LOGIN succeeded and the token in memory is valid, so the bridge runs on it (counting it as a resume rejection deleted a valid session). */
  private async saveSession(session: MaxSession): Promise<void> {
    try {
      await this.deps.store.save(session);
    } catch (err) {
      logger.error('MAX login succeeded but the session could not be saved to disk — running on the in-memory copy:', err);
      reportBridgeError('session-save-failed', SESSION_SAVE_FAILED_TEXT);
    }
  }

  // --- /login: the Telegram flow (maxAuthFlow.ts) drives these three — the only way to log in ---

  async requestSms(rawPhone: string): Promise<void> {
    const phone = rawPhone.replace(/[^\d+]/g, '');
    if (!phone) throw new Error('Пустой номер телефона');
    if (!this.session) {
      // A FRESH socket first: one left over from a rejected session refuses START_AUTH with
      // «Недопустимое состояние сессии» (hit live 2026-08-18). A pause ends here, timer included,
      // so the pause timer can't later tear down the socket the auth chain runs on.
      await this.freshConnectForAuth();
    } else if (this.state_ === 'paused') {
      // Typed: the /login flow shows these alone and ends, no «Проверьте номер…».
      throw new MaxAuthUnavailableError('MAX на паузе — снимите паузу в /panel (▶️ Возобновить MAX) и повторите /login.');
    } else if (this.state_ === 'connecting' || this.state_ === 'stopped') {
      throw new MaxAuthUnavailableError(this.unreachableText('Нет связи с MAX — подождите минуту и повторите /login.'));
    }
    // An auth chain now runs on this socket: a pending resume retry defers itself (armResumeRetry)
    // but is NOT ended — it is the only thing that reconnects after a failed resume LOGIN, and
    // ending it left the bridge on that dead socket when the user abandoned the flow.
    this.authChainStartedAt = Date.now();
    try {
      this.pendingAuthToken = await this.deps.client.requestSms(phone);
    } catch (err) {
      this.authChainStartedAt = null;
      throw err;
    }
    this.pendingPhone = phone;
  }

  async verifyCode(code: string): Promise<{ ok: true } | { passwordRequired: true; hint: string | null }> {
    if (!this.pendingAuthToken) throw new MaxAuthUnavailableError('Код уже использован или устарел — начните заново: /login');
    const verified = await this.deps.client.verifyCode(this.pendingAuthToken, code);
    if (verified.status === 'password_required') {
      this.pendingPasswordTrackId = verified.challenge.trackId;
      return { passwordRequired: true, hint: verified.challenge.hint ?? null };
    }
    this.pendingAuthToken = null;
    await this.completeLogin(verified.loginToken);
    return { ok: true };
  }

  async checkPassword(password: string): Promise<void> {
    if (!this.pendingPasswordTrackId) throw new MaxAuthUnavailableError('Проверка пароля уже завершена или устарела — начните заново: /login');
    // NOT cleared on a throw — see pendingPasswordTrackId.
    const loginToken = await this.deps.client.checkPassword(this.pendingPasswordTrackId, password);
    this.pendingPasswordTrackId = null;
    await this.completeLogin(loginToken);
  }

  /** `text`, or — when MAX's certificate was just refused — the real reason: waiting a minute would not help. */
  private unreachableText(text: string): string {
    const recent = this.lastClientError && Date.now() - this.lastClientError.at < 2 * 60_000 ? this.lastClientError.message : '';
    if (recent.startsWith('MAX proxy ')) return `${MAX_PROXY_PROBLEM_TEXT} Затем повторите /login.`;
    return isCertificateErrorMessage(recent) ? `${MAX_CERT_PROBLEM_TEXT} Когда это исправлено — повторите /login.` : text;
  }

  /** Forces a clean socket and resolves once it has finished INIT ('ready'). */
  private freshConnectForAuth(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const { client } = this.deps;
      const onReady = (): void => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        client.off('ready', onReady);
        reject(new MaxAuthUnavailableError(this.unreachableText('MAX не ответил при переподключении для авторизации — подождите минуту и повторите /login.')));
      }, FRESH_CONNECT_TIMEOUT_MS);
      client.once('ready', onReady);
      this.connect();
    });
  }

  /** Shared tail end of both auth paths (plain SMS, and SMS + password) — exchanges a login token for a session and persists it. */
  private async completeLogin(loginToken: string): Promise<void> {
    let login: { sessionToken: string; payload: unknown };
    try {
      login = await this.deps.client.login(loginToken);
    } catch (err) {
      // The SMS code (or password) is spent by now, so the chain is over and a pending resume retry
      // no longer defers to it. The raw client error is English / log-only diagnostics — logged, not shown.
      this.authChainStartedAt = null;
      logger.error('LOGIN after a successful auth chain failed', err);
      throw new MaxAuthUnavailableError(`Не удалось завершить вход в MAX: ${isMaxServerError(err) ? 'MAX отклонил вход' : 'MAX не ответил'}. Начните заново: /login`);
    }
    const session: MaxSession = {
      sessionToken: login.sessionToken,
      phone: this.pendingPhone,
      deviceId: this.deps.client.deviceId,
      savedAt: new Date().toISOString(),
    };
    // In memory at once, before the save and the refresh: a failed write or a reconnect meanwhile
    // must not leave a relaying bridge that never logs in again.
    this.session = session;
    this.lastKnownPhone_ = session.phone;
    // No group notice from here: the /login flow (maxAuthFlow.announceAuthed) posts «восстановлена» itself.
    this.sessionLostReported = false;
    this.noteLoginSucceeded();
    await this.saveSession(session);
    await this.deps.onLogin(login.payload);
  }

  // --- Panel pause, /kill, shutdown ------------------------------------------------------------

  /** A fresh connection now (the MAX proxy changed): the session resumes on it. Nothing while paused or stopped. */
  reconnect(): void {
    if (this.state_ === 'paused' || this.state_ === 'stopped') return;
    this.connect();
  }

  /** Closes the socket until unpause() or, with `seconds` > 0, until the timer resumes it. disconnect() removes the socket listeners, so no «connection lost» alarm goes out for a deliberate pause. */
  pause(seconds: number): void {
    this.pauseTimer = clearTimer(this.pauseTimer); // a pause over a pause: the new duration counts
    this.setState('paused');
    this.deps.client.disconnect();
    if (seconds <= 0) {
      this.pausedUntil_ = Number.POSITIVE_INFINITY;
      return;
    }
    this.pausedUntil_ = Date.now() + seconds * 1000;
    this.pauseTimer = setTimeout(() => this.unpause(), seconds * 1000);
    this.pauseTimer.unref?.();
  }

  /** Reconnects after a pause; false when not paused — a stale button must not tear down the live socket an auth chain may be running on. */
  unpause(): boolean {
    if (this.state_ !== 'paused') return false;
    this.connect();
    return true;
  }

  /**
   * /kill: closes the connection for good and deletes the encrypted session, so only a fresh
   * /login brings the bridge back. The in-memory copy goes only once the file is gone: a failed
   * delete leaves the bridge stopped with the session it would load again after a restart.
   */
  async kill(): Promise<void> {
    this.setState('stopped');
    this.deps.client.disconnect();
    await this.deps.store.clear();
    this.session = null;
    this.lastKnownPhone_ = '';
    this.pendingPhone = '';
    this.pendingAuthToken = null;
    this.pendingPasswordTrackId = null;
  }

  /**
   * «🚪 Выйти из MAX» (and /kill before its wipe): ends the session on MAX's side too — LOGOUT, so
   * it leaves «Устройства» (before 1.3.7 the user had to close it in the MAX app) — then forgets it
   * here like kill(). The phone stays known, so /login offers it again. `endedOnMax` false = MAX
   * could not be asked (not logged in right now, no socket, an error): only the local copy is gone.
   */
  async logout(): Promise<{ endedOnMax: boolean }> {
    let endedOnMax = false;
    if (this.state_ === 'loggedIn') {
      try {
        await this.deps.client.logout();
        endedOnMax = true;
      } catch (err) {
        logger.error('MAX LOGOUT failed — the session is forgotten here only', err);
      }
    }
    const phone = this.lastKnownPhone_;
    await this.kill();
    this.lastKnownPhone_ = phone;
    logger.info(`Logged out of MAX${endedOnMax ? ' (session ended on MAX too)' : ' (here only)'}`);
    return { endedOnMax };
  }

  /** SIGTERM / a fatal startup error: closes the socket and stops every reconnect. */
  shutdown(): void {
    this.setState('stopped');
    this.deps.client.disconnect();
  }

  // --- Group notices ---------------------------------------------------------------------------

  /** Tells the group the session was rejected (or unreadable) and offers the in-bot re-auth flow. Once per loss; a later accepted LOGIN posts «восстановлена». */
  notifyReauthNeeded(): void {
    if (this.sessionLostReported || this.session) return;
    this.sessionLostReported = true;
    this.deps
      .postReauthNotice(
        '❌ MAX-сессия отклонена или её нет — нужна повторная авторизация (номер + код из SMS). ' +
          'Нажмите «🔐 Войти в MAX» и авторизуйтесь в личке бота (или напишите боту в личку /login). Пока переписка не пересылается.',
      )
      .catch((err) => {
        // Not marked as told: Telegram may be the thing that is down right now. Try again in a minute
        // — unless a login has happened by then (the guard above).
        logger.error('Failed to send re-auth notice — retrying in 60 s', err);
        this.sessionLostReported = false;
        setTimeout(() => this.notifyReauthNeeded(), REAUTH_NOTICE_RETRY_MS).unref();
      });
  }

  /** Starts the outage window unless one runs or an outage is already reported. */
  private armDownNotice(): void {
    if (this.outageStartedAt == null) {
      this.outageStartedAt = Date.now();
      const recent = this.lastClientError && Date.now() - this.lastClientError.at < 10_000 ? this.lastClientError.message : '';
      this.outageCause = outageCause(recent);
      if (this.outageCause === 'certificate') logger.warn(MAX_CERT_PROBLEM_TEXT);
      // MAX's own refusal only — a local network error («read ECONNABORTED», an address) is not «MAX ответил».
      const fromMax = this.lastClientError?.fromMax === true && Date.now() - this.lastClientError.at < 10_000;
      this.outageDetail = fromMax ? outageDetailText(recent) : '';
    }
    if (this.downTimer != null || this.downReported) return;
    this.downTimer = setTimeout(() => {
      this.downTimer = null;
      this.downReported = true;
      // Every reported loss gets its «✅»: 'max-up' has its own cooldown, which would swallow a second recovery within 10 minutes.
      resetErrorKey('max-up');
      const certificate = this.outageCause === 'certificate' || isCertificateErrorMessage(this.lastClientError?.message ?? '');
      // MAX's own words when it refused (e.g. «Приложение устарело» on a refused INIT) — without them
      // the notice read like a network blip and the fix (MAX_APP_VERSION) was a guess.
      const why = this.outageDetail ? `\nMAX ответил: «${this.outageDetail}»${/устарел|обнов|outdated|version/i.test(this.outageDetail) ? '\nВероятно, MAX требует более новую версию приложения — см. README, «Если что-то не работает» (MAX_APP_VERSION).' : ''}` : '';
      const proxy = this.outageCause === 'proxy' || (this.lastClientError?.message ?? '').startsWith('MAX proxy ');
      reportBridgeError('max-down', `❌ Потеряна связь с MAX. Пытаюсь переподключиться…${proxy ? `\n${MAX_PROXY_PROBLEM_TEXT}` : certificate ? `\n${MAX_CERT_PROBLEM_TEXT}` : why}`);
    }, MAX_DOWN_NOTICE_MS);
    // A whole hour without MAX and no proxy: a server abroad MAX does not let in looks exactly like
    // this (GitHub #23) — say once where the fix is. Not for a refused certificate or a failing proxy:
    // those have their own words already.
    this.longDownTimer = clearTimer(this.longDownTimer);
    this.longDownTimer = setTimeout(() => {
      this.longDownTimer = null;
      if (this.outageStartedAt == null || getMaxProxy() || this.outageCause === 'certificate' || this.outageCause === 'proxy') return;
      reportBridgeError('max-down-long', MAX_LONG_DOWN_TEXT);
    }, MAX_LONG_DOWN_HINT_MS);
  }

  private longDownTimer: Timer | null = null;

  /** MAX is up again: cancels a running outage window, and reports the recovery of a reported outage. */
  private noteUp(): void {
    this.downTimer = clearTimer(this.downTimer);
    this.longDownTimer = clearTimer(this.longDownTimer);
    const startedAt = this.outageStartedAt;
    const cause = this.outageCause;
    this.outageStartedAt = null;
    this.outageCause = null;
    if (!this.downReported) return;
    this.downReported = false;
    resetErrorKey('max-down');
    reportBridgeError('max-up', '✅ Связь с MAX восстановлена.');
    // Counted on the telemetry server (not announced): one install's flaky line vs. MAX down for
    // everyone at once shows in how many installs report the same hour (asked for 2026-10-14).
    // Not when the computer slept through it (a laptop with the Windows build): that is no outage of MAX.
    if (startedAt == null) return;
    if (sleptDuring(startedAt)) {
      logger.info('MAX outage overlapped a sleep of the computer — not reported');
      return;
    }
    void this.deps.reportError?.({ kind: 'internal', step: 'max-down', error: outageReportText(Date.now() - startedAt, cause) });
  }
}

/** What ended a MAX socket, as a short code for grouping outage reports (the client's error message in, '' when it gave none). Pure + exported for unit testing. */
export function outageCause(message: string): string {
  const m = message.toLowerCase();
  if (!m) return 'socket-closed';
  // The MAX proxy did not let us through (proxy.ts MaxProxyError) — the proxy is what to fix.
  if (m.startsWith('max proxy ')) return 'proxy';
  if (m.includes('ping')) return 'ping-timeout';
  if (/enotfound|eai_again|getaddrinfo/.test(m)) return 'dns';
  if (/econnrefused|ehostunreach|enetunreach|enetdown/.test(m)) return 'unreachable';
  // Before 'tls': a refused certificate is not a blocked handshake — the fix differs (see MAX_CERT_PROBLEM_TEXT).
  if (isCertificateErrorMessage(m)) return 'certificate';
  if (/handshake|tls|ssl/.test(m)) return 'tls';
  if (/etimedout|timed out|timeout/.test(m)) return 'connect-timeout';
  if (/econnreset|epipe|socket hang up|reset/.test(m)) return 'connection-reset';
  return 'other';
}

/** A server's refusal text as shown in the group: one line, no long tokens or digit runs, at most 160 chars. Exported for tests. */
export function outageDetailText(message: string): string {
  return message
    .split('\n')[0]!
    .replace(/[A-Za-z0-9_-]{24,}/g, '…')
    // Addresses and phone numbers do not belong in a group notice, whatever the server put in its text.
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, '…')
    .replace(/\+?\d[\d\s()-]{8,}\d/g, '#')
    .replace(/\d{7,}/g, '#')
    .trim()
    .slice(0, 160);
}

/** The anonymous outage report: how long MAX was out of reach and how it started — no addresses, no ids. */
export function outageReportText(durationMs: number, cause: string | null): string {
  return `MAX unreachable ~${Math.max(1, Math.round(durationMs / 60_000))} min: ${cause ?? 'socket-closed'}`;
}

function clearTimer(timer: Timer | null): null {
  if (timer) clearTimeout(timer);
  return null;
}
