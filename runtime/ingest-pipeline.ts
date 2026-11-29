import { redact } from '../core/redact.ts';
import { ingestContent, detectBinary, supersedeCounts, type IngestResult } from '../core/store.ts';
import { statSync, realpathSync } from 'node:fs';
import { digestToolOutput } from '../core/rules.ts';
import { detectType } from '../core/typedetect.ts';
import { crushJsonText } from '../core/jsoncrush.ts';
import { compactTable } from '../core/tabular.ts';
import { compressStackTraces } from '../core/stacktrace.ts';
import { collapseLogLines } from '../core/logcollapse.ts';
import { crushText } from '../core/textcrusher.ts';
import { compareCommitments, recordCommitments, type CommitmentMeter } from '../core/commitments.ts';
import { encodeWithDict } from '../core/dictencode.ts';
import { newActiveFiles } from '../core/active.ts';
import { allowed as breakerAllowed, type BreakerStatus, CLOSED } from '../core/breaker.ts';
import { buildReReadDelta, ingestFullFile, type ToolServeCtx } from './tool-serve.ts';
import type { TermIndexer } from './term-index.ts';
import { findFilePathInCommand, isContentReadingCommand, resolveTildePath, isDirScanCommand, dirSignature, type FidelityMeter } from './executor-utils.ts';

export type IngestCtx = ToolServeCtx & {
	activeFiles: ReturnType<typeof newActiveFiles>;
	behavior: { readsWithoutPriorRecall: number; recallThenRead: number };
	breakers: Record<string, BreakerStatus>;
	commitmentsMeter: CommitmentMeter;
	compactionEpoch: number;
	errors: number;
	fidelityMeter: FidelityMeter;
	indexer: TermIndexer;
	lastRecallOutcome: 'stale' | 'miss' | 'hit' | undefined;
	live: boolean;
	markEvicted(hash: string): void;
	purgeStamp: number;
	reReads: number;
	ruleSaves: number;
	toolCalls: Array<{ tool: string; input: string; path?: string; hash?: string }>;
	onLayerFailure(layer: string): void;
};

export function smartCompress(ctx: IngestCtx, content: string): string | undefined {
	if (!breakerAllowed(ctx.breakers['compress'] ?? CLOSED)) return undefined;
	const type = detectType(content).type;
	try {
		switch (type) {
			case 'json': {
				
				const parsed = JSON.parse(content);
				if (Array.isArray(parsed)) {
					const tab = compactTable(parsed);
					if (tab.wasCompacted) return tab.text;
					const crushed = crushJsonText(content);
					if (crushed.wasCrushed) return crushed.text;
				}
				return undefined;
			}
			case 'log': {
				const st = compressStackTraces(content);
				if (st.wasCompressed) return st.text;
				
				
				
				const lc = collapseLogLines(content);
				if (lc.wasCollapsed) return lc.text;
				return undefined;
			}
			case 'text': {
				const tc = crushText(content, {
					minChars: Math.max(2000, ctx.config.compressMinChars),
					targetRatio: ctx.config.compressTargetRatio,
				});
				if (tc.wasCrushed) return tc.text;
				return undefined;
			}
			default:
				
				
				return undefined;
		}
	} catch (e) {
		ctx.errors++;
		ctx.onLayerFailure('compress');
		ctx.emit('view', 'warn', { action: 'compress-error', cause: String(e), bytes: content.length });
		return undefined;
	}
}

export function dictStage(ctx: IngestCtx, text: string): string | undefined {
	if (!ctx.config.dictEncodeEnabled) return undefined;
	if (!breakerAllowed(ctx.breakers['dict'] ?? CLOSED)) return undefined;
	try {
		const r = encodeWithDict(text, {
			minFreq: ctx.config.dictMinFreq,
			maxAtoms: ctx.config.dictMaxAtoms,
			maxEntries: ctx.config.dictMaxEntries,
			minSavingsPct: ctx.config.dictMinSavingsPct,
		});
		return r.wasEncoded ? r.text : undefined;
	} catch (e) {
		ctx.errors++;
		ctx.onLayerFailure('dict');
		ctx.emit('view', 'warn', { action: 'dict-error', cause: String(e), bytes: text.length });
		return undefined;
	}
}

export async function afterToolCall(ctx: IngestCtx, opts: { toolName?: string; input?: Record<string, unknown>; content?: unknown; isError?: boolean }): Promise<{ content?: Array<{ type: string; text: string }> } | undefined> {
	if (!ctx.config.enabled || !ctx.live) return undefined;
	const toolName = opts.toolName ?? '';
	const input = opts.input ?? {};
	const rawContent = opts.content ?? '';
	
	let content = '';
	if (typeof rawContent === 'string') content = rawContent;
	else if (Array.isArray(rawContent)) {
		content = rawContent
			.map((b: unknown) => {
				if (typeof b === 'string') return b;
				if (b && typeof b === 'object') {
					const t = (b as { text?: unknown }).text;
					if (typeof t === 'string') return t;
				}
				return '';
			})
			.join('\n');
	} else if (rawContent && typeof rawContent === 'object') {
		const t = (rawContent as { text?: unknown }).text;
		if (typeof t === 'string') content = t;
	}

	
	if (toolName.includes('deepshrink')) {
		ctx.emit('decide', 'info', { action: 'bypass', reason: 'internal tool' });
		return undefined;
	}

	const command = typeof input.command === 'string' ? input.command : undefined;
	const path = typeof input.path === 'string' ? input.path : (typeof input.file_path === 'string' ? input.file_path : undefined);
	
	
	const exitCode = opts.isError ? 1 : 0;

	
	
	
	
	
	
	if (/^(write_file|edit_file|apply_patch|create_file)$/.test(toolName) && path) {
		for (const [hash, meta] of ctx.state.blobs) {
			if (meta.source === 'read_file' && meta.filePath === path) {
				meta.editedByModel = true;
				ctx.emit('store', 'debug', { action: 'invalidate', hash: meta.hash.slice(0, ctx.config.hashPrefixChars), path });
			}
			if ((meta.source === 'grep' || meta.source === 'glob' || meta.source === 'read_directory')
				&& meta.filePath && (meta.filePath === path || meta.filePath.startsWith(path + '/') || path.startsWith(meta.filePath + '/'))) {
				meta.editedByModel = true;
				ctx.emit('store', 'debug', { action: 'invalidate-search', hash: meta.hash.slice(0, ctx.config.hashPrefixChars), path });
			}
		}
	}

	return ctx.serialized(async () => {
		const start = Date.now();
		let deltaPatch: string | undefined;
		
		
		
		
		const purged = await ctx.deps.store.purgedAt();
		if (purged > ctx.purgeStamp) {
			ctx.purgeStamp = purged;
			ctx.state = { blobs: new Map(), indexRev: 0 };
			ctx.blobContents.clear();
			ctx.indexer.reset();
			ctx.toolCalls = [];
			ctx.emit('store', 'info', { action: 'purge-resync' });
		}
		
		const activePaths = new Set(ctx.activeFiles.entries.keys());
		const digest = digestToolOutput(toolName, command, content, { isError: opts.isError, activeFilePaths: activePaths, path, code: exitCode });
		if (opts.isError) ctx.errors++;
		if (digest.text !== undefined && digest.text !== content) {
			ctx.ruleSaves += Math.max(0, (content.length - digest.text.length) / ctx.config.estimateCharsPerToken);
			const report = compareCommitments(content, digest.text);
			recordCommitments(ctx.commitmentsMeter, report, `digest:${digest.rule ?? '?'}`);
			const contract = digest.rule === 'error-only' || digest.rule === 'failure-focus';
			const misses = contract ? report.missed.filter((m) => m.startsWith('error:')) : [];
			if (misses.length > 0) {
				ctx.emit('view', 'warn', { action: 'commitment-miss', tool: toolName, rule: digest.rule, missed: misses.length, sample: misses[0].slice(0, 120) });
			}
		}
		
		const redactedContent = content.length > 0 ? redact(content).text : content;
		let ingestedHash: string | undefined;
		if (redactedContent.length > 0 && !detectBinary(redactedContent)) {
			
			
			let fileMtime: number | undefined;
			let fileSize: number | undefined;
			let fileCtime: number | undefined;
			
			
			
			
			
			
			
			
			let dirMtime: number | undefined;
			let dirSize: number | undefined;
			let dirCtime: number | undefined;
			if (toolName === 'shell_command' && command && isContentReadingCommand(command)) {
				const refPath = findFilePathInCommand(command);
				if (refPath) {
					try {
						const st = statSync(resolveTildePath(refPath));
						fileMtime = st.mtimeMs;
						fileSize = st.size;
						fileCtime = st.ctimeMs;
					} catch {}
				}
			}
			if (toolName === 'shell_command' && command && isDirScanCommand(command)) {
				const refPath = findFilePathInCommand(command);
				if (refPath) {
					try {
						const sig = dirSignature(resolveTildePath(refPath));
						if (sig) {
							dirMtime = sig.mtimeMs;
							dirSize = sig.size;
							dirCtime = sig.ctimeMs;
						}
					} catch {}
				}
			}
			if (toolName === 'read_file' && path) {
				try {
					const st = statSync(path);
					fileMtime = st.mtimeMs;
					fileSize = st.size;
					fileCtime = st.ctimeMs;
				} catch {}
			}
			const ws = ctx.workspace;
			
			
			
			
			
			
			
			
			
			
			if (toolName === 'read_file' && fileMtime !== undefined && path) {
				
				
				
				
				let real: string | undefined;
				try {
					real = realpathSync(path);
				} catch {
					real = undefined;
				}
				const existing = [...ctx.state.blobs.values()].find(
					m => m.source === 'read_file' && m.fileMtime === fileMtime &&
						((real !== undefined && m.realPath === real) || m.filePath === path),
				);
				if (real !== undefined) {
					deltaPatch = buildReReadDelta(ctx, redactedContent, path, real);
				}
				if (existing && ctx.blobContents.has(existing.hash) && ctx.blobContents.get(existing.hash) === redactedContent) {
					ctx.reReads++;
					existing.editedByModel = false;
					const precededByRecall = ctx.lastRecallOutcome !== undefined;
					const outcome = ctx.lastRecallOutcome;
					ctx.lastRecallOutcome = undefined;
					
					
					
					
					
					const compacted = !ctx.isStubSafe(existing.hash);
					if (compacted) {
						
						
						ctx.fidelityMeter.fidelityServes++;
					ctx.fidelityMeter.elisionsReverted++;
					ctx.fidelityMeter.elisionRevertRate =
						ctx.fidelityMeter.elisionsServed + ctx.fidelityMeter.elisionsReverted > 0
							? ctx.fidelityMeter.elisionsReverted /
							  (ctx.fidelityMeter.elisionsServed + ctx.fidelityMeter.elisionsReverted)
							: 0;
						ctx.emit('view', 'info', { action: 'reread-elide', hash: existing.hash.slice(0, ctx.config.hashPrefixChars), path, bytes: redactedContent.length, precededByRecall, compacted: true, servedContent: true });
						ctx.toolCalls.push({ tool: toolName, input: JSON.stringify(input).slice(0, 200), path, hash: existing.hash });
						if (ctx.toolCalls.length > 200) ctx.toolCalls.shift();
						ctx.markServed(existing.hash);
						return {
							content: [{ type: 'text', text: redactedContent }],
						};
					}
					
					ctx.fidelityMeter.stubServes++;
					ctx.fidelityMeter.elisionsServed++;
					ctx.fidelityMeter.lastElisionRevert = Date.now();
					if (ctx.compactionEpoch > 0 && !ctx.isStubSafe(existing.hash)) ctx.fidelityMeter.postCompactionStubs++;
					ctx.emit('view', 'info', { action: 'reread-elide', hash: existing.hash.slice(0, ctx.config.hashPrefixChars), path, bytes: redactedContent.length, precededByRecall, compacted: false, servedContent: false });
					
					ctx.toolCalls.push({ tool: toolName, input: JSON.stringify(input).slice(0, 200), path, hash: existing.hash });
					if (ctx.toolCalls.length > 200) ctx.toolCalls.shift();
					const lineCount = content.split('\n').length;
					return {
						content: [{ type: 'text', text: `[Read: ${lineCount} lines from ${path} - unchanged, content already in store [blob:${existing.hash.slice(0, ctx.config.hashPrefixChars)}].]` }],
					};
				}
				
				if (ctx.lastRecallOutcome !== undefined) {
					if (ctx.lastRecallOutcome !== 'hit') ctx.behavior.recallThenRead++;
					ctx.lastRecallOutcome = undefined;
				}
			}
			if (/^Read \d+\/\d+ files?\nFile unchanged since last read/.test(redactedContent)) {
				ctx.emit('store', 'info', { action: 'skip-read-notice', tool: toolName, bytes: redactedContent.length });
				return undefined;
			}
			const res: IngestResult = ingestContent(ctx.state, redactedContent, ctx.sessionId, ctx.config, Date.now(), false, {
				workspace: ws,
				source: toolName,
				command,
				
				
				filePath: path ?? (toolName === 'shell_command' && command ? findFilePathInCommand(command) : undefined),
				
				
				realPath: toolName === 'read_file' && path ? (() => { try { return realpathSync(path); } catch { return undefined; } })() : undefined,
				
				
				
				searchPattern: (toolName === 'grep' || toolName === 'glob')
					? (typeof input.pattern === 'string' ? input.pattern : undefined)
					: undefined,
				fileMtime,
				fileSize,
				fileCtime,
				dirMtime,
				dirSize,
				dirCtime,
			});
			ingestedHash = res.hash;
			if (res.newBlobs > 0) {
				await ctx.deps.store.saveBlob(res.hash, redactedContent);
				ctx.blobContents.set(res.hash, redactedContent);
				ctx.indexIngest(
					res.hash,
					redactedContent,
					path ?? (toolName === 'shell_command' && command ? findFilePathInCommand(command) : undefined),
				);
				
				
				
				ctx.markServed(res.hash);
				
				
				
				ctx.emit('store', 'info', { action: 'ingest', hash: res.short, bytes: redactedContent.length, tool: toolName });
			}
			
			
			if (res.superseded.length > 0) {
				const goneSuperseded = new Set(res.superseded);
				for (const h of res.superseded) {
					try { await ctx.deps.store.deleteBlob(h); } catch (e) {
						ctx.emit('store', 'warn', { action: 'supersede-delete', hash: h.slice(0, ctx.config.hashPrefixChars), error: String(e) });
					}
					ctx.blobContents.delete(h);
				}
				ctx.indexForget(goneSuperseded);
				
				
				const c = supersedeCounts(res);
				ctx.emit('store', 'info', { action: 'superseded', blobs: res.superseded.length, cause: { edited: c.edited, reIngestSameHash: c.reIngestSameHash } });
			}
			
			
			
			if (res.newBlobs > 0 || res.superseded.length > 0) {
				await ctx.maybeCheckpoint();
				await ctx.persistMeters();
			}

			
			
			
			
			
			
			
			
			if (ctx.config.elideWindowedReads && toolName === 'read_file' && path) {
				await ingestFullFile(ctx, path, ws);
			}
		}
		
		
		ctx.toolCalls.push({ tool: toolName, input: JSON.stringify(input).slice(0, 200), path, hash: ingestedHash });
		if (ctx.toolCalls.length > 200) ctx.toolCalls.shift();
		ctx.emit('hook', 'debug', { action: 'afterToolCall', ms: Date.now() - start });
		if (deltaPatch !== undefined) {
			ctx.fidelityMeter.fidelityServes++;
			ctx.emit('view', 'info', { action: 'delta-elide', path, bytes: redactedContent.length, patchBytes: deltaPatch.length });
			return { content: [{ type: 'text', text: deltaPatch }] };
		}

		
		
		
		
		
		
		
		
		
		const fidelityTool = toolName === 'read_file' || /^(cat|less|more|head|tail|bat)\b/.test(command ?? '');
		if (ctx.config.compressEnabled && content.length >= ctx.config.compressMinChars && digest.text === undefined && !fidelityTool) {
			const smart = smartCompress(ctx, content);
			if (smart !== undefined && smart !== content && smart.length < content.length) {
				const served = dictStage(ctx, smart) ?? smart;
				if (ingestedHash) ctx.markEvicted(ingestedHash);
				ctx.emit('view', 'info', { action: 'smart', kind: detectType(content).type, bytes: content.length, served: served.length, saved: content.length - served.length, tool: toolName, path });
				return { content: [{ type: 'text', text: served }] };
			}
		}

		
		if (ctx.config.digestEnabled && digest.text !== undefined && breakerAllowed(ctx.breakers['digest'] ?? CLOSED)) {
			const served = dictStage(ctx, digest.text) ?? digest.text;
			if (ingestedHash) ctx.markEvicted(ingestedHash);
			ctx.emit('view', 'info', { action: 'elide', bytes: content.length, served: served.length, saved: content.length - served.length, tool: toolName, path });
			
			return { content: [{ type: 'text', text: served }] };
		}
		if (ctx.config.compressEnabled && digest.text === undefined && !fidelityTool && content.length >= ctx.config.compressMinChars) {
			const served = dictStage(ctx, content);
			if (served !== undefined) {
				if (ingestedHash) ctx.markEvicted(ingestedHash);
				ctx.emit('view', 'info', { action: 'dict', kind: detectType(content).type, bytes: content.length, served: served.length, saved: content.length - served.length, tool: toolName, path });
				return { content: [{ type: 'text', text: served }] };
			}
		}
		return undefined;
	});
}
