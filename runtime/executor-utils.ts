import { statSync, readdirSync } from 'node:fs';
import { queryTerms, scoreRelevance } from '../core/relevance.ts';
import type { DeepShrinkConfig } from '../core/config.ts';

export interface RecallHit {
	short: string;
	ref: string;
	content: string;
	score?: number;
	flags?: string[];
	stale?: boolean;
}

export interface StaleHint {
	short: string;
	ref: string;
	reason: string;
	score?: number;
	flags?: string[];
}


export interface RecallMeter {
	recalls: number;         
	served: number;          
	droppedStale: number;    
	pathLookups: number;     
	indexSize: number;       
}




export interface FidelityMeter {
	fidelityServes: number;
	stubServes: number;
	recallCalls: number;
	postCompactionStubs: number;
	frozenRewriteRefusals: number;
	elisionsServed: number;
	elisionsReverted: number;
	elisionRevertRate: number;
	elisionMismatches: number;
	recallMissed: number;
	recallHits: number;
	lastElisionRevert: number;
}

export const EMPTY_FIDELITY_METER: FidelityMeter = {
	fidelityServes: 0,
	stubServes: 0,
	recallCalls: 0,
	postCompactionStubs: 0,
	frozenRewriteRefusals: 0,
	elisionsServed: 0,
	elisionsReverted: 0,
	elisionRevertRate: 0,
	elisionMismatches: 0,
	recallMissed: 0,
	recallHits: 0,
	lastElisionRevert: 0,
};

export function findFilePathInCommand(cmd: string): string | undefined {
	const parts = (cmd || '').trim().split(/\s+/);
	const bin = (parts[0] || '').split('/').pop() || '';
	if (!['cat', 'head', 'tail', 'less', 'more', 'grep', 'sed', 'awk', 'wc', 'diff', 'md5', 'shasum'].includes(bin)) return undefined;
	let found: string | undefined;
	for (let i = 1; i < parts.length; i++) {
		const t = parts[i];
		if (t.startsWith('-') || t.startsWith('|') || t === '&&' || t === ';') continue;
		if (t.includes('/') || t.startsWith('.') || t.startsWith('~/')) {
			if (found !== undefined) return undefined; 
			found = t;
		}
	}
	return found;
}





export function isContentReadingCommand(cmd: string): boolean {
	const parts = (cmd || '').trim().split(/\s+/);
	const bin = (parts[0] || '').split('/').pop() || '';
	if (!['cat', 'head', 'tail', 'less', 'more', 'sed', 'awk', 'wc', 'diff', 'md5', 'shasum'].includes(bin)) return false;
	
	return !/(\||>|<|&&|;)/.test(cmd);
}






export function resolveTildePath(p: string): string {
	if (p === '~') return process.env.HOME || p;
	if (p.startsWith('~/')) return `${process.env.HOME || ''}/${p.slice(2)}`;
	return p;
}





export function isDirScanCommand(cmd: string): boolean {
	const parts = (cmd || '').trim().split(/\s+/);
	const bin = (parts[0] || '').split('/').pop() || '';
	if (bin === 'find') return true;
	if (bin === 'grep') {
		const flags = parts.slice(1).filter(t => t.startsWith('-'));
		return flags.some(f => /r/.test(f.replace(/^-+/, ''))) && !/(\||>|<|&&|;)/.test(cmd);
	}
	return false;
}







export const DIR_SCAN_MAX_ENTRIES = 5000;
export function dirSignature(p: string): { mtimeMs: number; size: number; ctimeMs: number } | undefined {
	const st = statSync(p);
	if (!st.isDirectory()) return undefined;
	let maxMtime = st.mtimeMs;
	let maxCtime = st.ctimeMs;
	let count = 0;
	const stack = [p];
	while (stack.length > 0) {
		const cur = stack.pop()!;
		let entries: string[];
		try {
			entries = readdirSync(cur, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const e of entries) {
			if (count >= DIR_SCAN_MAX_ENTRIES) return undefined;
			count++;
			const full = `${cur}/${e.name}`;
			try {
				const s = statSync(full);
				if (s.mtimeMs > maxMtime) maxMtime = s.mtimeMs;
				if (s.ctimeMs > maxCtime) maxCtime = s.ctimeMs;
				if (e.isDirectory()) stack.push(full);
			} catch {}
		}
	}
	return { mtimeMs: maxMtime, size: count, ctimeMs: maxCtime };
}

export const CHECKPOINT_MIN_INTERVAL_MS = 5000;

export const DELTA_MAX_RATIO = 0.4;
export const DELTA_MAX_MIDDLE_LINES = 3000;
export const DELTA_CACHE_MAX = 16;
export const DELTA_PRIOR_CANDIDATES = 5;
export const NOTE_OVERHEAD_CHARS = 260;
export const FROZEN_LCP_MIN_RATIO = 0.9;

export function extractText(content: unknown): string {
	if (typeof content === 'string') return content;
	if (Array.isArray(content)) {
		return content.map(b => {
			if (typeof b === 'string') return b;
			if (b && typeof b === 'object') {
				const t = (b as { text?: unknown }).text;
				if (typeof t === 'string') return t;
			}
			return '';
		}).join('');
	}
	if (content && typeof content === 'object') {
		const t = (content as { text?: unknown }).text;
		if (typeof t === 'string') return t;
	}
	return '';
}

export function maskableBlockText(content: unknown): string | undefined {
	if (typeof content === 'string') return content;
	if (Array.isArray(content)) {
		let out = '';
		for (const b of content) {
			if (typeof b === 'string') {
				out += b;
				continue;
			}
			if (b && typeof b === 'object') {
				const t = (b as { text?: unknown }).text;
				if (typeof t === 'string') {
					out += t;
					continue;
				}
			}
			return undefined;
		}
		return out;
	}
	return undefined;
}


export function scoreRelevanceHits(hits: Array<{ content: string }>, query: string, idf?: import('../core/relevance.ts').IdfTable, corpusSize = 0): Map<{ content: string }, number> {
	const terms = queryTerms(query);
	const map = new Map<{ content: string }, number>();
	for (const h of hits) {
		map.set(h, scoreRelevance(h.content, terms, idf, corpusSize).score);
	}
	return map;
}

export function estimateCharsPerTokenHint(config: DeepShrinkConfig): number {
	return config.estimateCharsPerToken;
}
