import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { fromBase64, importKeys, sha256Hex, toBase64, type SealKeys } from "./crypto";
import { exists, FsIO } from "./fs-io";
import { keyIdOf, parseConfig, unlockMasterKey, type SealConfig } from "./keyring";
import { reconcile, type SyncReport, type SyncState } from "./sync";

/**
 * The command-line side of Folder Seal: the same sync as the plugin, for a
 * machine without Obsidian (a server, an agent). It only joins a setup the
 * plugin created — it reads the plugin settings and folder-seal.json from the
 * vault and never creates or changes them.
 *
 * Device-local data lives outside the vault, like the plugin's localStorage:
 * <home>/<vault id>.keyring.json  — the master key, file mode 600
 * <home>/<vault id>.state.json    — the three-way merge base
 */

const SETTINGS_FILE = ".obsidian/plugins/folder-seal/data.json";
const CONFIG_FILE = "folder-seal.json";
const PREVIOUS_KEYS = 3;
const STALE_LOCK_MS = 60 * 60 * 1000;

export interface CliEnv {
	vault: string;
	/** Directory for device-local files. */
	home: string;
	/** Asked only when no remembered key fits the vault's folder-seal.json. */
	passphrase: () => Promise<string>;
	log?: (line: string) => void;
}

export interface VaultSetup {
	folders: string[];
	sealedRoot: string;
	config: SealConfig;
}

interface Keyring {
	current: string;
	previous: string[];
}

interface StoredState {
	sealedFolder: string;
	files: SyncState;
}

export async function loadSetup(vault: string): Promise<VaultSetup> {
	const settingsPath = path.join(vault, ...SETTINGS_FILE.split("/"));
	if (!(await exists(settingsPath))) throw new Error(`${SETTINGS_FILE} not found — is ${vault} a vault with Folder Seal?`);
	const raw = JSON.parse(await fs.readFile(settingsPath, "utf8"));
	const folders = (Array.isArray(raw.folders) ? raw.folders : []).map(normalize).filter(Boolean);
	const sealedRoot = normalize(typeof raw.sealedFolder === "string" ? raw.sealedFolder : "_sealed");
	if (!folders.length) throw new Error("no encrypted folders in the plugin settings");
	if (!sealedRoot) throw new Error("the sealed folder is not set in the plugin settings");

	const configPath = path.join(vault, ...sealedRoot.split("/"), CONFIG_FILE);
	if (!(await exists(configPath))) {
		throw new Error(`${sealedRoot}/${CONFIG_FILE} not found. Run the first sync in Obsidian: the command-line tool only joins an existing setup.`);
	}
	return { folders, sealedRoot, config: parseConfig(await fs.readFile(configPath, "utf8")) };
}

export async function sync(env: CliEnv): Promise<SyncReport> {
	const setup = await loadSetup(env.vault);
	checkGit(env.vault, setup.folders, env.log);
	const files = await deviceFiles(env);
	const release = await lock(files.lock);
	try {
		const { keys, previous } = await unlock(env, setup.config, files.keyring);
		const stored = await readJson<StoredState>(files.state);
		const base = stored?.sealedFolder === setup.sealedRoot ? stored.files : {};
		const managed = (p: string) => setup.folders.some((f) => p.startsWith(f + "/"));
		const io = new FsIO(env.vault, setup.folders, setup.sealedRoot);
		const { state, report } = await reconcile(io, keys, base, { managed, previousKeys: previous });
		await writePrivate(files.state, { sealedFolder: setup.sealedRoot, files: state } satisfies StoredState);
		return report;
	} finally {
		await release();
	}
}

/** Unlocks and remembers the key without syncing. */
export async function remember(env: CliEnv): Promise<void> {
	const setup = await loadSetup(env.vault);
	await unlock(env, setup.config, (await deviceFiles(env)).keyring);
}

export async function forget(env: CliEnv): Promise<boolean> {
	const { keyring } = await deviceFiles(env);
	if (!(await exists(keyring))) return false;
	await fs.unlink(keyring);
	return true;
}

export async function status(env: CliEnv): Promise<string[]> {
	const setup = await loadSetup(env.vault);
	const files = await deviceFiles(env);
	const ring = await readJson<Keyring>(files.keyring);
	const remembered = !!ring && (await keyIdOf(fromBase64(ring.current))) === setup.config.keyId;
	const io = new FsIO(env.vault, setup.folders, setup.sealedRoot);
	return [
		`vault:          ${env.vault}`,
		`folders:        ${setup.folders.join(", ")}`,
		`sealed folder:  ${setup.sealedRoot} (${(await io.listSealed()).length} files)`,
		`plain files:    ${(await io.listPlain()).length}`,
		`key id:         ${setup.config.keyId}`,
		`key remembered: ${remembered ? "yes" : ring ? "no (the passphrase or key changed)" : "no"}`,
	];
}

export function describe(report: SyncReport): string[] {
	const lines: string[] = [];
	const add = (label: string, list: string[]) => {
		if (!list.length) return;
		lines.push(`${label} (${list.length}):`);
		for (const p of list) lines.push(`  ${p}`);
	};
	add("sealed", report.sealed);
	add("restored", report.restored);
	add("removed locally", report.removedPlain);
	add("removed from sealed", report.removedSealed);
	add("CONFLICTS — both copies kept, check them", report.conflicts);
	if (report.orphaned) lines.push(`left alone: ${report.orphaned} sealed files of folders that are no longer encrypted`);
	return lines.length ? lines : ["nothing to do"];
}

// ---- keys -----------------------------------------------------------------

async function unlock(env: CliEnv, config: SealConfig, keyringFile: string): Promise<{ keys: SealKeys; previous: SealKeys[] }> {
	const ring = await readJson<Keyring>(keyringFile);
	const current = ring ? fromBase64(ring.current) : null;
	const older = ring ? ring.previous.map(fromBase64) : [];
	if (current && (await keyIdOf(current)) === config.keyId) {
		return { keys: await importKeys(current), previous: await Promise.all(older.map(importKeys)) };
	}
	const master = await unlockMasterKey(config, await env.passphrase());
	// A new key id means everything was re-encrypted: keep the old key to read files sealed before the news arrived.
	const previous = (current ? [current, ...older] : older).slice(0, PREVIOUS_KEYS);
	await writePrivate(keyringFile, { current: toBase64(master), previous: previous.map(toBase64) } satisfies Keyring);
	return { keys: await importKeys(master), previous: await Promise.all(previous.map(importKeys)) };
}

// ---- safety ---------------------------------------------------------------

/**
 * The same guard as the plugin, but read-only: refuses to decrypt into a
 * folder git would commit. The plugin is the one that edits .gitignore.
 */
function checkGit(vault: string, folders: string[], log?: (line: string) => void): void {
	let ignore: string;
	try {
		execFileSync("git", ["-C", vault, "rev-parse", "--git-dir"], { stdio: "ignore" });
	} catch {
		log?.("warning: not a git repository (or git is missing) — skipping the .gitignore check");
		return;
	}
	try {
		// --stdin -z: NUL-separated and unquoted, so non-ASCII folder names come back as they are.
		ignore = execFileSync("git", ["-C", vault, "check-ignore", "--no-index", "--stdin", "-z"], {
			encoding: "utf8",
			input: folders.map((f) => `${f}/\0`).join(""),
		});
	} catch (e) {
		// Exit code 1 means "none of them is ignored".
		ignore = (e as { stdout?: string }).stdout ?? "";
	}
	const ignored = new Set(ignore.split("\0").filter(Boolean).map((p) => p.replace(/\/$/, "").normalize("NFC")));
	const notIgnored = folders.filter((f) => !ignored.has(f));
	if (notIgnored.length) {
		throw new Error(`not in .gitignore: ${notIgnored.join(", ")}. Run a sync in Obsidian once, it adds them.`);
	}
	const tracked = execFileSync("git", ["-C", vault, "ls-files", "-z", "--", ...folders], { encoding: "utf8" });
	if (tracked.length) {
		throw new Error(`git still tracks files in ${folders.join(", ")} — they would go to the remote in plain text. Untrack them first (see the README).`);
	}
}

// ---- device files ---------------------------------------------------------

async function deviceFiles(env: CliEnv) {
	const id = (await sha256Hex(new TextEncoder().encode(await fs.realpath(env.vault)))).slice(0, 16);
	await fs.mkdir(env.home, { recursive: true, mode: 0o700 });
	const at = (suffix: string) => path.join(env.home, `${id}.${suffix}`);
	return { keyring: at("keyring.json"), state: at("state.json"), lock: at("lock") };
}

/** One sync at a time per vault: a cron job and an agent must not interleave. */
async function lock(file: string): Promise<() => Promise<void>> {
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const handle = await fs.open(file, "wx");
			await handle.writeFile(String(process.pid));
			await handle.close();
			return () => fs.rm(file, { force: true });
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
			const age = Date.now() - (await fs.stat(file)).mtimeMs;
			if (age < STALE_LOCK_MS) throw new Error(`another sync is running (lock ${file}). Delete it if that is not true.`);
			await fs.rm(file, { force: true });
		}
	}
	throw new Error(`cannot take the lock ${file}`);
}

async function readJson<T>(file: string): Promise<T | null> {
	try {
		return JSON.parse(await fs.readFile(file, "utf8")) as T;
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw e;
	}
}

async function writePrivate(file: string, value: unknown): Promise<void> {
	const tmp = `${file}.tmp-${process.pid}`;
	await fs.writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
	await fs.chmod(tmp, 0o600);
	await fs.rename(tmp, file);
}

/** Like Obsidian's normalizePath, enough for folder names from the settings. */
function normalize(p: string): string {
	return p.normalize("NFC").replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/^\/+|\/+$/g, "").trim();
}
