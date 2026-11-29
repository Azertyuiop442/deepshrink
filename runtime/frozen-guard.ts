import type { DeepShrinkConfig, LogLevel } from '../core/config.ts';
import type { DeepShrinkEvent } from '../core/events.ts';
import { checkLcp } from '../core/lcp.ts';
import { isMaskPlaceholder, type MaskMeter } from '../core/mask.ts';
import { FROZEN_LCP_MIN_RATIO, type FidelityMeter } from './executor-utils.ts';

export interface FrozenGuardCtx {
	config: DeepShrinkConfig;
	fidelityMeter: FidelityMeter;
	maskMeter: MaskMeter;
	compactionEpoch: number;
	turnCount: number;
	emit(type: DeepShrinkEvent['type'], level: LogLevel, partial: Record<string, unknown>): void;
	persistMetersSoon(): void;
}

export class FrozenPrefixGuard {
	private frozenEnd = -1;
	private frozenText: string | undefined;
	private policySig = '';
	private prefixEpoch = -1;

	verify(ctx: FrozenGuardCtx, messages: Array<{ role: string; content: unknown }>): void {
		const policySig = `${ctx.config.maskKeepLast}|${ctx.config.maskPolling}|${ctx.config.maskMinChars}`;
		if (policySig !== this.policySig) {
			this.policySig = policySig;
			this.frozenEnd = -1;
			this.frozenText = undefined;
		}
		let frozenEnd = -1;
		for (let i = 0; i < messages.length; i++) {
			const m = messages[i] as { role?: string; content?: unknown };
			if (m?.role === 'tool') {
				if (typeof m.content === 'string' && isMaskPlaceholder(m.content)) frozenEnd = i;
				continue;
			}
			if (m?.role !== 'user' || !Array.isArray(m.content)) continue;
			for (const b of m.content as Array<{ type?: string; content?: unknown }>) {
				if (b?.type === 'tool_result' && typeof b.content === 'string' && isMaskPlaceholder(b.content)) frozenEnd = i;
			}
		}
		const sliceText = (end: number): string => messages.slice(0, end + 1).map((m) => JSON.stringify(m)).join('\n');
		if (this.frozenEnd >= 0 && this.frozenEnd < messages.length && this.frozenText !== undefined) {
			const check = checkLcp(this.frozenText, sliceText(this.frozenEnd), FROZEN_LCP_MIN_RATIO);
			if (!check.pass) {
				ctx.fidelityMeter.frozenRewriteRefusals++;
				const epochBumped = ctx.compactionEpoch !== this.prefixEpoch;
				const cause = epochBumped ? 'compaction' : check.transformedLen < check.originalLen * 0.6 ? 'truncation' : 'mutation';
				ctx.emit('view', 'warn', { action: 'prefix-rewrite', cause, lcpChars: check.lcpChars, ratio: check.ratio, oldLen: check.originalLen, newLen: check.transformedLen, atMessage: this.frozenEnd, turn: ctx.turnCount });
			} else {
				ctx.emit('view', 'debug', { action: 'frozen-lcp-ok', atMessage: this.frozenEnd, turn: ctx.turnCount, lcpChars: check.lcpChars, ratio: check.ratio });
			}
		}
		this.prefixEpoch = ctx.compactionEpoch;
		if (frozenEnd > this.frozenEnd) {
			ctx.maskMeter.prefixExtensions++;
			ctx.emit('view', 'info', { action: 'prefix-rewrite', cause: 'mask-cut', from: this.frozenEnd, to: frozenEnd, turn: ctx.turnCount });
			ctx.persistMetersSoon();
		}
		this.frozenEnd = frozenEnd;
		this.frozenText = frozenEnd >= 0 ? sliceText(frozenEnd) : undefined;
	}
}
