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
	public startError: string | null = null;

	constructor(public readonly port: number) {}

	get url() {
		return `http://127.0.0.1:${this.port}`;
	}

	isConnected() {
		return this.socket !== null;
	}

	start() {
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
		} catch (error) {
			this.startError =
				`Could not open port ${this.port}. Is another copy of the OpenCut MCP server already running? ` +
				`(${error instanceof Error ? error.message : String(error)})`;
			log(this.startError);
		}
	}

	stop() {
		this.server?.stop(true);
	}

	/** Sends a tool call to the editor and waits for its answer. */
	call(tool: string, args: Record<string, unknown>, timeoutMs = 60_000): Promise<unknown> {
		if (this.startError) return Promise.reject(new Error(this.startError));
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
