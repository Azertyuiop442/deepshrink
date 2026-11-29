import { statSync, readFileSync, realpathSync } from 'node:fs';
import type { DeepShrinkConfig, LogLevel } from '../core/config.ts';
import type { DeepShrinkEvent } from '../core/events.ts';
import { ingestContent, type BlobMeta, type BlobStoreState } from '../core/store.ts';
import { countTextLines, formatDeltaPatch, formatWindowDelta, stripLinePrefixes, summarizeDiffTrimmed, type DeltaMeter, type DiffSummary } from '../core/delta.ts';
import { formatWindow, windowParams, type WindowCounters } from '../core/window.ts';
import { DELTA_CACHE_MAX, DELTA_MAX_MIDDLE_LINES, DELTA_MAX_RATIO, DELTA_PRIOR_CANDIDATES, NOTE_OVERHEAD_CHARS } from './executor-utils.ts';
import type { PersistentStore } from './store.ts';

export interface ToolServeCtx {
	config: DeepShrinkConfig;
	state: BlobStoreState;
	blobContents: Map<string, string>;
	deltaCache: Map<string, { mtimeMs: number; size: number; oldHash: string; summary: DiffSummary; newLines: number; totalOldLines: number }>;
	deltaMeter: DeltaMeter;
	windowCounters: WindowCounters;
	sessionDeltaChars: number;
	lastIndexSync: number;
	workspace: string;
	sessionId: string;
	deps: { store: PersistentStore };
	fidelityServeCap: number;
	serialized<T>(fn: () => Promise<T> | T): Promise<T>;
	emit(type: DeepShrinkEvent['type'], level: LogLevel, partial: Record<string, unknown>): void;
	persistMeters(): Promise<void>;
	maybeCheckpoint(force?: boolean): Promise<void>;
	indexIngest(hash: string, content: string, path?: string): void;
	indexForget(hashes: Set<string>): void;
	markServed(hash: string): void;
	isStubSafe(hash: string): boolean;
	playbookServe(path: string | undefined, hash: string): void;
	playbookStale(path: string | undefined): void;
}

export function bestFullFileCandidate(ctx: ToolServeCtx, real: string): BlobMeta | undefined {
	let best: BlobMeta | undefined;
	for (const meta of ctx.state.blobs.values()) {
		if (meta.source !== 'read_file' || meta.fullFile !== true) continue;
		if (meta.realPath !== real) continue;
		if (!ctx.blobContents.has(meta.hash)) continue;
		const lastRef = meta.lastRef || 0;
		const createdAt = meta.createdAt || 0;
		if (best === undefined || lastRef > (best.lastRef || 0) || (lastRef === (best.lastRef || 0) && createdAt >= (best.createdAt || 0))) {
			best = meta;
		}
	}
	return best;
}

export function readRawTextFile(ctx: ToolServeCtx, real: string): { text: string; mtimeMs: number; size: number; ctimeMs: number } | undefined {
	try {
		const st0 = statSync(real);
		if (st0.size > ctx.config.maxFullFileBytes) return undefined;
		if (st0.size === 0) return undefined;
		const raw = readFileSync(real);
		if (raw.includes(0)) return undefined;
		let ctrl = 0;
		for (let i = 0; i < Math.min(raw.length, 8192); i++) {
			const c = raw[i];
			if (c < 32 && c !== 9 && c !== 10 && c !== 13) ctrl++;
		}
		if (ctrl / Math.min(raw.length, 8192) > 0.1) return undefined;
		let text: string;
		if (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe) {
			text = raw.subarray(2).toString('utf16le');
		} else if (raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) {
			text = raw.subarray(3).toString('utf8');
		} else {
			text = raw.toString('utf8');
		}
		const st1 = statSync(real);
		if (st1.mtimeMs !== st0.mtimeMs || st1.size !== st0.size || st1.ctimeMs !== st0.ctimeMs) return undefined;
		return { text, mtimeMs: st1.mtimeMs, size: st1.size, ctimeMs: st1.ctimeMs };
	} catch {
		return undefined;
	}
}

export function fileDelta(ctx: ToolServeCtx, real: string, oldHash: string, oldContent: string, read: { text: string; mtimeMs: number; size: number }): DiffSummary | undefined {
	const cached = ctx.deltaCache.get(real);
	if (cached && cached.mtimeMs === read.mtimeMs && cached.size === read.size && cached.oldHash === oldHash) {
		return cached.summary;
	}
	const summary = summarizeDiffTrimmed(oldContent, read.text, DELTA_MAX_MIDDLE_LINES);
	if (summary === undefined) return undefined;
	if (ctx.deltaCache.size >= DELTA_CACHE_MAX) {
		const oldest = ctx.deltaCache.keys().next().value;
		if (oldest !== undefined) ctx.deltaCache.delete(oldest);
	}
	ctx.deltaCache.set(real, {
		mtimeMs: read.mtimeMs,
		size: read.size,
		oldHash,
		summary,
		newLines: countTextLines(read.text),
		totalOldLines: countTextLines(oldContent),
	});
	return summary;
}

export function buildReReadDelta(ctx: ToolServeCtx, content: string, path: string, real: string): string | undefined {
	ctx.deltaMeter.considered++;
	const target = stripLinePrefixes(content);
	const candidates = [...ctx.state.blobs.values()]
		.filter(m => m.source === 'read_file' && (m.realPath === real || m.filePath === path))
		.filter(m => ctx.blobContents.has(m.hash))
		.sort((a, b) => (b.lastRef || 0) - (a.lastRef || 0))
		.slice(0, DELTA_PRIOR_CANDIDATES);
	if (candidates.length === 0) {
		ctx.deltaMeter.noPrior++;
		return undefined;
	}
	let stubUnsafe = false;
	let ratioBlocked = false;
	let oversize = false;
	let patchBlocked = false;
	for (const prior of candidates) {
		if (!ctx.isStubSafe(prior.hash)) {
			stubUnsafe = true;
			continue;
		}
		const prevContent = ctx.blobContents.get(prior.hash);
		if (prevContent === undefined) continue;
		const prev = stripLinePrefixes(prevContent);
		if (prev === target) continue;
		const summary = summarizeDiffTrimmed(prev, target, DELTA_MAX_MIDDLE_LINES);
		if (summary === undefined) {
			oversize = true;
			continue;
		}
		if (summary.added + summary.removed === 0) continue;
		if (summary.changedRatio > DELTA_MAX_RATIO) {
			ratioBlocked = true;
			continue;
		}
		const unchanged = Math.max(0, countTextLines(target) - summary.added);
		const ref = `[blob:${prior.hash.slice(0, ctx.config.hashPrefixChars)}]`;
		const patch = formatDeltaPatch(summary, path, { unchanged, ref });
		if (patch.length >= target.length) {
			patchBlocked = true;
			continue;
		}
		ctx.deltaMeter.servedFull++;
		ctx.deltaMeter.savedChars += Math.max(0, target.length - patch.length);
		ctx.sessionDeltaChars += Math.max(0, target.length - patch.length);
		return patch;
	}
	if (stubUnsafe) ctx.deltaMeter.notStubSafe++;
	else if (ratioBlocked) ctx.deltaMeter.ratioTooBig++;
	else if (oversize) ctx.deltaMeter.oversize++;
	else if (patchBlocked) ctx.deltaMeter.patchTooBig++;
	return undefined;
}

export async function tryServeDeltaFull(ctx: ToolServeCtx, real: string, path: string): Promise<{
	hash: string;
	content: string;
	ref: string;
	stale: boolean;
	ageMs: number;
	deltaServe: boolean;
} | undefined> {
	const cand = bestFullFileCandidate(ctx, real);
	ctx.deltaMeter.considered++;
	if (cand === undefined) {
		ctx.deltaMeter.noPrior++;
		return undefined;
	}
	if (!ctx.isStubSafe(cand.hash)) {
		ctx.deltaMeter.notStubSafe++;
		return undefined;
	}
	const oldContent = ctx.blobContents.get(cand.hash);
	if (oldContent === undefined) {
		ctx.deltaMeter.noPrior++;
		return undefined;
	}
	const read = readRawTextFile(ctx, real);
	if (read === undefined) {
		ctx.deltaMeter.oversize++;
		return undefined;
	}
	const summary = fileDelta(ctx, real, cand.hash, oldContent, read);
	if (summary === undefined) {
		ctx.deltaMeter.oversize++;
		return undefined;
	}
	const ref = `[blob:${cand.hash.slice(0, ctx.config.hashPrefixChars)}]`;
	const full = read.text.length;
	let patch: string;
	if (summary.added + summary.removed === 0) {
		patch = formatDeltaPatch(summary, path, { unchanged: countTextLines(read.text), ref });
	} else {
		if (summary.changedRatio > DELTA_MAX_RATIO) {
			ctx.deltaMeter.ratioTooBig++;
			return undefined;
		}
		const unchanged = Math.max(0, countTextLines(read.text) - summary.added);
		patch = formatDeltaPatch(summary, path, { unchanged, ref });
	}
	if (patch.length >= full || patch.length > ctx.fidelityServeCap - NOTE_OVERHEAD_CHARS) {
		ctx.deltaMeter.patchTooBig++;
		return undefined;
	}
	ctx.deltaMeter.servedFull++;
	ctx.deltaMeter.savedChars += Math.max(0, full - patch.length);
	ctx.sessionDeltaChars += Math.max(0, full - patch.length);
	ctx.playbookServe(real, cand.hash);
	await ctx.persistMeters();
	ctx.emit('view', 'info', { action: 'delta-elide', path, bytes: full, patchBytes: patch.length, mode: 'full' });
	await ingestFullFile(ctx, path, ctx.workspace);
	return { hash: cand.hash, content: patch, ref, stale: false, ageMs: 0, deltaServe: true };
}

export async function tryServeWindowDelta(ctx: ToolServeCtx, real: string, input: Record<string, unknown>): Promise<{
	hash: string;
	content: string;
	ref: string;
	stale: boolean;
	ageMs: number;
	deltaServe: boolean;
} | undefined> {
	const { offset, limit } = windowParams(input);
	if (offset <= 0 || limit <= 0) return undefined;
	const cand = bestFullFileCandidate(ctx, real);
	ctx.deltaMeter.considered++;
	if (cand === undefined) {
		ctx.deltaMeter.noPrior++;
		return undefined;
	}
	if (!ctx.isStubSafe(cand.hash)) {
		ctx.deltaMeter.notStubSafe++;
		return undefined;
	}
	const oldContent = ctx.blobContents.get(cand.hash);
	if (oldContent === undefined) {
		ctx.deltaMeter.noPrior++;
		return undefined;
	}
	const read = readRawTextFile(ctx, real);
	if (read === undefined) {
		ctx.deltaMeter.oversize++;
		return undefined;
	}
	const summary = fileDelta(ctx, real, cand.hash, oldContent, read);
	if (summary === undefined) {
		ctx.deltaMeter.oversize++;
		return undefined;
	}
	if (summary.added + summary.removed === 0) return undefined;
	if (summary.changedRatio > DELTA_MAX_RATIO) {
		ctx.deltaMeter.ratioTooBig++;
		return undefined;
	}
	const totalNew = countTextLines(read.text);
	const totalOld = countTextLines(oldContent);
	const ref = `[blob:${cand.hash.slice(0, ctx.config.hashPrefixChars)}]`;
	const rendered = formatWindowDelta(summary, real, offset, limit, totalNew, totalOld, { ref });
	if (rendered === undefined) {
		ctx.deltaMeter.windowFailOpen++;
		return undefined;
	}
	const slice = formatWindow(read.text, offset, limit);
	if (slice === null) {
		ctx.deltaMeter.windowFailOpen++;
		return undefined;
	}
	if (rendered.text.length + NOTE_OVERHEAD_CHARS >= slice.length || rendered.text.length > ctx.fidelityServeCap - NOTE_OVERHEAD_CHARS) {
		ctx.deltaMeter.patchTooBig++;
		return undefined;
	}
	if (rendered.kind === 'unchanged') ctx.deltaMeter.windowUnchanged++;
	ctx.deltaMeter.servedWindow++;
	ctx.deltaMeter.savedChars += Math.max(0, slice.length - rendered.text.length);
	ctx.sessionDeltaChars += Math.max(0, slice.length - rendered.text.length);
	ctx.playbookServe(real, cand.hash);
	await ctx.persistMeters();
	ctx.emit('view', 'info', { action: 'delta-elide', path: real, offset, limit, bytes: slice.length, patchBytes: rendered.text.length, mode: 'window' });
	await ingestFullFile(ctx, real, ctx.workspace);
	return { hash: cand.hash, content: rendered.text, ref, stale: false, ageMs: 0, deltaServe: true };
}

export async function ingestFullFile(ctx: ToolServeCtx, path: string, ws: string): Promise<void> {
	try {
		
		
		let real: string;
		try {
			real = realpathSync(path);
		} catch {
			return; 
		}
		const read = readRawTextFile(ctx, real);
		if (read === undefined) return;
		const res = ingestContent(ctx.state, read.text, ctx.sessionId, ctx.config, Date.now(), false, {
			workspace: ws,
			source: 'read_file',
			filePath: path,
			fileMtime: read.mtimeMs,
			fileSize: read.size,
			fileCtime: read.ctimeMs,
			fullFile: true,
			realPath: real,
		});
		if (res.newBlobs > 0) {
			await ctx.deps.store.saveBlob(res.hash, read.text);
			ctx.blobContents.set(res.hash, read.text);
			ctx.indexIngest(res.hash, read.text, real);
			ctx.markServed(res.hash);
			ctx.emit('store', 'debug', { action: 'full-file', hash: res.short, path: real, bytes: read.text.length });
		}
		if (res.superseded.length > 0) {
			const goneFullFile = new Set(res.superseded);
			for (const h of res.superseded) {
				try { await ctx.deps.store.deleteBlob(h); } catch (e) {
					ctx.emit('store', 'warn', { action: 'fullfile-supersede-delete', hash: h.slice(0, ctx.config.hashPrefixChars), error: String(e) });
				}
				ctx.blobContents.delete(h);
			}
			ctx.indexForget(goneFullFile);
		}
		if (res.newBlobs > 0 || res.superseded.length > 0) await ctx.maybeCheckpoint();
	} catch (e) {
		
		
		ctx.emit('store', 'warn', { action: 'full-file-ingest', error: String(e) });
	}
}













export async function tryServeWindowed(ctx: ToolServeCtx, key: string, input: Record<string, unknown>): Promise<{ hash: string; content: string; ref: string; stale: boolean; ageMs: number } | undefined> {
	const { offset, limit } = windowParams(input);
	if (offset <= 0 || limit <= 0) return undefined;
	
	let real: string;
	try {
		real = realpathSync(key);
	} catch {
		ctx.windowCounters.windowMissNoBlob++;
		return undefined;
	}
	
	if (!ctx.lastIndexSync || Date.now() - ctx.lastIndexSync > 1000) {
		await ctx.serialized(async () => {
			try {
				const { state: diskState } = await ctx.deps.store.loadState();
				if (diskState.indexRev > ctx.state.indexRev) {
					for (const [hash, meta] of diskState.blobs) {
						if (!ctx.state.blobs.has(hash)) ctx.state.blobs.set(hash, meta);
					}
					ctx.state.indexRev = diskState.indexRev;
				}
			} catch {}
		});
		ctx.lastIndexSync = Date.now();
	}
	
	let best: { hash: string; lastRef: number; createdAt: number } | undefined;
	for (const [hash, meta] of ctx.state.blobs) {
		if (meta.source !== 'read_file' || meta.fullFile !== true) continue;
		if (meta.realPath !== real) continue;
		const lastRef = meta.lastRef || 0;
		const createdAt = meta.createdAt || 0;
		if (!best || lastRef > best.lastRef || (lastRef === best.lastRef && createdAt >= best.createdAt)) {
			best = { hash, lastRef, createdAt };
		}
	}
	if (!best) {
		ctx.windowCounters.windowMissNoBlob++;
		return undefined;
	}
	let content = ctx.blobContents.get(best.hash);
	if (content === undefined) {
		content = await ctx.deps.store.readBlob(best.hash);
		if (content !== undefined) ctx.blobContents.set(best.hash, content);
	}
	if (content === undefined) {
		ctx.windowCounters.windowMissNoBlob++;
		return undefined;
	}
	const meta = ctx.state.blobs.get(best.hash)!;
	
	let stale = false;
	try {
		const st = statSync(real);
		if (meta.fileMtime !== undefined) {
			stale = st.mtimeMs !== meta.fileMtime || st.size !== meta.fileSize
				|| meta.fileCtime === undefined || st.ctimeMs !== meta.fileCtime;
		} else {
			stale = meta.editedByModel === true;
		}
	} catch {
		stale = true;
	}
	if (stale) {
		ctx.windowCounters.windowMissStale++;
		ctx.windowCounters.windowRereadModified++;
		ctx.playbookStale(real);
		return undefined;
	}
	
	const sliced = formatWindow(content, offset, limit);
	if (sliced === null) {
		ctx.windowCounters.windowMissOutOfBounds++;
		return undefined;
	}
	ctx.windowCounters.windowServed++;
	ctx.emit('store', 'info', { action: 'window-serve', path: real, offset, limit, bytes: sliced.length });
	
	
	ctx.markServed(best.hash);
	ctx.playbookServe(real, best.hash);
	return {
		hash: best.hash,
		content: sliced,
		ref: `[blob:${meta.hash.slice(0, ctx.config.hashPrefixChars)}:${content.length}]`,
		stale: false,
		ageMs: Date.now() - (meta.lastRef || meta.createdAt || Date.now()),
	};
}
