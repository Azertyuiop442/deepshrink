import type { DeepShrinkConfig, LogLevel } from '../core/config.ts';
import type { DeepShrinkEvent } from '../core/events.ts';
import type { BlobStoreState } from '../core/store.ts';
import { maskCut, maskWorthwhile, maskAllowedByPressure, resolveMaskSettings, shouldMask, buildMaskPlaceholder, type MaskMeter } from '../core/mask.ts';
import { pressureTokensFor } from '../core/model-window.ts';
import { sha256Hex } from '../core/hash.ts';
import { maskableBlockText } from './executor-utils.ts';

export interface MaskCtx {
	config: DeepShrinkConfig;
	state: BlobStoreState;
	blobContents: Map<string, string>;
	currentModel: string;
	modelWindowTokens: number | null;
	lastContextTokens: number;
	turnCount: number;
	maskMeter: MaskMeter;
	lastMaskSig: string;
	maskChangedPending: boolean;
	sessionMaskChars: number;
	markEvicted(hash: string): void;
	emit(type: DeepShrinkEvent['type'], level: LogLevel, partial: Record<string, unknown>): void;
	persistMetersSoon(): void;
}

export function collectObservations(messages: Array<{ role: string; content: unknown }>): Array<{ msgIndex: number; blockIndex?: number; text: string; isError: boolean }> {
	const slots: Array<{ msgIndex: number; blockIndex?: number; text: string; isError: boolean }> = [];
	for (let i = 0; i < messages.length; i++) {
		const m = messages[i] as { role?: string; content?: unknown; meta?: { isSummary?: boolean } };
		if (m?.meta?.isSummary === true) continue;
		if (m?.role === 'tool') {
			if (typeof m.content === 'string' && m.content.length > 0) {
				slots.push({ msgIndex: i, text: m.content, isError: false });
			}
			continue;
		}
		if (m?.role !== 'user' || !Array.isArray(m.content)) continue;
		for (let b = 0; b < m.content.length; b++) {
			const block = m.content[b] as { type?: string; content?: unknown; is_error?: boolean };
			if (block?.type !== 'tool_result') continue;
			const text = maskableBlockText(block.content);
			if (text) slots.push({ msgIndex: i, blockIndex: b, text, isError: block.is_error === true });
		}
	}
	return slots;
}

export function maskOldObservations(ctx: MaskCtx, messages: Array<{ role: string; content: unknown }>): Array<{ role: string; content: unknown }> {
	const settings = resolveMaskSettings(ctx.currentModel, {
		enabled: ctx.config.maskEnabled,
		pressurePct: ctx.config.maskPressurePct ?? 0.7,
		keepLast: ctx.config.maskKeepLast,
		polling: ctx.config.maskPolling,
	}, ctx.config.maskPerModel);
	if (!settings.enabled || messages.length === 0) return messages;
	const explicit = ctx.config.maskPressureTokens ?? 0;
	const windowKnown = typeof ctx.modelWindowTokens === 'number' && ctx.modelWindowTokens > 0;
	if (!windowKnown && !(explicit > 0)) {
		ctx.emit('view', 'debug', {action: 'mask-window-unknown', model: ctx.currentModel || 'inconnu', turn: ctx.turnCount});
	}
	const pressureMin = pressureTokensFor(ctx.modelWindowTokens, settings.pressurePct, explicit);
	if (!maskAllowedByPressure(ctx.lastContextTokens, pressureMin)) {
		ctx.emit('view', 'debug', {action: 'mask-skip-pressure', contextTokens: ctx.lastContextTokens, min: pressureMin, windowTokens: ctx.modelWindowTokens ?? null, turn: ctx.turnCount});
		return messages;
	}
	ctx.maskMeter.passes++;
	const slots = collectObservations(messages);
	ctx.maskMeter.observations += slots.length;
	const cut = maskCut(slots.length, settings.keepLast, settings.polling);
	if (cut <= 0) return messages;
	const minSavingsPct = ctx.config.maskMinSavingsPct ?? 0;
	if (minSavingsPct > 0) {
		let contextChars = 0;
		for (const m of messages) {
			const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
			contextChars += text.length;
		}
		let eligibleChars = 0;
		for (let i = 0; i < cut && i < slots.length; i++) {
			const slot = slots[i];
			if (i === 0) continue;
			if (shouldMask(slot.text, slot.isError, ctx.config.maskMinChars) !== 'mask') continue;
			eligibleChars += slot.text.length;
		}
		const savingsPct = contextChars > 0 ? (eligibleChars / contextChars) * 100 : 0;
		if (!maskWorthwhile(savingsPct, minSavingsPct)) {
			ctx.emit('view', 'debug', {action: 'mask-defer', cut, savingsPct: Math.round(savingsPct), min: minSavingsPct, turn: ctx.turnCount});
			return messages;
		}
	}
	const out = messages.slice();
	const perMsg = new Map<number, Array<{ slot: (typeof slots)[number]; placeholder: string }>>();
	let masked = 0;
	let refs = 0;
	let keptFirst = 0;
	let keptSmall = 0;
	let keptError = 0;
	let savedChars = 0;
	for (let i = 0; i < cut && i < slots.length; i++) {
		const slot = slots[i];
		if (i === 0) {
			keptFirst++;
			continue;
		}
		const verdict = shouldMask(slot.text, slot.isError, ctx.config.maskMinChars);
		if (verdict === 'small') {
			keptSmall++;
			continue;
		}
		if (verdict === 'error') {
			keptError++;
			continue;
		}
		if (verdict === 'already') continue;
		const hash = sha256Hex(slot.text);
		const has = ctx.state.blobs.has(hash) && ctx.blobContents.has(hash);
		if (has) refs++;
		const placeholder = buildMaskPlaceholder(slot.text, has ? hash.slice(0, ctx.config.hashPrefixChars) : undefined);
		masked++;
		ctx.markEvicted(hash);
		savedChars += Math.max(0, slot.text.length - placeholder.length);
		const arr = perMsg.get(slot.msgIndex) ?? [];
		arr.push({ slot, placeholder });
		perMsg.set(slot.msgIndex, arr);
	}
	if (masked === 0) return messages;
	for (const [msgIndex, list] of perMsg) {
		const m = out[msgIndex] as { role: string; content: unknown };
		if (list[0].slot.blockIndex === undefined) {
			out[msgIndex] = { ...m, content: list[0].placeholder };
			continue;
		}
		const content = Array.isArray(m.content) ? m.content.slice() : [];
		for (const entry of list) {
			const bi = entry.slot.blockIndex as number;
			content[bi] = { ...(content[bi] as Record<string, unknown>), content: entry.placeholder };
		}
		out[msgIndex] = { ...m, content };
	}
	const sig = `${slots.length}|${cut}|${masked}`;
	if (sig !== ctx.lastMaskSig) {
		ctx.lastMaskSig = sig;
		ctx.maskChangedPending = true;
		ctx.maskMeter.masked += masked;
		ctx.maskMeter.refs += refs;
		ctx.maskMeter.keptFirst += keptFirst;
		ctx.maskMeter.keptSmall += keptSmall;
		ctx.maskMeter.keptError += keptError;
		ctx.maskMeter.savedChars += savedChars;
		ctx.sessionMaskChars += savedChars;
		ctx.emit('view', 'info', { action: 'mask', masked, observations: slots.length, cut, saved: savedChars, turn: ctx.turnCount });
		ctx.persistMetersSoon();
	}
	return out;
}
