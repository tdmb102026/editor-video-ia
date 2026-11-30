// End-to-end check: starts the MCP server, opens the editor in Chromium,
// and calls the main tools. Usage: node apps/mcp/scripts/e2e.mjs <video.mp4> <outDir>
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chromium } from "playwright";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const [video, outDir] = process.argv.slice(2);
const here = dirname(fileURLToPath(import.meta.url));
const editorUrl = process.env.EDITOR_URL ?? "http://localhost:3000";

const client = new Client({ name: "e2e", version: "1" });
await client.connect(
	new StdioClientTransport({ command: "bun", args: ["run", join(here, "../src/server.ts")], stderr: "inherit" }),
);

const call = async (name, args = {}) => {
	const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 15 * 60_000 });
	const text = res.content?.[0]?.text ?? "";
	console.log(`\n### ${name} ${JSON.stringify(args)}${res.isError ? "  ERROR" : ""}\n${text.slice(0, 1500)}`);
	if (res.isError) throw new Error(`${name} failed`);
	return JSON.parse(text);
};

const browser = await chromium.launch({ args: ["--enable-unsafe-swiftshader"] });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on("console", (m) => m.type() === "error" && console.log("[browser]", m.text().slice(0, 300)));
await page.goto(`${editorUrl}/editor/e2e-${Date.now()}`);
await page.waitForURL(/\/editor\/(?!e2e-)/, { timeout: 120_000 });
await page.getByText("Claude conectado").waitFor({ timeout: 120_000 });
await page.keyboard.press("Escape");

let tl = await call("get_timeline");
await call("set_format", { aspect: "9:16" });
await call("import_media", { path: video, start: 0 });
await call("import_media", { path: video });
tl = await call("get_timeline");
await call("delete_range", { start: 2, end: 4 });
tl = await call("get_timeline");
const main = tl.tracks.find((t) => t.role === "main");
console.log("main clips:", main.elements.map((e) => `${e.start}-${e.end}`).join(", "));
const text = await call("add_text", { text: "OFERTA 50%", start: 0, duration: 3, position: "top", color: "#ffe600", backgroundColor: "#000000" });
await call("update_text", { elementId: text.elementIds[0], text: "OFERTA 60%" });
await call("set_volume", { elementId: main.elements[0].id, volumeDb: -12 });
await call("split", { time: 6 });
await call("undo");
if (process.env.CAPTIONS) {
	try {
		await call("auto_captions", { language: "es", style: "tiktok" });
	} catch (error) {
		console.log("captions:", error.message);
	}
}
tl = await call("get_timeline");
if (tl.project.canvas.width !== 1080 || tl.project.canvas.height !== 1920) throw new Error("format 9:16 was not kept");
await call("playback", { action: "seek", time: 1 });
await page.waitForTimeout(1500);
await page.screenshot({ path: join(outDir, "editor.png") });
await call("export_video", { outputPath: join(outDir, "final.mp4"), quality: "low" });

await browser.close();
await client.close();
console.log("\nE2E OK");
process.exit(0);
