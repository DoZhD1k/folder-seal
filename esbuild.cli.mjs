import esbuild from "esbuild";

// The command-line tool: one self-contained file, Node 20+ (WebCrypto is built in).
await esbuild.build({
	entryPoints: ["src/cli.ts"],
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node20",
	banner: { js: "#!/usr/bin/env node" },
	outfile: "bin/folder-seal.mjs",
	logLevel: "info",
});
