import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("only a checked build with tracked publication inputs can pass the deploy guard", async (t) => {
	const root = await mkdtemp(path.join(os.tmpdir(), "worker-publication-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const put = async (file, value) => {
		await mkdir(path.dirname(path.join(root, file)), { recursive: true });
		await writeFile(path.join(root, file), value);
	};
	const run = (mode) => spawnSync(process.execPath, ["guard.mjs", mode], { cwd: root, encoding: "utf8" });
	const pass = (mode) => { const r = run(mode); assert.equal(r.status, 0, r.stderr); };
	const fail = (mode, pattern) => { const r = run(mode); assert.equal(r.status, 1, r.stdout); assert.match(r.stderr, pattern); };
	const git = (...args) => execFileSync("git", args, { cwd: root });
	const guard = await readFile(new URL("../scripts/guard-worker.mjs", import.meta.url), "utf8");
	// Simulate a regression only in the disposable test fixture.
	await put("guard.mjs", guard.replace('await walk("public", check);', ""));
	await put("package.json", JSON.stringify({ workerGuard: { buildScript: "build.mjs", outputDirs: ["dist"] } }));
	await put("build.mjs", 'import { mkdirSync, writeFileSync } from "node:fs"; mkdirSync("dist", {recursive:true}); writeFileSync("dist/index.html", "home");');
	await put(".gitignore", "dist/\n.astro/\npublic/ignored/\nsrc/pages/spike/\n");
	await put("src/pages/index.astro", "home");
	await put("public/logo.svg", "logo");
	git("init", "--quiet");
	git("add", "--", "src/pages/index.astro", "public/logo.svg");
	await put("notes/private.md", "outside publication inputs");
	fail("verify", /No verified Worker build/);
	pass("build");
	pass("verify");
	for (const file of ["public/ignored/prompt.txt", "public/new asset.txt", "src/pages/spike/draft.astro", "src/pages/new.json.ts"]) {
		await put(file, "local");
		for (const mode of ["build", "verify"]) {
			const r = run(mode);
			assert.equal(r.status, 1);
			assert.ok(r.stderr.includes(file), r.stderr);
		}
		await rm(path.join(root, file));
	}
	await put("dist/stale.txt", "left behind after the source moved");
	fail("verify", /Worker files or publication paths changed/);
	await rm(path.join(root, "dist/stale.txt"));
	await put("dist/index.html", "different bytes");
	fail("verify", /Worker files or publication paths changed/);
	pass("build");
	pass("verify");
	await put("build.mjs", "process.exit(1)");
	fail("build", /build failed/);
	fail("verify", /No verified Worker build/);
});
