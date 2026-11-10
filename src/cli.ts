import * as os from "node:os";
import * as path from "node:path";
import { describe, forget, remember, status, sync, type CliEnv } from "./cli-core";

const USAGE = `folder-seal — Folder Seal sync without Obsidian

Usage: folder-seal <command> [vault]      (vault defaults to the current directory)

  sync      decrypt new and changed sealed files, seal local changes
  unlock    ask for the passphrase and remember the key on this machine
  forget    delete the remembered key from this machine
  status    show folders, file counts and whether a key is remembered

The passphrase is read from FOLDER_SEAL_PASSPHRASE or asked in the terminal,
and only when no remembered key fits. Device files: $FOLDER_SEAL_HOME,
default ~/.config/folder-seal.`;

async function main(): Promise<number> {
	const [command, vaultArg] = process.argv.slice(2);
	if (!command || command === "-h" || command === "--help") {
		console.log(USAGE);
		return command ? 0 : 1;
	}
	const env: CliEnv = {
		vault: path.resolve(vaultArg ?? "."),
		home: process.env.FOLDER_SEAL_HOME || path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "folder-seal"),
		passphrase: async () => process.env.FOLDER_SEAL_PASSPHRASE || askHidden("Folder Seal passphrase: "),
		log: (line) => console.error(line),
	};

	switch (command) {
		case "sync": {
			const report = await sync(env);
			for (const line of describe(report)) console.log(line);
			return report.conflicts.length ? 3 : 0;
		}
		case "unlock":
			await remember(env);
			console.log("key remembered");
			return 0;
		case "forget":
			console.log((await forget(env)) ? "key forgotten" : "no remembered key");
			return 0;
		case "status":
			for (const line of await status(env)) console.log(line);
			return 0;
		default:
			console.error(`unknown command: ${command}\n\n${USAGE}`);
			return 1;
	}
}

function askHidden(question: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const stdin = process.stdin;
		if (!stdin.isTTY) {
			reject(new Error("no passphrase: set FOLDER_SEAL_PASSPHRASE or run in a terminal"));
			return;
		}
		let answer = "";
		const finish = () => {
			stdin.setRawMode(false);
			stdin.pause();
			stdin.off("data", onData);
			process.stderr.write("\n");
		};
		const onData = (chunk: string) => {
			for (const ch of chunk) {
				if (ch === "\r" || ch === "\n") return finish(), resolve(answer);
				if (ch === "\u0003") return finish(), reject(new Error("cancelled"));
				answer = ch === "\u007f" || ch === "\b" ? answer.slice(0, -1) : answer + ch;
			}
		};
		process.stderr.write(question);
		stdin.setRawMode(true);
		stdin.setEncoding("utf8");
		stdin.resume();
		stdin.on("data", onData);
	});
}

main().then(
	(code) => process.exit(code),
	(e) => {
		console.error(`folder-seal: ${e instanceof Error ? e.message : e}`);
		process.exit(1);
	},
);
