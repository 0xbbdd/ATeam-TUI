import {
  defaultPermissionResponse,
  resolvePermissionRequest,
  type AcpPermissionHandler
} from "./permission.js";

/**
 * Bridges downstream harness permission requests to one active upstream
 * client. ACP prompt turns are intentionally serialized by ATeamAcpAgent, so
 * a single active handler has unambiguous routing.
 */
export class AcpPermissionBroker {
  #active: AcpPermissionHandler | undefined;

  readonly handler: AcpPermissionHandler = async (request) => {
    if (!this.#active) {
      return defaultPermissionResponse(request);
    }
    return resolvePermissionRequest(request, this.#active);
  };

  activate(handler: AcpPermissionHandler): () => void {
    this.#active = handler;
    return () => {
      if (this.#active === handler) {
        this.#active = undefined;
      }
    };
  }

}
