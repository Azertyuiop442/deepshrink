



import type { DeepShrinkConfig, LogLevel, Locale } from '../core/config.ts';
import { DEFAULT_CONFIG, mergeConfig } from '../core/config.ts';
import { makeI18n, type I18n } from '../core/i18n.ts';
import { makeEvent, reduceSnapshot, emptySnapshot, type DeepShrinkEvent, type SessionSnapshot } from '../core/events.ts';
import { type BlobStoreState } from '../core/store.ts';
import { type Rule } from '../core/rules.ts';
import { EMPTY_DELTA_METER, type DeltaMeter, type DiffSummary } from '../core/delta.ts';
import { EMPTY_MASK_METER, type MaskMeter } from '../core/mask.ts';
import { EMPTY_COMMITMENT_METER, type CommitmentMeter } from '../core/commitments.ts';
import type { PressureReading } from '../core/pressure.ts';
import { loadCatalog, resolveContextWindow, pressureTokensFor } from '../core/model-window.ts';
import { emptyPlaybook, parsePlaybook, touchServe, touchStale, renderPlaybook, type PlaybookState } from '../core/playbook.ts';
import { newActiveFiles } from '../core/active.ts';
import { recordFailure, recordSuccess, advanceTurn, type BreakerStatus, CLOSED } from '../core/breaker.ts';
import { calibrateEstimate, DEFAULT_METER, type MeterState } from '../core/metering.ts';
import { computeStats } from '../core/stats.ts';
import { PricingCache } from '../core/pricing.ts';
import { buildStateSummary, markDelivered, type GuardState, EMPTY_GUARD } from '../core/guard.ts';
import { EMPTY_WINDOW_COUNTERS, type WindowCounters } from '../core/window.ts';
import { ConfigStore } from './config-store.ts';
import { EventLog } from './log.ts';
import { SessionRegistry, type PersistentStore } from './store.ts';
import { exportBundle, type ExportResult } from './export.ts';
import { FrozenPrefixGuard } from './frozen-guard.ts';
import { TermIndexer } from './term-index.ts';
import { recall, markFollowedBy, symbol } from './recall.ts';
import { stats, contextPressure, systemHint, cmdStatus, cmdStats, cmdPlaybook, cmdRecall, cmdStore, storeBootstrap, cmdLogs, logStats, cmdConfig, cmdHelp, describeMaskForModel, listMaskPerModel } from './commands.ts';
import { transformContext } from './view-transform.ts';
import { afterToolCall } from './ingest-pipeline.ts';
import { toolHit } from './tool-hit.ts';
import { maybeCheckpoint, persistMeters, runGc, purgeStore, purgeWorkspace, syncAfterPurge } from './maintenance.ts';
import { EMPTY_FIDELITY_METER, type RecallHit, type StaleHint, type RecallMeter, type FidelityMeter } from './executor-utils.ts';

export interface ExecutorHost {
	notify?: (msg: string) => void;
	select?: (title: string, options: { label: string; value: string }[]) => Promise<string | null>;
	showEntry?: (customType: string, data: { line: string }) => void;
	exec?: (opts: { command: string; args?: string[] }) => Promise<{ stdout: string; code: number }>;
	confirm?: (opts: { title: string }) => Promise<boolean>;
}

export interface ExecutorDeps {
	dir: string;
	configStore: ConfigStore;
	pricing: PricingCache;
	createLog: (sessionId: string, level: LogLevel) => EventLog;
	store: PersistentStore;
	registry: SessionRegistry;
	host?: ExecutorHost;
	rev?: string;
}

export interface ExecutorOptions {
	sessionId?: string;
	locale?: Locale;
	workspace?: string;
}

export class Executor {
	config: DeepShrinkConfig = { ...DEFAULT_CONFIG };
	state: BlobStoreState = { blobs: new Map(), indexRev: 0 };
	blobContents = new Map<string, string>();
	i18n: I18n = makeI18n('en');
	snapshot: SessionSnapshot;
	meter: MeterState = { ...DEFAULT_METER };
	breakers: Record<string, BreakerStatus> = {};
	private guard: GuardState = { ...EMPTY_GUARD, enabled: false };
	activeFiles;
	private rules: Rule[];
	usages: Array<{ inputTokens: number; outputTokens: number; cacheRead: number }> = [];
	toolCalls: Array<{ tool: string; input: string; path?: string; hash?: string }> = [];
	reReads = 0;
	errors = 0;
	private errorsAtLastTurn = 0;
	ruleSaves = 0;
	sessionMaskChars = 0;
	sessionDeltaChars = 0;
	sessionElideChars = 0;
	

	recallInjectedChars = 0;
	
	lastIndexSync = 0;
	overheadTokens = 0;
	sessionId: string;
	workspace: string;
	log: EventLog;
	localePinned = false;
	live = true;
	private serial = Promise.resolve();
	lastContextTokens = 0;
	modelWindowTokens: number | null = null;
	lastCalibChars = 0;
	lastSeenChars = 0;
	currentModel = '';
	private gcTimer: ReturnType<typeof setInterval> | undefined;
	
	purgeStamp = 0;
	
	windowCounters: WindowCounters = { ...EMPTY_WINDOW_COUNTERS };
	
	recallMeter: RecallMeter = { recalls: 0, served: 0, droppedStale: 0, pathLookups: 0, indexSize: 0 };
	
	fidelityMeter: FidelityMeter = { ...EMPTY_FIDELITY_METER };
	
	deltaMeter: DeltaMeter = { ...EMPTY_DELTA_METER };
	deltaCache = new Map<string, { mtimeMs: number; size: number; oldHash: string; summary: DiffSummary; newLines: number; totalOldLines: number }>();
	
	maskMeter: MaskMeter = { ...EMPTY_MASK_METER };
	commitmentsMeter: CommitmentMeter = { ...EMPTY_COMMITMENT_METER, samples: [] };
	lastMaskSig = '';
	turnCount = 0;
	frozenGuard = new FrozenPrefixGuard();
	turnAtEpoch = 0;
	private lastRequestCacheRatio: number | null = null;
	maskChangedPending = false;
	
	playbook: PlaybookState = emptyPlaybook();
	playbookDirty = false;
	

	behavior: { readsWithoutPriorRecall: number; recallThenRead: number } = { readsWithoutPriorRecall: 0, recallThenRead: 0 };
	





	calibrationSamples: Array<{ confidence: number; used: boolean; hit: boolean }> = [];
	
	lastRecallOutcome: 'stale' | 'miss' | 'hit' | undefined = undefined;
	







	compactionEpoch = 0;
	


	private servedSinceEpoch = new Map<string, number>();
	private evictedHashes = new Map<string, true>();
	
	private servedEpochLru = new Map<string, true>();
	

	lastSummaryId: string | undefined = undefined;
	
	indexer = new TermIndexer();
	checkpointDirty = false;
	lastCheckpointAt = 0;

	deps: ExecutorDeps;
	rev = 'unknown';

	constructor(deps: ExecutorDeps, opts: ExecutorOptions = {}) {
		this.deps = deps;
		if (deps.rev) this.rev = deps.rev;
		this.sessionId = opts.sessionId ?? 'unknown';
		this.workspace = opts.workspace ?? process.cwd();
		this.snapshot = emptySnapshot(this.sessionId);
		this.activeFiles = newActiveFiles(this.config.activeFileTtlMs);
		this.rules = [];
		this.log = deps.createLog(this.sessionId, this.config.logLevel);
	}

	
	setSessionId(id: string): void {
		if (!id || id === this.sessionId) return;
		this.sessionId = id;
		this.snapshot = emptySnapshot(id);
		this.log = this.deps.createLog(id, this.config.logLevel);
		this.deps.registry.register(id);
	}

	

	async init(): Promise<void> {
		const { config, corrupt } = await this.deps.configStore.load();
		this.config = config;
		
		
		
		this.emit('config', corrupt ? 'warn' : 'debug', { action: 'load', enabled: config.enabled, guard: config.compactGuard, digestEnabled: config.digestEnabled });
		this.i18n = makeI18n(config.locale);
		this.overheadTokens = 0;
		const { state, rebuilt } = await this.deps.store.loadState();
		this.state = state;
		this.purgeStamp = await this.deps.store.purgedAt();
		if (rebuilt) this.emit('store', 'warn', { action: 'rebuild' });
		await this.deps.registry.load();
		this.deps.registry.register(this.sessionId);
		
		
		
		{
			const t0 = Date.now();
			this.indexer.ensure(this);
			this.emit('index', 'info', { action: 'build', size: this.indexer.size, ms: Date.now() - t0 });
		}
		
		
		try {
			const m = await this.deps.store.loadMetrics();
			const w = m.windowCounters as Partial<WindowCounters> | undefined;
			if (w) this.windowCounters = { ...EMPTY_WINDOW_COUNTERS, ...w };
			const r = m.recallMeter as Partial<RecallMeter> | undefined;
			if (r) this.recallMeter = { recalls: 0, served: 0, droppedStale: 0, pathLookups: 0, indexSize: 0, ...r };
			const f = m.fidelityMeter as Partial<FidelityMeter> | undefined;
			if (f) this.fidelityMeter = { fidelityServes: 0, stubServes: 0, recallCalls: 0, postCompactionStubs: 0, frozenRewriteRefusals: 0, ...f };
			const d = m.deltaMeter as Partial<DeltaMeter> | undefined;
			if (d) this.deltaMeter = { ...EMPTY_DELTA_METER, ...d };
			const k = m.maskMeter as Partial<MaskMeter> | undefined;
			if (k) this.maskMeter = { ...EMPTY_MASK_METER, ...k };
			const c = m.commitmentsMeter as Partial<CommitmentMeter> | undefined;
			if (c) this.commitmentsMeter = { ...EMPTY_COMMITMENT_METER, ...c, samples: Array.isArray(c.samples) ? c.samples.slice(-20) : [] };
			this.playbook = parsePlaybook(m);
		} catch (e) {
			this.emit('store', 'warn', { action: 'metrics-load', error: String(e) });
		}
		
		
		
		if (this.config.gcIntervalMs > 0) {
			this.gcTimer = setInterval(() => {
				this.serialized(() => this.runGc(false)).catch(() => {});
			}, this.config.gcIntervalMs);
			
			
			
			this.gcTimer.unref?.();
		}
	}

	async onSessionStart(source: string): Promise<void> {
		await this.init();
		this.emit('session', 'info', {
			action: 'start',
			locale: this.config.locale,
			rev: this.rev,
			maskPolling: this.config.maskPolling,
			maskPressureTokens: this.config.maskPressureTokens,
			maskPressurePct: this.config.maskPressurePct,
		});
		if (this.config.enabled) {
			this.deps.host?.notify?.(this.i18n.t('notify.activated'));
		}
	}

	
	pinLocale(locale: Locale): void {
		if (this.localePinned) return;
		this.localePinned = true;
		if (this.config.locale !== locale) {
			this.config = { ...this.config, locale };
			this.i18n = makeI18n(locale);
			this.emit('session', 'info', { action: 'locale', locale });
		}
	}

	async onSessionEnd(): Promise<void> {
		if (this.gcTimer) {
			clearInterval(this.gcTimer);
			this.gcTimer = undefined;
		}
		this.deps.registry.unregister(this.sessionId);
		await this.deps.registry.save();
		this.emit('session', 'info', { action: 'end' });
		await this.flushCheckpoint();
		await this.log.flush();
		this.live = false;
	}

	

	serialized<T>(fn: () => Promise<T> | T): Promise<T> {
		const run = this.serial.then(fn);
		this.serial = run.then(() => undefined, () => undefined);
		return run;
	}

	

	emit(type: DeepShrinkEvent['type'], level: LogLevel, partial: Record<string, unknown>): void {
		const ev = makeEvent(this.sessionId, level, { type, ...partial } as never);
		this.snapshot = reduceSnapshot(this.snapshot, ev);
		if (level === 'warn' || level === 'error') {
			this.log.append(ev);
		} else {
			this.log.appendBatched(ev);
		}
	}

	persistMetersSoon(): void {
		this.serialized(() => this.persistMeters()).catch(() => {});
	}


	

	async afterToolCall(opts: { toolName?: string; input?: Record<string, unknown>; content?: unknown; isError?: boolean }): Promise<{ content?: Array<{ type: string; text: string }> } | undefined> {
		return afterToolCall(this, opts);
	}

	














	

	

	

	async transformContext(opts: { messages?: Array<{ role: string; content: unknown }> }): Promise<{ messages?: Array<{ role: string; content: unknown }> } | undefined> {
		return transformContext(this, opts);
	}


	

	


	indexIngest(hash: string, content: string, path?: string): void {
		this.indexer.ingest(hash, content, path);
	}

	indexForget(hashes: Set<string>): void {
		this.indexer.forget(hashes);
	}

	async recall(query: string, limit = 5, opts: { fullContent?: boolean } = {}): Promise<{ hits: RecallHit[]; staleHints: StaleHint[]; total: number }> {
		return recall(this, query, limit, opts);
	}

	


	noteElideSaved(chars: number): void {
		this.sessionElideChars += Math.max(0, chars);
	}

	markFollowedBy(toolName: string): void {
		markFollowedBy(this, toolName);
	}

	
	
	
	
	
	
	
	

	async toolHit(toolName: string, input: Record<string, unknown>): Promise<{ hash: string; content: string; ref: string; stale: boolean; ageMs: number; fidelityServe?: boolean; deltaServe?: boolean } | undefined> {
		return toolHit(this, toolName, input);
	}

	

	get fidelityServeCap(): number {
		return this.config.fidelityServeChars;
	}

	

	onUsage(usage: { inputTokens?: number; outputTokens?: number; cacheRead?: number; model?: string }): void {
		const sample = {
			inputTokens: usage.inputTokens ?? 0,
			outputTokens: usage.outputTokens ?? 0,
			cacheRead: usage.cacheRead ?? 0,
		};
		this.usages.push(sample);
		if (this.usages.length > 500) this.usages.shift();
		this.lastContextTokens = sample.inputTokens;
		if (usage.model && usage.model !== this.currentModel) {
			this.currentModel = usage.model;
			this.modelWindowTokens = resolveContextWindow(loadCatalog(), usage.model);
			this.emit('view', 'info', {
				action: 'model-window',
				model: usage.model,
				windowTokens: this.modelWindowTokens,
				pressureMin: pressureTokensFor(this.modelWindowTokens, this.config.maskPressurePct ?? 0.7, this.config.maskPressureTokens ?? 0),
			});
		} else if (usage.model && this.modelWindowTokens === null) {
			this.modelWindowTokens = resolveContextWindow(loadCatalog(), usage.model);
		}
		const cacheRatio = sample.inputTokens > 0 ? sample.cacheRead / sample.inputTokens : null;
		if (this.maskChangedPending && cacheRatio !== null && this.lastRequestCacheRatio !== null) {
			const drop = this.lastRequestCacheRatio - cacheRatio;
			if (drop > 0.15) {
				this.maskMeter.cacheDips++;
				this.emit('view', 'warn', { action: 'mask-cache-dip', from: Number(this.lastRequestCacheRatio.toFixed(3)), to: Number(cacheRatio.toFixed(3)), drop: Number(drop.toFixed(3)) });
			}
		}
		this.maskChangedPending = false;
		if (cacheRatio !== null) this.lastRequestCacheRatio = cacheRatio;
		if (this.lastCalibChars > 0 && sample.inputTokens > 0) {
			this.meter = calibrateEstimate(this.meter, { actualChars: this.lastCalibChars, actualTokens: sample.inputTokens });
		}
		const price = usage.model ? this.deps.pricing?.get?.(usage.model) : undefined;
		if (price) {
			const cachePerM = price.cacheReadPerM ?? price.inputPerM * 0.1;
			const freshInput = Math.max(0, sample.inputTokens - sample.cacheRead);
			const costUsd = (freshInput / 1e6) * price.inputPerM
				+ (sample.outputTokens / 1e6) * price.outputPerM
				+ (sample.cacheRead / 1e6) * cachePerM;
			this.emit('usage', 'info', { action: 'request', ...sample, model: usage.model, costUsd: Number(costUsd.toFixed(6)) });
		} else {
			this.emit('usage', 'info', { action: 'request', ...sample, model: usage.model });
		}
	}

	

	async onTurnEnd(): Promise<void> {
		this.turnCount++;
		for (const layer of Object.keys(this.breakers)) {
			this.breakers[layer] = advanceTurn(this.breakers[layer], this.config.breakerHalfOpenTurns);
		}
		
		
		
		if (this.errors === this.errorsAtLastTurn) {
			for (const layer of Object.keys(this.breakers)) this.onLayerSuccess(layer);
		}
		this.errorsAtLastTurn = this.errors;
		
		
		await this.flushCheckpoint();
		if (this.playbookDirty) {
			this.playbookDirty = false;
			await this.persistMeters();
		}
		await this.log.flush();
	}

	onLayerFailure(layer: string): void {
		this.breakers[layer] = recordFailure(this.breakers[layer] ?? CLOSED, this.config.breakerThreshold);
		if (this.breakers[layer].state === 'open') {
			this.emit('breaker', 'warn', { layer, state: 'open' });
			this.deps.host?.notify?.(this.i18n.t('notify.breakerOpen'));
		}
	}

	onLayerSuccess(layer: string): void {
		this.breakers[layer] = recordSuccess(this.breakers[layer] ?? CLOSED);
		if (this.breakers[layer].state === 'closed' && (this.breakers[layer] as BreakerStatus).failures === 0) {
			
		}
	}

	

	


	bumpEpoch(): void {
		this.compactionEpoch++;
		this.turnAtEpoch = this.turnCount;
	}
	

	markServed(hash: string): void {
		if (this.servedEpochLru.has(hash)) {
			this.servedEpochLru.delete(hash); 
		}
		this.servedEpochLru.set(hash, true);
		if (this.servedEpochLru.size > 256) {
			const oldest = this.servedEpochLru.keys().next().value;
			if (oldest !== undefined) {
				this.servedEpochLru.delete(oldest);
				this.servedSinceEpoch.delete(oldest);
			}
		}
		this.servedSinceEpoch.set(hash, this.compactionEpoch);
	}

	


	isStubSafe(hash: string): boolean {
		if (this.evictedHashes.has(hash)) return false;
		return this.servedSinceEpoch.get(hash) === this.compactionEpoch;
	}

	markEvicted(hash: string): void {
		if (this.evictedHashes.has(hash)) this.evictedHashes.delete(hash);
		this.evictedHashes.set(hash, true);
		if (this.evictedHashes.size > 2048) {
			const oldest = this.evictedHashes.keys().next().value;
			if (oldest !== undefined) this.evictedHashes.delete(oldest);
		}
	}

	onCompactionStart(): void {
		
		
		
		this.bumpEpoch();
		if (!this.config.compactGuard) {
			this.emit('guard', 'debug', { action: 'skip', reason: 'guard disabled' });
			return;
		}
		
		
		
		const storeBlobs = this.state.blobs.size;
		const storeBytes = [...this.state.blobs.values()].reduce((a, b) => a + b.size, 0);
		const summary = buildStateSummary({
			sections: {
				'Active Plan': this.snapshot.startedAt
					? `Session ${this.sessionId} started at ${new Date(this.snapshot.startedAt).toISOString()}`
					: 'No active plan recorded.',
				'Current Phase': this.config.enabled ? 'compression active (digest + prose)' : 'disabled',
				'Editing Files': [...this.activeFiles.entries.keys()].join(', ') || 'None mentioned in this session.',
				'Project Playbook': renderPlaybook(this.playbook, 8).join('\n') || '(empty)',
				'Session Decisions': `recalls=${this.snapshot.recalls}, relevant=${this.snapshot.recallAppropriate}, errors=${this.snapshot.errors}`,
				'Store': `${storeBlobs} blobs · ${storeBytes} bytes (content-addressable, recall via deepshrink_recall)`,
				'Usage': `input tokens=${this.snapshot.totalInputTokens}, output=${this.snapshot.totalOutputTokens}, cache read=${this.snapshot.cacheReadTokens}`,
				'Recovery Notes': 'Stored content is re-fetchable with deepshrink_recall <regex>; files verified by mtime (STALE flag when modified).',
			},
		});
		this.guard.stateSummary = summary;
		this.emit('guard', 'info', { action: 'state' });
	}

	



	async onCompactionDone(): Promise<string> {
		if (!this.config.compactGuard || !this.guard.stateSummary) return '';
		const delivered = markDelivered(this.guard, this.sessionId, 'compact-summary');
		if (!delivered) return '';
		this.emit('guard', 'info', { action: 'compacted' });
		return this.guard.stateSummary;
	}

	

	async maybeCheckpoint(force = false): Promise<void> {
		return maybeCheckpoint(this, force);
	}

	private async flushCheckpoint(): Promise<void> {
		if (this.checkpointDirty) await this.maybeCheckpoint(true);
	}

	async persistMeters(): Promise<void> {
		return persistMeters(this);
	}

	playbookServe(path: string | undefined, hash: string): void {
		if (!this.config.playbookEnabled || !path) return;
		this.playbook = touchServe(this.playbook, path, hash.slice(0, this.config.hashPrefixChars), Date.now(), this.config.playbookMaxEntries);
		this.playbookDirty = true;
	}

	playbookStale(path: string | undefined): void {
		if (!this.config.playbookEnabled || !path) return;
		this.playbook = touchStale(this.playbook, path, Date.now());
		this.playbookDirty = true;
	}


	async runGc(force = false): Promise<{ removed: number; remaining: number }> {
		return runGc(this, force);
	}

	
	async purgeStore(): Promise<{ blobs: number; events: number }> {
		return purgeStore(this);
	}

	
	async purgeWorkspace(): Promise<{ blobs: number }> {
		return purgeWorkspace(this);
	}

	

	stats(): ReturnType<typeof computeStats> {
		return stats(this);
	}

	contextPressure(): PressureReading & { tokens: number; growthPerTurn: number; cachePct: number; turnsSinceCompaction: number; maskedChars: number } {
		return contextPressure(this);
	}

	async symbol(name: string, opts: { path?: string; limit?: number } = {}): Promise<{
		hits: Array<{ ref: string; path?: string; kind: string; startLine: number; endLine: number; text: string }>;
		stale: Array<{ ref: string; path?: string; reason: string }>;
		mentions: number;
	}> {
		return symbol(this, name, opts);
	}

	systemHint(): string {
		return systemHint(this);
	}

	


	async syncAfterPurge(): Promise<void> {
		return syncAfterPurge(this);
	}

	async cmdStatus(): Promise<string> {
		return cmdStatus(this);
	}

	async cmdStats(): Promise<string> {
		return cmdStats(this);
	}

	async cmdPlaybook(arg?: string): Promise<string> {
		return cmdPlaybook(this, arg);
	}

	async cmdRecall(query: string): Promise<string> {
		return cmdRecall(this, query);
	}

	async cmdStore(): Promise<string> {
		return cmdStore(this);
	}

	async storeBootstrap(): Promise<string> {
		return storeBootstrap(this);
	}

	async cmdLogs(): Promise<string> {
		return cmdLogs(this);
	}

	async logStats(): Promise<string> {
		return logStats(this);
	}

	async cmdConfig(): Promise<string> {
		return cmdConfig(this);
	}

	async cmdHelp(): Promise<string> {
		return cmdHelp(this);
	}

	

	async saveConfig(): Promise<void> {
		await this.deps.configStore.save(this.config);
		this.emit('config', 'info', { action: 'save' });
	}

	async setConfig(patch: Partial<DeepShrinkConfig>): Promise<void> {
		this.config = mergeConfig({ ...this.config, ...patch });
		this.i18n = makeI18n(this.config.locale);
		await this.saveConfig();
	}

	async exportBundle(outPath: string): Promise<ExportResult> {
		const sessions = await this.log.readAllSessions();
		return exportBundle({
			dir: this.deps.dir,
			outPath,
			config: this.config,
			state: this.state,
			sessionEvents: [{ file: this.sessionId, lines: sessions.map(e => JSON.stringify(e)) }],
		});
	}

	async logTail(n: number): Promise<string> {
		const events = await this.log.readAll();
		const tail = events.slice(-n);
		return tail.map(e => `${e.t} [${e.level}] ${e.type}:${(e as { action?: string }).action ?? ''}`).join('\n') || '(empty log)';
	}

	async logSetLevel(level: LogLevel): Promise<void> {
		this.config = { ...this.config, logLevel: level };
		this.log.setLevel(level);
		await this.saveConfig();
	}

	async flushLog(): Promise<void> {
		await this.log.flush();
	}

	async logPrune(days: number): Promise<number> {
		return this.log.prune(days);
	}

	async logClean(): Promise<number> {
		return this.log.clear();
	}

	async toggle(): Promise<boolean> {
		this.config = { ...this.config, enabled: !this.config.enabled };
		await this.saveConfig();
		this.deps.host?.notify?.(this.config.enabled ? this.i18n.t('notify.activated') : this.i18n.t('notify.deactivated'));
		return this.config.enabled;
	}

	
	async setEnabled(on: boolean): Promise<boolean> {
		this.config = { ...this.config, enabled: on };
		await this.saveConfig();
		this.deps.host?.notify?.(on ? this.i18n.t('notify.activated') : this.i18n.t('notify.deactivated'));
		return this.config.enabled;
	}

	async setMaskForModel(model: string, value: string): Promise<string> {
		const key = model.trim().toLowerCase();
		if (!key) return 'usage: /deepshrink-mask-model <modele> <auto|on|off|1-100>';
		const map = { ...(this.config.maskPerModel ?? {}) };
		const spec = String(value ?? '').trim().toLowerCase();
		if (spec === 'auto') {
			delete map[key];
		} else if (spec === 'off') {
			map[key] = { ...(map[key] ?? {}), enabled: false };
		} else if (spec === 'on') {
			map[key] = { ...(map[key] ?? {}), enabled: true };
		} else {
			const pct = Number(spec);
			if (!Number.isFinite(pct) || pct <= 0 || pct > 100) return `valeur invalide: ${value} (attendu: auto, on, off, ou 1-100)`;
			map[key] = { ...(map[key] ?? {}), enabled: true, pressurePct: pct / 100 };
		}
		this.config = { ...this.config, maskPerModel: map };
		await this.saveConfig();
		return this.describeMaskForModel(key);
	}

	describeMaskForModel(model: string): string {
		return describeMaskForModel(this, model);
	}

	listMaskPerModel(): string {
		return listMaskPerModel(this);
	}

	





	async applySettings(s: Record<string, unknown>): Promise<void> {
		const next = { ...this.config };
		
		const num = (v: unknown): number | undefined => {
			if (typeof v === 'number') return v;
			if (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v))) return Number(v);
			return undefined;
		};
		const ratio = num(s.compressTargetRatio);
		if (ratio !== undefined && ratio >= 0.4 && ratio <= 0.9) next.compressTargetRatio = ratio;
		if (typeof s.language === 'string' && ['auto', 'fr', 'en', 'es', 'de'].includes(s.language)) {
			next.language = s.language as DeepShrinkConfig['language'];
		}
		if (typeof s.compactGuard === 'boolean') next.compactGuard = s.compactGuard;
		if (typeof s.viewEnabled === 'boolean') next.viewEnabled = s.viewEnabled;
		if (typeof s.compressEnabled === 'boolean') next.compressEnabled = s.compressEnabled;
		if (typeof s.digestEnabled === 'boolean') next.digestEnabled = s.digestEnabled;
		if (typeof s.elideWindowedReads === 'boolean') next.elideWindowedReads = s.elideWindowedReads;
		if (typeof s.logLevel === 'string' && ['debug', 'info', 'warn'].includes(s.logLevel)) {
			next.logLevel = s.logLevel as DeepShrinkConfig['logLevel'];
		}
		if (JSON.stringify(next) !== JSON.stringify(this.config)) {
			this.config = next;
			await this.saveConfig();
		}
	}
}
