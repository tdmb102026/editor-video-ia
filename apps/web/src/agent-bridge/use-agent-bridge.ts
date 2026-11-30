"use client";

import { useEffect, useState } from "react";
import { createBridgeHandlers } from "./handlers";

/**
 * Connects the editor to the local MCP server (apps/mcp) over WebSocket so
 * Claude (or any MCP client) can drive the timeline. Reconnects forever with
 * a small backoff; does nothing visible when the server is not running.
 */
const DEFAULT_PORT = 4747;

export type AgentBridgeStatus = "disconnected" | "connected" | "working";

function resolveServerUrl(): string {
	const fromEnv = process.env.NEXT_PUBLIC_AGENT_BRIDGE_URL;
	if (fromEnv) return fromEnv.replace(/\/$/, "");
	return `http://127.0.0.1:${DEFAULT_PORT}`;
}

export function useAgentBridge(): AgentBridgeStatus {
	const [status, setStatus] = useState<AgentBridgeStatus>("disconnected");

	useEffect(() => {
		const serverUrl = resolveServerUrl();
		const wsUrl = `${serverUrl.replace(/^http/, "ws")}/bridge`;
		const handlers = createBridgeHandlers({ serverUrl });

		let socket: WebSocket | null = null;
		let stopped = false;
		let retryTimer: ReturnType<typeof setTimeout> | null = null;
		let pending = 0;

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

				const reply = (payload: Record<string, unknown>) => {
					if (socket?.readyState === WebSocket.OPEN) {
						socket.send(JSON.stringify({ id: message.id, ...payload }));
					}
				};

				const handler = handlers[message.tool];
				if (!handler) {
					reply({ ok: false, error: `Unknown tool "${message.tool}"` });
					return;
				}

				pending += 1;
				setStatus("working");
				try {
					const result = await handler(message.args ?? {});
					reply({ ok: true, result: result ?? null });
				} catch (error) {
					console.error(`[agent-bridge] ${message.tool} failed:`, error);
					reply({
						ok: false,
						error: error instanceof Error ? error.message : String(error),
					});
				} finally {
					pending -= 1;
					if (pending === 0) setStatus("connected");
				}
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
