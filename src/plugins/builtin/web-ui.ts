import { randomBytes } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse
} from "node:http";
import type { AddressInfo } from "node:net";
import {
  PLUGIN_API_VERSION,
  type Plugin,
  type PluginContext
} from "../types.js";
import {
  THEME_MODES,
  isThemeMode,
  resolveThemeMode,
  type TuiThemeMode
} from "../../tui/theme.js";
import type {
  TuiManagementUpdate,
  TuiMemoryKind,
  TuiMemoryScope,
  TuiPermissionPolicy
} from "../../tui/management.js";
import type { TuiWebBridge, WebPanel } from "../web-bridge.js";

export interface WebUiPluginOptions {
  host?: string;
  port?: number;
  token?: string;
}

interface RunningWebUi {
  server: Server;
  url: string;
  token: string;
  closeConnections(): void;
}

export function createWebUiPlugin(options: WebUiPluginOptions = {}): Plugin {
  return {
    manifest: {
      id: "@ateam/builtin-web-ui",
      version: "1.0.0",
      apiVersion: PLUGIN_API_VERSION
    },
    activate(context) {
      return activateWebUi(context, options);
    }
  };
}

function activateWebUi(
  context: PluginContext,
  options: WebUiPluginOptions
): () => Promise<void> {
  let running: RunningWebUi | null = null;
  let starting: Promise<RunningWebUi> | null = null;
  let stopRequested = false;

  const stop = async (): Promise<void> => {
    stopRequested = true;
    const pending = starting;
    if (pending !== null) {
      const started = await pending.catch(() => null);
      if (started !== null && started !== running) {
        await stopWebUi(started);
      }
    }
    const current = running;
    running = null;
    await stopWebUi(current);
  };

  context.register({
    kind: "hook",
    id: "web-ui-tui-ready",
    event: "tui/ready",
    handler: async (payload: unknown) => {
      stopRequested = false;
      if (running === null && starting === null) {
        const launch = startWebUi(payload as TuiWebBridge, options);
        starting = launch;
        try {
          const started = await launch;
          if (stopRequested) {
            await stopWebUi(started);
          } else {
            running = started;
          }
        } finally {
          if (starting === launch) starting = null;
        }
      }
      return payload;
    }
  });

  context.register({
    kind: "hook",
    id: "web-ui-tui-stopping",
    event: "tui/stopping",
    handler: async (payload: unknown) => {
      await stop();
      return payload;
    }
  });

  context.register({
    kind: "command",
    id: "web-ui",
    name: "web",
    description: "Show the local Web UI URL",
    execute: () =>
      running === null ? "Web UI is not running yet." : `Web UI: ${running.url}`
  });

  context.register({
    kind: "panel",
    id: "web-ui-panel",
    title: "Web UI",
    location: "right",
    render: () =>
      running === null
        ? "Web UI is starting…"
        : `Open in a browser:\n${running.url}`
  });

  return stop;
}

async function startWebUi(
  bridge: TuiWebBridge,
  options: WebUiPluginOptions
): Promise<RunningWebUi> {
  const token =
    options.token ??
    process.env.ATEAM_WEB_TOKEN ??
    randomBytes(18).toString("hex");
  const host = options.host ?? process.env.ATEAM_WEB_HOST ?? "127.0.0.1";
  const port = options.port ?? parsePort(process.env.ATEAM_WEB_PORT) ?? 0;
  const activeSse = new Set<() => void>();
  const server = createServer((request, response) => {
    void handleRequest(request, response, bridge, token, activeSse);
  });
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(port, host, () => {
      server.off("error", rejectPromise);
      resolvePromise();
    });
  }).catch(async (error: unknown) => {
    await closeServer(server);
    throw error;
  });
  const address = server.address() as AddressInfo;
  const displayHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  return {
    server,
    token,
    url: `http://${displayHost}:${address.port}/?token=${encodeURIComponent(token)}`,
    closeConnections() {
      for (const close of [...activeSse]) close();
      activeSse.clear();
    }
  };
}

async function stopWebUi(running: RunningWebUi | null): Promise<void> {
  if (running === null) return;
  running.closeConnections();
  await closeServer(running.server);
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolvePromise) => {
    server.close(() => resolvePromise());
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
  });
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  bridge: TuiWebBridge,
  token: string,
  activeSse: Set<() => void>
): Promise<void> {
  const url = new URL(request.url ?? "/", "http://localhost");
  if (
    request.method === "GET" &&
    (url.pathname === "/" || url.pathname === "/index.html")
  ) {
    if (!authorize(url, request, token)) {
      sendJson(response, 401, { error: "Unauthorized" });
      return;
    }
    sendHtml(response, webUiHtml(token));
    return;
  }
  if (request.method === "GET" && url.pathname.startsWith("/apps/")) {
    if (!authorize(url, request, token)) {
      sendJson(response, 401, { error: "Unauthorized" });
      return;
    }
    const appSlug = decodeURIComponent(url.pathname.slice("/apps/".length)).replace(/\/+$/, "");
    const views = bridge.pluginRegistry?.list("webview") ?? [];
    const matched = views.find(
      (view) => view.id === appSlug || (view.route && view.route.replace(/^\/+/, "") === appSlug)
    );
    if (!matched) {
      sendJson(response, 404, { error: `Mini App "${appSlug}" not found` });
      return;
    }
    const html = await matched.renderHtml({ token });
    sendHtml(response, html);
    return;
  }
  if (!url.pathname.startsWith("/api/")) {
    sendJson(response, 404, { error: "Not found" });
    return;
  }
  if (!authorize(url, request, token)) {
    sendJson(response, 401, { error: "Unauthorized" });
    return;
  }

  try {
    if (request.method === "GET" && url.pathname === "/api/apps") {
      const views = bridge.pluginRegistry?.list("webview") ?? [];
      sendJson(response, 200, {
        apps: views.map((view) => ({
          id: view.id,
          title: view.title,
          url: `/apps/${encodeURIComponent(view.route?.replace(/^\/+/, "") ?? view.id)}`
        }))
      });
      return;
    }
    if (url.pathname.startsWith("/api/apps/")) {
      const rest = url.pathname.slice("/api/apps/".length);
      const slashIdx = rest.indexOf("/");
      const appSlug = decodeURIComponent(slashIdx >= 0 ? rest.slice(0, slashIdx) : rest);
      const subpath = slashIdx >= 0 ? rest.slice(slashIdx) : "/";
      const views = bridge.pluginRegistry?.list("webview") ?? [];
      const matched = views.find(
        (view) => view.id === appSlug || (view.route && view.route.replace(/^\/+/, "") === appSlug)
      );
      if (!matched || !matched.handleApi) {
        sendJson(response, 404, { error: `Mini App API "${appSlug}" not found` });
        return;
      }
      const body =
        request.method === "GET" || request.method === "HEAD"
          ? null
          : await readJson(request).catch(() => null);
      const result = await matched.handleApi({
        method: request.method ?? "GET",
        subpath,
        body
      });
      sendJson(response, result.status, result.body);
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/events") {
      streamEvents(response, bridge, activeSse);
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/state") {
      sendJson(response, 200, await statePayload(bridge));
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/files") {
      const controller = requireFiles(bridge);
      const path = url.searchParams.get("path") ?? ".";
      sendJson(response, 200, { path, entries: await controller.list(path) });
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/file") {
      const controller = requireFiles(bridge);
      sendJson(response, 200, await controller.read(requiredQuery(url, "path")));
      return;
    }
    if (request.method === "PUT" && url.pathname === "/api/file") {
      const controller = requireFiles(bridge);
      const body = await readJson(request);
      sendJson(
        response,
        200,
        await controller.write(
          requiredString(body, "path"),
          stringField(body, "content")
        )
      );
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/terminal") {
      sendJson(response, 200, requireTerminal(bridge).getSnapshot());
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/terminal") {
      const controller = requireTerminal(bridge);
      const body = await readJson(request);
      const action = requiredString(body, "action");
      if (action === "start") controller.start();
      else if (action === "stop") controller.stop();
      else if (action === "clear") controller.clear();
      else if (action === "write") controller.write(requiredString(body, "data"));
      else throw new Error(`Unknown terminal action: ${action}`);
      sendJson(response, 200, controller.getSnapshot());
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/chat") {
      const body = await readJson(request);
      const accepted = bridge.submitGoal(requiredString(body, "goal"));
      sendJson(response, accepted ? 202 : 409, { accepted });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/chat/steer") {
      const body = await readJson(request);
      const text = requiredString(body, "text");
      const accepted = bridge.steer
        ? bridge.steer(text)
        : bridge.submitGoal(text);
      sendJson(response, accepted ? 202 : 400, { accepted });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/chat/queue") {
      const body = await readJson(request);
      const text = requiredString(body, "text");
      const accepted = bridge.queue
        ? bridge.queue(text)
        : bridge.submitGoal(text);
      sendJson(response, accepted ? 202 : 400, {
        accepted,
        queuedCount: bridge.state().queuedPrompts.length
      });
      return;
    }
    if (request.method === "DELETE" && url.pathname === "/api/chat/queue") {
      const cleared = bridge.clearQueue
        ? bridge.clearQueue()
        : bridge.store.clearQueuedPrompts();
      sendJson(response, 200, { cleared });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/workers/select") {
      const body = await readJson(request);
      const taskId = requiredString(body, "taskId");
      const selected = bridge.selectWorker
        ? bridge.selectWorker(taskId)
        : false;
      sendJson(response, selected ? 200 : 404, { selected, taskId });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/workers/planner") {
      if (bridge.returnToPlanner) {
        bridge.returnToPlanner();
      } else {
        bridge.store.setActiveTarget({ kind: "planner" });
      }
      sendJson(response, 200, { target: bridge.state().activeTarget });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/workers/message") {
      const body = await readJson(request);
      const taskId = requiredString(body, "taskId");
      const message = requiredString(body, "message");
      const accepted = bridge.sendWorkerMessage
        ? bridge.sendWorkerMessage(taskId, message)
        : false;
      sendJson(response, accepted ? 202 : 404, { accepted, taskId });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/btw") {
      const body = await readJson(request);
      const question = typeof body.question === "string" ? body.question : "";
      const accepted = bridge.observeBtw ? bridge.observeBtw(question) : false;
      sendJson(response, accepted ? 202 : 501, {
        accepted,
        observer: bridge.state().btwObserver
      });
      return;
    }
    if (request.method === "DELETE" && url.pathname === "/api/btw") {
      if (bridge.dismissBtw) {
        bridge.dismissBtw();
      } else {
        bridge.store.dismissBtwObserver();
      }
      sendJson(response, 200, { dismissed: true });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/sessions/compact") {
      const management = requireManagement(bridge);
      if (!management.compactSession) {
        sendJson(response, 501, { error: "Session compaction is not available." });
        return;
      }
      const body = await readJson(request);
      const sessionId =
        typeof body.sessionId === "string" && body.sessionId.trim().length > 0
          ? body.sessionId.trim()
          : bridge.state().sessionId;
      if (!sessionId) {
        sendJson(response, 400, { error: "No active session to compact." });
        return;
      }
      const focus =
        typeof body.focus === "string" && body.focus.trim().length > 0
          ? body.focus.trim()
          : undefined;
      const result = await management.compactSession({
        sessionId,
        ...(focus ? { focus } : {})
      });
      sendJson(response, 200, result);
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/navigate") {
      const body = await readJson(request);
      bridge.navigate(requiredTab(body));
      sendJson(response, 200, bridge.snapshot());
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/panel") {
      const body = await readJson(request);
      bridge.setPanel(requiredPanel(body), body.open === true);
      sendJson(response, 200, bridge.snapshot());
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/theme") {
      const snapshot = bridge.managementController
        ? await bridge.managementController.refresh()
        : null;
      const theme: TuiThemeMode = snapshot?.theme ?? "system";
      sendJson(response, 200, {
        theme,
        resolved: resolveThemeMode(theme),
        modes: THEME_MODES
      });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/theme") {
      const management = requireManagement(bridge);
      const body = await readJson(request);
      const theme = requiredThemeMode(body);
      if (management.setTheme) {
        sendJson(response, 200, await management.setTheme(theme));
      } else {
        const current = await management.refresh();
        sendJson(
          response,
          200,
          await management.save({
            plannerHarness: current.plannerHarness,
            plannerModel: current.plannerModel,
            workerHarness: current.workerHarness,
            workerModel: current.workerModel,
            permissionPolicy: current.permissionPolicy,
            maxConcurrency: current.maxConcurrency,
            theme
          })
        );
      }
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/management/refresh") {
      sendJson(response, 200, await requireManagement(bridge).refresh());
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/management/save") {
      const body = await readJson(request);
      sendJson(
        response,
        200,
        await requireManagement(bridge).save(parseManagementUpdate(body))
      );
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/agents/install") {
      const body = await readJson(request);
      sendJson(
        response,
        200,
        await requireManagement(bridge).installAgent(requiredString(body, "id"))
      );
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/agents/update") {
      const body = await readJson(request);
      sendJson(
        response,
        200,
        await requireManagement(bridge).updateAgent(requiredString(body, "id"))
      );
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/agents/install-all") {
      sendJson(response, 200, await requireManagement(bridge).installAll());
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/plugins/toggle") {
      const management = requireManagement(bridge);
      if (!management.setPluginEnabled) {
        throw new Error("Plugin management is not available.");
      }
      const body = await readJson(request);
      if (typeof body.enabled !== "boolean") {
        throw new Error('Field "enabled" must be a boolean.');
      }
      sendJson(
        response,
        200,
        await management.setPluginEnabled(requiredString(body, "id"), body.enabled)
      );
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/plugins/reload") {
      const management = requireManagement(bridge);
      if (!management.reloadPlugins) {
        throw new Error("Plugin reload is not available.");
      }
      sendJson(response, 200, await management.reloadPlugins());
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/plugins/check") {
      const management = requireManagement(bridge);
      if (!management.checkPluginUpdates) {
        throw new Error("Plugin update check is not available.");
      }
      sendJson(response, 200, await management.checkPluginUpdates());
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/plugins/update") {
      const management = requireManagement(bridge);
      const body = await readJson(request);
      if (typeof body.id === "string" && body.id.trim().length > 0) {
        if (!management.updatePlugin) {
          throw new Error("Plugin update is not available.");
        }
        sendJson(response, 200, await management.updatePlugin(body.id.trim()));
      } else {
        if (!management.updateAllPlugins) {
          throw new Error("Plugin batch update is not available.");
        }
        sendJson(response, 200, await management.updateAllPlugins());
      }
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/plugins/rollback") {
      const management = requireManagement(bridge);
      if (!management.rollbackPlugin) {
        throw new Error("Plugin rollback is not available.");
      }
      const body = await readJson(request);
      sendJson(
        response,
        200,
        await management.rollbackPlugin(requiredString(body, "id"))
      );
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/plugins/pin") {
      const management = requireManagement(bridge);
      if (!management.togglePluginPin) {
        throw new Error("Plugin pinning is not available.");
      }
      const body = await readJson(request);
      sendJson(
        response,
        200,
        await management.togglePluginPin(requiredString(body, "id"))
      );
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/plugins/auto-update") {
      const management = requireManagement(bridge);
      if (!management.setPluginAutoUpdate) {
        throw new Error("Plugin auto-update configuration is not available.");
      }
      const body = await readJson(request);
      const patch: {
        enabled?: boolean;
        intervalMinutes?: number;
        autoApply?: boolean;
      } = {};
      if (body.enabled !== undefined) {
        if (typeof body.enabled !== "boolean") {
          throw new Error('Field "enabled" must be a boolean.');
        }
        patch.enabled = body.enabled;
      }
      if (body.autoApply !== undefined) {
        if (typeof body.autoApply !== "boolean") {
          throw new Error('Field "autoApply" must be a boolean.');
        }
        patch.autoApply = body.autoApply;
      }
      if (body.intervalMinutes !== undefined) {
        if (
          typeof body.intervalMinutes !== "number" ||
          !Number.isFinite(body.intervalMinutes) ||
          body.intervalMinutes < 1
        ) {
          throw new Error('Field "intervalMinutes" must be a positive number.');
        }
        patch.intervalMinutes = Math.floor(body.intervalMinutes);
      }
      sendJson(response, 200, await management.setPluginAutoUpdate(patch));
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/sessions") {
      const snapshot = await requireManagement(bridge).refresh();
      sendJson(response, 200, { sessions: snapshot.sessions ?? [] });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/sessions") {
      const management = requireManagement(bridge);
      if (!management.createSession) {
        throw new Error("Session creation is not available.");
      }
      const body = await readJson(request);
      const cwd =
        typeof body.cwd === "string" && body.cwd.trim().length > 0
          ? body.cwd
          : bridge.state().cwd;
      const title =
        typeof body.title === "string" && body.title.trim().length > 0
          ? body.title
          : undefined;
      const created = await management.createSession(cwd, title);
      bridge.store.resetConversation();
      bridge.store.setSession(created.id, created.title);
      sendJson(response, 201, created);
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/sessions/open") {
      const management = requireManagement(bridge);
      if (!management.loadSession) {
        throw new Error("Session loading is not available.");
      }
      const body = await readJson(request);
      const id = requiredString(body, "id");
      const detail = await management.loadSession(id);
      if (!detail) {
        sendJson(response, 404, { error: `Session not found: ${id}` });
        return;
      }
      bridge.store.loadSession({
        id: detail.session.id,
        title: detail.session.title,
        cwd: detail.session.cwd,
        messages: detail.messages,
        ...(detail.latestRun
          ? {
              latestRun: {
                id: detail.latestRun.id,
                status: detail.latestRun.status as ReturnType<
                  TuiWebBridge["state"]
                >["runStatus"]
              }
            }
          : {})
      });
      sendJson(response, 200, detail);
      return;
    }
    if (request.method === "DELETE" && url.pathname === "/api/sessions") {
      const management = requireManagement(bridge);
      if (!management.deleteSession) {
        throw new Error("Session deletion is not available.");
      }
      const id = requiredQuery(url, "id");
      const snapshot = await management.deleteSession(id);
      if (bridge.state().sessionId === id) {
        bridge.store.resetConversation();
      }
      sendJson(response, 200, snapshot);
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/memories") {
      const snapshot = await requireManagement(bridge).refresh();
      sendJson(response, 200, { memories: snapshot.memories ?? [] });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/memories") {
      const management = requireManagement(bridge);
      if (!management.addMemory) {
        throw new Error("Memory storage is not available.");
      }
      const body = await readJson(request);
      const scope = requiredMemoryScope(body);
      const kind = requiredMemoryKind(body);
      const content = requiredString(body, "content").trim();
      const scopeKey =
        typeof body.scopeKey === "string"
          ? body.scopeKey
          : scope === "project"
            ? bridge.state().cwd
            : scope === "session"
              ? (bridge.state().sessionId ?? bridge.state().cwd)
              : "";
      const tags = Array.isArray(body.tags)
        ? body.tags.filter((tag): tag is string => typeof tag === "string")
        : undefined;
      sendJson(
        response,
        201,
        await management.addMemory({
          scope,
          scopeKey,
          kind,
          content,
          ...(typeof body.memoryKey === "string" ? { memoryKey: body.memoryKey } : {}),
          ...(tags ? { tags } : {})
        })
      );
      return;
    }
    if (request.method === "DELETE" && url.pathname === "/api/memories") {
      const management = requireManagement(bridge);
      if (!management.deleteMemory) {
        throw new Error("Memory deletion is not available.");
      }
      const id = requiredQuery(url, "id");
      sendJson(response, 200, await management.deleteMemory(id));
      return;
    }
    sendJson(response, 404, { error: "Not found" });
  } catch (error: unknown) {
    sendJson(response, 400, {
      error: error instanceof Error ? error.message : String(error)
    });
  }
}

async function statePayload(bridge: TuiWebBridge): Promise<unknown> {
  return {
    ui: bridge.snapshot(),
    state: bridge.state(),
    management: bridge.managementController
      ? await bridge.managementController.refresh()
      : null,
    terminal: bridge.terminalController?.getSnapshot() ?? null
  };
}

function streamEvents(
  response: ServerResponse,
  bridge: TuiWebBridge,
  activeSse: Set<() => void>
): void {
  response.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive"
  });
  let closed = false;
  const send = (): void => {
    if (closed || response.writableEnded || response.destroyed) return;
    response.write(`event: state\ndata: ${JSON.stringify({
      ui: bridge.snapshot(),
      state: bridge.state(),
      terminal: bridge.terminalController?.getSnapshot() ?? null
    })}\n\n`);
  };
  send();
  const unsubscribeStore = bridge.store.subscribe(send);
  const unsubscribeTerminal = bridge.terminalController?.subscribe(send);
  const heartbeat = setInterval(() => {
    if (!closed && !response.writableEnded && !response.destroyed) {
      response.write(": heartbeat\n\n");
    }
  }, 15_000);
  heartbeat.unref?.();
  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    activeSse.delete(cleanup);
    clearInterval(heartbeat);
    unsubscribeStore();
    unsubscribeTerminal?.();
    if (!response.writableEnded && !response.destroyed) {
      response.end();
    }
  };
  activeSse.add(cleanup);
  response.on("close", cleanup);
}

function authorize(url: URL, request: IncomingMessage, token: string): boolean {
  if (request.headers.authorization === `Bearer ${token}`) return true;
  return url.searchParams.get("token") === token;
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  response.end(JSON.stringify(value));
}

function sendHtml(response: ServerResponse, body: string): void {
  response.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store"
  });
  response.end(body);
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  let body = "";
  for await (const chunk of request) {
    body += chunk.toString();
    if (body.length > 1_000_000) throw new Error("Request body is too large.");
  }
  if (body.length === 0) return {};
  const value = JSON.parse(body) as unknown;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Request body must be a JSON object.");
  }
  return value as Record<string, unknown>;
}

function requireManagement(bridge: TuiWebBridge) {
  if (!bridge.managementController) {
    throw new Error("Management controller is not connected.");
  }
  return bridge.managementController;
}

function requireFiles(bridge: TuiWebBridge) {
  if (!bridge.fileController) throw new Error("File controller is not connected.");
  return bridge.fileController;
}

function requireTerminal(bridge: TuiWebBridge) {
  if (!bridge.terminalController) {
    throw new Error("Terminal controller is not connected.");
  }
  return bridge.terminalController;
}

function requiredQuery(url: URL, key: string): string {
  const value = url.searchParams.get(key);
  if (!value) throw new Error(`Missing query parameter: ${key}`);
  return value;
}

function requiredString(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Field "${key}" must be a non-empty string.`);
  }
  return value;
}

function stringField(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== "string") {
    throw new Error(`Field "${key}" must be a string.`);
  }
  return value;
}

function parseManagementUpdate(
  body: Record<string, unknown>
): TuiManagementUpdate {
  const plannerHarness = requiredString(body, "plannerHarness").trim();
  const workerHarness = requiredString(body, "workerHarness").trim();
  if (plannerHarness.length === 0 || workerHarness.length === 0) {
    throw new Error("Harness ids must be non-empty strings.");
  }
  const plannerModel =
    body.plannerModel === undefined ? "" : stringField(body, "plannerModel");
  const workerModel =
    body.workerModel === undefined ? "" : stringField(body, "workerModel");
  const policy = requiredString(body, "permissionPolicy");
  if (!["ask", "allow", "deny", "safe"].includes(policy)) {
    throw new Error(`Invalid permissionPolicy: ${policy}`);
  }
  const maxConcurrency = body.maxConcurrency;
  if (
    typeof maxConcurrency !== "number" ||
    !Number.isInteger(maxConcurrency) ||
    maxConcurrency < 1 ||
    maxConcurrency > 256
  ) {
    throw new Error("Field \"maxConcurrency\" must be an integer between 1 and 256.");
  }
  let theme: TuiThemeMode | undefined;
  if (body.theme !== undefined) {
    if (!isThemeMode(body.theme)) {
      throw new Error(`Invalid theme: ${String(body.theme)}`);
    }
    theme = body.theme;
  }
  return {
    plannerHarness,
    plannerModel,
    workerHarness,
    workerModel,
    permissionPolicy: policy as TuiPermissionPolicy,
    maxConcurrency,
    ...(theme === undefined ? {} : { theme })
  };
}

function requiredThemeMode(body: Record<string, unknown>): TuiThemeMode {
  const value = requiredString(body, "theme");
  if (!isThemeMode(value)) {
    throw new Error(`Invalid theme: ${value}`);
  }
  return value;
}

function requiredTab(body: Record<string, unknown>) {
  const value = requiredString(body, "tab");
  if (!["dashboard", "chat", "config", "agents", "runs", "plugins", "memory"].includes(value)) {
    throw new Error(`Unknown tab: ${value}`);
  }
  return value as "dashboard" | "chat" | "config" | "agents" | "runs" | "plugins" | "memory";
}

function requiredMemoryScope(body: Record<string, unknown>): TuiMemoryScope {
  const value = typeof body.scope === "string" ? body.scope : "project";
  if (!["global", "project", "session", "role"].includes(value)) {
    throw new Error(`Unknown memory scope: ${value}`);
  }
  return value as TuiMemoryScope;
}

function requiredMemoryKind(body: Record<string, unknown>): TuiMemoryKind {
  const value = typeof body.kind === "string" ? body.kind : "fact";
  if (!["fact", "preference", "decision", "lesson"].includes(value)) {
    throw new Error(`Unknown memory kind: ${value}`);
  }
  return value as TuiMemoryKind;
}

function requiredPanel(body: Record<string, unknown>): WebPanel {
  const value = requiredString(body, "panel");
  if (!["sessions", "files", "terminal"].includes(value)) {
    throw new Error(`Unknown panel: ${value}`);
  }
  return value as WebPanel;
}

function parsePort(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65_535) {
    throw new Error(`Invalid ATEAM_WEB_PORT: ${value}`);
  }
  return parsed;
}

function webUiHtml(token: string): string {
  const safeTokenJson = JSON.stringify(token).replace(/</g, "\\u003c");
  return `<!doctype html><html data-theme="system"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ATeam Web UI</title><style>
:root{color-scheme:dark;--bg:#0f1115;--surface:#171a21;--input-bg:#11151c;--msg-bg:#131720;--line:#2d3340;--text:#e8edf5;--muted:#8b95a7;--blue:#5aa7ff;--btn-fg:#071019;--green:#60d394;--red:#ff7272;--yellow:#ffd166}:root[data-theme="light"]{color-scheme:light;--bg:#f5f7fb;--surface:#ffffff;--input-bg:#f8fafc;--msg-bg:#f1f5f9;--line:#d6dde8;--text:#111827;--muted:#526075;--blue:#2563eb;--btn-fg:#ffffff;--green:#15803d;--red:#dc2626;--yellow:#b45309}@media (prefers-color-scheme: light){:root[data-theme="system"]{color-scheme:light;--bg:#f5f7fb;--surface:#ffffff;--input-bg:#f8fafc;--msg-bg:#f1f5f9;--line:#d6dde8;--text:#111827;--muted:#526075;--blue:#2563eb;--btn-fg:#ffffff;--green:#15803d;--red:#dc2626;--yellow:#b45309}}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px ui-monospace,SFMono-Regular,Menlo,monospace}header{padding:16px 20px;border-bottom:1px solid var(--line);display:flex;gap:16px;align-items:center;justify-content:space-between;flex-wrap:wrap}h1{font-size:16px;margin:0;color:var(--blue)}nav{display:flex;gap:6px;flex-wrap:wrap;align-items:center}.tab{border:1px solid var(--line);background:var(--surface);color:var(--muted);padding:6px 10px;border-radius:6px;cursor:pointer}.tab.active{color:var(--btn-fg);background:var(--blue);border-color:var(--blue);font-weight:700}main{padding:16px 20px;max-width:1400px;margin:auto}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:12px}.card{background:var(--surface);border:1px solid var(--line);border-radius:8px;padding:12px}.card h2{font-size:13px;margin:0 0 10px;color:var(--muted);text-transform:uppercase;letter-spacing:.08em}pre{white-space:pre-wrap;word-break:break-word;margin:0;max-height:55vh;overflow:auto}textarea,input,select{width:100%;background:var(--input-bg);color:var(--text);border:1px solid var(--line);border-radius:6px;padding:8px;font:inherit}#theme-select{width:auto;padding:5px 8px}textarea{min-height:110px;resize:vertical}button{border:1px solid var(--blue);background:var(--blue);color:var(--btn-fg);font-weight:700;border-radius:6px;padding:7px 11px;cursor:pointer}.row{display:flex;gap:8px;align-items:center;margin:8px 0}.row>*{flex:1}.row>button{flex:0 0 auto}.muted{color:var(--muted)}.ok{color:var(--green)}.warn{color:var(--yellow)}.err{color:var(--red)}table{width:100%;border-collapse:collapse}td,th{padding:7px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}th{color:var(--muted);font-weight:400}.list{display:flex;flex-direction:column;gap:6px}.list button{text-align:left;background:transparent;color:var(--text);border-color:var(--line)}#transcript{display:flex;flex-direction:column;gap:10px;max-height:50vh;overflow:auto}.msg{padding:9px;border-left:2px solid var(--line);background:var(--msg-bg)}.msg.user{border-color:var(--blue)}.msg.planner{border-color:var(--green)}.msg.error{border-color:var(--red)}
</style></head><body><header><h1>ATeam Web UI</h1><nav id="tabs"></nav><select id="theme-select" title="Theme"><option value="system">Theme: System</option><option value="dark">Theme: Dark</option><option value="light">Theme: Light</option></select></header><main><section id="app" class="grid"></section></main><script>
const TOKEN=${safeTokenJson},params=new URLSearchParams(location.search),token=params.get('token')||TOKEN;
const tabs=[['dashboard','Dashboard'],['chat','Chat'],['config','Config'],['agents','Agents'],['runs','Runs'],['plugins','Plugins'],['memory','Memory'],['sessions','Sessions'],['files','Files'],['terminal','Terminal']];let active='dashboard',renderedTab=null,latest=null,filesPath='.';
const app=document.getElementById('app'),nav=document.getElementById('tabs'),themeSel=document.getElementById('theme-select');const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));const val=id=>document.getElementById(id).value;
function applyTheme(t){const mode=['system','dark','light'].includes(t)?t:'system';document.documentElement.dataset.theme=mode;if(themeSel)themeSel.value=mode}
themeSel.onchange=async()=>{const mode=themeSel.value;applyTheme(mode);try{latest.management=await api('/api/theme',{method:'POST',body:JSON.stringify({theme:mode})});render(false)}catch(e){app.innerHTML='<div class="card err">'+esc(e.message)+'</div>'}};
async function api(path,options={}){const r=await fetch(path,{...options,headers:{'Content-Type':'application/json','Authorization':'Bearer '+token,...(options.headers||{})}});const text=await r.text();let data;try{data=JSON.parse(text)}catch{data=text}if(!r.ok)throw new Error(data?.error||text);return data}
function setActive(tab){active=tab;renderedTab=null;renderTabs();load(true)}function renderTabs(){nav.innerHTML='';for(const [id,label] of tabs){const b=document.createElement('button');b.className='tab '+(active===id?'active':'');b.textContent=label;b.onclick=()=>setActive(id);nav.append(b)}}async function load(force=false){try{latest=await api('/api/state');applyTheme(latest.management?.theme||'system');render(force)}catch(e){app.innerHTML='<div class="card err">'+esc(e.message)+'</div>'}}
function card(title,body){return '<div class="card"><h2>'+esc(title)+'</h2>'+body+'</div>'}function render(force=false){if(!latest)return;const s=latest.state,m=latest.management;const changed=force||renderedTab!==active;if(active==='dashboard'){renderedTab='dashboard';app.innerHTML=card('Run','<p>Status: <b>'+esc(s.runStatus)+'</b></p><p>Run: '+esc(s.runId||'none')+'</p><p>Tasks: '+s.tasks.length+' · Workers: '+s.workers.length+'</p>')+card('Configuration','<p>Planner: '+esc(m?.plannerHarness||'?')+'</p><p>Worker: '+esc(m?.workerHarness||'?')+'</p><p>Theme: '+esc(m?.theme||'system')+'</p>')+card('Agents',(m?.agents||[]).map(a=>'<p>'+(a.installed?'●':'○')+' <b>'+esc(a.id)+'</b> '+esc(a.name)+' '+(a.updateAvailable?'↻':'✓')+'</p>').join(''));}else if(active==='chat')renderChat(s,changed);else if(active==='config'){if(changed){renderedTab='config';renderConfig(m);}}else if(active==='agents'){renderedTab='agents';renderAgents(m);}else if(active==='runs'){renderedTab='runs';renderRuns(m);}else if(active==='sessions'){renderedTab='sessions';renderSessions(m);}else if(active==='plugins'){renderedTab='plugins';renderPlugins(m);}else if(active==='memory'){if(changed){renderedTab='memory';renderMemory(m);}}else if(active==='files'){if(changed){renderedTab='files';renderFiles();}}else renderTerminal(changed)}
function transcriptHtml(s){return s.transcript.map(e=>'<div class="msg '+esc(e.kind)+'"><b>'+esc(e.kind)+'</b><pre>'+esc(e.text)+'</pre></div>').join('')}
function renderChat(s,full){if(!full&&renderedTab==='chat'){const t=document.getElementById('transcript');if(t){t.innerHTML=transcriptHtml(s);return}}renderedTab='chat';app.innerHTML='<div class="card"><h2>Conversation</h2><div id="transcript">'+transcriptHtml(s)+'</div></div><div class="card"><h2>Prompt</h2><textarea id="goal"></textarea><div class="row"><button id="send">Send</button></div></div>';document.getElementById('send').onclick=async()=>{const goal=val('goal').trim();if(goal){await api('/api/chat',{method:'POST',body:JSON.stringify({goal})});document.getElementById('goal').value=''}}}
function renderConfig(m){if(!m)return app.innerHTML=card('Config','Management unavailable');const t=m.theme||'system';app.innerHTML=card('Configuration','<div class="row"><input id="plannerHarness" value="'+esc(m.plannerHarness)+'"></div><div class="row"><input id="plannerModel" value="'+esc(m.plannerModel)+'"></div><div class="row"><input id="workerHarness" value="'+esc(m.workerHarness)+'"></div><div class="row"><input id="workerModel" value="'+esc(m.workerModel)+'"></div><div class="row"><input id="permissionPolicy" value="'+esc(m.permissionPolicy)+'"></div><div class="row"><input id="maxConcurrency" type="number" value="'+m.maxConcurrency+'"></div><div class="row"><select id="theme"><option value="system"'+(t==='system'?' selected':'')+'>system</option><option value="dark"'+(t==='dark'?' selected':'')+'>dark</option><option value="light"'+(t==='light'?' selected':'')+'>light</option></select></div><div class="row"><button id="save">Save</button></div>');document.getElementById('save').onclick=async()=>{await api('/api/management/save',{method:'POST',body:JSON.stringify({plannerHarness:val('plannerHarness'),plannerModel:val('plannerModel'),workerHarness:val('workerHarness'),workerModel:val('workerModel'),permissionPolicy:val('permissionPolicy'),maxConcurrency:Number(val('maxConcurrency')),theme:val('theme')})});load(true)}}
function renderAgents(m){app.innerHTML=card('Agents','<table><tr><th>ID</th><th>Name</th><th>Status</th><th>Actions</th></tr>'+(m?.agents||[]).map(a=>'<tr><td><b>'+esc(a.id)+'</b></td><td>'+esc(a.name)+'</td><td>'+(a.installed?'● installed':'○ missing')+' '+(a.updateAvailable?'↻ update':'✓ current')+'</td><td><button data-install="'+esc(a.id)+'">Install</button> <button data-update="'+esc(a.id)+'">Update</button></td></tr>').join('')+'</table>');document.querySelectorAll('[data-install]').forEach(b=>b.onclick=()=>agentAction('install',b.dataset.install));document.querySelectorAll('[data-update]').forEach(b=>b.onclick=()=>agentAction('update',b.dataset.update))}async function agentAction(action,id){await api('/api/agents/'+action,{method:'POST',body:JSON.stringify({id})});load(true)}
function renderRuns(m){app.innerHTML=card('Runs','<table><tr><th>ID</th><th>Status</th><th>Goal</th><th>Created</th></tr>'+(m?.runs||[]).map(r=>'<tr><td>'+esc(r.id)+'</td><td>'+esc(r.status)+'</td><td>'+esc(r.goal)+'</td><td>'+esc(r.createdAt)+'</td></tr>').join('')+'</table>')}
function renderSessions(m){const sessions=m?.sessions||[];app.innerHTML=card('Sessions','<div class="row"><button id="new-session">New session</button></div><table><tr><th>Title</th><th>Status</th><th>Messages</th><th>Actions</th></tr>'+sessions.map(s=>'<tr><td><b>'+esc(s.title)+'</b><br><span class="muted">'+esc(s.id)+'</span></td><td>'+esc(s.status)+'</td><td>'+s.messageCount+'</td><td><button data-open-session="'+esc(s.id)+'">Open</button> <button data-del-session="'+esc(s.id)+'">Delete</button></td></tr>').join('')+'</table>');document.getElementById('new-session').onclick=async()=>{await api('/api/sessions',{method:'POST',body:JSON.stringify({})});setActive('chat')};document.querySelectorAll('[data-open-session]').forEach(b=>b.onclick=async()=>{await api('/api/sessions/open',{method:'POST',body:JSON.stringify({id:b.dataset.openSession})});setActive('chat')});document.querySelectorAll('[data-del-session]').forEach(b=>b.onclick=async()=>{await api('/api/sessions?id='+encodeURIComponent(b.dataset.delSession),{method:'DELETE'});load(true)})}
function renderMemory(m){const memories=m?.memories||[];app.innerHTML=card('Agent Memory','<div class="row"><input id="mem-scope" value="project" placeholder="scope"><input id="mem-kind" value="fact" placeholder="kind"><input id="mem-content" placeholder="Memory content"><button id="add-memory">Add</button></div><table><tr><th>Scope</th><th>Kind</th><th>Content</th><th>Actions</th></tr>'+memories.map(x=>'<tr><td>'+esc(x.scope)+'</td><td>'+esc(x.kind)+'</td><td>'+esc(x.content)+'</td><td><button data-del-memory="'+esc(x.id)+'">Delete</button></td></tr>').join('')+'</table>');document.getElementById('add-memory').onclick=async()=>{const content=val('mem-content').trim();if(!content)return;await api('/api/memories',{method:'POST',body:JSON.stringify({scope:val('mem-scope').trim()||'project',kind:val('mem-kind').trim()||'fact',content})});load(true)};document.querySelectorAll('[data-del-memory]').forEach(b=>b.onclick=async()=>{await api('/api/memories?id='+encodeURIComponent(b.dataset.delMemory),{method:'DELETE'});load(true)})}
function renderPlugins(m){const plugins=m?.plugins||[];const auto=m?.pluginAutoUpdate||{enabled:false,intervalMinutes:60,autoApply:false};const autoLabel=!auto.enabled?'Auto-update: off':auto.autoApply?'Auto-update: auto-apply ('+auto.intervalMinutes+'m)':'Auto-update: notify ('+auto.intervalMinutes+'m)';app.innerHTML=card('Plugins','<div class="row"><span class="muted">root: '+esc(m?.pluginRoot||'~/.ateam/plugins')+'</span><button id="check-plugins">Check updates</button><button id="update-all-plugins">Update all</button><button id="toggle-auto-update">'+esc(autoLabel)+'</button><button id="reload-plugins">Reload</button></div><table><tr><th>ID</th><th>Version</th><th>Status</th><th>Actions</th></tr>'+plugins.map(p=>{const tags=[];if(p.pinnedVersion)tags.push('pinned:'+p.pinnedVersion);if(p.availableVersion)tags.push('↑'+p.availableVersion);if(p.rollbackAvailable&&p.previousVersion)tags.push('↩'+p.previousVersion);return '<tr><td><b>'+esc(p.id)+'</b><br><span class="muted">'+esc(p.error||p.path)+'</span></td><td>'+esc(p.version||'?')+(tags.length?'<br><span class="warn">'+esc(tags.join(' · '))+'</span>':'')+'</td><td>'+(p.error?'✗ error':!p.enabled?'○ disabled':p.loaded?'● loaded ('+p.contributionCount+')':'! not loaded')+'</td><td>'+(p.builtin?'<span class="muted">built-in</span>':'<button data-toggle-plugin="'+esc(p.id)+'" data-enabled="'+(!p.enabled)+'">'+(p.enabled?'Disable':'Enable')+'</button> <button data-update-plugin="'+esc(p.id)+'">Update</button> <button data-pin-plugin="'+esc(p.id)+'">'+(p.pinnedVersion?'Unpin':'Pin')+'</button>'+(p.rollbackAvailable?' <button data-rollback-plugin="'+esc(p.id)+'">Rollback</button>':''))+'</td></tr>'}).join('')+'</table>');document.getElementById('reload-plugins').onclick=async()=>{await api('/api/plugins/reload',{method:'POST'});load(true)};document.getElementById('check-plugins').onclick=async()=>{await api('/api/plugins/check',{method:'POST'});load(true)};document.getElementById('update-all-plugins').onclick=async()=>{await api('/api/plugins/update',{method:'POST',body:JSON.stringify({})});load(true)};document.getElementById('toggle-auto-update').onclick=async()=>{const patch=!auto.enabled?{enabled:true,autoApply:false}:!auto.autoApply?{enabled:true,autoApply:true}:{enabled:false,autoApply:false};await api('/api/plugins/auto-update',{method:'POST',body:JSON.stringify(patch)});load(true)};document.querySelectorAll('[data-toggle-plugin]').forEach(b=>b.onclick=async()=>{await api('/api/plugins/toggle',{method:'POST',body:JSON.stringify({id:b.dataset.togglePlugin,enabled:b.dataset.enabled==='true'})});load(true)});document.querySelectorAll('[data-update-plugin]').forEach(b=>b.onclick=async()=>{await api('/api/plugins/update',{method:'POST',body:JSON.stringify({id:b.dataset.updatePlugin})});load(true)});document.querySelectorAll('[data-pin-plugin]').forEach(b=>b.onclick=async()=>{await api('/api/plugins/pin',{method:'POST',body:JSON.stringify({id:b.dataset.pinPlugin})});load(true)});document.querySelectorAll('[data-rollback-plugin]').forEach(b=>b.onclick=async()=>{await api('/api/plugins/rollback',{method:'POST',body:JSON.stringify({id:b.dataset.rollbackPlugin})});load(true)})}
async function renderFiles(){app.innerHTML=card('Files','<div class="row"><input id="path" value="'+esc(filesPath)+'"><button id="open">Open</button></div><div id="file"></div>');document.getElementById('open').onclick=()=>{filesPath=val('path');renderFiles()};const box=document.getElementById('file');try{const listing=await api('/api/files?path='+encodeURIComponent(filesPath));box.innerHTML='<div class="list">'+listing.entries.map(e=>'<button data-path="'+esc(e.path)+'">'+(e.type==='directory'?'▸':'·')+' '+esc(e.name)+'</button>').join('')+'</div>';box.querySelectorAll('[data-path]').forEach(b=>b.onclick=async()=>{const entry=listing.entries.find(e=>e.path===b.dataset.path);if(entry.type==='directory'){filesPath=entry.path;renderFiles()}else{const f=await api('/api/file?path='+encodeURIComponent(entry.path));box.innerHTML='<div class="row"><b>'+esc(entry.path)+'</b><button id="savefile">Save</button></div><textarea id="content">'+esc(f.content)+'</textarea>';document.getElementById('savefile').onclick=async()=>{await api('/api/file',{method:'PUT',body:JSON.stringify({path:entry.path,content:val('content')})});renderFiles()}}})}catch(e){box.innerHTML='<p class="err">'+esc(e.message)+'</p>'}}
function renderTerminal(full){const out=latest.terminal?.output||'',status=(latest.terminal?.status||'idle')+' · '+(latest.terminal?.cwd||'');if(!full&&renderedTab==='terminal'){const pre=document.getElementById('term-out'),st=document.getElementById('term-status');if(pre&&st){pre.textContent=out;st.textContent=status;return}}renderedTab='terminal';app.innerHTML=card('Terminal','<pre id="term-out">'+esc(out)+'</pre><div class="row"><input id="cmd"><button id="start">Start</button><button id="run">Run</button><button id="clear">Clear</button><button id="stop">Stop</button></div><p id="term-status" class="muted">'+esc(status)+'</p>');document.getElementById('start').onclick=async()=>{latest.terminal=await api('/api/terminal',{method:'POST',body:JSON.stringify({action:'start'})});renderTerminal(false)};document.getElementById('run').onclick=async()=>{const data=val('cmd');if(data){if(latest.terminal?.status!=='running'){latest.terminal=await api('/api/terminal',{method:'POST',body:JSON.stringify({action:'start'})})}latest.terminal=await api('/api/terminal',{method:'POST',body:JSON.stringify({action:'write',data:data+'\\n'})});document.getElementById('cmd').value='';renderTerminal(false)}};document.getElementById('clear').onclick=async()=>{latest.terminal=await api('/api/terminal',{method:'POST',body:JSON.stringify({action:'clear'})});renderTerminal(false)};document.getElementById('stop').onclick=async()=>{latest.terminal=await api('/api/terminal',{method:'POST',body:JSON.stringify({action:'stop'})});renderTerminal(false)}}
renderTabs();load(true);const events=new EventSource('/api/events?token='+encodeURIComponent(token));events.addEventListener('state',e=>{latest={...latest,...JSON.parse(e.data)};render(false)});setInterval(()=>load(false),5000);
</script></body></html>`;
}
