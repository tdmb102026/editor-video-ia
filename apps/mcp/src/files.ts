import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, isAbsolute, join, resolve } from "node:path";

const MIME_TYPES: Record<string, string> = {
	".mp4": "video/mp4",
	".m4v": "video/mp4",
	".mov": "video/quicktime",
	".webm": "video/webm",
	".mkv": "video/x-matroska",
	".avi": "video/x-msvideo",
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
	".m4a": "audio/mp4",
	".aac": "audio/aac",
	".ogg": "audio/ogg",
	".opus": "audio/opus",
	".flac": "audio/flac",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".png": "image/png",
	".webp": "image/webp",
	".gif": "image/gif",
};

export function mimeTypeFor(path: string): string | null {
	return MIME_TYPES[extname(path).toLowerCase()] ?? null;
}

/** Expands ~ and makes the path absolute. */
export function resolveUserPath(path: string): string {
	const trimmed = path.trim().replace(/^["']|["']$/g, "");
	if (trimmed === "~") return homedir();
	if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
		return join(homedir(), trimmed.slice(2));
	}
	return isAbsolute(trimmed) ? trimmed : resolve(homedir(), trimmed);
}

type Kind = "video" | "audio" | "image" | "all";

const DEFAULT_FOLDERS = ["Videos", "Movies", "Downloads", "Desktop", "Music", "Pictures"];

export async function listMediaFiles({
	folder,
	kind,
	limit,
}: {
	folder?: string;
	kind: Kind;
	limit: number;
}) {
	const roots = folder
		? [resolveUserPath(folder)]
		: DEFAULT_FOLDERS.map((name) => join(homedir(), name));

	const found: { path: string; name: string; kind: string; sizeMB: number; modified: string; mtime: number }[] = [];

	const walk = async (dir: string, depth: number) => {
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.name.startsWith(".")) continue;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (depth < 2) await walk(full, depth + 1);
				continue;
			}
			const mime = mimeTypeFor(entry.name);
			if (!mime) continue;
			const fileKind = mime.split("/")[0];
			if (kind !== "all" && fileKind !== kind) continue;
			try {
				const info = await stat(full);
				found.push({
					path: full,
					name: entry.name,
					kind: fileKind,
					sizeMB: Math.round((info.size / 1024 / 1024) * 10) / 10,
					modified: info.mtime.toISOString(),
					mtime: info.mtimeMs,
				});
			} catch {
				// unreadable file, skip
			}
		}
	};

	for (const root of roots) await walk(root, 0);

	return {
		searched: roots,
		files: found
			.sort((a, b) => b.mtime - a.mtime)
			.slice(0, limit)
			.map(({ mtime: _mtime, ...rest }) => rest),
	};
}
