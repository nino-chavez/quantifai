import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { listRollouts, rolloutKey, rolloutLines } from './codex-rollout-files';
import { createCodexRolloutParser } from './codex-rollout';

const NAME = 'rollout-2026-11-02T10-00-00-01a00000-0000-7000-8000-000000000001.jsonl';
const usage = (input: number) => ({ input_tokens: input, cached_input_tokens: 0, output_tokens: 1 });
const line = (type: string, payload: object) => JSON.stringify({ type, timestamp: '2026-11-02T10:00:00Z', payload });
const TEXT =
	[
		line('session_meta', { id: 'sess-1', cwd: '/repo', originator: 'Codex Desktop' }),
		line('turn_context', { model: 'gpt-5.6-terra' }),
		// A raw U+2028 splits a line in readline; both forms must count it the same way.
		line('response_item', { type: 'message', text: `a${String.fromCharCode(0x2028)}b ${'x'.repeat(200_000)}` }),
		line('event_msg', { type: 'token_count', info: { total_token_usage: usage(100) } }),
		line('event_msg', { type: 'token_count', info: { total_token_usage: usage(250) } })
	].join('\n') + '\n';

let home: string;
const put = (rel: string, body: string | Buffer) => {
	const path = join(home, rel);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, body);
	return path;
};
const read = async (path: string) => {
	const out: string[] = [];
	for await (const l of rolloutLines(path)) out.push(l);
	return out;
};
const parse = async (path: string) => {
	const parser = createCodexRolloutParser({ fileKey: rolloutKey(path) });
	(await read(path)).forEach((l, i) => parser.push(l, i));
	return parser.finish();
};

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), 'codex-rollouts-'));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe('listRollouts', () => {
	it('finds plain and compressed rollouts and nothing else', async () => {
		const plain = put('sessions/2026/11/02/' + NAME, TEXT);
		const packed = put(`archived_sessions/${NAME.replace('0001.jsonl', '0002.jsonl')}.zst`, zstdCompressSync(TEXT));
		put('sessions/2026/11/02/notes.txt', '');
		put(`sessions/2026/11/02/${NAME}.zst.tmp`, '');
		expect(await listRollouts([join(home, 'sessions'), join(home, 'archived_sessions'), join(home, 'missing')])).toEqual([plain, packed]);
	});

	it('returns a rollout once, as the plain file, when both forms exist', async () => {
		const plain = put('sessions/' + NAME, TEXT);
		put(`sessions/${NAME}.zst`, zstdCompressSync(TEXT));
		expect(await listRollouts([join(home, 'sessions')])).toEqual([plain]);
	});

	it('does the same across the two folders, in either order', async () => {
		const packed = put(`sessions/${NAME}.zst`, zstdCompressSync(TEXT));
		const plain = put('archived_sessions/' + NAME, TEXT);
		const roots = [dirname(packed), dirname(plain)];
		expect(await listRollouts(roots)).toEqual([plain]);
		expect(await listRollouts(roots.reverse())).toEqual([plain]);
	});

	it('never lets a file holding only the first line hide the archived transcript', async () => {
		const stub = TEXT.split('\n')[0] + '\n';
		const left = put('sessions/2026/11/02/' + NAME, stub);
		const packed = put(`archived_sessions/${NAME}.zst`, zstdCompressSync(TEXT));
		const roots = [join(home, 'sessions'), join(home, 'archived_sessions')];
		expect(await listRollouts(roots)).toEqual([packed]);
		expect(await listRollouts([...roots].reverse())).toEqual([packed]);
		rmSync(packed);
		const plain = put('archived_sessions/' + NAME, TEXT);
		expect(await listRollouts(roots)).toEqual([plain]);
		rmSync(plain);
		expect(await listRollouts(roots)).toEqual([left]);
	});

	it('throws when one of two copies cannot be read, so a short one is never imported in its place', async () => {
		put('sessions/' + NAME, TEXT.split('\n')[0] + '\n');
		put(`archived_sessions/${NAME}.zst`, 'not zstd');
		await expect(listRollouts([join(home, 'sessions'), join(home, 'archived_sessions')])).rejects.toThrow(NAME);
	});
});

describe('rolloutLines', () => {
	it('gives a compressed rollout the same lines, totals and message ids as the plain one', async () => {
		const plain = put('sessions/' + NAME, TEXT);
		const packed = put(`archived_sessions/${NAME}.zst`, zstdCompressSync(TEXT));
		expect(await read(packed)).toEqual(await read(plain));
		const [a, b] = [await parse(plain), await parse(packed)];
		expect(b).toEqual(a);
		// The ids the server already holds for this rollout; a new set would be stored beside them.
		expect(b.messages.map((m) => m.messageId.startsWith(`codex:sess-1:${NAME.replace('.jsonl', '')}:`))).toEqual([true, true]);
		expect(b.messages.reduce((s, m) => s + m.inputTokens, 0)).toBe(250);
	});

	it('throws on a damaged or cut-off file instead of returning fewer lines', async () => {
		const whole = zstdCompressSync(TEXT.repeat(20));
		await expect(read(put(`a/${NAME}.zst`, whole.subarray(0, whole.length - 20)))).rejects.toThrow(NAME);
		await expect(read(put(`b/${NAME}.zst`, 'not zstd'))).rejects.toThrow(NAME);
		await expect(read(join(home, 'gone.jsonl'))).rejects.toThrow('gone.jsonl');
		await expect(read(join(home, 'gone.jsonl.zst'))).rejects.toThrow('gone.jsonl.zst');
	});

	it('can be stopped after the first line', async () => {
		const packed = put(`sessions/${NAME}.zst`, zstdCompressSync(TEXT.repeat(20)));
		for await (const l of rolloutLines(packed)) {
			expect(l).toContain('session_meta');
			break;
		}
	});
});
