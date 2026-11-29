import type { DeepShrinkConfig } from '../core/config.ts';
import type { I18n } from '../core/i18n.ts';
import type { SessionSnapshot } from '../core/events.ts';
import type { BlobStoreState } from '../core/store.ts';
import type { MeterState } from '../core/metering.ts';
import type { BreakerStatus } from '../core/breaker.ts';
import type { DeltaMeter } from '../core/delta.ts';
import type { MaskMeter } from '../core/mask.ts';
import type { CommitmentMeter } from '../core/commitments.ts';
import type { WindowCounters } from '../core/window.ts';
import type { PlaybookState } from '../core/playbook.ts';
import type { PressureReading } from '../core/pressure.ts';
import { computePressure } from '../core/pressure.ts';
import { computeStats } from '../core/stats.ts';
import { expectedCalibrationError } from '../core/ece.ts';
import { resolveContextWindow, loadCatalog, pressureTokensFor } from '../core/model-window.ts';
import { resolveMaskSettings, pickMaskOverride } from '../core/mask.ts';
import { renderPlaybook, emptyPlaybook } from '../core/playbook.ts';
import type { PricingCache } from '../core/pricing.ts';
import { flexoki } from './ui.ts';
import type { EventLog } from './log.ts';
import type { SessionRegistry } from './store.ts';
import type { TermIndexer } from './term-index.ts';
import type { RecallHit, StaleHint, RecallMeter, FidelityMeter } from './executor-utils.ts';

export interface CommandsCtx {
	config: DeepShrinkConfig;
	i18n: I18n;
	snapshot: SessionSnapshot;
	state: BlobStoreState;
	deps: { pricing: PricingCache; registry: SessionRegistry };
	meter: MeterState;
	breakers: Record<string, BreakerStatus>;
	usages: Array<{ inputTokens: number; outputTokens: number; cacheRead: number }>;
	reReads: number;
	errors: number;
	ruleSaves: number;
	overheadTokens: number;
	sessionMaskChars: number;
	sessionElideChars: number;
	sessionId: string;
	localePinned: boolean;
	lastContextTokens: number;
	currentModel: string;
	turnAtEpoch: number;
	recallInjectedChars: number;
	calibrationSamples: Array<{ confidence: number; used: boolean; hit: boolean }>;
	windowCounters: WindowCounters;
	recallMeter: RecallMeter;
	fidelityMeter: FidelityMeter;
	deltaMeter: DeltaMeter;
	maskMeter: MaskMeter;
	commitmentsMeter: CommitmentMeter;
	playbook: PlaybookState;
	playbookDirty: boolean;
	behavior: { readsWithoutPriorRecall: number; recallThenRead: number };
	turnCount: number;
	sessionDeltaChars: number;
	indexer: TermIndexer;
	log: EventLog;
	stats(): ReturnType<typeof computeStats>;
	contextPressure(): PressureReading & { tokens: number; growthPerTurn: number; cachePct: number; turnsSinceCompaction: number; maskedChars: number };
	syncAfterPurge(): Promise<void>;
	recall(query: string, limit?: number, opts?: { fullContent?: boolean }): Promise<{ hits: RecallHit[]; staleHints: StaleHint[]; total: number }>;
	persistMeters(): Promise<void>;
}
export function stats(ctx: CommandsCtx): ReturnType<typeof computeStats> {
	return computeStats({
		usages: ctx.usages,
		totalCharsIn: 0,
		totalCharsOut: 0,
		ruleSaves: ctx.ruleSaves,
		overheadTokens: ctx.overheadTokens,
		recallInjectedTokens: Math.round(ctx.recallInjectedChars / ctx.config.estimateCharsPerToken),
		maskSavedTokens: ctx.sessionMaskChars / ctx.config.estimateCharsPerToken,
		deltaSavedTokens: ctx.sessionDeltaChars / ctx.config.estimateCharsPerToken,
		elideSavedTokens: ctx.sessionElideChars / ctx.config.estimateCharsPerToken,
		recalls: ctx.snapshot.recalls,
		reReads: ctx.reReads,
		errors: ctx.errors,
		price: ctx.currentModel ? ctx.deps.pricing.get(ctx.currentModel) : undefined,
		windowedRead: ctx.windowCounters.windowedRead,
		windowServed: ctx.windowCounters.windowServed,
		windowMissNoBlob: ctx.windowCounters.windowMissNoBlob,
		windowMissStale: ctx.windowCounters.windowMissStale,
		windowMissOutOfBounds: ctx.windowCounters.windowMissOutOfBounds,
		windowRereadModified: ctx.windowCounters.windowRereadModified,
		recallMeter: { ...ctx.recallMeter, indexSize: ctx.indexer.size },
		readsWithoutPriorRecall: ctx.behavior.readsWithoutPriorRecall,
		recallThenRead: ctx.behavior.recallThenRead,
		supersededByEdit: ctx.snapshot.supersededByEdit,
		supersededReIngest: ctx.snapshot.supersededReIngest,
	});
}

export function contextPressure(ctx: CommandsCtx): PressureReading & { tokens: number; growthPerTurn: number; cachePct: number; turnsSinceCompaction: number; maskedChars: number } {
	const samples = ctx.usages.slice(-10);
	let growth = 0;
	if (samples.length >= 2) {
		let sum = 0;
		let n = 0;
		for (let i = 1; i < samples.length; i++) {
			sum += samples[i].inputTokens - samples[i - 1].inputTokens;
			n++;
		}
		growth = n > 0 ? Math.round(sum / n) : 0;
	}
	let cacheRatio: number | null = null;
	if (samples.length > 0) {
		const totalIn = samples.reduce((a, u) => a + u.inputTokens, 0);
		if (totalIn > 0) cacheRatio = samples.reduce((a, u) => a + u.cacheRead, 0) / totalIn;
	}
	const turnsSinceCompaction = Math.max(0, ctx.turnCount - ctx.turnAtEpoch);
	const reading = computePressure({
		tokens: ctx.lastContextTokens,
		growthPerTurn: growth,
		cacheHitRatio: cacheRatio,
		turnsSinceCompaction,
		maskedChars: ctx.maskMeter.savedChars,
	});
	return {
		...reading,
		tokens: ctx.lastContextTokens,
		growthPerTurn: growth,
		cachePct: cacheRatio === null ? -1 : Math.round(cacheRatio * 100),
		turnsSinceCompaction,
		maskedChars: ctx.maskMeter.savedChars,
	};
}

export function systemHint(): string {
	return 'DeepShrink store: deepshrink_recall(query) and deepshrink_symbol(name) are available as optional tools to look up cached results.';
}

export async function cmdStatus(ctx: CommandsCtx): Promise<string> {
	await ctx.syncAfterPurge();
	const s = ctx.stats();
	const lines = [
		`session: ${ctx.sessionId === 'unknown' ? '(waiting for run…)' : ctx.sessionId}`,
		`enabled: ${ctx.config.enabled ? flexoki.green('● ON') : flexoki.red('● OFF')}`,
		`locale: ${ctx.config.locale}${ctx.localePinned ? '' : ' (auto)'}`,
		`guard (compaction protection): ${ctx.config.compactGuard ? flexoki.green('● ON') : flexoki.red('● OFF')}`,
		``,
		`store: ${ctx.state.blobs.size} blobs · ${[...ctx.state.blobs.values()].reduce((a, b) => a + b.size, 0)} bytes`,
		`recalls (session): ${ctx.snapshot.recalls} · relevant: ${ctx.snapshot.recallAppropriate}`,
		`recall path: ${ctx.recallMeter.recalls} calls · ${ctx.recallMeter.served} served · ${ctx.recallMeter.droppedStale} stale-dropped · index ${ctx.indexer.size} terms`,
		`fidelity: ${ctx.fidelityMeter.fidelityServes} real serves · ${ctx.fidelityMeter.stubServes} stubs (${ctx.fidelityMeter.postCompactionStubs} post-compaction) · ${ctx.fidelityMeter.recallCalls} recalls`,
		`reads: ${s.readsWithoutPriorRecall} without prior recall · ${s.recallThenRead} after stale/missed recall`,
		`superseded: ${s.supersededByEdit} edited · ${s.supersededReIngest} same-hash re-ingest`,
		`breaker: ${Object.entries(ctx.breakers).map(([k, v]) => `${k}=${v.state === 'open' ? flexoki.red(v.state) : v.state === 'half-open' ? flexoki.yellow(v.state) : flexoki.green(v.state)}`).join(', ') || 'all closed'}`,
		``,
		`cache hit: ${s.cacheHitRatio === null ? 'n/a (no usage yet)' : (s.cacheHitRatio * 100).toFixed(1) + '%'}`,
		`net gain: ${s.netGainTokens >= 0 ? '+' : ''}${Math.round(s.netGainTokens)} tokens (overhead ${Math.round(s.overheadTokens)})`,
		`window: served ${s.windowServed}/${s.windowedRead} · miss(no-blob ${s.windowMissNoBlob}, stale ${s.windowMissStale}, oob ${s.windowMissOutOfBounds}) · reread-modified ${s.windowRereadModified}`,
		`delta: ${ctx.deltaMeter.servedFull} full · ${ctx.deltaMeter.servedWindow} window (${ctx.deltaMeter.windowUnchanged} unchanged-range) · saved ${ctx.deltaMeter.savedChars} chars · misses(no-prior ${ctx.deltaMeter.noPrior}, stub-unsafe ${ctx.deltaMeter.notStubSafe}, ratio ${ctx.deltaMeter.ratioTooBig}, oversize ${ctx.deltaMeter.oversize}, patch ${ctx.deltaMeter.patchTooBig}, window ${ctx.deltaMeter.windowFailOpen})`,
		`mask: ${ctx.maskMeter.masked} elided · saved ${ctx.maskMeter.savedChars} chars · refs ${ctx.maskMeter.refs} · kept(first ${ctx.maskMeter.keptFirst}, small ${ctx.maskMeter.keptSmall}, error ${ctx.maskMeter.keptError}) · passes ${ctx.maskMeter.passes} · prefix cuts ${ctx.maskMeter.prefixExtensions} · cache dips ${ctx.maskMeter.cacheDips}`,
		(() => {
			const p = ctx.contextPressure();
			const growth = `${p.growthPerTurn >= 0 ? '+' : ''}${p.growthPerTurn}`;
			const cache = p.cachePct < 0 ? 'n/a' : `${p.cachePct}%`;
			return `pressure: ${p.level.toUpperCase()} (score ${p.score}) · ${p.tokens} tok · ${growth}/turn · cache ${cache} · ${p.turnsSinceCompaction} turns since compaction · ${p.reason} — ${p.advice}`;
		})(),
		`cost: $${s.costUsd.toFixed(2)} · model: ${ctx.currentModel || 'n/a'}`,
	];
	return lines.join('\n');
}

export async function cmdStats(ctx: CommandsCtx): Promise<string> {
	const s = ctx.stats();
	const eceResult = ctx.calibrationSamples.length >= 10
		? expectedCalibrationError(ctx.calibrationSamples)
		: { ece: 0, totalSamples: ctx.calibrationSamples.length };
	const lines = [
		`break-even: ${s.breakEvenPositive ? flexoki.green('POSITIVE') : flexoki.red('NEGATIVE')} (${Math.round(s.netGainTokens)} tokens)`,
		`  saved: ${Math.round(s.savedTokens)} (digest ${Math.round(ctx.ruleSaves)} · mask ${Math.round(ctx.sessionMaskChars / ctx.config.estimateCharsPerToken)} · delta ${Math.round(ctx.sessionDeltaChars / ctx.config.estimateCharsPerToken)} · elide ${Math.round(ctx.sessionElideChars / ctx.config.estimateCharsPerToken)})`,
		`  overhead: ${Math.round(s.overheadTokens)} · recall re-injected: ${Math.round(ctx.recallInjectedChars / ctx.config.estimateCharsPerToken)}`,
		`cache-hit ratio: ${s.cacheHitRatio === null ? 'n/a (no usage yet)' : (s.cacheHitRatio * 100).toFixed(1) + '%'}`,
		`re-read: ${(s.reReadRate * 100).toFixed(1)}% · errors: ${(s.errorRate * 100).toFixed(1)}%`,
		`reads without prior recall: ${s.readsWithoutPriorRecall} · after stale/miss recall: ${s.recallThenRead}`,
		`superseded: ${s.supersededByEdit} edited · ${s.supersededReIngest} same-hash re-ingest`,
		`frozen-rewrite refusals (LCP guard): ${ctx.fidelityMeter.frozenRewriteRefusals}`,
		`commitments: ${ctx.commitmentsMeter.atoms > 0 ? ((ctx.commitmentsMeter.preserved / ctx.commitmentsMeter.atoms) * 100).toFixed(2) : '100.00'}% preserved (${ctx.commitmentsMeter.atoms} atoms · ${ctx.commitmentsMeter.missed} missed · ${ctx.commitmentsMeter.checks} checks)`,
		`recall calibration (ECE, ${eceResult.totalSamples} samples): ${(eceResult.ece * 100).toFixed(1)}%`,
		``,
		`tokens in: ${s.totalInputTokens} · out: ${s.totalOutputTokens} · cache read: ${s.totalCacheRead}`,
		`cost: $${s.costUsd.toFixed(2)} (in $${s.costInputUsd.toFixed(2)} · out $${s.costOutputUsd.toFixed(2)} · cache $${s.costCacheUsd.toFixed(2)})${s.costUsd === 0 && s.totalInputTokens === 0 ? ' — no usage yet' : ''}`,
	];
	return lines.join('\n');
}

export async function cmdPlaybook(ctx: CommandsCtx, arg?: string): Promise<string> {
	if ((arg ?? '').trim() === 'reset') {
		ctx.playbook = emptyPlaybook();
		ctx.playbookDirty = true;
		await ctx.persistMeters();
		return 'playbook cleared.';
	}
	const lines = [`entries: ${ctx.playbook.entries.length} · cap ${ctx.config.playbookMaxEntries}`, ''];
	const rendered = renderPlaybook(ctx.playbook, ctx.config.playbookMaxEntries);
	if (rendered.length === 0) lines.push('(empty - serve or re-read files to build it)');
	else lines.push(...rendered);
	lines.push('', 'served = fresh serves · stale = refusals that told you to re-read (injected at compaction)');
	return lines.join('\n');
}

export async function cmdRecall(ctx: CommandsCtx, query: string): Promise<string> {
	if (!query) {
		return `${ctx.i18n.t('recall.prompt')}\n${ctx.i18n.t('recall.hint')}`;
	}
	const { hits, total, staleHints } = await ctx.recall(query);
	if (hits.length === 0 && staleHints.length === 0) return ctx.i18n.t('recall.empty');
	const lines = [`${ctx.i18n.t('recall.results', { n: total })}`];
	for (const h of hits) {
		lines.push(`${h.ref}  ${h.content.split('\n')[0]?.slice(0, 100) ?? ''}`);
	}
	for (const h of staleHints) {
		lines.push(`${h.ref}  (stale — ${h.reason})`);
	}
	return lines.join('\n');
}

export async function cmdStore(ctx: CommandsCtx): Promise<string> {
	await ctx.syncAfterPurge();
	const blobs = [...ctx.state.blobs.values()].sort((a, b) => b.lastRef - a.lastRef);
	const lines = [
		`blobs: ${ctx.state.blobs.size}`,
		`bytes: ${blobs.reduce((a, b) => a + b.size, 0)}`,
		`index rev: ${ctx.state.indexRev}`,
		`sessions active: ${ctx.deps.registry.activeSessions().size}`,
		`gc age: ${Math.round(ctx.config.gcMinBlobAgeMs / 60000)} min`,
	];
	for (const b of blobs.slice(0, 12)) {
		lines.push(`  ${b.hash.slice(0, ctx.config.hashPrefixChars)} · ${b.size} chars · ${b.kind} · session ${b.session}`);
	}
	return lines.join('\n');
}

export async function storeBootstrap(ctx: CommandsCtx): Promise<string> {
	await ctx.syncAfterPurge();
	const ws = ctx.workspace.replace(/\/$/, '');
	const blobs = [...ctx.state.blobs.values()].filter(
		m => m.workspace && m.workspace.replace(/\/$/, '') === ws,
	);
	if (blobs.length === 0) return '';
	const bytes = blobs.reduce((a, b) => a + b.size, 0);
	const bySource = new Map<string, number>();
	for (const b of blobs) bySource.set(b.source || 'tool', (bySource.get(b.source || 'tool') ?? 0) + 1);
	const sources = [...bySource.entries()].map(([s, n]) => `${n} ${s}`).join(', ');
	
	
	const names = blobs
		.map(b => (b.filePath || '').split('/').pop() || '')
		.filter(n => /^[A-Za-z0-9_.-]+$/.test(n))
		.slice(0, 4);
	const namesNote = names.length > 0 ? ` (e.g. ${names.join(', ')})` : '';
	return `DeepShrink store: ${blobs.length} saved tool outputs from previous sessions in this workspace (${Math.round(bytes / 1024)} KB — ${sources})${namesNote}. The optional deepshrink_recall tool can search this cache for a specific repeated lookup.`;
}

export async function cmdLogs(ctx: CommandsCtx): Promise<string> {
	const stats = await ctx.log.stats();
	return [
		`level: ${ctx.config.logLevel}`,
		`session log: ${ctx.log.filePath}`,
		`entries: ${stats.entries} · bytes: ${stats.bytes}`,
		`commands: /deepshrink-log tail|level|open|stats|prune|clean|export`,
	].join('\n');
}

export async function logStats(ctx: CommandsCtx): Promise<string> {
	const stats = await ctx.log.stats();
	const all = await ctx.log.readAllSessions();
	const byLevel: Record<string, number> = {};
	for (const e of all) byLevel[e.level] = (byLevel[e.level] ?? 0) + 1;
	return [
		`session file: ${stats.files} · entries: ${stats.entries} · bytes: ${stats.bytes}`,
		`all sessions: ${all.length} events`,
		`levels: ${Object.entries(byLevel).map(([k, v]) => `${k}=${v}`).join(', ')}`,
	].join('\n');
}

export async function cmdConfig(ctx: CommandsCtx): Promise<string> {
	const c = ctx.config;
	return [
		`enabled: ${c.enabled}`,
		`locale: ${c.locale}`,
		`logLevel: ${c.logLevel}`,
		`warmWindowK: ${c.warmWindowK}`,
		`maxViewTokens: ${c.maxViewTokens}`,
		`maxBlobBytes: ${c.maxBlobBytes}`,
		`compactGuard: ${c.compactGuard ? 'ON' : 'OFF'}`,
		`digestEnabled: ${c.digestEnabled}`,
		`breakerThreshold: ${c.breakerThreshold} · halfOpenTurns: ${c.breakerHalfOpenTurns}`,
		`estimateCharsPerToken: ${ctx.meter.estimateCharsPerToken.toFixed(2)} (${ctx.meter.samples} samples)`,
	].join('\n');
}

export async function cmdHelp(): Promise<string> {
	return [
		'DEEPSHRINK - content-addressable context store',
		'',
		'COMMANDS',
		'  /deepshrink            master menu',
		'  /deepshrink status     session + store state',
		'  /deepshrink stats      efficiency, break-even, cache hit',
		'  /deepshrink playbook   project playbook (served/stale per file; "reset" clears)',
		'  /deepshrink recall <q> query the store (regex)',
		'  /deepshrink store      blobs, GC, sessions',
		'  /deepshrink logs       log info',
		'  /deepshrink config     budgets + thresholds',
		'  /deepshrink help       this text',
		'  /deepshrink-log        tail|level|open|stats|prune|clean|export',
		'  /deepshrink-toggle     on/off',
		'',
		'HOOKS',
		'  afterToolCall      ingest + digest (fail-open)',
		'  transformContext   ephemeral view (warm window + refs + TOC)',
		'  compaction_start   guard state summary (ON by default)',
		'  model_request_end  real usage metering',
		'',
		'RECALL AS TOOL',
		'  deepshrink_recall(query) — model calls it; output bypasses ingestion',
		'  deepshrink_symbol(name) — one definition (fn/class/…) with body + line range',
		'',
		'CONTEXT CONTROL',
		'  mask      old observations → recoverable placeholders (cache-safe cut, config.mask*)',
		'  pressure  deterministic reading: growth/turn, cache ratio, turns since compaction',
		'',
		'GUARD',
		'  ON by default — injects a structured state summary on compaction (config.compactGuard)',
	].join('\n');
}

export function describeMaskForModel(ctx: CommandsCtx, model: string): string {
	const key = model.trim().toLowerCase();
	const windowTokens = resolveContextWindow(loadCatalog(), key);
	const settings = resolveMaskSettings(key, {
		enabled: ctx.config.maskEnabled,
		pressurePct: ctx.config.maskPressurePct ?? 0.7,
		keepLast: ctx.config.maskKeepLast,
		polling: ctx.config.maskPolling,
	}, ctx.config.maskPerModel);
	const min = pressureTokensFor(windowTokens, settings.pressurePct, ctx.config.maskPressureTokens ?? 0);
	const override = pickMaskOverride(key, ctx.config.maskPerModel);
	return [
		`model: ${key || 'inconnu'}`,
		`window: ${windowTokens ? windowTokens.toLocaleString('en-US') + ' tokens' : 'inconnue (masquage bloque)'}`,
		`mask: ${settings.enabled ? 'on' : 'off'} · seuil ${min ? min.toLocaleString('en-US') + ' tokens' : 'n/a'} (${Math.round(settings.pressurePct * 100)}% de la fenetre)`,
		`keepLast: ${settings.keepLast} · polling: ${settings.polling}`,
		`override: ${override ? JSON.stringify(override) : 'aucun (reglages globaux)'}`,
	].join('\n');
}

export function listMaskPerModel(ctx: CommandsCtx): string {
	const map = ctx.config.maskPerModel ?? {};
	const keys = Object.keys(map);
	if (keys.length === 0) return 'aucun reglage par modele (tout suit le global)';
	return keys.map((k) => `${k}: ${JSON.stringify(map[k])}`).join('\n');
}
