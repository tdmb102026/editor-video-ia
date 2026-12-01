/**
 * Local bridge between the MCP server and the OpenCut editor running in the
 * browser. Listens on 127.0.0.1 only.
 *
 *   ws   /bridge          the editor connects here and executes tool calls
 *   GET  /files/:token    the editor downloads a local file registered by a tool
 *   POST /exports/:token  the editor uploads an exported video
 */
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Server, ServerWebSocket } from "bun";

type Pending = {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
};

type FileEntry = { path: string; mimeType: string; expiresAt: number };
type ExportEntry = {
	outputPath: string;
	resolve: (bytes: number) => void;
	reject: (error: Error) => void;
};

const CORS_HEADERS = {
	"Access-Control-Allow-Origin": "*",
	"Access-Control-Allow-Methods": "GET, POST, OPTIONS",
	"Access-Control-Allow-Headers": "*",
	"Access-Control-Allow-Private-Network": "true",
};

export class EditorBridge {
	private socket: ServerWebSocket<unknown> | null = null;
	private pending = new Map<string, Pending>();
	private files = new Map<string, FileEntry>();
	private exports = new Map<string, ExportEntry>();
	private server: Server | null = null;
	/** True when another copy owns the port: calls are relayed to it over HTTP. */
	public proxyMode = false;
	private takeoverTimer: ReturnType<typeof setInterval> | null = null;

	constructor(public readonly port: number) {}

	get url() {
		return `http://127.0.0.1:${this.port}`;
	}

	isConnected() {
		return this.socket !== null;
	}

	start(): boolean {
		try {
			this.server = Bun.serve({
				hostname: "127.0.0.1",
				port: this.port,
				fetch: (req, server) => this.handleHttp(req, server),
				websocket: {
					open: (ws) => {
						this.socket?.close(4000, "replaced by a newer editor tab");
						this.socket = ws;
						log("editor connected");
					},
					message: (_ws, raw) => this.handleMessage(String(raw)),
					close: (ws) => {
						if (this.socket === ws) {
							this.socket = null;
							log("editor disconnected");
						}
					},
				},
			});
			log(`bridge listening on ${this.url}`);
			if (this.proxyMode) log("took over the port, no longer relaying");
			this.proxyMode = false;
			if (this.takeoverTimer) clearInterval(this.takeoverTimer);
			this.takeoverTimer = null;
			return true;
		} catch (error) {
			// Another copy (e.g. another Claude chat) already owns the port.
			// Relay every call to it instead of failing.
			if (!this.proxyMode) {
				log(
					`port ${this.port} in use, relaying calls to the server already running there (${
						error instanceof Error ? error.message : String(error)
					})`,
				);
			}
			this.proxyMode = true;
			// If the copy that owns the port goes away, take its place.
			this.takeoverTimer ??= setInterval(() => this.start(), 5000);
			return false;
		}
	}

	stop() {
		if (this.takeoverTimer) clearInterval(this.takeoverTimer);
		this.server?.stop(true);
	}

	/** Runs a tool in the editor (directly or through the primary server). */
	async run(tool: string, args: Record<string, unknown>, timeoutMs = 60_000): Promise<unknown> {
		if (this.proxyMode) return this.relay("call", { tool, args, timeoutMs });
		return this.call(tool, args, timeoutMs);
	}

	/** Imports a local file into the editor. */
	async importFile(path: string, mimeType: string, args: Record<string, unknown>): Promise<unknown> {
		if (this.proxyMode) return this.relay("import", { path, mimeType, args });
		const token = this.registerFile(path, mimeType);
		return this.call("import_media", { ...args, token, mimeType }, 10 * 60_000);
	}

	/** Exports the project and writes it to outputPath. */
	async exportTo(outputPath: string, args: Record<string, unknown>): Promise<{ result: unknown; bytes: number }> {
		if (this.proxyMode) {
			return (await this.relay("export", { outputPath, args })) as { result: unknown; bytes: number };
		}
		const { token, done } = this.expectExport(outputPath);
		try {
			const result = await this.call("export_video", { ...args, token }, 60 * 60_000);
			return { result, bytes: await done };
		} catch (error) {
			this.cancelExport(token, error instanceof Error ? error : new Error(String(error)));
			throw error;
		}
	}

	private async relay(kind: string, body: Record<string, unknown>): Promise<unknown> {
		if (this.start()) {
			// The previous owner of the port is gone: we are the primary now,
			// but the editor needs a moment to reconnect to us.
			await new Promise((resolve) => setTimeout(resolve, 2500));
			if (kind === "call") return this.call(body.tool as string, body.args as Record<string, unknown>, body.timeoutMs as number);
			if (kind === "import") return this.importFile(body.path as string, body.mimeType as string, body.args as Record<string, unknown>);
			return this.exportTo(body.outputPath as string, body.args as Record<string, unknown>);
		}
		let response: Response;
		try {
			response = await fetch(`${this.url}/rpc/${kind}`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
		} catch (error) {
			throw new Error(
				`Port ${this.port} is busy but no OpenCut MCP server answers there. Close the program using that port. (${
					error instanceof Error ? error.message : String(error)
				})`,
			);
		}
		const payload = (await response.json().catch(() => null)) as
			| { ok: boolean; result?: unknown; error?: string }
			| null;
		if (!payload) throw new Error(`Port ${this.port} is used by another program, not the OpenCut MCP server.`);
		if (!payload.ok) throw new Error(payload.error ?? "Unknown error");
		return payload.result;
	}

	/** Sends a tool call to the editor and waits for its answer. */
	call(tool: string, args: Record<string, unknown>, timeoutMs = 60_000): Promise<unknown> {
		const socket = this.socket;
		if (!socket) {
			return Promise.reject(
				new Error(
					"The OpenCut editor is not connected. Open the editor in Chrome " +
						"(http://localhost:3000, then open a project) and keep the tab open. " +
						'A "Claude conectado" badge appears in the bottom-left corner when it is ready.',
				),
			);
		}
		const id = randomUUID();
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`The editor did not answer "${tool}" within ${Math.round(timeoutMs / 1000)}s.`));
			}, timeoutMs);
			this.pending.set(id, { resolve, reject, timer });
			socket.send(JSON.stringify({ id, tool, args }));
		});
	}

	/** Makes a local file downloadable by the editor for a limited time. */
	registerFile(path: string, mimeType: string): string {
		const token = randomUUID();
		this.files.set(token, { path, mimeType, expiresAt: Date.now() + 30 * 60_000 });
		return token;
	}

	/** Prepares a slot the editor will upload an exported video into. */
	expectExport(outputPath: string): { token: string; done: Promise<number> } {
		const token = randomUUID();
		let resolve!: (bytes: number) => void;
		let reject!: (error: Error) => void;
		const done = new Promise<number>((res, rej) => {
			resolve = res;
			reject = rej;
		});
		this.exports.set(token, { outputPath, resolve, reject });
		return { token, done };
	}

	cancelExport(token: string, error: Error) {
		const entry = this.exports.get(token);
		if (entry) {
			this.exports.delete(token);
			entry.reject(error);
		}
	}

	private handleMessage(raw: string) {
		let message: { id?: string; ok?: boolean; result?: unknown; error?: string; type?: string };
		try {
			message = JSON.parse(raw);
		} catch {
			return;
		}
		if (!message.id) return;
		const pending = this.pending.get(message.id);
		if (!pending) return;
		this.pending.delete(message.id);
		clearTimeout(pending.timer);
		if (message.ok) pending.resolve(message.result);
		else pending.reject(new Error(message.error ?? "Unknown editor error"));
	}

	private async handleHttp(req: Request, server: Server): Promise<Response | undefined> {
		const url = new URL(req.url);

		if (req.method === "OPTIONS") {
			return new Response(null, { status: 204, headers: CORS_HEADERS });
		}

		if (url.pathname === "/bridge") {
			if (server.upgrade(req)) return undefined;
			return new Response("Expected a WebSocket", { status: 400, headers: CORS_HEADERS });
		}

		if (url.pathname === "/health") {
			return Response.json({ ok: true, editorConnected: this.isConnected() }, { headers: CORS_HEADERS });
		}

		const rpcMatch = url.pathname.match(/^\/rpc\/(call|import|export)$/);
		if (rpcMatch && req.method === "POST") {
			// Only accept relays from local processes, never from web pages.
			if (req.headers.get("origin")) {
				return Response.json({ ok: false, error: "Forbidden" }, { status: 403 });
			}
			try {
				const body = (await req.json()) as Record<string, any>;
				let result: unknown;
				if (rpcMatch[1] === "call") result = await this.call(body.tool, body.args ?? {}, body.timeoutMs);
				else if (rpcMatch[1] === "import") result = await this.importFile(body.path, body.mimeType, body.args ?? {});
				else result = await this.exportTo(body.outputPath, body.args ?? {});
				return Response.json({ ok: true, result });
			} catch (error) {
				return Response.json({ ok: false, error: error instanceof Error ? error.message : String(error) });
			}
		}

		const fileMatch = url.pathname.match(/^\/files\/([\w-]+)$/);
		if (fileMatch && req.method === "GET") {
			const entry = this.files.get(fileMatch[1]);
			if (!entry || entry.expiresAt < Date.now()) {
				return new Response("Not found", { status: 404, headers: CORS_HEADERS });
			}
			return new Response(Bun.file(entry.path), {
				headers: { ...CORS_HEADERS, "Content-Type": entry.mimeType },
			});
		}

		const exportMatch = url.pathname.match(/^\/exports\/([\w-]+)$/);
		if (exportMatch && req.method === "POST") {
			const entry = this.exports.get(exportMatch[1]);
			if (!entry) return new Response("Not found", { status: 404, headers: CORS_HEADERS });
			this.exports.delete(exportMatch[1]);
			try {
				const data = new Uint8Array(await req.arrayBuffer());
				await mkdir(dirname(entry.outputPath), { recursive: true });
				await writeFile(entry.outputPath, data);
				entry.resolve(data.byteLength);
				return new Response("ok", { headers: CORS_HEADERS });
			} catch (error) {
				const err = error instanceof Error ? error : new Error(String(error));
				entry.reject(err);
				return new Response(err.message, { status: 500, headers: CORS_HEADERS });
			}
		}

		return new Response("Not found", { status: 404, headers: CORS_HEADERS });
	}
}

/** stdout belongs to the MCP protocol, so all logs go to stderr. */
export function log(message: string) {
	console.error(`[opencut-mcp] ${message}`);
}
