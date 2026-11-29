import { redact } from '../core/redact.ts';
import { scoreConfidence, freshnessSignals, type FreshnessSignals } from '../core/confidence.ts';
import { statSync, realpathSync } from 'node:fs';
import { isSideEffectCommand } from '../core/sideeffects.ts';
import { looksWindowed } from '../core/window.ts';
import { tryServeDeltaFull, tryServeWindowDelta, tryServeWindowed, type ToolServeCtx } from './tool-serve.ts';
import { resolveTildePath, dirSignature } from './executor-utils.ts';

export type ToolHitCtx = ToolServeCtx & {
	behavior: { readsWithoutPriorRecall: number; recallThenRead: number };
	live: boolean;
};

export async function toolHit(ctx: ToolHitCtx, toolName: string, input: Record<string, unknown>): Promise<{ hash: string; content: string; ref: string; stale: boolean; ageMs: number; fidelityServe?: boolean; deltaServe?: boolean } | undefined> {
	if (!ctx.config.enabled || !ctx.live) return undefined;
	
	if (!['shell_command', 'read_file', 'read_directory', 'grep', 'glob'].includes(toolName)) return undefined;
	
	let key: string | undefined;
	if (toolName === 'shell_command') {
		const c = typeof input.command === 'string' ? input.command : undefined;
		key = c ? c.trim().replace(/\s+/g, ' ') : undefined;



		if (key) {
			const never = (ctx.config.neverElidePrefixes || []).some(p => key!.startsWith(p))
				|| isSideEffectCommand(key);
			if (never) return undefined;
		}
	} else {
		
		const p = typeof input.file_path === 'string' ? input.file_path
			: typeof input.path === 'string' ? input.path
			: typeof input.file === 'string' ? input.file
			: undefined;
		key = p ? p.replace(/\/+$/, '') : undefined; 
	}
	if (!key) return undefined;
	const matchPattern = (toolName === 'grep' || toolName === 'glob') && typeof input.pattern === 'string' ? input.pattern : undefined;
	
	
	
	
	let realKey: string | undefined;
	if (toolName === 'read_file') {
		try {
			realKey = realpathSync(key);
		} catch {
			realKey = undefined; 
		}
	}
	
	
	
	
	
	
	if (toolName === 'read_file' && looksWindowed(input)) {
		ctx.windowCounters.windowedRead++;
		if (!ctx.config.elideWindowedReads) return undefined;
		
		
		
		const served = await tryServeWindowed(ctx, realKey ?? key, input);
		if (served) return served;
		let windowReal = realKey;
		if (windowReal === undefined) {
			try {
				windowReal = realpathSync(key);
			} catch {
				windowReal = undefined;
			}
		}
		if (windowReal !== undefined) {
			const delta = await tryServeWindowDelta(ctx, windowReal, input);
			if (delta) return delta;
		}
		ctx.behavior.readsWithoutPriorRecall++;
		ctx.emit('store', 'info', { action: 'tool-hit', tool: toolName, key: redact(key).text, pattern: matchPattern, toolHit: false, hitReason: 'windowed-no-blob' });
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
	const ws = ctx.workspace;
	let best: { hash: string; lastRef: number; createdAt: number; fullFile: boolean } | undefined;
	let candidates = 0;
	let editedCandidates = 0;
	
	
	
	
	
	
	
	for (const [hash, meta] of ctx.state.blobs) {
		if (meta.source !== toolName) continue;
		if (meta.workspace && meta.workspace !== ws) continue;
		if (!meta.workspace && ws) continue; 
		
		let matches = false;
		if (toolName === 'shell_command') {
			if (!meta.command) continue;
			matches = meta.command.trim().replace(/\s+/g, ' ') === key;
		} else {
			
			
			
			
			const rp = meta.realPath || '';
			const fp = (meta.filePath || '').replace(/\/+$/, '');
			if (toolName === 'read_file' && realKey !== undefined && rp) {
				matches = rp === realKey;
			} else {
				if (!fp) continue;
				matches = fp === key;
			}
			
			
			
			if (matches && (toolName === 'grep' || toolName === 'glob')) {
				const pattern = typeof input.pattern === 'string' ? input.pattern : undefined;
				matches = (meta.searchPattern ?? undefined) === pattern;
			}
		}
		if (!matches) continue;
		candidates++;
		if (meta.editedByModel === true) editedCandidates++;
		
		
		
		
		
		
		
		const isFull = meta.fullFile === true;
		const lastRef = meta.lastRef || 0;
		const createdAt = meta.createdAt || 0;
		const better =
			!best ||
			(isFull !== best.fullFile
				? !isFull 
				: lastRef > best.lastRef || (lastRef === best.lastRef && createdAt >= best.createdAt));
		if (better) {
			best = { hash, lastRef, createdAt, fullFile: isFull };
		}
	}
	if (!best) {
		
		
		
		ctx.behavior.readsWithoutPriorRecall++;
		ctx.emit('store', 'info', { action: 'tool-hit', tool: toolName, key: redact(key).text, pattern: matchPattern, candidates, edited: editedCandidates, toolHit: false, hitReason: 'no-blob' });
		return undefined;
	}
	let content = ctx.blobContents.get(best.hash);
	if (content === undefined) {
		content = await ctx.deps.store.readBlob(best.hash);
		if (content !== undefined) ctx.blobContents.set(best.hash, content);
	}
	if (content === undefined) {
		ctx.behavior.readsWithoutPriorRecall++;
		ctx.emit('store', 'info', { action: 'tool-hit', tool: toolName, key: redact(key).text, pattern: matchPattern, candidates, edited: editedCandidates, toolHit: false, hitReason: 'no-content' });
		return undefined;
	}
	const meta = ctx.state.blobs.get(best.hash)!;
	const ageMs = Date.now() - (meta.contentAt ?? meta.createdAt ?? Date.now());
	
	
	
	
	
	
	
	
	
	
	
	
	let fileNow: FreshnessSignals['fileNow'] = undefined;
	let shellFileNow: FreshnessSignals['shellFileNow'] = undefined;
	let dirNow: FreshnessSignals['dirNow'] = undefined;
	
	
	
	const statPath = (toolName === 'read_file' && realKey !== undefined) ? realKey : (meta.filePath || '');
	if (toolName === 'read_file' && statPath) {
		try {
			const st = statSync(statPath);
			fileNow = { mtimeMs: st.mtimeMs, size: st.size, ctimeMs: st.ctimeMs };
		} catch {
			fileNow = null; 
		}
	}
	if (toolName === 'shell_command' && meta.filePath && meta.dirMtime === undefined) {
		try {
			const st = statSync(resolveTildePath(meta.filePath));
			shellFileNow = { mtimeMs: st.mtimeMs, size: st.size, ctimeMs: st.ctimeMs };
		} catch {
			shellFileNow = null; 
		}
	}
	if (toolName === 'shell_command' && meta.filePath && meta.dirMtime !== undefined) {
		try {
			const sig = dirSignature(resolveTildePath(meta.filePath));
			dirNow = sig ?? null; 
		} catch {
			dirNow = null; 
		}
	}
	const conf = scoreConfidence(freshnessSignals(meta, ws, { fileNow, shellFileNow, dirNow }, { now: Date.now() }));
	if (conf.stale) {
		if (toolName === 'read_file' && realKey !== undefined) {
			const delta = await tryServeDeltaFull(ctx, realKey, key);
			if (delta) return delta;
		}
		if (toolName === 'read_file') ctx.playbookStale(meta.realPath ?? meta.filePath);
		ctx.emit('store', 'info', { action: 'tool-hit', tool: toolName, key: redact(key).text, pattern: matchPattern, bytes: content.length, stale: true, reason: 'stale-not-served', candidates, edited: editedCandidates, toolHit: false, hitReason: 'stale' });
		ctx.behavior.readsWithoutPriorRecall++;
		return undefined;
	}
	ctx.emit('store', 'info', { action: 'tool-hit', tool: toolName, key: redact(key).text, pattern: matchPattern, bytes: content.length, candidates, edited: editedCandidates, stale: false, toolHit: true });
	
	
	
	
	const fidelityServe = !ctx.isStubSafe(best.hash);
	
	
	ctx.markServed(best.hash);
	ctx.playbookServe(meta.realPath ?? meta.filePath, best.hash);
	return {
		hash: best.hash,
		content,
		ref: `[blob:${meta.hash.slice(0, ctx.config.hashPrefixChars)}:${content.length}]`,
		stale: false,
		ageMs,
		fidelityServe,
	};
}
