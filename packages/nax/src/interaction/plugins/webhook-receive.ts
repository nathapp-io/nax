import type { InteractionResponse } from "../types";

type ReceiveCallback = (response: InteractionResponse) => void;

interface WebhookReceiveState {
  readonly isDestroyed: () => boolean;
  readonly startServer: () => Promise<void>;
  readonly registeredRequestIds: Set<string>;
  readonly pendingResponses: Map<string, InteractionResponse>;
  readonly receiveCallbacks: Map<string, ReceiveCallback>;
  readonly receiveTimers: Map<string, ReturnType<typeof setTimeout>>;
  readonly clearReceiveTimer: (requestId: string) => void;
}

interface ReceiveSetup {
  readonly response: Promise<InteractionResponse>;
}

/** Serialize setup per ID so concurrent calls supersede in invocation order. */
export class WebhookReceiveCoordinator {
  private readonly setupTails = new Map<string, Promise<void>>();
  /**
   * How many times `cancel` has run for an ID while a setup was pending. A receive takes the
   * count when it is called and compares it before it registers anything. The entry goes with
   * the ID's last pending setup: nobody is left to compare it.
   *
   * `cancel` clears the plugin's maps synchronously, but a setup that was still queued
   * behind another, or awaiting the server, would otherwise run on and register the id
   * again — and the abandoned question would accept an answer after the turn that asked it
   * had already ended.
   */
  private readonly cancellations = new Map<string, number>();

  constructor(private readonly state: WebhookReceiveState) {}

  /**
   * Invalidate every receive setup that is still queued or in flight for `requestId`. The
   * plugin's `cancel` calls this beside clearing the maps an already-registered receive
   * lives in.
   */
  cancel(requestId: string): void {
    if (!this.setupTails.has(requestId)) return;
    this.cancellations.set(requestId, (this.cancellations.get(requestId) ?? 0) + 1);
  }

  async receive(requestId: string, timeout: number): Promise<InteractionResponse> {
    const generation = this.cancellations.get(requestId) ?? 0;
    const releaseSetup = await this.acquireSetup(requestId);
    let response: Promise<InteractionResponse>;
    try {
      ({ response } = await this.setupReceive(requestId, timeout, generation));
    } finally {
      releaseSetup();
    }
    return response;
  }

  private async acquireSetup(requestId: string): Promise<() => void> {
    const previous = this.setupTails.get(requestId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.setupTails.set(requestId, tail);
    await previous;
    return () => {
      release();
      if (this.setupTails.get(requestId) !== tail) return;
      this.setupTails.delete(requestId);
      this.cancellations.delete(requestId);
    };
  }

  private async setupReceive(requestId: string, timeout: number, generation: number): Promise<ReceiveSetup> {
    const before = this.abandonedResponse(requestId, generation);
    if (before) return { response: Promise.resolve(before) };
    await this.state.startServer();
    const after = this.abandonedResponse(requestId, generation);
    if (after) return { response: Promise.resolve(after) };

    const early = this.state.pendingResponses.get(requestId);
    if (early) {
      this.state.pendingResponses.delete(requestId);
      this.state.registeredRequestIds.delete(requestId);
      return { response: Promise.resolve(early) };
    }

    const response = new Promise<InteractionResponse>((resolve) => {
      const existing = this.state.receiveCallbacks.get(requestId);
      if (existing) {
        this.state.clearReceiveTimer(requestId);
        existing({ requestId, action: "skip", respondedBy: "superseded", respondedAt: Date.now() });
      }
      this.state.registeredRequestIds.add(requestId);
      const timer = setTimeout(() => {
        this.state.clearReceiveTimer(requestId);
        this.state.receiveCallbacks.delete(requestId);
        this.state.registeredRequestIds.delete(requestId);
        resolve({ requestId, action: "skip", respondedBy: "timeout", respondedAt: Date.now() });
      }, timeout);
      this.state.receiveTimers.set(requestId, timer);
      this.state.receiveCallbacks.set(requestId, (received) => {
        this.state.clearReceiveTimer(requestId);
        this.state.receiveCallbacks.delete(requestId);
        this.state.registeredRequestIds.delete(requestId);
        resolve(received);
      });
    });
    return { response };
  }

  /**
   * The skip response this setup must answer with instead of registering the id, or
   * `undefined` when the question is still wanted: the plugin has been destroyed, or
   * `cancel` ran for the id after this setup began.
   */
  private abandonedResponse(requestId: string, generation: number): InteractionResponse | undefined {
    if (this.state.isDestroyed()) return this.skippedResponse(requestId, "destroyed");
    if ((this.cancellations.get(requestId) ?? 0) !== generation) {
      return this.skippedResponse(requestId, "cancelled");
    }
    return undefined;
  }

  private skippedResponse(requestId: string, respondedBy: string): InteractionResponse {
    return { requestId, action: "skip", respondedBy, respondedAt: Date.now() };
  }
}
