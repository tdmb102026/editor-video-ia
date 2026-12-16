"use client";

import { isEmbedded, useAgentBridge } from "./use-agent-bridge";

/** Small badge that shows whether Claude (via the MCP server) is connected. */
export function AgentBridgeIndicator() {
	const status = useAgentBridge();
	if (status === "disconnected") return null;

	return (
		<div className="pointer-events-none fixed bottom-3 left-3 z-50 flex items-center gap-2 rounded-full border bg-background/90 px-3 py-1 text-xs text-muted-foreground shadow-sm">
			<span
				className={`size-2 rounded-full ${
					status === "working" ? "animate-pulse bg-amber-500" : "bg-emerald-500"
				}`}
			/>
			{status === "working" ? "La IA está editando…" : isEmbedded() ? "IA de Squadra conectada" : "Claude conectado"}
		</div>
	);
}
