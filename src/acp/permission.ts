import type {
  PermissionOption,
  RequestPermissionResponse,
  ToolCallUpdate
} from "@agentclientprotocol/sdk";

export interface AcpPermissionRequest {
  sessionId: string;
  toolCall: ToolCallUpdate;
  options: PermissionOption[];
  signal?: AbortSignal;
}

export type PermissionDecision =
  | boolean
  | "allow"
  | "deny"
  | "cancelled"
  | "allow_once"
  | "allow_always"
  | "reject_once"
  | "reject_always"
  | string
  | RequestPermissionResponse;

export type AcpPermissionHandler = (
  request: AcpPermissionRequest
) => PermissionDecision | Promise<PermissionDecision>;

function selected(optionId: string): RequestPermissionResponse {
  return {
    outcome: {
      outcome: "selected",
      optionId
    }
  };
}

export function cancelledPermissionResponse(): RequestPermissionResponse {
  return {
    outcome: {
      outcome: "cancelled"
    }
  };
}

function findOption(
  options: PermissionOption[],
  kinds: PermissionOption["kind"][]
): PermissionOption | undefined {
  return options.find((option) => kinds.includes(option.kind));
}

/**
 * Conservative default: read-only discovery is allowed when the harness offers
 * an allow-once option. Edits, commands and every ambiguous tool kind are
 * rejected. Interactive callers should inject a richer policy through
 * AcpHarnessOptions.onPermission or HarnessPromptOptions.onPermission.
 */
export function defaultPermissionResponse(
  request: AcpPermissionRequest
): RequestPermissionResponse {
  const kind = request.toolCall.kind;
  const isReadOnly = kind === "read" || kind === "search";

  if (isReadOnly) {
    const allowOption = findOption(request.options, [
      "allow_once",
      "allow_always"
    ]);
    if (allowOption) {
      return selected(allowOption.optionId);
    }
  }

  const rejectOption = findOption(request.options, [
    "reject_once",
    "reject_always"
  ]);
  if (rejectOption) {
    return selected(rejectOption.optionId);
  }

  return cancelledPermissionResponse();
}

export function permissionDecisionToResponse(
  decision: PermissionDecision,
  options: PermissionOption[]
): RequestPermissionResponse {
  if (typeof decision === "object" && decision !== null) {
    return decision;
  }

  if (decision === "cancelled") {
    return cancelledPermissionResponse();
  }

  if (decision === true || decision === "allow") {
    const option = findOption(options, ["allow_once", "allow_always"]);
    return option ? selected(option.optionId) : cancelledPermissionResponse();
  }

  if (decision === false || decision === "deny") {
    const option = findOption(options, ["reject_once", "reject_always"]);
    return option ? selected(option.optionId) : cancelledPermissionResponse();
  }

  const byId = options.find((option) => option.optionId === decision);
  const byKind = options.find((option) => option.kind === decision);
  const option = byId ?? byKind;
  return option ? selected(option.optionId) : cancelledPermissionResponse();
}

export async function resolvePermissionRequest(
  request: AcpPermissionRequest,
  handler?: AcpPermissionHandler
): Promise<RequestPermissionResponse> {
  if (!handler) {
    return defaultPermissionResponse(request);
  }

  try {
    const decision = await handler(request);
    return permissionDecisionToResponse(decision, request.options);
  } catch {
    // A permission hook must never leave the agent request hanging.
    return cancelledPermissionResponse();
  }
}
