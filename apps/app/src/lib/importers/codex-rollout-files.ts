/**
 * Node-only: finds and reads Codex rollout files for the Codex importer
 * (scripts/import-codex-rollouts.ts). Kept apart from codex-rollout.ts, which
 * is a pure parser; nothing under src/lib/server may import this module.
 *
 * Codex compresses a rollout (`.jsonl` -> `.jsonl.zst`) seven days after its
 * last write and unpacks it again when the session is resumed. It keeps the
 * modified time, and it reads the plain file when both exist (openai/codex,
 * codex-rs/rollout/src/compression.rs). Same rules here, for one more reason:
 * the server OVERWRITES a session's totals, so a rollout that is missed or
 * half read would replace a real total with a smaller one. Anything that stops
 * a read from finishing throws.
 */
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { basename, join } from 'node:path';
import * as zlib from 'node:zlib';

const PLAIN = '.jsonl';
const PACKED = '.jsonl.zst';

/** The rollout's name without either extension. Message ids are built from it, so both forms must give the same one. */
export function rolloutKey(path: string): string {
	return basename(basename(path, PACKED), PLAIN);
}

async function lineCount(path: string): Promise<number> {
	const lines = rolloutLines(path);
	let count = 0;
	while (!(await lines.next()).done) count += 1;
	return count;
}

/**
 * Every rollout under the roots, each one once. In one folder the plain file
 * wins. Across folders the longest copy does: Codex has left a file holding
 * only the first line in sessions/ after archiving a thread, and importing that
 * one would overwrite the session's stored total with nothing.
 */
export async function listRollouts(roots: string[]): Promise<string[]> {
	const found = new Map<string, Map<string, string>>(); // rollout name -> the copy in each folder
	const walk = (dir: string) => {
		for (const entry of readdirSync(dir)) {
			const full = join(dir, entry);
			if (statSync(full).isDirectory()) walk(full);
			else if (entry.endsWith(PLAIN) || entry.endsWith(PACKED)) {
				// A rollout's name holds its start time and session id, so one name is one rollout, in either folder.
				const copies = found.get(rolloutKey(full)) ?? new Map<string, string>();
				found.set(rolloutKey(full), copies);
				if (!copies.has(dir) || entry.endsWith(PLAIN)) copies.set(dir, full);
			}
		}
	};
	for (const root of roots) if (existsSync(root)) walk(root);
	const chosen: string[] = [];
	for (const copies of found.values()) {
		const paths = [...copies.values()].sort((a, b) => Number(a.endsWith(PACKED)) - Number(b.endsWith(PACKED)));
		let best = paths[0];
		if (paths.length > 1) {
			let most = -1;
			for (const path of paths) {
				const lines = await lineCount(path);
				if (lines > most) [best, most] = [path, lines];
			}
		}
		chosen.push(best);
	}
	return chosen;
}

/**
 * The rollout's lines, in either form. Lines are split by readline in both,
 * because a message id can hold a line number: another splitter would disagree
 * on a raw U+2028 and write a second set of ids.
 */
export async function* rolloutLines(path: string): AsyncGenerator<string> {
	const packed = path.endsWith(PACKED);
	if (packed && typeof zlib.createZstdDecompress !== 'function') {
		throw new Error(`${basename(path)} is compressed; reading it needs Node 22.15 or newer (this is ${process.version})`);
	}
	const file = createReadStream(path);
	const source = packed ? zlib.createZstdDecompress() : file;
	const rl = createInterface({ input: source, crlfDelay: Infinity });
	// Closing readline ends the loop below when its input fails; the error is then thrown there,
	// because a damaged file must not read as a short one.
	let failure: Error | undefined;
	const fail = (err: Error) => {
		failure ??= err;
		rl.close();
	};
	file.on('error', fail);
	let lastByte = 0;
	if (source !== file) {
		source.on('error', fail);
		source.on('data', (chunk: Buffer) => (lastByte = chunk[chunk.length - 1]));
		file.pipe(source as zlib.ZstdDecompress);
	}
	try {
		for await (const line of rl) yield line;
		if (failure) throw failure;
		// Node 22 ends a cut-off zstd stream without an error (Node 26 throws).
		// Codex ends every line with a newline, and compresses only finished files:
		// all 2,999 compressed rollouts here ended in one on 2026-12-02.
		if (packed && lastByte !== 10) throw new Error('the compressed file is cut off');
	} catch (err) {
		throw new Error(`${basename(path)}: ${err instanceof Error ? err.message : err}`, { cause: err });
	} finally {
		// A caller that stops early leaves both streams open; closing readline does
		// not close them. One leaked descriptor per rollout runs into launchd's 256 limit.
		rl.close();
		file.destroy();
		source.destroy();
	}
}
