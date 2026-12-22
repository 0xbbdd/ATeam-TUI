import { AsyncLocalStorage } from "node:async_hooks";
import {
  defaultPermissionResponse,
  resolvePermissionRequest,
  type AcpPermissionHandler
} from "./permission.js";

/**
 * Bridges downstream harness permission requests to upstream clients.
 * Supports both legacy single-active routing (`activate`) for ACP v1 and
 * concurrent per-session routing (`activateForSession` + `runWithSession`)
 * for ACP v2 via AsyncLocalStorage context propagation.
 */
export class AcpPermissionBroker {
  #active: AcpPermissionHandler | undefined;
  readonly #sessionHandlers = new Map<string, AcpPermissionHandler>();
  readonly #sessionContext = new AsyncLocalStorage<string>();

  readonly handler: AcpPermissionHandler = async (request) => {
    const asyncSessionId = this.#sessionContext.getStore();
    const target =
      (asyncSessionId !== undefined
        ? this.#sessionHandlers.get(asyncSessionId)
        : undefined) ??
      this.#sessionHandlers.get(request.sessionId) ??
      this.#active;

    if (!target) {
      return defaultPermissionResponse(request);
    }
    return resolvePermissionRequest(request, target);
  };

  activate(handler: AcpPermissionHandler): () => void {
    this.#active = handler;
    return () => {
      if (this.#active === handler) {
        this.#active = undefined;
      }
    };
  }

  activateForSession(
    sessionId: string,
    handler: AcpPermissionHandler
  ): () => void {
    this.#sessionHandlers.set(sessionId, handler);
    return () => {
      if (this.#sessionHandlers.get(sessionId) === handler) {
        this.#sessionHandlers.delete(sessionId);
      }
    };
  }

  runWithSession<T>(sessionId: string, fn: () => T): T {
    return this.#sessionContext.run(sessionId, fn);
  }
}
