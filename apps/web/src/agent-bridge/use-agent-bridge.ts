"use client";

import { useEffect, useState } from "react";
import { createBridgeHandlers, type BridgeHandler } from "./handlers";

/**
 * Connects the editor to whoever drives it with AI:
 * - Inside Squadra (the editor is in an iframe): tool calls arrive with postMessage from the parent page.
 * - Standalone: the local MCP server (apps/mcp) over WebSocket, so Claude Desktop / Claude Code can drive it.
 */
const DEFAULT_PORT = 4747;

export type AgentBridgeStatus = "disconnected" | "connected" | "working";

/** Pages allowed to drive the editor when it is embedded. */
const SQUADRA_ORIGINS = [/^https:\/\/(www\.)?squadraec\.com$/, /^https:\/\/squadra[\w-]*\.vercel\.app$/, /^http:\/\/localhost(:\d+)?$/];
export const isEmbedded = () => typeof window !== "undefined" && window.parent !== window;

function resolveServerUrl(): string {
	const fromEnv = process.env.NEXT_PUBLIC_AGENT_BRIDGE_URL;
	if (fromEnv) return fromEnv.replace(/\/$/, "");
	return `http://127.0.0.1:${DEFAULT_PORT}`;
}

async function runTool(
	handlers: Record<string, BridgeHandler>,
	tool: string,
	args: Record<string, unknown>,
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
	const handler = handlers[tool];
	if (!handler) return { ok: false, error: `Unknown tool "${tool}"` };
	try {
		const result = await handler(args);
		return { ok: true, result: result ?? null };
	} catch (error) {
		console.error(`[agent-bridge] ${tool} failed:`, error);
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

export function useAgentBridge(): AgentBridgeStatus {
	const [status, setStatus] = useState<AgentBridgeStatus>("disconnected");

	useEffect(() => {
		const serverUrl = resolveServerUrl();
		const handlers = createBridgeHandlers({ serverUrl });
		let pending = 0;
		const track = async <T,>(work: () => Promise<T>) => {
			pending += 1;
			setStatus("working");
			try {
				return await work();
			} finally {
				pending -= 1;
				if (pending === 0) setStatus("connected");
			}
		};

		if (isEmbedded()) {
			let parentOrigin: string | null = null;
			const onMessage = async (event: MessageEvent) => {
				if (event.source !== window.parent || !SQUADRA_ORIGINS.some((r) => r.test(event.origin))) return;
				const msg = event.data as { type?: string; id?: string; tool?: string; args?: Record<string, unknown> };
				if (msg?.type === "squadra:hola") {
					parentOrigin = event.origin;
					setStatus("connected");
					window.parent.postMessage({ type: "squadra:listo" }, event.origin);
					return;
				}
				if (msg?.type !== "squadra:tool" || !msg.id || !msg.tool) return;
				parentOrigin = event.origin;
				const reply = await track(() => runTool(handlers, msg.tool!, msg.args ?? {}));
				const buffer = (reply.result as { buffer?: unknown } | null)?.buffer;
				window.parent.postMessage({ type: "squadra:result", id: msg.id, ...reply }, event.origin, buffer instanceof ArrayBuffer ? [buffer] : []);
			};
			window.addEventListener("message", onMessage);
			// Avisa al padre (cualquier origen permitido lo escucha) que el editor ya cargó.
			window.parent.postMessage({ type: "squadra:listo" }, "*");
			return () => {
				window.removeEventListener("message", onMessage);
				void parentOrigin;
			};
		}

		const wsUrl = `${serverUrl.replace(/^http/, "ws")}/bridge`;
		let socket: WebSocket | null = null;
		let stopped = false;
		let retryTimer: ReturnType<typeof setTimeout> | null = null;

		const connect = () => {
			if (stopped) return;
			socket = new WebSocket(wsUrl);

			socket.onopen = () => {
				setStatus("connected");
				socket?.send(JSON.stringify({ type: "hello", app: "opencut" }));
			};

			socket.onmessage = async (event) => {
				let message: { id?: string; tool?: string; args?: Record<string, unknown> };
				try {
					message = JSON.parse(String(event.data));
				} catch {
					return;
				}
				if (!message.id || !message.tool) return;
				const reply = await track(() => runTool(handlers, message.tool!, message.args ?? {}));
				if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ id: message.id, ...reply }));
			};

			socket.onclose = () => {
				setStatus("disconnected");
				socket = null;
				if (!stopped) retryTimer = setTimeout(connect, 2000);
			};

			socket.onerror = () => {
				socket?.close();
			};
		};

		connect();

		return () => {
			stopped = true;
			if (retryTimer) clearTimeout(retryTimer);
			socket?.close();
		};
	}, []);

	return status;
}
