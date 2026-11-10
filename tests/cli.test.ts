import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { forget, status, sync, type CliEnv } from "../src/cli-core";
import { fileId, importKeys, seal } from "../src/crypto";
import { lockMasterKey, newMasterKey } from "../src/keyring";
import { sealedName } from "../src/sync";

const PASS = "correct horse battery";
const FOLDERS = ["04-Личное", "07-Люди"];
let master: Uint8Array;
let configJson: string;

beforeAll(async () => {
	master = newMasterKey();
	configJson = JSON.stringify(await lockMasterKey(master, PASS, 1000));
});

const temp: string[] = [];
afterEach(async () => {
	for (const dir of temp.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "folder-seal-cli-"));
	temp.push(dir);
	return dir;
}

const abs = (root: string, rel: string) => path.join(root, ...rel.split("/"));
async function put(root: string, rel: string, text: string) {
	await fs.mkdir(path.dirname(abs(root, rel)), { recursive: true });
	await fs.writeFile(abs(root, rel), text);
}
const get = (root: string, rel: string) => fs.readFile(abs(root, rel), "utf8");
const has = (root: string, rel: string) => fs.access(abs(root, rel)).then(() => true, () => false);
const sealedFiles = async (vault: string) => (await fs.readdir(abs(vault, "_sealed"))).filter((n) => n.endsWith(".seal")).sort();

/** A vault the plugin has already set up: settings plus folder-seal.json (or a copy of another vault's sealed folder). */
async function vault(sealedFrom?: string): Promise<string> {
	const dir = await tempDir();
	await put(dir, ".obsidian/plugins/folder-seal/data.json", JSON.stringify({ folders: FOLDERS, sealedFolder: "_sealed" }));
	if (sealedFrom) await fs.cp(abs(sealedFrom, "_sealed"), abs(dir, "_sealed"), { recursive: true });
	else await put(dir, "_sealed/folder-seal.json", configJson);
	return dir;
}

/** "git pull": replace this vault's sealed folder with the other's. */
async function pull(from: string, to: string) {
	await fs.rm(abs(to, "_sealed"), { recursive: true });
	await fs.cp(abs(from, "_sealed"), abs(to, "_sealed"), { recursive: true });
}

async function machine(dir: string, passphrase = PASS) {
	const asked = { count: 0 };
	const env: CliEnv = {
		vault: dir,
		home: await tempDir(),
		passphrase: async () => {
			asked.count++;
			return passphrase;
		},
	};
	return { env, asked };
}

describe("cli", () => {
	it("seals plain files, skips dot-files and files outside the folders, remembers the key", async () => {
		const pc = await vault();
		await put(pc, "04-Личное/a.md", "alpha");
		await put(pc, "04-Личное/sub/b.md", "beta");
		await put(pc, "04-Личное/.DS_Store", "junk");
		await put(pc, "07-Люди/c.md", "gamma");
		await put(pc, "outside.md", "not mine");
		const { env, asked } = await machine(pc);

		const report = await sync(env);
		expect(report.sealed.sort()).toEqual(["04-Личное/a.md", "04-Личное/sub/b.md", "07-Люди/c.md"]);
		expect(await sealedFiles(pc)).toHaveLength(3);
		expect(asked.count).toBe(1);

		const again = await sync(env);
		expect(again.sealed).toEqual([]);
		expect(asked.count).toBe(1);
		expect((await status(env)).join("\n")).toContain("key remembered: yes");
	});

	it("writes exactly the sealed files the plugin would", async () => {
		const pc = await vault();
		await put(pc, "07-Люди/c.md", "gamma");
		await sync((await machine(pc)).env);

		const keys = await importKeys(master);
		const blob = await seal(keys, "07-Люди/c.md", new TextEncoder().encode("gamma"));
		const name = await sealedName(await fileId(keys, "07-Люди/c.md"), blob);
		expect(await sealedFiles(pc)).toEqual([`${name}.seal`]);
	});

	it("restores everything on a second machine, then carries edits and deletions", async () => {
		const pc = await vault();
		await put(pc, "04-Личное/a.md", "alpha");
		await put(pc, "07-Люди/c.md", "gamma");
		const pcEnv = (await machine(pc)).env;
		await sync(pcEnv);

		const server = await vault(pc);
		const serverEnv = (await machine(server)).env;
		expect((await sync(serverEnv)).restored.sort()).toEqual(["04-Личное/a.md", "07-Люди/c.md"]);
		expect(await get(server, "04-Личное/a.md")).toBe("alpha");

		await put(pc, "04-Личное/a.md", "alpha v2");
		await fs.unlink(abs(pc, "07-Люди/c.md"));
		await sync(pcEnv);
		await pull(pc, server);

		const report = await sync(serverEnv);
		expect(report.restored).toEqual(["04-Личное/a.md"]);
		expect(report.removedPlain).toEqual(["07-Люди/c.md"]);
		expect(await get(server, "04-Личное/a.md")).toBe("alpha v2");
		expect(await has(server, "07-Люди/c.md")).toBe(false);
		// Old versions are backed up inside the ignored folder, and backups are never sealed.
		expect(await has(server, "07-Люди/.folder-seal-backup")).toBe(true);
		expect((await sync(serverEnv)).sealed).toEqual([]);
	});

	it("keeps both copies when both machines changed a file", async () => {
		const pc = await vault();
		await put(pc, "04-Личное/a.md", "base");
		const pcEnv = (await machine(pc)).env;
		await sync(pcEnv);
		const server = await vault(pc);
		const serverEnv = (await machine(server)).env;
		await sync(serverEnv);

		await put(pc, "04-Личное/a.md", "from pc");
		await sync(pcEnv);
		await put(server, "04-Личное/a.md", "from server");
		await pull(pc, server);

		const report = await sync(serverEnv);
		expect(report.conflicts).toHaveLength(1);
		expect(await get(server, "04-Личное/a.md")).toBe("from server");
		expect(await get(server, report.conflicts[0])).toBe("from pc");
	});

	it("changes nothing with a wrong passphrase", async () => {
		const pc = await vault();
		await put(pc, "04-Личное/a.md", "alpha");
		const { env } = await machine(pc, "wrong passphrase");
		await expect(sync(env)).rejects.toThrow(/wrong passphrase/);
		expect(await sealedFiles(pc)).toEqual([]);
		expect((await status(env)).join("\n")).toContain("key remembered: no");
	});

	it("asks again after forget", async () => {
		const pc = await vault();
		const { env, asked } = await machine(pc);
		await sync(env);
		expect(await forget(env)).toBe(true);
		await sync(env);
		expect(asked.count).toBe(2);
	});

	it("refuses to decrypt into folders git would commit", async () => {
		const pc = await vault();
		await put(pc, "04-Личное/a.md", "alpha");
		const git = (...args: string[]) => execFileSync("git", ["-C", pc, ...args], { stdio: "pipe" });
		git("init", "-q");
		const { env } = await machine(pc);

		await put(pc, ".gitignore", "/04-Личное/\n");
		await expect(sync(env)).rejects.toThrow(/not in \.gitignore: 07-Люди/);

		await put(pc, ".gitignore", "/04-Личное/\n/07-Люди/\n");
		git("add", "-f", "04-Личное/a.md");
		await expect(sync(env)).rejects.toThrow(/still tracks/);

		git("rm", "-q", "--cached", "04-Личное/a.md");
		await expect(sync(env)).resolves.toBeTruthy();
	});
});
