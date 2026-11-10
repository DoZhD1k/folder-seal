import { promises as fs } from "node:fs";
import * as path from "node:path";
import type { SealIO } from "./sync";

export const SEALED_EXT = ".seal";
export const BACKUP_DIR = ".folder-seal-backup";

/**
 * SealIO on top of a plain directory, for the command-line tool.
 *
 * Mirrors VaultIO: dot-files and dot-folders are skipped, because Obsidian
 * does not index them, so the plugin never seals them either. If the two
 * disagreed, every sync on one device would undo the other's. Before a plain
 * file is overwritten or removed, its old version goes to
 * <encrypted folder>/.folder-seal-backup/<timestamp>/..., as in the plugin.
 */
export class FsIO implements SealIO {
	private readonly stamp = new Date().toISOString().replace(/[:.]/g, "-");

	constructor(
		private readonly root: string,
		private readonly folders: string[],
		private readonly sealedRoot: string,
	) {}

	async listPlain(): Promise<string[]> {
		const out: string[] = [];
		for (const folder of this.folders) await this.walk(folder, out);
		return out;
	}

	async readPlain(p: string): Promise<Uint8Array> {
		return new Uint8Array(await fs.readFile(this.abs(p)));
	}

	async writePlain(p: string, data: Uint8Array): Promise<void> {
		if (await this.existsPlain(p)) await this.backup(p);
		await writeAtomic(this.abs(p), data);
	}

	async removePlain(p: string): Promise<void> {
		await this.backup(p);
		await fs.unlink(this.abs(p));
	}

	async existsPlain(p: string): Promise<boolean> {
		return exists(this.abs(p));
	}

	async listSealed(): Promise<string[]> {
		let names: string[];
		try {
			names = await fs.readdir(this.abs(this.sealedRoot));
		} catch (e) {
			if (isMissing(e)) return [];
			throw e;
		}
		return names.filter((n) => n.endsWith(SEALED_EXT)).map((n) => n.slice(0, -SEALED_EXT.length));
	}

	async readSealed(name: string): Promise<Uint8Array> {
		return new Uint8Array(await fs.readFile(this.sealedPath(name)));
	}

	async writeSealed(name: string, data: Uint8Array): Promise<void> {
		await writeAtomic(this.sealedPath(name), data);
	}

	async removeSealed(name: string): Promise<void> {
		await fs.unlink(this.sealedPath(name));
	}

	private async walk(rel: string, out: string[]): Promise<void> {
		let entries;
		try {
			entries = await fs.readdir(this.abs(rel), { withFileTypes: true });
		} catch (e) {
			if (isMissing(e)) return;
			throw e;
		}
		for (const entry of entries) {
			if (entry.name.startsWith(".")) continue;
			const child = `${rel}/${entry.name}`;
			if (entry.isDirectory()) await this.walk(child, out);
			else if (entry.isFile()) out.push(child);
		}
	}

	private async backup(p: string): Promise<void> {
		const root = this.folders.find((f) => p.startsWith(f + "/"));
		if (!root) throw new Error(`${p} is not in an encrypted folder`);
		const target = this.abs(`${root}/${BACKUP_DIR}/${this.stamp}/${p.slice(root.length + 1)}`);
		await fs.mkdir(path.dirname(target), { recursive: true });
		await fs.copyFile(this.abs(p), target);
	}

	private sealedPath(name: string): string {
		return this.abs(`${this.sealedRoot}/${name}${SEALED_EXT}`);
	}

	/** Vault paths always use "/", whatever the OS. */
	private abs(p: string): string {
		return path.join(this.root, ...p.split("/"));
	}
}

/** Write to a temp file next to the target, then rename: a crash never leaves half a file. */
async function writeAtomic(file: string, data: Uint8Array): Promise<void> {
	await fs.mkdir(path.dirname(file), { recursive: true });
	const tmp = `${file}.tmp-${process.pid}`;
	await fs.writeFile(tmp, data);
	await fs.rename(tmp, file);
}

export async function exists(file: string): Promise<boolean> {
	try {
		await fs.access(file);
		return true;
	} catch {
		return false;
	}
}

function isMissing(e: unknown): boolean {
	return (e as NodeJS.ErrnoException)?.code === "ENOENT";
}
