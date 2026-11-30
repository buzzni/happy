import { randomBytes } from 'node:crypto';
import { WebSocket } from 'ws';
import type { Socket } from 'node:net';
import { SessionDrain, type DrainReceipt, type DrainProvider } from './sessionDrain';
import type { RuntimeProducerGate } from './runtimeProducerGate';
import { launchAuthProof, launchPiiOneShotProof, launchPiiProof, equalLaunchProof, launchAuthenticationSchema, launchBootstrapSchema, launchCommandSchema,
  piiOneShotRequestSchema, piiOneShotResultSchema, type PiiOneShotRequest, type StandaloneLaunchBootstrap } from '../daemon/standaloneLaunchProtocol';
import type { z } from 'zod';
import { parsePiiChildLaunch, type PiiChildLaunch } from '../daemon/piiChildBootstrap';

/** One child dials its reserving daemon. This channel never supplies OS/Job evidence. */
export class SessionLaunchControl {
  private piiLaunch?: PiiChildLaunch;
  private piiOneShot?: PiiOneShotRequest;
  private oneShotCheck: { nonce: string; resolve(ok: boolean): void } | null = null;
  private oneShotReceived: (() => void) | null = null;
  private readonly socket: WebSocket;
  private drain: SessionDrain | undefined;
  private runtime: RuntimeProducerGate | undefined;
  private readonly launchId: string;
  private readonly connected: Promise<void>;
  private current: { nonce: string; receipt?: DrainReceipt; controller: AbortController; intent: boolean } | null = null;
    private closed = false;
    private transport: Socket | undefined;
  static async connect(bootstrap: StandaloneLaunchBootstrap, options: { oneShot?: boolean } = {}): Promise<SessionLaunchControl> {
    const control = new SessionLaunchControl(bootstrap, undefined, undefined, undefined, options);
    try { await control.ready(); return control; }
    catch (error) { control.close(); throw error; }
  }
  constructor(bootstrap: StandaloneLaunchBootstrap, provider?: DrainProvider,
    storage?: ConstructorParameters<typeof SessionDrain>[2], runtime?: RuntimeProducerGate, options: { oneShot?: boolean } = {}) {
    const config = launchBootstrapSchema.parse(bootstrap);
    this.launchId = config.launchId;
    if (provider || storage || runtime) {
      if (!provider || !storage || !runtime) throw new Error('Incomplete standalone launch binding');
      this.runtime = runtime;
      this.drain = new SessionDrain(config.launchId, provider, storage, async () => {}, runtime);
    }
    const clientNonce = randomBytes(32).toString('hex');
    let authenticated = false;
    let readyResolve!: () => void;
    let readyReject!: (error: Error) => void;
    // A one-shot child receives its prompt here (512 KiB, JSON-escaped); a session child never does.
    this.socket = new WebSocket(`ws://127.0.0.1:${config.port}/launch-control/v1`, { maxPayload: options.oneShot ? 4 * 1024 * 1024 : 20 * 1024,
      handshakeTimeout: 5000, followRedirects: false, headers: { 'x-launch-proof': launchAuthProof(config, 'client', clientNonce), 'x-launch-nonce': clientNonce,
        'x-launch-id': config.launchId, 'x-instance-id': config.instanceId } });
    // Keep authentication/binding alive; otherwise a new parent can exit before readiness.
    // Once bound, the provider/runtime owns liveness. Failed startup closes this channel.
    this.socket.once('upgrade', response => { this.transport = response.socket; });
    this.connected = new Promise((resolve, reject) => {
      readyResolve = resolve; readyReject = reject;
      this.socket.once('error', () => reject(new Error('Standalone launch control unavailable')));
      this.socket.once('close', () => reject(new Error('Standalone launch control closed')));
    });
    void this.connected.catch(() => {});
    const authenticationTimer = setTimeout(() => {
      readyReject(new Error('Standalone launch control authentication timed out'));
      this.lost(); this.socket.terminate();
    }, 5000);
    authenticationTimer.unref?.();
    this.socket.once('close', () => clearTimeout(authenticationTimer));
    this.socket.on('error', () => this.lost());
    this.socket.on('close', () => this.lost());
    this.socket.on('message', (raw, binary) => {
      try {
        if (binary) throw new Error();
        if (!authenticated) {
          const answer = launchAuthenticationSchema.parse(JSON.parse(raw.toString()));
          if (answer.nonce !== clientNonce || !equalLaunchProof(answer.proof, launchAuthProof(config, 'server', clientNonce))) throw new Error();
          if (answer.piiLaunch !== undefined) {
            const payload = parsePiiChildLaunch(answer.piiLaunch);
            if (!equalLaunchProof(answer.piiProof, launchPiiProof(config, clientNonce, payload))) throw new Error();
            this.piiLaunch = payload;
          }
          if ((answer.piiOneShot !== undefined) !== (options.oneShot === true)) throw new Error();
          if (answer.piiOneShot !== undefined) {
            const payload = piiOneShotRequestSchema.parse(answer.piiOneShot);
            if (!equalLaunchProof(answer.piiOneShotProof, launchPiiOneShotProof(config, clientNonce, payload))) throw new Error();
            this.piiOneShot = payload;
          }
          authenticated = true; clearTimeout(authenticationTimer);
          this.socket.send(JSON.stringify({ type: 'ready', instanceId: config.instanceId, launchId: config.launchId }), error => {
            if (error) readyReject(new Error('Standalone launch control unavailable')); else readyResolve();
          });
          return;
        }
        const command = launchCommandSchema.parse(JSON.parse(raw.toString()));
        if (command.type === 'pii-one-shot-received') {
          const received = this.oneShotReceived;
          if (!received) throw new Error();
          this.oneShotReceived = null; received();
          return;
        }
        if (command.type === 'pii-one-shot-verified') {
          const check = this.oneShotCheck;
          if (!check || check.nonce !== command.nonce) throw new Error();
          this.oneShotCheck = null; check.resolve(command.ok);
          return;
        }
        if (command.type === 'drain') {
          if (!this.drain) {
            this.send({ type: 'receipt', nonce: command.nonce, launchId: config.launchId,
              stored: false, ownership: 'none', reason: 'launch-not-bound' });
            return;
          }
          if (this.current) {
            if (this.current.nonce !== command.nonce) throw new Error();
            return;
          }
          const current = { nonce: command.nonce, controller: new AbortController(), intent: false };
          this.current = current;
          void this.begin(current, command.sessionBudgetMs, command.releaseBudgetMs);
          return;
        }
        const current = this.current;
        if (command.type === 'abandon') {
          if (current?.nonce === command.nonce) this.lost();
          return;
        }
        if (!current || current.nonce !== command.nonce || !current.receipt) throw new Error();
        if (command.type === 'release') {
          if (!this.drain!.isCurrent(current.receipt)) { this.lost(); return; }
          current.intent = true;
          this.send({ type: 'intent', nonce: current.nonce, launchId: config.launchId });
        } else {
          if (!current.intent) throw new Error();
          // The daemon received the intent. Revalidate after that ACK before
          // releasing the sole runtime decision; a lost ACK remains blocked.
          this.drain!.releaseRuntime(current.receipt);
        }
      } catch { readyReject(new Error('Standalone launch control invalid')); this.lost(); this.socket.close(1008, 'Invalid launch control'); }
    });
  }
  bind(provider: DrainProvider, storage: ConstructorParameters<typeof SessionDrain>[2], runtime: RuntimeProducerGate): void {
    if (this.drain || this.closed || this.socket.readyState !== WebSocket.OPEN) throw new Error('Standalone launch binding unavailable');
    this.runtime = runtime;
        this.drain = new SessionDrain(this.launchId, provider, storage, async () => {}, runtime);
        this.transport?.unref();
  }
  ready(): Promise<void> { return this.connected; }
  /** Runner consumes once, before any provider startup. Never expose through RPC. */
  takePiiLaunch(): PiiChildLaunch | undefined {
    const payload = this.piiLaunch; this.piiLaunch = undefined; return payload;
  }
  /** One-shot child only: consumed once before the provider starts. */
  takePiiOneShot(): PiiOneShotRequest | undefined {
    const payload = this.piiOneShot; this.piiOneShot = undefined; return payload;
  }
  /** Asks the daemon, which alone holds the signed authority, for a fresh check. Loss or refusal is a refusal. */
  verifyPiiOneShot(): Promise<void> {
    if (this.closed || this.oneShotCheck || this.socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('pii-one-shot-authority'));
    const nonce = randomBytes(32).toString('hex');
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => finish(false), 30_000); timer.unref?.();
      const closed = () => finish(false);
      const finish = (ok: boolean) => {
        clearTimeout(timer); this.socket.removeListener('close', closed);
        if (this.oneShotCheck?.nonce === nonce) this.oneShotCheck = null;
        if (ok) resolve(); else reject(new Error('pii-one-shot-authority'));
      };
      this.oneShotCheck = { nonce, resolve: finish };
      this.socket.once('close', closed);
      this.socket.send(JSON.stringify({ type: 'pii-one-shot-verify', nonce, launchId: this.launchId }), error => { if (error) finish(false); });
    });
  }
  /** Resolves only when the daemon acknowledged the result, so exiting afterwards cannot outrun it. */
  sendPiiOneShotResult(result: z.infer<typeof piiOneShotResultSchema>): Promise<void> {
    const frame = JSON.stringify({ type: 'pii-one-shot-result', launchId: this.launchId, result: piiOneShotResultSchema.parse(result) });
    return new Promise((resolve, reject) => {
      if (this.oneShotReceived || this.socket.readyState !== WebSocket.OPEN) { reject(new Error('Standalone launch control unavailable')); return; }
      const finish = (error?: Error) => {
        clearTimeout(timer); this.socket.removeListener('close', closed); this.oneShotReceived = null;
        if (error) reject(error); else resolve();
      };
      const closed = () => finish(new Error('Standalone launch control closed'));
      const timer = setTimeout(() => finish(new Error('Standalone launch control timed out')), 10_000); timer.unref?.();
      this.oneShotReceived = () => finish();
      this.socket.once('close', closed);
      this.socket.send(frame, error => { if (error) finish(error); });
    });
  }
  private async begin(current: NonNullable<SessionLaunchControl['current']>, budgetMs: number, releaseBudgetMs: number) {
    const drain = this.drain!;
    try {
      const receipt = await drain.drain(budgetMs, current.controller.signal, releaseBudgetMs);
      current.receipt = receipt;
      this.send({ type: 'receipt', nonce: current.nonce, launchId: receipt.launchId,
        stored: receipt.stored, ownership: receipt.ownership, reason: receipt.reason });
      const decision = await drain.outcome(receipt);
      this.send({ type: 'outcome', nonce: current.nonce, launchId: receipt.launchId, decision });
      if (receipt.ownership === 'none') this.current = null;
    } catch {
      this.lost();
      this.send({ type: 'receipt', nonce: current.nonce, launchId: drain.launchId,
        stored: false, ownership: 'unknown', reason: 'drain-start-failed' });
      this.current = null;
    }
  }
  private send(message: object): void {
    if (this.socket.readyState !== WebSocket.OPEN) { this.lost(); return; }
    this.socket.send(JSON.stringify(message), error => { if (error) this.lost(); });
  }
  private lost(): void {
    this.current?.controller.abort();
    if (this.runtime?.isFrozen()) {
      try { this.runtime.blockShutdownStorage(); } catch { /* A received ACK may already have confirmed the decision. */ }
    }
  }
  close(): void {
    this.piiLaunch = undefined; this.piiOneShot = undefined;
    if (this.closed) return;
    this.closed = true;
    this.lost();
    this.socket.close();
    const timer = setTimeout(() => this.socket.terminate(), 1000); timer.unref?.();
    this.socket.once('close', () => clearTimeout(timer));
  }
}
