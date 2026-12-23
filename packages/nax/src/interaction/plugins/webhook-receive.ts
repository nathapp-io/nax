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

  constructor(private readonly state: WebhookReceiveState) {}

  async receive(requestId: string, timeout: number): Promise<InteractionResponse> {
    const releaseSetup = await this.acquireSetup(requestId);
    let response: Promise<InteractionResponse>;
    try {
      ({ response } = await this.setupReceive(requestId, timeout));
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
      if (this.setupTails.get(requestId) === tail) this.setupTails.delete(requestId);
    };
  }

  private async setupReceive(requestId: string, timeout: number): Promise<ReceiveSetup> {
    const destroyed = this.destroyedResponse(requestId);
    if (this.state.isDestroyed()) return { response: Promise.resolve(destroyed) };
    await this.state.startServer();
    if (this.state.isDestroyed()) return { response: Promise.resolve(destroyed) };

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

  private destroyedResponse(requestId: string): InteractionResponse {
    return { requestId, action: "skip", respondedBy: "destroyed", respondedAt: Date.now() };
  }
}
