import type { DeepShrinkConfig, LogLevel } from '../core/config.ts';
import { type I18n } from '../core/i18n.ts';
import { type DeepShrinkEvent } from '../core/events.ts';
import { evictOverCap, type BlobStoreState } from '../core/store.ts';
import { type DeltaMeter } from '../core/delta.ts';
import { type MaskMeter } from '../core/mask.ts';
import { type CommitmentMeter } from '../core/commitments.ts';
import { type PlaybookState } from '../core/playbook.ts';
import { type WindowCounters } from '../core/window.ts';
import { EventLog } from './log.ts';
import { SessionRegistry, type PersistentStore } from './store.ts';
import type { TermIndexer } from './term-index.ts';
import { CHECKPOINT_MIN_INTERVAL_MS, type RecallMeter, type FidelityMeter } from './executor-utils.ts';

export interface MaintenanceCtx {
	config: DeepShrinkConfig;
	state: BlobStoreState;
	blobContents: Map<string, string>;
	deps: { store: PersistentStore; registry: SessionRegistry; host?: { notify?: (msg: string) => void } };
	i18n: I18n;
	log: EventLog;
	indexer: TermIndexer;
	indexForget(hashes: Set<string>): void;
	rev: string;
	workspace: string;
	sessionId: string;
	toolCalls: Array<{ tool: string; input: string; path?: string; hash?: string }>;
	windowCounters: WindowCounters;
	recallMeter: RecallMeter;
	fidelityMeter: FidelityMeter;
	deltaMeter: DeltaMeter;
	maskMeter: MaskMeter;
	commitmentsMeter: CommitmentMeter;
	playbook: PlaybookState;
	playbookDirty: boolean;
	checkpointDirty: boolean;
	lastCheckpointAt: number;
	purgeStamp: number;
	emit(type: DeepShrinkEvent['type'], level: LogLevel, partial: Record<string, unknown>): void;
}

export async function maybeCheckpoint(ctx: MaintenanceCtx, force = false): Promise<void> {
	ctx.checkpointDirty = true;
	const now = Date.now();
	if (!force && now - ctx.lastCheckpointAt < CHECKPOINT_MIN_INTERVAL_MS) return;
	ctx.lastCheckpointAt = now;
	ctx.checkpointDirty = false;
	await ctx.deps.store.checkpoint(ctx.state);
}

export async function persistMeters(ctx: MaintenanceCtx): Promise<void> {
	ctx.playbookDirty = false;
	await ctx.deps.store.saveMetrics({
		schema: 1,
		savedAt: Date.now(),
		windowCounters: { ...ctx.windowCounters },
		recallMeter: { ...ctx.recallMeter },
		fidelityMeter: { ...ctx.fidelityMeter },
		deltaMeter: { ...ctx.deltaMeter },
		maskMeter: { ...ctx.maskMeter },
		commitmentsMeter: { ...ctx.commitmentsMeter, samples: ctx.commitmentsMeter.samples.slice(-20) },
		playbook: ctx.playbook.entries,
		rev: ctx.rev,
	});
}

export async function runGc(ctx: MaintenanceCtx, force = false): Promise<{ removed: number; remaining: number }> {
	ctx.deps.registry.heartbeat(ctx.sessionId);
	const removedHashes = new Set<string>();
	for (const [hash] of [...ctx.state.blobs]) {
		if (await ctx.deps.store.hasBlob(hash)) continue;
		removedHashes.add(hash);
		ctx.state.blobs.delete(hash);
		ctx.blobContents.delete(hash);
	}
	const before = new Set(ctx.state.blobs.keys());
	evictOverCap(ctx.state, {
		minAgeMs: force ? 0 : ctx.config.gcMinBlobAgeMs,
		activeSessions: ctx.deps.registry.activeSessions(),
		capBytes: ctx.config.maxStoreBytes,
		capBlobs: ctx.config.maxStoreBlobs,
	});
	for (const hash of before) {
		if (!ctx.state.blobs.has(hash)) {
			removedHashes.add(hash);
			ctx.blobContents.delete(hash);
			try { await ctx.deps.store.deleteBlob(hash); } catch (e) {
				ctx.emit('store', 'warn', { action: 'gc-delete-failed', hash: hash.slice(0, ctx.config.hashPrefixChars), error: String(e) });
			}
		}
	}
	if (removedHashes.size > 0) ctx.indexForget(removedHashes);
	await maybeCheckpoint(ctx, true);
	if (removedHashes.size > 0) {
		ctx.emit('store', 'info', { action: 'gc', removed: removedHashes.size, remaining: ctx.state.blobs.size, trigger: force ? 'forced' : 'caps' });
		ctx.deps.host?.notify?.(ctx.i18n.t('notify.gcDone', { n: removedHashes.size }));
	}
	return { removed: removedHashes.size, remaining: ctx.state.blobs.size };
}

export async function purgeStore(ctx: MaintenanceCtx): Promise<{ blobs: number; events: number }> {
	const blobs = await ctx.deps.store.listBlobs();
	for (const f of blobs) {
		try { await ctx.deps.store.deleteBlob(f); } catch {}
	}
	ctx.state = { blobs: new Map(), indexRev: 0 };
	ctx.blobContents.clear();
	ctx.indexer.reset();
	ctx.toolCalls = [];
	await ctx.deps.store.checkpoint(ctx.state);
	
	
	await ctx.deps.store.markPurged();
	ctx.purgeStamp = await ctx.deps.store.purgedAt();
	const events = await ctx.log.clear();
	ctx.emit('store', 'info', { action: 'purge', blobs: blobs.length, events });
	return { blobs: blobs.length, events };
}

export async function purgeWorkspace(ctx: MaintenanceCtx): Promise<{ blobs: number }> {
	const ws = ctx.workspace.replace(/\/$/, '');
	const toDelete: string[] = [];
	for (const [hash, meta] of ctx.state.blobs) {
		
		
		
		
		const wsMatch = meta.workspace && meta.workspace.replace(/\/$/, '') === ws;
		const orphan = !meta.workspace;
		if (wsMatch || orphan) {
			toDelete.push(hash);
		}
	}
	for (const hash of toDelete) {
		try { await ctx.deps.store.deleteBlob(hash); } catch {}
		ctx.state.blobs.delete(hash);
		ctx.blobContents.delete(hash);
	}
	if (toDelete.length > 0) ctx.indexForget(new Set(toDelete));
	await ctx.deps.store.checkpoint(ctx.state);
	
	
	
	if (toDelete.length > 0) {
		await ctx.deps.store.markPurged();
		ctx.purgeStamp = await ctx.deps.store.purgedAt();
	}
	ctx.emit('store', 'info', { action: 'purge-workspace', blobs: toDelete.length, workspace: ws });
	return { blobs: toDelete.length };
}

export async function syncAfterPurge(ctx: MaintenanceCtx): Promise<void> {
	try {
		const purged = await ctx.deps.store.purgedAt();
		if (purged > ctx.purgeStamp) {
			ctx.purgeStamp = purged;
			const { state } = await ctx.deps.store.loadState();
			ctx.state = state;
			ctx.blobContents.clear();
			ctx.indexer.reset();
			ctx.emit('store', 'info', { action: 'purge-resync' });
		}
	} catch {}
}
