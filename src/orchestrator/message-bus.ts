import { randomUUID } from "node:crypto";
import type { TaskStatus } from "../protocol/events.js";
import type { AgentRole } from "../protocol/team.js";

export type WorkerMessageKind = "info" | "question" | "answer" | "handoff";

export interface WorkerMessage {
  id: string;
  runId: string;
  fromTaskId: string;
  toTaskId: string;
  body: string;
  kind: WorkerMessageKind;
  createdAt: string;
  readBy: string[];
}

export interface PeerDescriptor {
  taskId: string;
  role: AgentRole;
  title: string;
  status: TaskStatus;
}

export interface SendWorkerMessageInput {
  runId: string;
  fromTaskId: string;
  toTaskId: string;
  body: string;
  kind?: WorkerMessageKind;
  createdAt?: Date | string;
}

export interface ReadInboxOptions {
  unreadOnly?: boolean;
}

export interface PeerDirective {
  toTaskId: string;
  body: string;
}

export interface WorkerMessageBusOptions {
  maxMessagesPerTask?: number;
  maxTotalMessages?: number;
  onMessage?: (message: WorkerMessage) => void;
}

const BROADCAST_TARGET = "*";
const DEFAULT_MAX_MESSAGES_PER_TASK = 12;
const DEFAULT_MAX_TOTAL_MESSAGES = 100;

/**
 * In-memory message bus for direct worker-to-worker communication within a run.
 * Limits are enforced per sending task and across the whole bus.
 */
export class WorkerMessageBus {
  readonly #peers = new Map<string, PeerDescriptor>();
  readonly #messages: WorkerMessage[] = [];
  readonly maxMessagesPerTask: number;
  readonly maxTotalMessages: number;
  readonly #onMessage: ((message: WorkerMessage) => void) | undefined;

  constructor(options: WorkerMessageBusOptions = {}) {
    this.maxMessagesPerTask =
      options.maxMessagesPerTask !== undefined && options.maxMessagesPerTask > 0
        ? Math.floor(options.maxMessagesPerTask)
        : DEFAULT_MAX_MESSAGES_PER_TASK;
    this.maxTotalMessages =
      options.maxTotalMessages !== undefined && options.maxTotalMessages > 0
        ? Math.floor(options.maxTotalMessages)
        : DEFAULT_MAX_TOTAL_MESSAGES;
    this.#onMessage = options.onMessage;
  }

  registerPeer(peer: PeerDescriptor): void {
    this.#peers.set(peer.taskId, { ...peer });
  }

  updatePeerStatus(taskId: string, status: TaskStatus): void {
    const peer = this.#peers.get(taskId);
    if (peer) peer.status = status;
  }

  listPeers(excludeTaskId?: string): PeerDescriptor[] {
    const peers: PeerDescriptor[] = [];
    for (const peer of this.#peers.values()) {
      if (peer.taskId !== excludeTaskId) peers.push({ ...peer });
    }
    return peers;
  }

  send(input: SendWorkerMessageInput): WorkerMessage | null {
    const fromTaskId = input.fromTaskId.trim();
    const toTaskId = input.toTaskId.trim();
    const body = input.body.trim();
    if (!fromTaskId || !toTaskId || !body) return null;
    if (toTaskId === fromTaskId) return null;
    if (toTaskId !== BROADCAST_TARGET && !this.#peers.has(toTaskId)) return null;

    if (this.#messages.length >= this.maxTotalMessages) return null;
    const sentByTask = this.#messages.reduce(
      (count, message) => (message.fromTaskId === fromTaskId ? count + 1 : count),
      0
    );
    if (sentByTask >= this.maxMessagesPerTask) return null;

    const message: WorkerMessage = {
      id: `msg-${randomUUID()}`,
      runId: input.runId,
      fromTaskId,
      toTaskId,
      body,
      kind: input.kind ?? "info",
      createdAt: normalizeTimestamp(input.createdAt),
      readBy: []
    };
    this.#messages.push(message);
    this.#onMessage?.({ ...message, readBy: [...message.readBy] });
    return { ...message, readBy: [...message.readBy] };
  }

  readInbox(taskId: string, options: ReadInboxOptions = {}): WorkerMessage[] {
    const inbox: WorkerMessage[] = [];
    for (const message of this.#messages) {
      if (message.fromTaskId === taskId) continue;
      if (message.toTaskId !== taskId && message.toTaskId !== BROADCAST_TARGET) continue;
      if (options.unreadOnly && message.readBy.includes(taskId)) continue;
      if (!message.readBy.includes(taskId)) message.readBy.push(taskId);
      inbox.push({ ...message, readBy: [...message.readBy] });
    }
    return inbox;
  }

  formatPeersContext(taskId: string): string {
    const peers = this.listPeers(taskId);
    if (peers.length === 0) return "";
    const lines = peers.map(
      (peer) => `- ${peer.taskId} (${peer.role}) "${peer.title}" [${peer.status}]`
    );
    return ["[Peer workers]", ...lines].join("\n");
  }

  formatInboxContext(taskId: string): string {
    const inbox = this.readInbox(taskId, { unreadOnly: true });
    if (inbox.length === 0) return "";
    const lines = inbox.map((message) => {
      const target = message.toTaskId === BROADCAST_TARGET ? "broadcast" : "direct";
      return `- from ${message.fromTaskId} (${message.kind}, ${target}): ${message.body}`;
    });
    return ["[Peer messages]", ...lines].join("\n");
  }
}

function normalizeTimestamp(value?: Date | string): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && value.trim().length > 0) return value;
  return new Date().toISOString();
}

/**
 * Parse peer messaging directives out of worker output.
 *
 * Supported forms (one directive per line):
 *   PEER_MESSAGE[to=<taskId>]: <message>
 *   PEER_BROADCAST: <message>
 */
export function parseWorkerPeerDirectives(text: string): PeerDirective[] {
  const directives: PeerDirective[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const direct = rawLine.match(/^\s*PEER_MESSAGE\[to=([^\]\s]+)\]:\s*(.+?)\s*$/);
    if (direct?.[1] && direct[2]) {
      directives.push({ toTaskId: direct[1], body: direct[2] });
      continue;
    }
    const broadcast = rawLine.match(/^\s*PEER_BROADCAST:\s*(.+?)\s*$/);
    if (broadcast?.[1]) {
      directives.push({ toTaskId: BROADCAST_TARGET, body: broadcast[1] });
    }
  }
  return directives;
}
