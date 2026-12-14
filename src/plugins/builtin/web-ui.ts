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

  context.register({
    kind: "hook",
    id: "web-ui-tui-ready",
    event: "tui/ready",
    handler: async (payload: unknown) => {
      if (running === null) {
        running = await startWebUi(payload as TuiWebBridge, options);
      }
      return payload;
    }
  });

  context.register({
    kind: "hook",
    id: "web-ui-tui-stopping",
    event: "tui/stopping",
    handler: async (payload: unknown) => {
      await stopWebUi(running);
      running = null;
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

  return async () => {
    await stopWebUi(running);
    running = null;
  };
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
  const server = createServer((request, response) => {
    void handleRequest(request, response, bridge, token);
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
    url: `http://${displayHost}:${address.port}/?token=${encodeURIComponent(token)}`
  };
}

async function stopWebUi(running: RunningWebUi | null): Promise<void> {
  if (running !== null) await closeServer(running.server);
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  bridge: TuiWebBridge,
  token: string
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
  if (!url.pathname.startsWith("/api/")) {
    sendJson(response, 404, { error: "Not found" });
    return;
  }
  if (!authorize(url, request, token)) {
    sendJson(response, 401, { error: "Unauthorized" });
    return;
  }

  try {
    if (request.method === "GET" && url.pathname === "/api/events") {
      streamEvents(response, bridge);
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
          requiredString(body, "content")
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
    if (request.method === "POST" && url.pathname === "/api/management/refresh") {
      sendJson(response, 200, await requireManagement(bridge).refresh());
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/management/save") {
      const body = await readJson(request);
      sendJson(response, 200, await requireManagement(bridge).save(body as never));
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

function streamEvents(response: ServerResponse, bridge: TuiWebBridge): void {
  response.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive"
  });
  const send = (): void => {
    response.write(`event: state\ndata: ${JSON.stringify({
      ui: bridge.snapshot(),
      state: bridge.state(),
      terminal: bridge.terminalController?.getSnapshot() ?? null
    })}\n\n`);
  };
  send();
  const unsubscribe = bridge.store.subscribe(send);
  const heartbeat = setInterval(() => response.write(": heartbeat\n\n"), 15_000);
  heartbeat.unref?.();
  response.on("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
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

function requiredTab(body: Record<string, unknown>) {
  const value = requiredString(body, "tab");
  if (!["dashboard", "chat", "config", "agents", "runs"].includes(value)) {
    throw new Error(`Unknown tab: ${value}`);
  }
  return value as "dashboard" | "chat" | "config" | "agents" | "runs";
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
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ATeam Web UI</title><style>
:root{color-scheme:dark;--bg:#0f1115;--surface:#171a21;--line:#2d3340;--text:#e8edf5;--muted:#8b95a7;--blue:#5aa7ff;--green:#60d394;--red:#ff7272;--yellow:#ffd166}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px ui-monospace,SFMono-Regular,Menlo,monospace}header{padding:16px 20px;border-bottom:1px solid var(--line);display:flex;gap:16px;align-items:center;justify-content:space-between}h1{font-size:16px;margin:0;color:var(--blue)}nav{display:flex;gap:6px;flex-wrap:wrap}.tab{border:1px solid var(--line);background:var(--surface);color:var(--muted);padding:6px 10px;border-radius:6px;cursor:pointer}.tab.active{color:#071019;background:var(--blue);border-color:var(--blue);font-weight:700}main{padding:16px 20px;max-width:1400px;margin:auto}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:12px}.card{background:var(--surface);border:1px solid var(--line);border-radius:8px;padding:12px}.card h2{font-size:13px;margin:0 0 10px;color:var(--muted);text-transform:uppercase;letter-spacing:.08em}pre{white-space:pre-wrap;word-break:break-word;margin:0;max-height:55vh;overflow:auto}textarea,input{width:100%;background:#11151c;color:var(--text);border:1px solid var(--line);border-radius:6px;padding:8px;font:inherit}textarea{min-height:110px;resize:vertical}button{border:1px solid var(--blue);background:var(--blue);color:#071019;font-weight:700;border-radius:6px;padding:7px 11px;cursor:pointer}.row{display:flex;gap:8px;align-items:center;margin:8px 0}.row>*{flex:1}.row>button{flex:0 0 auto}.muted{color:var(--muted)}.ok{color:var(--green)}.warn{color:var(--yellow)}.err{color:var(--red)}table{width:100%;border-collapse:collapse}td,th{padding:7px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}th{color:var(--muted);font-weight:400}.list{display:flex;flex-direction:column;gap:6px}.list button{text-align:left;background:transparent;color:var(--text);border-color:var(--line)}#transcript{display:flex;flex-direction:column;gap:10px;max-height:50vh;overflow:auto}.msg{padding:9px;border-left:2px solid var(--line);background:#131720}.msg.user{border-color:var(--blue)}.msg.planner{border-color:var(--green)}.msg.error{border-color:var(--red)}
</style></head><body><header><h1>ATeam Web UI</h1><nav id="tabs"></nav></header><main><section id="app" class="grid"></section></main><script>
const TOKEN=${JSON.stringify(token)},params=new URLSearchParams(location.search),token=params.get('token')||TOKEN;
const tabs=[['dashboard','Dashboard'],['chat','Chat'],['config','Config'],['agents','Agents'],['runs','Runs'],['sessions','Sessions'],['files','Files'],['terminal','Terminal']];let active='dashboard',latest=null,filesPath='.';
const app=document.getElementById('app'),nav=document.getElementById('tabs');const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));const val=id=>document.getElementById(id).value;
async function api(path,options={}){const r=await fetch(path,{...options,headers:{'Content-Type':'application/json','Authorization':'Bearer '+token,...(options.headers||{})}});const text=await r.text();let data;try{data=JSON.parse(text)}catch{data=text}if(!r.ok)throw new Error(data?.error||text);return data}
function setActive(tab){active=tab;renderTabs();load()}function renderTabs(){nav.innerHTML='';for(const [id,label] of tabs){const b=document.createElement('button');b.className='tab '+(active===id?'active':'');b.textContent=label;b.onclick=()=>setActive(id);nav.append(b)}}async function load(){try{latest=await api('/api/state');render()}catch(e){app.innerHTML='<div class="card err">'+esc(e.message)+'</div>'}}
function card(title,body){return '<div class="card"><h2>'+esc(title)+'</h2>'+body+'</div>'}function render(){if(!latest)return;const s=latest.state,m=latest.management;if(active==='dashboard')app.innerHTML=card('Run','<p>Status: <b>'+esc(s.runStatus)+'</b></p><p>Run: '+esc(s.runId||'none')+'</p><p>Tasks: '+s.tasks.length+' · Workers: '+s.workers.length+'</p>')+card('Configuration','<p>Planner: '+esc(m?.plannerHarness||'?')+'</p><p>Worker: '+esc(m?.workerHarness||'?')+'</p>')+card('Agents',(m?.agents||[]).map(a=>'<p>'+(a.installed?'●':'○')+' <b>'+esc(a.id)+'</b> '+esc(a.name)+' '+(a.updateAvailable?'↻':'✓')+'</p>').join(''));else if(active==='chat')renderChat(s);else if(active==='config')renderConfig(m);else if(active==='agents')renderAgents(m);else if(active==='runs'||active==='sessions')renderRuns(m);else if(active==='files')renderFiles();else renderTerminal()}
function renderChat(s){app.innerHTML='<div class="card"><h2>Conversation</h2><div id="transcript">'+s.transcript.map(e=>'<div class="msg '+esc(e.kind)+'"><b>'+esc(e.kind)+'</b><pre>'+esc(e.text)+'</pre></div>').join('')+'</div></div><div class="card"><h2>Prompt</h2><textarea id="goal"></textarea><div class="row"><button id="send">Send</button></div></div>';document.getElementById('send').onclick=async()=>{const goal=val('goal').trim();if(goal){await api('/api/chat',{method:'POST',body:JSON.stringify({goal})});document.getElementById('goal').value=''}}}
function renderConfig(m){if(!m)return app.innerHTML=card('Config','Management unavailable');app.innerHTML=card('Configuration','<div class="row"><input id="plannerHarness" value="'+esc(m.plannerHarness)+'"></div><div class="row"><input id="plannerModel" value="'+esc(m.plannerModel)+'"></div><div class="row"><input id="workerHarness" value="'+esc(m.workerHarness)+'"></div><div class="row"><input id="workerModel" value="'+esc(m.workerModel)+'"></div><div class="row"><input id="permissionPolicy" value="'+esc(m.permissionPolicy)+'"></div><div class="row"><input id="maxConcurrency" type="number" value="'+m.maxConcurrency+'"></div><div class="row"><button id="save">Save</button></div>');document.getElementById('save').onclick=async()=>{await api('/api/management/save',{method:'POST',body:JSON.stringify({plannerHarness:val('plannerHarness'),plannerModel:val('plannerModel'),workerHarness:val('workerHarness'),workerModel:val('workerModel'),permissionPolicy:val('permissionPolicy'),maxConcurrency:Number(val('maxConcurrency'))})});load()}}
function renderAgents(m){app.innerHTML=card('Agents','<table><tr><th>ID</th><th>Name</th><th>Status</th><th>Actions</th></tr>'+(m?.agents||[]).map(a=>'<tr><td><b>'+esc(a.id)+'</b></td><td>'+esc(a.name)+'</td><td>'+(a.installed?'● installed':'○ missing')+' '+(a.updateAvailable?'↻ update':'✓ current')+'</td><td><button data-install="'+esc(a.id)+'">Install</button> <button data-update="'+esc(a.id)+'">Update</button></td></tr>').join('')+'</table>');document.querySelectorAll('[data-install]').forEach(b=>b.onclick=()=>agentAction('install',b.dataset.install));document.querySelectorAll('[data-update]').forEach(b=>b.onclick=()=>agentAction('update',b.dataset.update))}async function agentAction(action,id){await api('/api/agents/'+action,{method:'POST',body:JSON.stringify({id})});load()}
function renderRuns(m){app.innerHTML=card(active==='sessions'?'Sessions':'Runs','<table><tr><th>ID</th><th>Status</th><th>Goal</th><th>Created</th></tr>'+(m?.runs||[]).map(r=>'<tr><td>'+esc(r.id)+'</td><td>'+esc(r.status)+'</td><td>'+esc(r.goal)+'</td><td>'+esc(r.createdAt)+'</td></tr>').join('')+'</table>')}
async function renderFiles(){app.innerHTML=card('Files','<div class="row"><input id="path" value="'+esc(filesPath)+'"><button id="open">Open</button></div><div id="file"></div>');document.getElementById('open').onclick=()=>{filesPath=val('path');renderFiles()};const box=document.getElementById('file');try{const listing=await api('/api/files?path='+encodeURIComponent(filesPath));box.innerHTML='<div class="list">'+listing.entries.map(e=>'<button data-path="'+esc(e.path)+'">'+(e.type==='directory'?'▸':'·')+' '+esc(e.name)+'</button>').join('')+'</div>';box.querySelectorAll('[data-path]').forEach(b=>b.onclick=async()=>{const entry=listing.entries.find(e=>e.path===b.dataset.path);if(entry.type==='directory'){filesPath=entry.path;renderFiles()}else{const f=await api('/api/file?path='+encodeURIComponent(entry.path));box.innerHTML='<div class="row"><b>'+esc(entry.path)+'</b><button id="savefile">Save</button></div><textarea id="content">'+esc(f.content)+'</textarea>';document.getElementById('savefile').onclick=async()=>{await api('/api/file',{method:'PUT',body:JSON.stringify({path:entry.path,content:val('content')})});renderFiles()}}})}catch(e){box.innerHTML='<p class="err">'+esc(e.message)+'</p>'}}
function renderTerminal(){app.innerHTML=card('Terminal','<pre>'+esc(latest.terminal?.output||'')+'</pre><div class="row"><input id="cmd"><button id="run">Run</button><button id="clear">Clear</button><button id="stop">Stop</button></div><p class="muted">'+esc(latest.terminal?.status||'idle')+' · '+esc(latest.terminal?.cwd||'')+'</p>');document.getElementById('run').onclick=async()=>{const data=val('cmd');if(data){await api('/api/terminal',{method:'POST',body:JSON.stringify({action:'write',data:data+'\\n'})})}};document.getElementById('clear').onclick=()=>api('/api/terminal',{method:'POST',body:JSON.stringify({action:'clear'})});document.getElementById('stop').onclick=()=>api('/api/terminal',{method:'POST',body:JSON.stringify({action:'stop'})})}
renderTabs();load();const events=new EventSource('/api/events?token='+encodeURIComponent(token));events.addEventListener('state',e=>{latest={...latest,...JSON.parse(e.data)};render()});setInterval(load,5000);
</script></body></html>`;
}
