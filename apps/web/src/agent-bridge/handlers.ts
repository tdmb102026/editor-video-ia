/**
 * Agent bridge handlers.
 *
 * Each handler receives JSON arguments from the local MCP server
 * (apps/mcp) and drives the editor through EditorCore, the same way the UI
 * does. All times exchanged with the agent are in seconds.
 */
import { EditorCore } from "@/core";
import { BatchCommand } from "@/commands";
import { AddMediaAssetCommand } from "@/commands/media";
import {
	UpsertKeyframeCommand,
	AddTrackCommand,
	DeleteElementsCommand,
	InsertElementCommand,
	SplitElementsCommand,
	UpdateElementsCommand,
} from "@/commands/timeline";
import { TracksSnapshotCommand } from "@/commands/timeline/tracks-snapshot";
import { processMediaAssets } from "@/media/processing";
import { buildElementFromMedia } from "@/timeline/element-utils";
import { buildConstantRetime, clampRetimeRate } from "@/retime";
import { DEFAULT_NEW_ELEMENT_DURATION } from "@/timeline/creation";
import { buildSubtitleTextElement } from "@/subtitles/build-subtitle-text-element";
import type { SubtitleCue, SubtitleStyleOverrides } from "@/subtitles/types";
import { extractTimelineAudio } from "@/media/mediabunny";
import { decodeAudioToFloat32 } from "@/media/audio";
import { DEFAULT_TRANSCRIPTION_SAMPLE_RATE } from "@/transcription/audio";
import { transcriptionService } from "@/services/transcription/service";
import { buildCaptionChunks } from "@/transcription/caption";
import type { TranscriptionLanguage } from "@/transcription/types";
import type { ExportFormat, ExportQuality } from "@/export";
import type {
	SceneTracks,
	TimelineElement,
	TimelineTrack,
} from "@/timeline/types";
import {
	mediaTimeFromSeconds,
	mediaTimeToSeconds,
	type MediaTime,
} from "@/wasm";

export type BridgeArgs = Record<string, unknown>;
export type BridgeHandler = (args: BridgeArgs) => Promise<unknown> | unknown;

export interface BridgeContext {
	/** Base URL of the local MCP server, e.g. http://127.0.0.1:4747 */
	serverUrl: string;
}

const editor = () => EditorCore.getInstance();

/**
 * OpenCut adopts the size of the first imported video as the canvas size.
 * When the agent chose a format explicitly (set_format) we keep it.
 */
let lockedCanvas: { projectId: string; width: number; height: number } | null = null;

async function restoreLockedCanvas() {
	const project = editor().project.getActiveOrNull();
	if (!project || !lockedCanvas || lockedCanvas.projectId !== project.metadata.id) return;
	const { width, height } = project.settings.canvasSize;
	if (width === lockedCanvas.width && height === lockedCanvas.height) return;
	await editor().project.updateSettings({
		settings: { canvasSize: { width: lockedCanvas.width, height: lockedCanvas.height } },
		pushHistory: false,
	});
}

const toTime = (seconds: number): MediaTime =>
	mediaTimeFromSeconds({ seconds: Math.max(0, seconds) });
const toSeconds = (time: number): number =>
	Math.round(mediaTimeToSeconds({ time: time as MediaTime }) * 1000) / 1000;

function num(args: BridgeArgs, key: string, fallback?: number): number {
	const value = args[key];
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() !== "" && !Number.isNaN(Number(value))) {
		return Number(value);
	}
	if (fallback !== undefined) return fallback;
	throw new Error(`Missing numeric argument "${key}"`);
}

function str(args: BridgeArgs, key: string, fallback?: string): string {
	const value = args[key];
	if (typeof value === "string" && value !== "") return value;
	if (fallback !== undefined) return fallback;
	throw new Error(`Missing argument "${key}"`);
}

function requireProject() {
	const project = editor().project.getActiveOrNull();
	if (!project) {
		throw new Error(
			"No project is open in OpenCut. Open or create a project in the editor first.",
		);
	}
	return project;
}

function allTracks(tracks: SceneTracks): TimelineTrack[] {
	return [...tracks.overlay, tracks.main, ...tracks.audio];
}

function currentTracks(): SceneTracks {
	return editor().scenes.getActiveScene().tracks;
}

function findElement(elementId: string) {
	for (const track of allTracks(currentTracks())) {
		const element = (track.elements as TimelineElement[]).find(
			(el) => el.id === elementId,
		);
		if (element) return { track, element };
	}
	throw new Error(`Element "${elementId}" not found. Call get_timeline to see ids.`);
}

/**
 * Runs several commands as one undoable step: each command mutates the
 * timeline directly, then a single snapshot entry is pushed to history.
 */
function runAsSingleUndoStep(fn: () => void) {
	const before = currentTracks();
	fn();
	const after = currentTracks();
	if (before === after) return;
	editor().command.execute({
		command: new TracksSnapshotCommand({ before, after }),
	});
}

function describeElement(element: TimelineElement) {
	const params = (element as { params?: Record<string, unknown> }).params ?? {};
	const base: Record<string, unknown> = {
		id: element.id,
		type: element.type,
		name: element.name,
		start: toSeconds(element.startTime),
		end: toSeconds(element.startTime + element.duration),
		duration: toSeconds(element.duration),
	};
	if (element.type === "text") base.text = params.content;
	if ("mediaId" in element) base.mediaId = (element as { mediaId?: string }).mediaId;
	if (typeof params.volume === "number") base.volumeDb = params.volume;
	if (params.muted === true) base.muted = true;
	return base;
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

const getTimeline: BridgeHandler = () => {
	const project = requireProject();
	const tracks = currentTracks();
	const describeTrack = (track: TimelineTrack, role: string) => ({
		id: track.id,
		role,
		type: track.type,
		name: track.name,
		muted: "muted" in track ? track.muted : undefined,
		hidden: "hidden" in track ? track.hidden : undefined,
		elements: (track.elements as TimelineElement[])
			.slice()
			.sort((a, b) => a.startTime - b.startTime)
			.map(describeElement),
	});

	return {
		project: {
			id: project.metadata.id,
			name: project.metadata.name,
			canvas: project.settings.canvasSize,
			fps: project.settings.fps,
		},
		totalDuration: toSeconds(editor().timeline.getTotalDuration()),
		playhead: toSeconds(editor().playback.getCurrentTime()),
		isPlaying: editor().playback.getIsPlaying(),
		tracks: [
			...tracks.overlay.map((t) => describeTrack(t, "overlay")),
			describeTrack(tracks.main, "main"),
			...tracks.audio.map((t) => describeTrack(t, "audio")),
		],
		media: editor()
			.media.getAssets()
			.map((asset) => ({
				id: asset.id,
				name: asset.name,
				type: asset.type,
				duration: asset.duration,
				width: asset.width,
				height: asset.height,
			})),
	};
};

const importMedia =
	(ctx: BridgeContext): BridgeHandler =>
	async (args) => {
		const project = requireProject();
		const token = args.file instanceof Blob ? "" : str(args, "token");
		const name = str(args, "name");
		const mimeType = str(args, "mimeType");
		const addToTimeline = args.addToTimeline !== false;

		// Dentro de Squadra el archivo llega directo con la llamada; con el MCP local se baja por token.
		let blob: Blob;
		if (args.file instanceof Blob) blob = args.file;
		else {
			const response = await fetch(`${ctx.serverUrl}/files/${token}`);
			if (!response.ok) {
				throw new Error(`Could not read file from MCP server (${response.status})`);
			}
			blob = await response.blob();
		}
		const file = new File([blob], name, { type: mimeType });

		const [asset] = await processMediaAssets({ files: [file] });
		if (!asset) throw new Error(`Unsupported or unreadable file: ${name}`);

		const addMediaCmd = new AddMediaAssetCommand({
			projectId: project.metadata.id,
			asset,
		});
		const assetId = addMediaCmd.getAssetId();

		if (!addToTimeline) {
			editor().command.execute({ command: addMediaCmd });
			return { mediaId: assetId, name: asset.name, type: asset.type, duration: asset.duration };
		}

		const startTime =
			args.start === undefined || args.start === null
				? editor().timeline.getTotalDuration()
				: toTime(num(args, "start"));
		const duration =
			asset.duration != null
				? mediaTimeFromSeconds({ seconds: asset.duration })
				: args.duration != null
					? toTime(num(args, "duration"))
					: DEFAULT_NEW_ELEMENT_DURATION;

		const element = buildElementFromMedia({
			mediaId: assetId,
			mediaType: asset.type,
			name: asset.name,
			duration,
			startTime,
			buffer:
				asset.type === "audio"
					? new AudioBuffer({ length: 1, sampleRate: 44100 })
					: undefined,
		});
		const trackType = asset.type === "audio" ? "audio" : "video";
		const insertCmd = new InsertElementCommand({
			element,
			placement: { mode: "auto", trackType },
		});
		editor().command.execute({
			command: new BatchCommand([addMediaCmd, insertCmd]),
		});
		await restoreLockedCanvas();

		return {
			mediaId: assetId,
			name: asset.name,
			type: asset.type,
			start: toSeconds(startTime),
			duration: toSeconds(duration),
		};
	};

const POSITION_TO_PLACEMENT: Record<string, SubtitleStyleOverrides["placement"]> = {
	top: { verticalAlign: "top", marginVerticalRatio: 0.1 },
	middle: { verticalAlign: "middle" },
	bottom: { verticalAlign: "bottom", marginVerticalRatio: 0.12 },
};

function buildStyle(args: BridgeArgs, defaults: SubtitleStyleOverrides): SubtitleStyleOverrides {
	const background =
		typeof args.backgroundColor === "string" && args.backgroundColor !== ""
			? { enabled: true, color: args.backgroundColor, cornerRadius: 20 }
			: defaults.background;
	return {
		...defaults,
		fontSize: args.fontSize != null ? num(args, "fontSize") : defaults.fontSize,
		color: typeof args.color === "string" ? args.color : defaults.color,
		fontFamily: typeof args.fontFamily === "string" ? args.fontFamily : defaults.fontFamily,
		fontWeight:
			args.bold === undefined ? defaults.fontWeight : args.bold ? "bold" : "normal",
		background,
		placement:
			typeof args.position === "string" && POSITION_TO_PLACEMENT[args.position]
				? POSITION_TO_PLACEMENT[args.position]
				: defaults.placement,
	};
}

function insertTextCues(cues: SubtitleCue[]): { trackId: string; elementIds: string[] } {
	const canvasSize = requireProject().settings.canvasSize;
	const addTrack = new AddTrackCommand({ type: "text", index: 0 });
	const trackId = addTrack.getTrackId();
	const inserts = cues.map(
		(cue, index) =>
			new InsertElementCommand({
				placement: { mode: "explicit", trackId },
				element: buildSubtitleTextElement({ index, caption: cue, canvasSize }),
			}),
	);
	editor().command.execute({ command: new BatchCommand([addTrack, ...inserts]) });
	const track = currentTracks().overlay.find((t) => t.id === trackId);
	return { trackId, elementIds: track ? track.elements.map((e) => e.id) : [] };
}

const addText: BridgeHandler = (args) => {
	requireProject();
	const text = str(args, "text");
	const start = num(args, "start", toSeconds(editor().playback.getCurrentTime()));
	const duration = num(args, "duration", 3);
	const style = buildStyle(args, {
		fontSize: 8,
		color: "#ffffff",
		fontWeight: "bold",
		placement: POSITION_TO_PLACEMENT.middle,
	});
	const result = insertTextCues([{ text, startTime: start, duration, style }]);
	const track = currentTracks().overlay.find((t) => t.id === result.trackId);
	if (track) {
		editor().timeline.updateElements({
			updates: result.elementIds.map((elementId) => ({
				trackId: track.id,
				elementId,
				patch: { name: text.slice(0, 40) },
			})),
			pushHistory: false,
		});
	}
	return { ...result, start, end: start + duration };
};

const CAPTION_STYLES: Record<string, SubtitleStyleOverrides> = {
	// Classic subtitles at the bottom.
	clasico: {
		fontSize: 5,
		color: "#ffffff",
		fontWeight: "bold",
		background: { enabled: true, color: "#000000b3", cornerRadius: 12 },
		placement: POSITION_TO_PLACEMENT.bottom,
	},
	// Big bold captions, typical for Reels / TikTok.
	tiktok: {
		fontSize: 9,
		color: "#ffffff",
		fontWeight: "bold",
		background: { enabled: false, color: "#000000" },
		placement: { verticalAlign: "middle", marginVerticalRatio: 0.3 },
	},
	// Yellow highlight style for ads.
	anuncio: {
		fontSize: 8,
		color: "#ffe600",
		fontWeight: "bold",
		background: { enabled: true, color: "#000000", cornerRadius: 16 },
		placement: { verticalAlign: "bottom", marginVerticalRatio: 0.22 },
	},
};

const autoCaptions: BridgeHandler = async (args) => {
	requireProject();
	const language = (typeof args.language === "string" ? args.language : "auto") as
		| TranscriptionLanguage
		| "auto";
	const styleName = typeof args.style === "string" ? args.style : "tiktok";
	const baseStyle = CAPTION_STYLES[styleName] ?? CAPTION_STYLES.tiktok;
	const style = buildStyle(args, baseStyle);

	const audioBlob = await extractTimelineAudio({
		tracks: currentTracks(),
		mediaAssets: editor().media.getAssets(),
		totalDuration: editor().timeline.getTotalDuration(),
	});
	const { samples } = await decodeAudioToFloat32({
		audioBlob,
		sampleRate: DEFAULT_TRANSCRIPTION_SAMPLE_RATE,
	});
	const result = await transcriptionService.transcribe({
		audioData: samples,
		language: language === "auto" ? undefined : language,
	});
	const chunks = buildCaptionChunks({ segments: result.segments });
	if (chunks.length === 0) {
		throw new Error("No speech was detected in the timeline audio.");
	}
	const cues: SubtitleCue[] = chunks.map((chunk) => ({
		...chunk,
		text: args.uppercase === true ? chunk.text.toUpperCase() : chunk.text,
		style,
	}));
	const inserted = insertTextCues(cues);
	return {
		trackId: inserted.trackId,
		captionCount: cues.length,
		transcript: result.segments.map((s) => ({
			start: Math.round(s.start * 100) / 100,
			end: Math.round(s.end * 100) / 100,
			text: s.text.trim(),
		})),
	};
};

const transcribe: BridgeHandler = async (args) => {
	requireProject();
	const language = typeof args.language === "string" ? args.language : "auto";
	const audioBlob = await extractTimelineAudio({
		tracks: currentTracks(),
		mediaAssets: editor().media.getAssets(),
		totalDuration: editor().timeline.getTotalDuration(),
	});
	const { samples } = await decodeAudioToFloat32({
		audioBlob,
		sampleRate: DEFAULT_TRANSCRIPTION_SAMPLE_RATE,
	});
	const result = await transcriptionService.transcribe({
		audioData: samples,
		language:
			language === "auto" ? undefined : (language as TranscriptionLanguage),
	});
	return {
		segments: result.segments.map((s) => ({
			start: Math.round(s.start * 100) / 100,
			end: Math.round(s.end * 100) / 100,
			text: s.text.trim(),
		})),
	};
};

function elementsCrossing(time: MediaTime, tracks: SceneTracks) {
	const refs: { trackId: string; elementId: string }[] = [];
	for (const track of allTracks(tracks)) {
		for (const el of track.elements as TimelineElement[]) {
			if (time > el.startTime && time < el.startTime + el.duration) {
				refs.push({ trackId: track.id, elementId: el.id });
			}
		}
	}
	return refs;
}

function refsFor(ids: unknown): { trackId: string; elementId: string }[] | null {
	if (!Array.isArray(ids) || ids.length === 0) return null;
	return ids.map((id) => {
		const { track } = findElement(String(id));
		return { trackId: track.id, elementId: String(id) };
	});
}

const split: BridgeHandler = (args) => {
	requireProject();
	const time = toTime(num(args, "time"));
	const refs = refsFor(args.elementIds) ?? elementsCrossing(time, currentTracks());
	if (refs.length === 0) throw new Error("No clip crosses that time.");
	const right = editor().timeline.splitElements({ elements: refs, splitTime: time });
	return { splitCount: refs.length, newRightSideIds: right.map((r) => r.elementId) };
};

const deleteElements: BridgeHandler = (args) => {
	requireProject();
	const refs = refsFor(args.elementIds);
	if (!refs) throw new Error("elementIds is required.");
	editor().timeline.deleteElements({ elements: refs });
	return { deleted: refs.length };
};

/**
 * Removes the section between start and end on every track. With ripple
 * (default) everything after the cut moves left to close the gap.
 */
const deleteRange: BridgeHandler = (args) => {
	requireProject();
	const startS = num(args, "start");
	const endS = num(args, "end");
	if (endS <= startS) throw new Error("end must be greater than start.");
	const ripple = args.ripple !== false;
	const start = toTime(startS);
	const end = toTime(endS);
	const gap = end - start;

	let removed = 0;
	runAsSingleUndoStep(() => {
		for (const time of [start, end]) {
			const refs = elementsCrossing(time, currentTracks());
			if (refs.length > 0) {
				new SplitElementsCommand({ elements: refs, splitTime: time }).execute();
			}
		}

		const toDelete: { trackId: string; elementId: string }[] = [];
		for (const track of allTracks(currentTracks())) {
			for (const el of track.elements as TimelineElement[]) {
				if (el.startTime >= start && el.startTime + el.duration <= end) {
					toDelete.push({ trackId: track.id, elementId: el.id });
				}
			}
		}
		removed = toDelete.length;
		if (toDelete.length > 0) {
			new DeleteElementsCommand({ elements: toDelete }).execute();
		}

		if (ripple) {
			const updates: {
				trackId: string;
				elementId: string;
				patch: Partial<TimelineElement>;
			}[] = [];
			for (const track of allTracks(currentTracks())) {
				for (const el of track.elements as TimelineElement[]) {
					if (el.startTime >= end) {
						updates.push({
							trackId: track.id,
							elementId: el.id,
							patch: { startTime: (el.startTime - gap) as MediaTime },
						});
					}
				}
			}
			if (updates.length > 0) {
				new UpdateElementsCommand({ updates }).execute();
			}
		}
	});

	return {
		removedClips: removed,
		removedSeconds: toSeconds(gap),
		rippled: ripple,
		newTotalDuration: toSeconds(editor().timeline.getTotalDuration()),
	};
};

const moveElement: BridgeHandler = (args) => {
	requireProject();
	const id = str(args, "elementId");
	const { track } = findElement(id);
	const newStart = toTime(num(args, "start"));
	editor().timeline.updateElements({
		updates: [{ trackId: track.id, elementId: id, patch: { startTime: newStart } }],
	});
	return { id, start: toSeconds(newStart) };
};

const setDuration: BridgeHandler = (args) => {
	requireProject();
	const id = str(args, "elementId");
	const { track, element } = findElement(id);
	if (element.type !== "text" && element.type !== "image" && element.type !== "sticker" && element.type !== "graphic" && element.type !== "effect") {
		throw new Error(
			"set_duration only works for text, images, stickers and effects. For video/audio use delete_range or split.",
		);
	}
	const duration = toTime(num(args, "duration"));
	editor().timeline.updateElements({
		updates: [{ trackId: track.id, elementId: id, patch: { duration } }],
	});
	return { id, duration: toSeconds(duration) };
};

const updateText: BridgeHandler = (args) => {
	requireProject();
	const id = str(args, "elementId");
	const { track, element } = findElement(id);
	if (element.type !== "text") throw new Error("That element is not a text.");
	const params = { ...(element.params as Record<string, unknown>) };
	if (typeof args.text === "string") params.content = args.text;
	if (typeof args.color === "string") params.color = args.color;
	if (args.fontSize != null) params.fontSize = num(args, "fontSize");
	if (typeof args.fontFamily === "string") params.fontFamily = args.fontFamily;
	if (args.bold !== undefined) params.fontWeight = args.bold ? "bold" : "normal";
	if (typeof args.backgroundColor === "string") {
		params["background.enabled"] = args.backgroundColor !== "";
		if (args.backgroundColor !== "") params["background.color"] = args.backgroundColor;
	}
	editor().timeline.updateElements({
		updates: [
			{
				trackId: track.id,
				elementId: id,
				patch: { params } as Partial<TimelineElement>,
			},
		],
	});
	return describeElement(findElement(id).element);
};

const setVolume: BridgeHandler = (args) => {
	requireProject();
	const id = str(args, "elementId");
	const { track, element } = findElement(id);
	const current = (element as { params?: Record<string, unknown> }).params;
	if (!current || !("volume" in current)) {
		throw new Error("That element has no audio volume.");
	}
	const params = { ...current };
	if (args.volumeDb != null) params.volume = Math.max(-60, Math.min(20, num(args, "volumeDb")));
	if (args.muted !== undefined) params.muted = Boolean(args.muted);
	editor().timeline.updateElements({
		updates: [
			{ trackId: track.id, elementId: id, patch: { params } as Partial<TimelineElement> },
		],
	});
	return { id, volumeDb: params.volume, muted: params.muted === true };
};

const ASPECTS: Record<string, { width: number; height: number }> = {
	"9:16": { width: 1080, height: 1920 },
	"16:9": { width: 1920, height: 1080 },
	"1:1": { width: 1080, height: 1080 },
	"4:5": { width: 1080, height: 1350 },
	"4:3": { width: 1440, height: 1080 },
};

const setFormat: BridgeHandler = async (args) => {
	requireProject();
	const aspect = str(args, "aspect");
	const canvasSize = ASPECTS[aspect];
	if (!canvasSize) {
		throw new Error(`Unknown aspect "${aspect}". Use one of ${Object.keys(ASPECTS).join(", ")}`);
	}
	await editor().project.updateSettings({
		settings: { canvasSize, canvasSizeMode: "preset" },
	});
	lockedCanvas = { projectId: requireProject().metadata.id, ...canvasSize };
	return { canvas: canvasSize };
};

const seek: BridgeHandler = (args) => {
	requireProject();
	editor().playback.seek({ time: toTime(num(args, "time")) });
	return { playhead: toSeconds(editor().playback.getCurrentTime()) };
};

const play: BridgeHandler = () => {
	requireProject();
	editor().playback.play();
	return { playing: true };
};

const pause: BridgeHandler = () => {
	requireProject();
	editor().playback.pause();
	return { playing: false, playhead: toSeconds(editor().playback.getCurrentTime()) };
};

const undo: BridgeHandler = () => {
	editor().command.undo();
	return { ok: true };
};

const redo: BridgeHandler = () => {
	editor().command.redo();
	return { ok: true };
};

const exportVideo =
	(ctx: BridgeContext): BridgeHandler =>
	async (args) => {
		requireProject();
		const format = str(args, "format", "mp4") as ExportFormat;
		const quality = str(args, "quality", "high") as ExportQuality;
		const result = await editor().project.export({
			options: { format, quality, includeAudio: args.includeAudio !== false },
		});
		if (!result.success || !result.buffer) {
			throw new Error(result.error ?? (result.cancelled ? "Export cancelled" : "Export failed"));
		}
		// Dentro de Squadra (sin token) el video vuelve en la respuesta, para publicarlo desde ahí.
		if (!args.token) {
			editor().project.clearExportState();
			return { bytes: result.buffer.byteLength, format, quality, buffer: result.buffer };
		}
		const token = str(args, "token");
		const upload = await fetch(`${ctx.serverUrl}/exports/${token}`, {
			method: "POST",
			body: result.buffer,
		});
		if (!upload.ok) {
			throw new Error(`Could not send the exported file to the MCP server (${upload.status})`);
		}
		editor().project.clearExportState();
		return { bytes: result.buffer.byteLength, format, quality };
	};

/** Pone en la línea de tiempo un tramo de un archivo que ya está en el proyecto (subido por el usuario en el editor). */
const addToTimeline: BridgeHandler = async (args) => {
	requireProject();
	const assets = editor().media.getAssets();
	const id = typeof args.mediaId === "string" ? args.mediaId : "";
	const asset =
		assets.find((a) => a.id === id) ??
		(typeof args.name === "string" ? assets.find((a) => a.name === args.name) : undefined);
	if (!asset) throw new Error(`No existe ese archivo en el proyecto. Archivos: ${assets.map((a) => `${a.id} (${a.name})`).join(", ")}`);

	const total = asset.duration ?? 5;
	const from = Math.min(Math.max(0, num(args, "from", 0)), Math.max(0, total - 0.1));
	const length = Math.min(Math.max(0.1, num(args, "length", total - from)), total - from);
	const startTime =
		args.start === undefined || args.start === null
			? editor().timeline.getTotalDuration()
			: toTime(num(args, "start"));

	const speed = asset.type === "image" ? 1 : clampRetimeRate({ rate: num(args, "speed", 1) });
	const element = buildElementFromMedia({
		mediaId: asset.id,
		mediaType: asset.type,
		name: asset.name,
		duration: toTime(length / speed),
		startTime,
		buffer: asset.type === "audio" ? new AudioBuffer({ length: 1, sampleRate: 44100 }) : undefined,
	});
	if (asset.type !== "image") {
		const fuente = toTime(total);
		const inicio = toTime(from);
		const largo = toTime(length);
		Object.assign(element, {
			sourceDuration: fuente,
			trimStart: inicio,
			trimEnd: toTime(Math.max(0, total - from - length)),
			duration: toTime(length / speed),
			...(speed !== 1 ? { retime: buildConstantRetime({ rate: speed }) } : {}),
		});
		void largo;
	}
	if (args.muted === true && "isSourceAudioEnabled" in element) {
		(element as { isSourceAudioEnabled: boolean }).isSourceAudioEnabled = false;
	}
	const trackType = asset.type === "audio" ? "audio" : "video";
	const insert = new InsertElementCommand({ element, placement: { mode: "auto", trackType } });
	editor().command.execute({ command: insert });
	await restoreLockedCanvas();
	const elementId = insert.getElementId();
	if (typeof args.zoom === "string" && args.zoom !== "no" && asset.type !== "audio") {
		await applyZoom(elementId, args.zoom, num(args, "zoomAmount", 1.2));
	}
	if (args.volumeDb != null && asset.type !== "image") {
		setVolume({ elementId, volumeDb: args.volumeDb });
	}
	return { elementId, mediaId: asset.id, name: asset.name, from, length, speed, start: toSeconds(startTime), end: toSeconds(startTime + toTime(length / speed)) };
};

/** Zoom con keyframes de escala: "entrada" acerca despacio, "salida" aleja, "golpe" acerca de golpe al inicio. */
async function applyZoom(elementId: string, style: string, amount: number) {
	const { track, element } = findElement(elementId);
	const z = Math.min(2, Math.max(1.02, amount));
	const dur = element.duration;
	const keys: Array<[number, number]> =
		style === "salida"
			? [[0, z], [dur, 1]]
			: style === "golpe"
				? [[0, z], [Math.min(dur, toTime(0.25)), z * 1.04], [dur, z]]
				: [[0, 1], [dur, z]];
	const cmds = [];
	for (const [t, v] of keys) {
		for (const path of ["transform.scaleX", "transform.scaleY"]) {
			cmds.push(
				new UpsertKeyframeCommand({
					trackId: track.id,
					elementId,
					propertyPath: path,
					time: t as MediaTime,
					value: v,
					interpolation: "linear",
				}),
			);
		}
	}
	editor().command.execute({ command: new BatchCommand(cmds) });
}

const zoom: BridgeHandler = async (args) => {
	const id = str(args, "elementId");
	await applyZoom(id, str(args, "style", "entrada"), num(args, "amount", 1.2));
	return { ok: true, elementId: id };
};

const setSpeed: BridgeHandler = async (args) => {
	const { track, element } = findElement(str(args, "elementId"));
	const rate = clampRetimeRate({ rate: num(args, "speed") });
	editor().timeline.updateElementRetime({
		trackId: track.id,
		elementId: element.id,
		retime: rate === 1 ? undefined : buildConstantRetime({ rate }),
	});
	return describeElement(findElement(element.id).element);
};

/** Una hoja de contacto: varias fotos del clip en una sola imagen, con el segundo de cada una, para que la IA "vea". */
const getFrames: BridgeHandler = async (args) => {
	const assets = editor().media.getAssets();
	const asset = assets.find((a) => a.id === str(args, "mediaId"));
	if (!asset) throw new Error("No existe ese archivo. Usa get_timeline.");
	if (asset.type === "audio") throw new Error("Es audio, no tiene imagen.");
	const n = Math.min(16, Math.max(4, Math.round(num(args, "count", 12))));
	const url = URL.createObjectURL(asset.file);
	try {
		const cols = 4;
		const rows = Math.ceil(n / cols);
		const cw = 256;
		let ch = 144;
		const canvas = document.createElement("canvas");
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error("Sin canvas");
		const desde = Math.max(0, num(args, "from", 0));
		let times: number[] = [];
		if (asset.type === "image") {
			const img = new Image();
			img.src = url;
			await img.decode();
			ch = Math.round((cw * img.height) / img.width);
			canvas.width = cw * 2;
			canvas.height = ch * 2;
			ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
		} else {
			const video = document.createElement("video");
			video.muted = true;
			video.preload = "auto";
			video.src = url;
			await new Promise<void>((ok, bad) => {
				video.onloadedmetadata = () => ok();
				video.onerror = () => bad(new Error("No se pudo leer el video"));
			});
			const total = video.duration || asset.duration || 1;
			const hasta = Math.min(total, args.to != null ? num(args, "to") : total);
			const span = Math.max(0.1, hasta - desde);
			ch = Math.round((cw * (video.videoHeight || 9)) / (video.videoWidth || 16));
			if (ch > 300) ch = 300;
			canvas.width = cw * cols;
			canvas.height = ch * rows;
			ctx.fillStyle = "#000";
			ctx.fillRect(0, 0, canvas.width, canvas.height);
			times = Array.from({ length: n }, (_, i) => Math.round((desde + (span * (i + 0.5)) / n) * 10) / 10);
			for (let i = 0; i < times.length; i++) {
				video.currentTime = times[i];
				await new Promise<void>((ok) => {
					const listo = () => ok();
					video.addEventListener("seeked", listo, { once: true });
					setTimeout(listo, 3000);
				});
				const x = (i % cols) * cw;
				const y = Math.floor(i / cols) * ch;
				const vw = video.videoWidth || cw;
				const vh = video.videoHeight || ch;
				const k = Math.min(cw / vw, ch / vh);
				ctx.drawImage(video, x + (cw - vw * k) / 2, y + (ch - vh * k) / 2, vw * k, vh * k);
				ctx.fillStyle = "rgba(0,0,0,.7)";
				ctx.fillRect(x, y, 52, 20);
				ctx.fillStyle = "#ffe600";
				ctx.font = "bold 14px sans-serif";
				ctx.fillText(`${times[i]}s`, x + 4, y + 15);
			}
		}
		const image = canvas.toDataURL("image/jpeg", 0.7);
		return { mediaId: asset.id, name: asset.name, duration: asset.duration, times, image };
	} finally {
		URL.revokeObjectURL(url);
	}
};

export function createBridgeHandlers(ctx: BridgeContext): Record<string, BridgeHandler> {
	return {
		get_timeline: getTimeline,
		import_media: importMedia(ctx),
		add_to_timeline: addToTimeline,
		get_frames: getFrames,
		zoom,
		set_speed: setSpeed,
		add_text: addText,
		update_text: updateText,
		auto_captions: autoCaptions,
		transcribe,
		split,
		delete_elements: deleteElements,
		delete_range: deleteRange,
		move_element: moveElement,
		set_duration: setDuration,
		set_volume: setVolume,
		set_format: setFormat,
		seek,
		play,
		pause,
		undo,
		redo,
		export_video: exportVideo(ctx),
	};
}
