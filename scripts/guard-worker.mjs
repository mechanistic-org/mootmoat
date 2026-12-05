import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const root = await realpath(".");
const { workerGuard: config } = JSON.parse(await readFile("package.json", "utf8"));
const receipt = ".astro/worker-build.sha256";
const rebuild = "Run npm run build:worker to prepare a verified candidate.";

function digest(value) {
	return createHash("sha256").update(value).digest("hex");
}

// Never follow a junction or symlink into a directory outside the checked tree.
async function walk(directory, visit, skip = () => false) {
	if (await realpath(directory) !== path.resolve(root, directory)) throw new Error("Linked directory: " + directory);
	for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) =>
		a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
		const file = directory + "/" + entry.name;
		if (skip(file)) continue;
		if (entry.isDirectory()) await walk(file, visit, skip);
		else if (entry.isFile()) await visit(file);
		else throw new Error("Unsupported link or special file: " + file);
	}
}

function astroRoute(file) {
	const parts = file.slice("src/pages/".length).split("/");
	return !parts.some((part) => part.startsWith("_") || (part.startsWith(".") && part !== ".well-known"))
		&& /\.(astro|md|mdx|markdown|mdown|mkdn|mkd|mdwn|js|ts)$/.test(file);
}

async function sourceDigest() {
	const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	if (git("rev-parse", "--show-prefix").trim() !== "") throw new Error("Run from the site repository root.");
	const tracked = new Set(git("ls-files", "--cached", "-z").split("\0"));
	const sources = [];
	const check = (file) => sources.push(file);
	await walk("public", check);
	await walk("src/pages", (file) => { if (astroRoute(file)) check(file); });
	for (const [directory, patterns] of Object.entries(config.collections ?? {})) {
		await walk(directory, (file) => {
			if (patterns.some((pattern) => path.posix.matchesGlob(file.slice(directory.length + 1), pattern))) check(file);
		});
	}
	if (config.publicationManifest) {
		const manifest = config.publicationManifest;
		const base = path.posix.dirname(manifest);
		check(manifest);
		const collection = base + "/collection.json";
		if (await lstat(collection).catch((error) => { if (error.code !== "ENOENT") throw error; })) check(collection);
		const { entries } = JSON.parse(await readFile(manifest, "utf8"));
		for (const entry of entries.filter((item) => item?.draft === false)) {
			check(base + "/revisions/" + entry.revision + ".md");
			for (const asset of entry.assets) check(base + "/assets/" + asset.sha256 + "/" + asset.name);
		}
	}
	const missing = sources.filter((file) => !tracked.has(file)).sort();
	if (missing.length) throw new Error("Ignored or untracked publication inputs:\n" + missing.map((file) => "  " + file).join("\n"));
	return digest(JSON.stringify(sources.sort()));
}

async function candidateDigest(source) {
	const files = [];
	// Wrangler writes local preview state beside the server bundle. This directory
	// is outside the uploaded static assets and is not a Worker module.
	const skip = (file) => config.serverDir && file === config.serverDir + "/.wrangler";
	for (const dir of config.outputDirs) {
		await walk(dir, async (file) => {
			const hash = createHash("sha256");
			for await (const chunk of createReadStream(file)) hash.update(chunk);
			files.push([file, hash.digest("hex")]);
		}, skip);
	}
	if (!files.length) throw new Error("Empty Worker candidate. " + rebuild);
	return digest(JSON.stringify([source, files]));
}

async function main() {
	const mode = process.argv[2];
	if (mode === "wrangler" && process.env.WRANGLER_COMMAND === "dev") return;
	const inputs = await sourceDigest();
	if (mode === "verify" || mode === "wrangler") {
		const saved = await readFile(receipt, "utf8").catch((error) => {
			if (error.code === "ENOENT") throw new Error("No verified Worker build. " + rebuild);
			throw error;
		});
		if (saved.trim() !== await candidateDigest(inputs)) throw new Error("Worker files or publication paths changed. " + rebuild);
		console.log("Verified Worker publication inputs and prepared output.");
		return;
	}
	if (mode !== "build") throw new Error("Expected build or verify.");
	await rm(receipt, { force: true });
	const buildArgs = config.buildScript ? [config.buildScript] : [process.env.npm_execpath, "run", "build"];
	const result = spawnSync(process.execPath, buildArgs, { stdio: "inherit" });
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error("Worker build failed.");
	const after = await sourceDigest();
	if (inputs !== after) throw new Error("Publication paths changed during the build. " + rebuild);
	const signature = await candidateDigest(after);
	await mkdir(".astro", { recursive: true });
	const temp = receipt + "." + process.pid;
	await writeFile(temp, signature + "\n", { flag: "wx" });
	await rename(temp, receipt);
	console.log("Verified and recorded Worker build.");
}

try {
	await main();
} catch (error) {
	console.error("Worker publication check failed. " + error.message);
	process.exitCode = 1;
}
