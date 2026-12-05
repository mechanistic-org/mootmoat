import { readFile, writeFile } from "node:fs/promises";

// The Cloudflare Vite plugin strips custom build commands from its generated
// Wrangler config. Restore the same check used by the checked-in configs.
export default function guardGeneratedWorker() {
	let server;
	return {
		name: "guard-generated-worker",
		hooks: {
			"astro:config:done": ({ config }) => { server = config.build.server; },
			"astro:build:done": async () => {
				const file = new URL("wrangler.json", server);
				const generated = JSON.parse(await readFile(file, "utf8"));
				const source = JSON.parse(await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
				generated.build = source.build;
				await writeFile(file, JSON.stringify(generated));
			},
		},
	};
}
