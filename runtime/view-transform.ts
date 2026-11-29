import type { DeepShrinkConfig, LogLevel, Locale } from '../core/config.ts';
import type { DeepShrinkEvent } from '../core/events.ts';
import type { BlobStoreState } from '../core/store.ts';
import type { I18n } from '../core/i18n.ts';
import { estimateTokens, budgetInfo, type MeterState } from '../core/metering.ts';
import { allowed as breakerAllowed, CLOSED, type BreakerStatus } from '../core/breaker.ts';
import type { MaskMeter } from '../core/mask.ts';
import { compareCommitments, recordCommitments, type CommitmentMeter } from '../core/commitments.ts';
import { sha256Hex } from '../core/hash.ts';
import { buildView } from '../core/view.ts';
import { skeletonize } from '../core/skeleton.ts';
import { compressText } from '../core/compress.ts';
import { updateActiveFiles, newActiveFiles } from '../core/active.ts';
import { maskableBlockText, type FidelityMeter } from './executor-utils.ts';
import type { FrozenPrefixGuard } from './frozen-guard.ts';
import { maskOldObservations } from './mask-engine.ts';

export interface ViewCtx {
	config: DeepShrinkConfig;
	i18n: I18n;
	state: BlobStoreState;
	blobContents: Map<string, string>;
	meter: MeterState;
	breakers: Record<string, BreakerStatus>;
	live: boolean;
	lastSummaryId: string | undefined;
	compactionEpoch: number;
	turnCount: number;
	localePinned: boolean;
	activeFiles: ReturnType<typeof newActiveFiles>;
	toolCalls: Array<{ tool: string; input: string; path?: string; hash?: string }>;
	frozenGuard: FrozenPrefixGuard;
	lastContextTokens: number;
	lastSeenChars: number;
	lastCalibChars: number;
	overheadTokens: number;
	maskMeter: MaskMeter;
	fidelityMeter: FidelityMeter;
	commitmentsMeter: CommitmentMeter;
	deps: { host?: { notify?: (msg: string) => void } };
	emit(type: DeepShrinkEvent['type'], level: LogLevel, partial: Record<string, unknown>): void;
	bumpEpoch(): void;
	pinLocale(locale: Locale): void;
	persistMetersSoon(): void;
}

export function messageChars(content: unknown): number {
	if (typeof content === 'string') return content.length;
	if (!Array.isArray(content)) return 0;
	let chars = 0;
	for (const block of content as Array<{ type?: string; text?: unknown; content?: unknown }>) {
		if (block?.type === 'tool_result') {
			const text = maskableBlockText(block.content);
			if (text) chars += text.length;
			continue;
		}
		if (typeof block?.text === 'string') chars += block.text.length;
	}
	return chars;
}

export function contextChars(messages: Array<{ content: unknown }>): number {
	let n = 0;
	for (const m of messages) n += messageChars(m.content);
	return n;
}

export function estimateContextTokens(ctx: ViewCtx, messages: Array<{ role: string; content: unknown }>): number {
	return Math.round(contextChars(messages) / ctx.meter.estimateCharsPerToken);
}

export function noteContextSize(ctx: ViewCtx, chars: number): void {
	if (chars <= 0) return;
	const prev = ctx.lastSeenChars;
	if (prev > 0 && chars < prev * 0.9 && prev - chars > 20000) {
		ctx.bumpEpoch();
		ctx.emit('guard', 'info', { action: 'epoch-bump', epoch: ctx.compactionEpoch, source: 'shrink', from: prev, to: chars });
		ctx.lastSeenChars = chars;
	} else if (chars > prev) {
		ctx.lastSeenChars = chars;
	}
	ctx.lastCalibChars = chars;
}

export function compressMessagesOnly(ctx: ViewCtx, messages: Array<{ role: string; content: unknown }>): Array<{ role: string; content: unknown }> {
	const compressedMessages = messages.slice(0, -1); 
	const last = messages[messages.length - 1];
	if (!last) return compressedMessages;
	if (ctx.config.compressEnabled && breakerAllowed(ctx.breakers['view'] ?? CLOSED)) {
		if (typeof last.content === 'string' && last.content.length >= ctx.config.compressMinChars) {
			const lang = ctx.config.language === 'auto' ? 'auto' : ctx.config.language;
			const r = compressText(last.content, {
				minChars: ctx.config.compressMinChars,
				targetRatio: ctx.config.compressTargetRatio,
				language: lang,
			});
			if (r.wasCompressed) {
				const report = compareCommitments(last.content, r.text);
				recordCommitments(ctx.commitmentsMeter, report, 'compress-messages');
				if (report.missed.length > 0) {
					ctx.emit('view', 'warn', { action: 'commitment-miss', tool: 'compress-messages', missed: report.missed.length, sample: report.missed[0].slice(0, 120) });
				}
				ctx.emit('view', 'info', { action: 'compress', role: last.role, saved: last.content.length - r.text.length });
				compressedMessages.push({ role: last.role, content: r.text });
				return compressedMessages;
			}
		}
	}
	compressedMessages.push(last);
	return compressedMessages;
}

export async function transformContext(ctx: ViewCtx, opts: { messages?: Array<{ role: string; content: unknown }> }): Promise<{ messages?: Array<{ role: string; content: unknown }> } | undefined> {
	if (!ctx.config.enabled || !ctx.live) return undefined;
	if (!breakerAllowed(ctx.breakers['view'] ?? CLOSED)) return undefined;
	const messages = opts.messages;
	if (!messages || messages.length === 0) return undefined;
	const start = Date.now();
	
	
	
	
	
	
	if (ctx.config.enabled && ctx.live) {
		const summary = messages.find(m => (m as { meta?: { isSummary?: boolean } }).meta?.isSummary === true);
		if (summary) {
			const id = sha256Hex(JSON.stringify(summary));
			if (id !== ctx.lastSummaryId) {
				ctx.lastSummaryId = id;
				ctx.bumpEpoch();
				ctx.emit('guard', 'debug', { action: 'epoch-bump', epoch: ctx.compactionEpoch, source: 'isSummary' });
			}
		}
	}
	
	noteContextSize(ctx, contextChars(messages));

	if (!ctx.localePinned) ctx.pinLocale(ctx.config.locale);
	
	
	
	{
		let userText = '';
		for (let i = messages.length - 1; i >= 0; i--) {
			const m = messages[i];
			if (m.role === 'user' && typeof m.content === 'string') { userText = m.content; break; }
		}
		if (userText) updateActiveFiles(ctx.activeFiles, userText);
	}

	
	
	
	
	
	if (!ctx.config.viewEnabled) {
		const compressed = compressMessagesOnly(ctx, messages);
		const masked = maskOldObservations(ctx, compressed);
		ctx.frozenGuard.verify(ctx, masked);
		const changed = masked.some((m, i) => m !== compressed[i]) || compressed.some((m, i) => m !== messages[i]);
		if (changed) {
			const before = estimateContextTokens(ctx, messages);
			const after = estimateContextTokens(ctx, masked);
			ctx.emit('view', 'info', {
				action: 'tokens',
				before,
				after,
				saved: before - after,
				messages: messages.length,
			});
			return { messages: masked };
		}
		return undefined;
	}

	const result = buildView({
		state: ctx.state,
		blobContents: ctx.blobContents,
		config: ctx.config,
		i18n: ctx.i18n,
		messages: messages as Array<{ role: string; content: string }>,
		toolCallHistory: ctx.toolCalls,
	});

	
	
	
	let view = result.view;
	if (view.length > 0) {
		const lines = view.split('\n');
		const out: string[] = [];
		let codeBlock: string[] = [];
		const flush = () => {
			if (codeBlock.length >= 4) {
				const code = codeBlock.join('\n');
				const sk = skeletonize(code, 'ts');
				if (sk.wasCompressed) {
					
					
					out.push(sk.text);
					ctx.emit('view', 'info', { action: 'skeleton', bytes: code.length - sk.text.length });
					codeBlock = [];
					return;
				}
			}
			out.push(...codeBlock);
			codeBlock = [];
		};
		for (const line of lines) {
			const isCode = /^\s*[{\[\(]/.test(line) || /^\s*(export |import |function |const |let |async |pub fn|fn |def |func |interface |type |class )/.test(line) || /[{}]$/.test(line.trimEnd()) || /\t/.test(line);
			if (isCode) {
				codeBlock.push(line);
			} else {
				flush();
				out.push(line);
			}
		}
		flush();
		view = out.join('\n');
	}

	
	
	if (view.length > 0 && ctx.config.maxViewTokens > 0) {
		const approx = estimateTokens(view, ctx.meter.estimateCharsPerToken);
		if (approx > ctx.config.maxViewTokens) {
			
			const keepChars = Math.floor(ctx.config.maxViewTokens * ctx.meter.estimateCharsPerToken * 0.9);
			const trimmed = view.slice(0, Math.max(256, keepChars));
			ctx.emit('view', 'info', { action: 'budget', trimmedBytes: view.length - trimmed.length });
			view = trimmed + '\n[view trimmed to token budget]';
		}
		
		const bi = budgetInfo(ctx.lastContextTokens, ctx.config.warnThresholdPct, ctx.config.maxViewTokens);
		if (bi?.warn) {
			const pct = Math.round((1 - bi.headroomPct) * 100);
			ctx.emit('usage', 'warn', { action: 'context-warn', pct });
			ctx.deps.host?.notify?.(ctx.i18n.t('notify.warnContext').replace('{pct}', String(pct)));
		}
	}

	ctx.emit('view', 'debug', { action: result.unchanged ? 'unchanged' : 'transform', bytes: view.length });
	ctx.emit('hook', 'debug', { action: 'transformContext', ms: Date.now() - start });

	if (result.unchanged) return undefined;
	
	const compressedMessages = maskOldObservations(ctx, compressMessagesOnly(ctx, messages));
	const outMessages: Array<{ role: string; content: unknown }> = [...compressedMessages, { role: 'system', content: [{ type: 'text', text: view }] }];
	ctx.frozenGuard.verify(ctx, outMessages);
	
	ctx.overheadTokens += estimateTokens(view, ctx.meter.estimateCharsPerToken);
	return { messages: outMessages };
}
