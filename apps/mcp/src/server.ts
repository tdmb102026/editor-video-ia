#!/usr/bin/env bun
/**
 * OpenCut MCP server.
 *
 * Exposes video-editing tools over MCP (stdio) and forwards each call to the
 * OpenCut editor open in the browser through a local WebSocket bridge.
 *
 * Run:   bun run apps/mcp/src/server.ts
 * Env:   OPENCUT_MCP_PORT (default 4747)
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { EditorBridge, log } from "./bridge";
import { listMediaFiles, mimeTypeFor, resolveUserPath } from "./files";
import { existsSync, statSync } from "node:fs";
import { basename, extname } from "node:path";

const PORT = Number(process.env.OPENCUT_MCP_PORT ?? 4747);
const bridge = new EditorBridge(PORT);
bridge.start();

const server = new McpServer(
	{ name: "opencut", version: "0.1.0" },
	{
		instructions: [
			"You control the OpenCut video editor (a CapCut-like editor) open in the user's browser.",
			"The user usually speaks Spanish and edits short videos: Reels, TikTok and ads.",
			"Workflow: call get_timeline first to see clips, ids and times (all times are in seconds).",
			"For vertical videos call set_format with 9:16 before adding text.",
			"To remove silences or mistakes, call transcribe, decide which ranges to drop, then call delete_range for each range from the END of the video backwards so earlier times stay valid.",
			"Every edit can be undone with undo. Call export_video only when the user asks for the final file.",
		].join("\n"),
	},
);

type Json = Record<string, unknown>;

function ok(result: unknown) {
	return { content: [{ type: "text" as const, text: JSON.stringify(result ?? { ok: true }, null, 2) }] };
}

function fail(error: unknown) {
	return {
		isError: true,
		content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }],
	};
}

async function forward(tool: string, args: Json, timeoutMs?: number) {
	try {
		return ok(await bridge.call(tool, args, timeoutMs));
	} catch (error) {
		return fail(error);
	}
}

const seconds = (description: string) => z.number().min(0).describe(description);
const textStyle = {
	color: z.string().optional().describe("Text color as hex, e.g. #ffffff or #ffe600"),
	fontSize: z.number().min(1).max(40).optional().describe("Font size (5 = subtitle, 8-10 = big title)"),
	fontFamily: z.string().optional().describe("Google font name, e.g. Montserrat, Bebas Neue, Arial"),
	bold: z.boolean().optional(),
	backgroundColor: z
		.string()
		.optional()
		.describe("Box color behind the text as hex (e.g. #000000). Empty string removes the box."),
	position: z.enum(["top", "middle", "bottom"]).optional(),
};

// --- Inspect -----------------------------------------------------------------

server.registerTool(
	"get_timeline",
	{
		description:
			"Get the open project: canvas size, total duration, playhead, every track with its clips (id, type, start, end, text) and the imported media.",
		inputSchema: {},
	},
	() => forward("get_timeline", {}),
);

server.registerTool(
	"list_media_files",
	{
		description:
			"List video, audio and image files on the user's computer, newest first. Defaults to the Videos, Downloads, Desktop, Music and Pictures folders.",
		inputSchema: {
			folder: z.string().optional().describe("Folder to search, e.g. C:\\Users\\me\\Videos or ~/Downloads"),
			kind: z.enum(["video", "audio", "image", "all"]).optional(),
			limit: z.number().int().min(1).max(200).optional(),
		},
	},
	async ({ folder, kind, limit }) => {
		try {
			return ok(await listMediaFiles({ folder, kind: kind ?? "all", limit: limit ?? 40 }));
		} catch (error) {
			return fail(error);
		}
	},
);

server.registerTool(
	"transcribe",
	{
		description:
			"Transcribe the timeline audio with Whisper (runs locally in the browser) and return segments with start/end times. Use it to find silences, filler words or bad takes. The first run downloads the model and can take a few minutes.",
		inputSchema: {
			language: z.string().optional().describe('Language code like "es" or "en". Default: auto'),
		},
	},
	({ language }) => forward("transcribe", { language }, 15 * 60_000),
);

// --- Media -------------------------------------------------------------------

server.registerTool(
	"import_media",
	{
		description:
			"Import a video, audio or image file from the user's computer. By default it is also placed on the timeline: videos/images on the main track, audio (music, voice-over) on an audio track.",
		inputSchema: {
			path: z.string().describe("Absolute path of the file"),
			start: seconds("Where to place it on the timeline. Default: at the end of the timeline").optional(),
			duration: seconds("Duration for images (default 5s)").optional(),
			addToTimeline: z.boolean().optional().describe("false = only add it to the media library"),
		},
	},
	async ({ path, start, duration, addToTimeline }) => {
		const fullPath = resolveUserPath(path);
		if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
			return fail(`File not found: ${fullPath}`);
		}
		const mimeType = mimeTypeFor(fullPath);
		if (!mimeType) return fail(`Unsupported file type: ${extname(fullPath) || fullPath}`);
		const token = bridge.registerFile(fullPath, mimeType);
		return forward(
			"import_media",
			{ token, name: basename(fullPath), mimeType, start, duration, addToTimeline },
			10 * 60_000,
		);
	},
);

// --- Text & captions -----------------------------------------------------------

server.registerTool(
	"add_text",
	{
		description: "Add a text/title on a new text track (hooks, titles, calls to action).",
		inputSchema: {
			text: z.string(),
			start: seconds("Start time. Default: playhead").optional(),
			duration: seconds("How long it stays on screen. Default 3s").optional(),
			...textStyle,
		},
	},
	(args) => forward("add_text", args),
);

server.registerTool(
	"update_text",
	{
		description: "Change the content or style of an existing text element.",
		inputSchema: {
			elementId: z.string(),
			text: z.string().optional(),
			color: textStyle.color,
			fontSize: textStyle.fontSize,
			fontFamily: textStyle.fontFamily,
			bold: textStyle.bold,
			backgroundColor: textStyle.backgroundColor,
		},
	},
	(args) => forward("update_text", args),
);

server.registerTool(
	"auto_captions",
	{
		description:
			"Generate automatic subtitles from the timeline audio (Whisper, local) and add them as a text track. Styles: tiktok (big, centered), clasico (bottom with dark box), anuncio (yellow with black box). The first run downloads the model.",
		inputSchema: {
			language: z.string().optional().describe('Language code like "es". Default: auto'),
			style: z.enum(["tiktok", "clasico", "anuncio"]).optional(),
			uppercase: z.boolean().optional(),
			...textStyle,
		},
	},
	(args) => forward("auto_captions", args, 15 * 60_000),
);

// --- Cutting -------------------------------------------------------------------

server.registerTool(
	"split",
	{
		description: "Split clips at a time. Without elementIds it splits every clip that crosses that time.",
		inputSchema: {
			time: seconds("Time to cut at"),
			elementIds: z.array(z.string()).optional(),
		},
	},
	(args) => forward("split", args),
);

server.registerTool(
	"delete_range",
	{
		description:
			"Remove a section of the video between start and end on all tracks (e.g. a silence or a mistake). With ripple=true (default) everything after it moves left so no gap remains. One undo reverts it.",
		inputSchema: {
			start: seconds("Start of the part to remove"),
			end: seconds("End of the part to remove"),
			ripple: z.boolean().optional(),
		},
	},
	(args) => forward("delete_range", args),
);

server.registerTool(
	"delete_elements",
	{
		description: "Delete whole clips/texts by id (no ripple).",
		inputSchema: { elementIds: z.array(z.string()).min(1) },
	},
	(args) => forward("delete_elements", args),
);

server.registerTool(
	"move_element",
	{
		description: "Move a clip or text to a new start time on its track.",
		inputSchema: { elementId: z.string(), start: seconds("New start time") },
	},
	(args) => forward("move_element", args),
);

server.registerTool(
	"set_duration",
	{
		description: "Change how long a text, image or sticker stays on screen.",
		inputSchema: { elementId: z.string(), duration: seconds("New duration") },
	},
	(args) => forward("set_duration", args),
);

// --- Audio -----------------------------------------------------------------------

server.registerTool(
	"set_volume",
	{
		description:
			"Set the volume of a video or audio clip in decibels (0 = original, -12 = background music level, -60 = silent) or mute it.",
		inputSchema: {
			elementId: z.string(),
			volumeDb: z.number().min(-60).max(20).optional(),
			muted: z.boolean().optional(),
		},
	},
	(args) => forward("set_volume", args),
);

// --- Project -----------------------------------------------------------------------

server.registerTool(
	"set_format",
	{
		description: "Change the video format: 9:16 (Reels/TikTok/Stories), 4:5 (feed ad), 1:1, 16:9 (YouTube), 4:3.",
		inputSchema: { aspect: z.enum(["9:16", "4:5", "1:1", "16:9", "4:3"]) },
	},
	(args) => forward("set_format", args),
);

server.registerTool(
	"playback",
	{
		description: "Control the preview: play, pause or seek to a time so the user can watch a part.",
		inputSchema: {
			action: z.enum(["play", "pause", "seek"]),
			time: seconds("Time for seek").optional(),
		},
	},
	({ action, time }) =>
		action === "seek" ? forward("seek", { time: time ?? 0 }) : forward(action, {}),
);

server.registerTool(
	"undo",
	{ description: "Undo the last edit.", inputSchema: {} },
	() => forward("undo", {}),
);

server.registerTool(
	"redo",
	{ description: "Redo the last undone edit.", inputSchema: {} },
	() => forward("redo", {}),
);

server.registerTool(
	"export_video",
	{
		description:
			"Render the final video and save it on the user's computer. Can take several minutes for long videos.",
		inputSchema: {
			outputPath: z
				.string()
				.describe("Where to save it, e.g. C:\\Users\\me\\Videos\\reel-final.mp4"),
			format: z.enum(["mp4", "webm"]).optional(),
			quality: z.enum(["low", "medium", "high", "very_high"]).optional(),
		},
	},
	async ({ outputPath, format, quality }) => {
		const fmt = format ?? (extname(outputPath).toLowerCase() === ".webm" ? "webm" : "mp4");
		let fullPath = resolveUserPath(outputPath);
		if (!extname(fullPath)) fullPath += `.${fmt}`;
		const { token, done } = bridge.expectExport(fullPath);
		try {
			const result = (await bridge.call(
				"export_video",
				{ token, format: fmt, quality: quality ?? "high" },
				60 * 60_000,
			)) as Json;
			const bytes = await done;
			return ok({ ...result, savedTo: fullPath, sizeMB: Math.round((bytes / 1024 / 1024) * 10) / 10 });
		} catch (error) {
			bridge.cancelExport(token, error instanceof Error ? error : new Error(String(error)));
			return fail(error);
		}
	},
);

const transport = new StdioServerTransport();
await server.connect(transport);
log("MCP server ready (stdio)");

const shutdown = () => {
	bridge.stop();
	process.exit(0);
};
process.stdin.on("close", shutdown);
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
