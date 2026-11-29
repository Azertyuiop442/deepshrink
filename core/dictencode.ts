import { commitmentRanges, compareCommitments } from './commitments.ts';

export interface DictEncodeOptions {
	minFreq?: number;
	maxAtoms?: number;
	maxEntries?: number;
	minSavingsPct?: number;
}

export interface DictEncodeResult {
	text: string;
	wasEncoded: boolean;
	entries: number;
	prefix: string;
	savedChars: number;
}

interface Atom {
	start: number;
	end: number;
}

interface Candidate {
	span: string;
	count: number;
	score: number;
}

interface Selection {
	entries: string[];
	covers: Array<{ s: number; e: number; id: number }>;
}

const PREFIX_CANDIDATES = ['M', 'Z', 'Y', 'X', 'W', 'K', 'J', 'G'];
const OPEN_TOKEN = '\u27E6';
const CLOSE_TOKEN = '\u27E7';
const MIN_TEXT_CHARS = 256;
const MAX_ATOM_COUNT = 80_000;
const MAX_SPAN_CHARS = 96;
const MIN_CANDIDATE_GAIN = 4;
const MAX_CANDIDATES = 4000;
const BODY_MARK = '[dsbody]';

function atomize(text: string): Atom[] {
	const atoms: Atom[] = [];
	const re = /[\p{L}\p{N}_]+|[^\s]/gu;
	for (const m of text.matchAll(re)) {
		const start = m.index ?? 0;
		atoms.push({ start, end: start + m[0].length });
	}
	return atoms;
}

function forEachSpan(text: string, atoms: Atom[], maxAtoms: number, cb: (span: string, start: number, end: number) => void): void {
	for (let i = 0; i < atoms.length; i++) {
		for (let len = 1; len <= maxAtoms && i + len - 1 < atoms.length; len++) {
			if (len > 1 && text.slice(atoms[i + len - 2].end, atoms[i + len - 1].start).includes('\n')) break;
			const start = atoms[i].start;
			const end = atoms[i + len - 1].end;
			if (end - start > MAX_SPAN_CHARS) break;
			cb(text.slice(start, end), start, end);
		}
	}
}

function pickPrefix(text: string): string {
	for (const prefix of PREFIX_CANDIDATES) {
		if (!new RegExp(`${OPEN_TOKEN}${prefix}\\d+${CLOSE_TOKEN}`).test(text)) return prefix;
	}
	return '';
}

function tokenFor(prefix: string, id: number): string {
	return `${OPEN_TOKEN}${prefix}${id}${CLOSE_TOKEN}`;
}

function candidateGain(freq: number, spanChars: number, metaChars: number): number {
	return (freq - 1) * spanChars - (freq + 1) * metaChars - 2;
}

function collectCandidates(text: string, atoms: Atom[], minFreq: number, maxAtoms: number): Candidate[] {
	const counts = new Map<string, number>();
	forEachSpan(text, atoms, maxAtoms, (span) => {
		counts.set(span, (counts.get(span) ?? 0) + 1);
	});
	const out: Candidate[] = [];
	for (const [span, count] of counts) {
		if (count < minFreq) continue;
		if (candidateGain(count, span.length, 5) < MIN_CANDIDATE_GAIN) continue;
		out.push({ span, count, score: span.length * count });
	}
	out.sort((a, b) => b.score - a.score || (a.span < b.span ? -1 : a.span > b.span ? 1 : 0));
	return out.slice(0, MAX_CANDIDATES);
}

function collectPositions(text: string, atoms: Atom[], maxAtoms: number, wanted: Set<string>): Map<string, Array<[number, number]>> {
	const positions = new Map<string, Array<[number, number]>>();
	forEachSpan(text, atoms, maxAtoms, (span, start, end) => {
		if (!wanted.has(span)) return;
		const arr = positions.get(span) ?? [];
		arr.push([start, end]);
		positions.set(span, arr);
	});
	return positions;
}

function rangeFree(coverage: Uint8Array, veto: Uint8Array, s: number, e: number): boolean {
	for (let k = s; k < e; k++) {
		if (coverage[k] !== 0 || veto[k] !== 0) return false;
	}
	return true;
}

function selectEntries(text: string, candidates: Candidate[], positions: Map<string, Array<[number, number]>>, prefix: string, minFreq: number, maxEntries: number): Selection {
	const veto = new Uint8Array(text.length);
	for (const [s, e] of commitmentRanges(text)) veto.fill(1, Math.max(0, s), Math.min(text.length, e));
	const coverage = new Uint8Array(text.length);
	const entries: string[] = [];
	const covers: Selection['covers'] = [];
	for (const candidate of candidates) {
		if (entries.length >= maxEntries) break;
		const picked: Array<[number, number]> = [];
		for (const [s, e] of positions.get(candidate.span) ?? []) {
			if (!rangeFree(coverage, veto, s, e)) continue;
			picked.push([s, e]);
			coverage.fill(1, s, e);
		}
		const id = entries.length + 1;
		const gain = candidateGain(picked.length, candidate.span.length, tokenFor(prefix, id).length);
		if (picked.length < minFreq || gain < MIN_CANDIDATE_GAIN) {
			for (const [s, e] of picked) coverage.fill(0, s, e);
			continue;
		}
		entries.push(candidate.span);
		for (const [s, e] of picked) covers.push({ s, e, id });
	}
	return { entries, covers };
}

function renderDict(text: string, prefix: string, selection: Selection): string {
	const covers = [...selection.covers].sort((a, b) => a.s - b.s);
	let body = '';
	let pos = 0;
	for (const c of covers) {
		body += text.slice(pos, c.s) + tokenFor(prefix, c.id);
		pos = c.e;
	}
	body += text.slice(pos);
	const dictLines = selection.entries.map((span, i) => `${tokenFor(prefix, i + 1)}=${span}`);
	return [`[dsdict ${prefix}]`, ...dictLines, BODY_MARK, body].join('\n');
}

export function encodeWithDict(text: string, opts: DictEncodeOptions = {}): DictEncodeResult {
	const minFreq = opts.minFreq ?? 3;
	const maxAtoms = opts.maxAtoms ?? 8;
	const maxEntries = opts.maxEntries ?? 64;
	const minSavingsPct = opts.minSavingsPct ?? 10;
	const fail: DictEncodeResult = { text, wasEncoded: false, entries: 0, prefix: '', savedChars: 0 };
	if (text.length < MIN_TEXT_CHARS) return fail;
	const atoms = atomize(text);
	if (atoms.length < minFreq || atoms.length > MAX_ATOM_COUNT) return fail;
	const prefix = pickPrefix(text);
	if (!prefix) return fail;
	const candidates = collectCandidates(text, atoms, minFreq, maxAtoms);
	if (candidates.length === 0) return fail;
	const positions = collectPositions(text, atoms, maxAtoms, new Set(candidates.map((c) => c.span)));
	const selection = selectEntries(text, candidates, positions, prefix, minFreq, maxEntries);
	if (selection.entries.length === 0) return fail;
	const output = renderDict(text, prefix, selection);
	const savedChars = text.length - output.length;
	if (savedChars <= 0 || savedChars * 100 < text.length * minSavingsPct) return fail;
	if (compareCommitments(text, output).missed.length > 0) return fail;
	return { text: output, wasEncoded: true, entries: selection.entries.length, prefix, savedChars };
}

export function decodeDict(text: string): string {
	const lines = text.split('\n');
	const head = /^\[dsdict ([A-Z])\]$/.exec(lines[0] ?? '');
	if (!head) return text;
	const prefix = head[1];
	const marker = lines.indexOf(BODY_MARK, 1);
	if (marker < 1) return text;
	const dictRe = new RegExp(`^${OPEN_TOKEN}${prefix}(\\d+)${CLOSE_TOKEN}=(.*)$`);
	const dict = new Map<string, string>();
	for (let i = 1; i < marker; i++) {
		const m = dictRe.exec(lines[i]);
		if (!m) return text;
		dict.set(m[1], m[2]);
	}
	const body = lines.slice(marker + 1).join('\n');
	const tokenRe = new RegExp(`${OPEN_TOKEN}${prefix}(\\d+)${CLOSE_TOKEN}`, 'g');
	let ok = true;
	const out = body.replace(tokenRe, (all, id: string) => {
		const value = dict.get(id);
		if (value === undefined) {
			ok = false;
			return all;
		}
		return value;
	});
	return ok ? out : text;
}
