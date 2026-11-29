import { statSync } from 'node:fs';
import type { DeepShrinkConfig, LogLevel } from '../core/config.ts';
import type { DeepShrinkEvent } from '../core/events.ts';
import type { BlobMeta, BlobStoreState } from '../core/store.ts';
import { scoreConfidence, freshnessSignals, type FreshnessSignals } from '../core/confidence.ts';
import { rrfFuse } from '../core/rrf.ts';
import { mmrRerank, contentSimilarity } from '../core/mmr.ts';
import { redact } from '../core/redact.ts';
import { extractSymbol } from '../core/symbol.ts';
import { dirSignature, resolveTildePath, scoreRelevanceHits, type RecallHit, type StaleHint, type RecallMeter, type FidelityMeter } from './executor-utils.ts';
import type { TermIndexer } from './term-index.ts';
import type { PersistentStore } from './store.ts';

const MMR_WINDOW = 64;

function rankWithTies<T extends { ref: string }>(items: T[], value: (item: T) => number): Map<string, number> {
	const sorted = [...items].sort((a, b) => value(b) - value(a));
	const ranks = new Map<string, number>();
	let previous: number | undefined;
	let rank = 0;
	sorted.forEach((item, i) => {
		const v = value(item);
		if (previous === undefined || v !== previous) rank = i + 1;
		ranks.set(item.ref, rank);
		previous = v;
	});
	return ranks;
}

export interface RecallCtx {
	config: DeepShrinkConfig;
	state: BlobStoreState;
	blobContents: Map<string, string>;
	workspace: string;
	deps: { store: PersistentStore };
	indexer: TermIndexer;
	recallMeter: RecallMeter;
	fidelityMeter: FidelityMeter;
	calibrationSamples: Array<{ confidence: number; used: boolean; hit: boolean }>;
	behavior: { readsWithoutPriorRecall: number; recallThenRead: number };
	recallInjectedChars: number;
	lastRecallOutcome: 'stale' | 'miss' | 'hit' | undefined;
	staleVerdictCache?: Map<string, { at: number; reason: string; score: number; flags: string[] }>;
	serialized<T>(fn: () => Promise<T> | T): Promise<T>;
	emit(type: DeepShrinkEvent['type'], level: LogLevel, partial: Record<string, unknown>): void;
	markServed(hash: string): void;
	playbookServe(path: string | undefined, hash: string): void;
	playbookStale(path: string | undefined): void;
}

const STALE_VERDICT_TTL_MS = 5_000;

export async function recall(ctx: RecallCtx, query: string, limit = 5, opts: { fullContent?: boolean } = {}): Promise<{ hits: RecallHit[]; staleHints: StaleHint[]; total: number }> {
	const startedAt = Date.now();
	const lookupsBefore = ctx.recallMeter.pathLookups;
	ctx.recallMeter.recalls++;
	ctx.fidelityMeter.recallCalls++;
	
	
	if (!query || query.trim() === '') return { hits: [], staleHints: [], total: 0 };
	await ctx.serialized(async () => {
		
		
		
		
		
		try {
			const { state: diskState } = await ctx.deps.store.loadState();
			if (diskState.indexRev > ctx.state.indexRev || [...diskState.blobs.keys()].some(h => !ctx.state.blobs.has(h))) {
				for (const [hash, meta] of diskState.blobs) {
					if (!ctx.state.blobs.has(hash)) {
						ctx.state.blobs.set(hash, meta);
					}
				}
				ctx.state.indexRev = Math.max(ctx.state.indexRev, diskState.indexRev);
			}
		} catch {}
	});
	
	const safeQuery = query.slice(0, 512);
	let pattern: RegExp;
	try {
		pattern = new RegExp(safeQuery, 'i');
	} catch {
		pattern = new RegExp(safeQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
	}
	
	
	
	
	
	const terms = safeQuery.trim().split(/\s+/).filter(t => t.length > 0);
	const multiTerm = terms.length > 1;
	const hits: RecallHit[] = [];
	const staleHints: StaleHint[] = [];
	let total = 0;
	
	
	
	const ws = ctx.workspace;
	const all = [...ctx.state.blobs.entries()];
	
	
	const newestByCmd = new Map<string, { hash: string; lastRef: number }>();
	for (const [hash, meta] of all) {
		if (!meta.workspace || meta.workspace !== ws) continue;
		const key = `${meta.source}|${meta.command ?? ''}`;
		const prev = newestByCmd.get(key);
		if (!prev || meta.lastRef > prev.lastRef) newestByCmd.set(key, { hash, lastRef: meta.lastRef });
	}
	
	
	
	
	
	
	let candidates = all;
	if (multiTerm) {
		const queryTermsClean = terms.map(t => t.toLowerCase());
		const indexed = ctx.indexer.query(queryTermsClean, ctx);
		if (indexed.length > 0) {
			ctx.recallMeter.pathLookups++;
			const set = new Set(indexed);
			candidates = all.filter(([h]) => set.has(h));
		}
		
		
	} else {
		
		
		if (/[\\/.]/.test(safeQuery)) {
			const indexed = ctx.indexer.pathLookup(safeQuery, ctx);
			if (indexed.length > 0) {
				ctx.recallMeter.pathLookups++;
				const set = new Set(indexed);
				candidates = all.filter(([h]) => set.has(h));
			}
		}
	}
	const now = Date.now();
	const staleDropped = new Set<string>();
	const statMemo = new Map<string, { mtimeMs: number; size: number; ctimeMs: number } | null>();
	const statPathNow = (raw: string) => {
		const key = resolveTildePath(raw);
		if (!statMemo.has(key)) {
			try {
				const st = statSync(key);
				statMemo.set(key, { mtimeMs: st.mtimeMs, size: st.size, ctimeMs: st.ctimeMs });
			} catch {
				statMemo.set(key, null);
			}
		}
		return statMemo.get(key)!;
	};
	const staleCache = ctx.staleVerdictCache ?? (ctx.staleVerdictCache = new Map());
	for (const [hash, meta] of candidates) {
		
		
		
		if (meta.workspace && meta.workspace !== ws) continue;
		if (!meta.workspace && ws) continue;
		
		
		
		if (meta.source === 'edit_file' || meta.source === 'write_file'
			|| meta.source === 'apply_patch' || meta.source === 'create_file') {
			continue;
		}
		let content = ctx.blobContents.get(hash);
		if (content === undefined) {
			content = await ctx.deps.store.readBlob(hash);
			if (content !== undefined) ctx.blobContents.set(hash, content);
		}
		if (content === undefined) continue;
		
		
		
		
		let matched = false;
		let matchIndex = -1;
		if (multiTerm) {
			for (const t of terms) {
				const idx = content.toLowerCase().indexOf(t.toLowerCase());
				if (idx !== -1) { matched = true; matchIndex = idx; break; }
			}
		} else {
			const m = pattern.exec(content);
			if (m !== null) { matched = true; matchIndex = m.index; }
		}
		if (!matched) continue;
		total++;
		const short = meta.hash.slice(0, ctx.config.hashPrefixChars);

		const cachedStale = staleCache.get(meta.hash);
		if (cachedStale && now - cachedStale.at < STALE_VERDICT_TTL_MS) {
			ctx.recallMeter.droppedStale++;
			staleDropped.add(hash);
			staleHints.push({
				short,
				ref: `[blob:${short}:${content.length}]`,
				reason: cachedStale.reason,
				score: cachedStale.score,
				flags: cachedStale.flags,
			});
			continue;
		}
		
		
		let fileNow: FreshnessSignals['fileNow'] = undefined;
		let shellFileNow: FreshnessSignals['shellFileNow'] = undefined;
		let dirNow: FreshnessSignals['dirNow'] = undefined;
		if (meta.source === 'read_file' && meta.filePath) {
			fileNow = statPathNow(meta.filePath);
		}
		if (meta.source === 'shell_command' && meta.filePath && meta.dirMtime === undefined) {
			shellFileNow = statPathNow(meta.filePath);
		}
		if (meta.source === 'shell_command' && meta.filePath && meta.dirMtime !== undefined) {
			try {
				const sig = dirSignature(resolveTildePath(meta.filePath));
				dirNow = sig ?? null; 
			} catch {
				dirNow = null; 
			}
		}
		const key = `${meta.source}|${meta.command ?? ''}`;
		const newest = newestByCmd.get(key);
		let newestContent = newest ? ctx.blobContents.get(newest.hash) : undefined;
		if (newest && newestContent === undefined) {
			newestContent = await ctx.deps.store.readBlob(newest.hash);
			if (newestContent !== undefined) ctx.blobContents.set(newest.hash, newestContent);
		}
		const sameContentAsNewest = newest !== undefined && newest.hash !== hash
			&& newestContent === content;
		const supplanted = newest !== undefined && newest.hash !== hash && !sameContentAsNewest;
		const conf = scoreConfidence(freshnessSignals(meta, ws, { fileNow, shellFileNow, dirNow }, { supplanted }));
		
		
		
		if (conf.stale) {
			ctx.recallMeter.droppedStale++;
			staleDropped.add(hash);
			const reason = conf.flags.includes('file modified') ? 'file changed since ingest — re-read the source'
				: conf.flags.includes('file deleted') ? 'file deleted since ingest'
				: conf.flags.includes('other workspace') ? 'other workspace'
				: conf.flags.includes('edited by model') ? 'edited by the model — re-read the source'
				: conf.flags.includes('file metadata changed') ? 'file metadata changed since ingest - re-read the source'
				: conf.flags.includes('file freshness unverified') ? 'file freshness unverifiable - re-read the source'
				: conf.flags.join(', ') || 'stale';
			staleCache.set(hash, { at: now, reason, score: conf.score, flags: conf.flags });
			staleHints.push({ short, ref: `[blob:${short}:${content.length}]`, reason, score: conf.score, flags: conf.flags });
			continue;
		}
		
		
		
		
		meta.lastRef = now;
		
		
		
		
		
		
		const budget = ctx.config.recallBudgetChars;
		const fileProven = (meta.source === 'read_file' || meta.source === 'shell_command') && meta.fileMtime !== undefined;
		const ageMs = now - (meta.contentAt ?? meta.createdAt ?? now);
		const ageBudget = fileProven ? budget
			: ageMs < 60 * 60_000 ? budget
			: ageMs < 24 * 60 * 60_000 ? Math.floor(budget * 0.75)
			: Math.floor(budget * 0.5);
		let slice: string;
		
		
		
		
		const fullCap = 24 * 1024;
		const canFull = opts.fullContent === true
			&& meta.fullFile === true
			&& content.length <= fullCap
			&& !conf.stale;
		if (canFull) {
			slice = content;
		} else if (content.length <= ageBudget) {
			slice = content;
		} else {
			const start = Math.max(0, matchIndex - Math.floor(ageBudget / 2));
			slice = content.slice(start, start + ageBudget);
			if (slice.length < ageBudget) slice = content.slice(Math.max(0, content.length - ageBudget));
		}
		ctx.recallMeter.served++;
		
		ctx.recallInjectedChars += slice.length;
		hits.push({
			short,
			ref: `[blob:${short}:${content.length}]`,
			content: slice,
			score: conf.score,
			flags: conf.flags,
			stale: conf.stale,
		});
	}
	if (staleDropped.size > 0) ctx.indexer.forget(staleDropped);
	
	
	
	
	
	
	const idf = ctx.indexer.idf(ctx);
	const relevance = scoreRelevanceHits(hits, query, idf, ctx.state.blobs.size);
	
	
	
	
	
	
	
	const rankRel = rankWithTies(hits, (h) => relevance.get(h) ?? 0);
	const rankConf = rankWithTies(hits, (h) => h.score ?? 0);
	const confByRef = new Map<string, number | undefined>();
	for (const h of hits) confByRef.set(h.ref, h.score);
	const fused = rrfFuse(hits.map(h => ({ item: h, ranks: [rankRel.get(h.ref) ?? 0, rankConf.get(h.ref) ?? 0] })));
	let ordered = fused;
	if (ctx.config.mmrEnabled !== false && fused.length > 2) {
		const window = fused.slice(0, MMR_WINDOW);
		const diversified = mmrRerank(window, window.map(f => f.score), (a, b) => contentSimilarity(a.content, b.content), ctx.config.mmrLambda);
		ordered = [...diversified, ...fused.slice(MMR_WINDOW)];
	}
	hits.length = 0;
	for (const f of ordered) hits.push(f as RecallHit);
	for (const h of hits) {
		const confidence = confByRef.get(h.ref);
		if (confidence !== undefined) h.score = confidence;
	}
	ctx.recallMeter.indexSize = ctx.indexer.size;
	
	
	
	const outcome: 'stale' | 'miss' | 'hit' =
		hits.length > 0 ? 'hit' : staleHints.length > 0 ? 'stale' : 'miss';
	ctx.lastRecallOutcome = outcome;
	const avgScore = hits.length > 0
		? Math.round(hits.reduce((a, h) => a + (h.score ?? 0), 0) / hits.length)
		: undefined;
	ctx.emit('store', 'info', {
		action: 'recall',
		query: redact(query).text,
		bytes: hits.reduce((a, h) => a + h.content.length, 0),
		served: hits.length,
		stale: staleHints.length,
		miss: hits.length === 0 && staleHints.length === 0,
		score: avgScore,
		candidates: candidates.length,
		matched: total,
		narrowed: ctx.recallMeter.pathLookups > lookupsBefore,
		elapsedMs: Date.now() - startedAt,
	});
	
	
	
	
	
	
	if (hits.length > 0) {
		for (const h of hits) {
			if (h.score !== undefined) {
				ctx.calibrationSamples.push({ confidence: h.score / 100, used: false, hit: false });
			}
		}
		if (ctx.calibrationSamples.length > 500) {
			ctx.calibrationSamples.splice(0, ctx.calibrationSamples.length - 500);
		}
	}
	if (hits.length === 0) ctx.fidelityMeter.recallMissed++;
	else ctx.fidelityMeter.recallHits++;
	return { hits, staleHints, total };
}

export function markFollowedBy(ctx: RecallCtx, toolName: string): void {
	if (ctx.lastRecallOutcome !== undefined) {
		const wasFollowedByRead = toolName === 'read_file';
		const wasUseful = ctx.lastRecallOutcome === 'hit';
		ctx.behavior.recallThenRead += (wasFollowedByRead && !wasUseful) ? 1 : 0;
		const outcome = wasUseful;
		for (const s of ctx.calibrationSamples) s.hit = outcome;
		ctx.lastRecallOutcome = undefined;
	}
}

export async function symbol(ctx: RecallCtx, name: string, opts: { path?: string; limit?: number } = {}): Promise<{
	hits: Array<{ ref: string; path?: string; kind: string; startLine: number; endLine: number; text: string }>;
	stale: Array<{ ref: string; path?: string; reason: string }>;
	mentions: number;
}> {
	const limit = Math.min(5, Math.max(1, opts.limit ?? 1));
	const wants = name.trim();
	const result: {
		hits: Array<{ ref: string; path?: string; kind: string; startLine: number; endLine: number; text: string }>;
		stale: Array<{ ref: string; path?: string; reason: string }>;
		mentions: number;
	} = { hits: [], stale: [], mentions: 0 };
	if (!wants) return result;
	const ws = ctx.workspace;
	const candidates: Array<{ hash: string; meta: BlobMeta; content: string }> = [];
	for (const [hash, meta] of ctx.state.blobs) {
		if (meta.workspace && meta.workspace !== ws) continue;
		const content = ctx.blobContents.get(hash);
		if (content === undefined) continue;
		const p = meta.realPath ?? meta.filePath;
		if (opts.path && !(p ?? '').includes(opts.path)) continue;
		if (!content.includes(wants)) continue;
		candidates.push({ hash, meta, content });
	}
	const fresh: typeof candidates = [];
	for (const c of candidates) {
		const p = c.meta.realPath ?? c.meta.filePath;
		if (p && c.meta.fileMtime !== undefined && c.meta.fileSize !== undefined) {
			try {
				const st = statSync(p);
				const statChanged = st.mtimeMs !== c.meta.fileMtime || st.size !== c.meta.fileSize;
				const ctimeProven = c.meta.fileCtime !== undefined && st.ctimeMs === c.meta.fileCtime;
				if (statChanged || !ctimeProven) {
					const reason = statChanged ? 'file modified - re-read the source'
						: c.meta.fileCtime === undefined ? 'file freshness unverified - re-read the source'
						: 'file metadata changed - re-read the source';
					result.stale.push({ ref: `[blob:${c.hash.slice(0, ctx.config.hashPrefixChars)}]`, path: p, reason });
					ctx.playbookStale(p);
					continue;
				}
			} catch {
				result.stale.push({ ref: `[blob:${c.hash.slice(0, ctx.config.hashPrefixChars)}]`, path: p, reason: 'file missing' });
				ctx.playbookStale(p);
				continue;
			}
		}
		fresh.push(c);
	}
	result.mentions = fresh.length;
	fresh.sort((a, b) => (b.meta.lastRef || 0) - (a.meta.lastRef || 0));
	let servedHash: string | undefined;
	let servedPath: string | undefined;
	for (const c of fresh) {
		const m = extractSymbol(c.content, wants);
		if (!m) continue;
		if (result.hits.length >= limit) break;
		servedHash = c.hash;
		servedPath = c.meta.realPath ?? c.meta.filePath;
		result.hits.push({
			ref: `[blob:${c.hash.slice(0, ctx.config.hashPrefixChars)}:${c.content.length}]`,
			path: c.meta.realPath ?? c.meta.filePath,
			kind: m.kind,
			startLine: m.startLine,
			endLine: m.endLine,
			text: m.text,
		});
	}
	if (servedHash !== undefined) {
		ctx.markServed(servedHash);
		ctx.playbookServe(servedPath, servedHash);
	}
	ctx.emit('view', 'info', { action: 'symbol', name: wants, hits: result.hits.length, stale: result.stale.length, mentions: result.mentions });
	return result;
}
