

export type Locale = 'en' | 'fr';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface DeepShrinkConfig {
	enabled: boolean;
	locale: Locale;
	logLevel: LogLevel;
	
	maxBlobBytes: number;        
	hashPrefixChars: number;     
	
	
	
	
	maxFullFileBytes: number;
	elideWindowedReads: boolean;
	warmWindowK: number;
	compactGuard: boolean;
	
	maxViewTokens: number;       
	tocMaxEntries: number;
	activeFileTtlMs: number;
	recallBudgetChars: number;   
	fidelityServeChars: number;  
	
	warnThresholdPct: number;    
	estimateCharsPerToken: number; 
	
	breakerThreshold: number;    
	breakerHalfOpenTurns: number;
	
	gcMinBlobAgeMs: number;
	gcIntervalMs: number;        
	
	maxStoreBytes: number;
	maxStoreBlobs: number;

	digestEnabled: boolean;
	
	
	
	
	neverElidePrefixes: string[];
	
	compressEnabled: boolean;
	compressMinChars: number;
	compressTargetRatio: number;
	language: 'auto' | 'fr' | 'en' | 'es' | 'de';

	dictEncodeEnabled: boolean;
	dictMinFreq: number;
	dictMaxAtoms: number;
	dictMaxEntries: number;
	dictMinSavingsPct: number;
	
	
	
	viewEnabled: boolean;

	maskEnabled: boolean;
	maskKeepLast: number;
	maskPolling: number;
	maskMinChars: number;
	maskMinSavingsPct: number;
	maskPressureTokens: number;
	maskPressurePct: number;
	maskPerModel: Record<string, MaskModelOverride>;

	playbookEnabled: boolean;
	playbookMaxEntries: number;

	mmrEnabled: boolean;
	mmrLambda: number;
}

export const DEFAULT_CONFIG: DeepShrinkConfig = {
	enabled: false, 
	locale: 'en',
	logLevel: 'info',
	maxBlobBytes: 256 * 1024,
	maxFullFileBytes: 1024 * 1024,
	elideWindowedReads: true,
	hashPrefixChars: 12,
	warmWindowK: 40,
	compactGuard: true,
	maxViewTokens: 2000,
	tocMaxEntries: 24,
	activeFileTtlMs: 5 * 60_000,
	recallBudgetChars: 2000,
	fidelityServeChars: 24 * 1024,
	warnThresholdPct: 0.8,
	estimateCharsPerToken: 3.3,
	breakerThreshold: 3,
	breakerHalfOpenTurns: 5,
	gcMinBlobAgeMs: 30 * 60_000,
	gcIntervalMs: 30 * 60_000,
	maxStoreBytes: 48 * 1024 * 1024,
	maxStoreBlobs: 9000,
	digestEnabled: true,
	
	
	
	neverElidePrefixes: [
		'open', 'npm install', 'npm i', 'npm run', 'bun install', 'bun run', 'bunx',
		'git add', 'git commit', 'git push', 'git pull', 'git fetch', 'git merge', 'git rebase', 'git reset', 'git checkout', 'git branch -d', 'git tag',
		'rm ', 'rm -rf', 'mv ', 'cp ', 'mkdir', 'touch', 'chmod', 'chown',
		'kill', 'pkill', 'taskkill', 'systemctl', 'launchctl', 'brew install', 'brew upgrade', 'brew uninstall',
		'pip install', 'pip uninstall', 'cargo install', 'cargo build', 'cargo run', 'cargo test', 'bun test',
		'composer', 'vendor/bin', 'php artisan',
		'node ', 'node --', 'python3', 'python ', 'curl', 'wget', 'ping', 'ssh', 'scp',
		'watch', 'tail -f', 'yes', 'sleep', 'time', 'sudo',
	],
	compressEnabled: true,
	compressMinChars: 500,
	compressTargetRatio: 0.65,
	language: 'auto',
	dictEncodeEnabled: true,
	dictMinFreq: 3,
	dictMaxAtoms: 8,
	dictMaxEntries: 64,
	dictMinSavingsPct: 5,
	viewEnabled: false,
	maskEnabled: true,
	maskKeepLast: 8,
	maskPolling: 16,
	maskMinChars: 500,
	maskMinSavingsPct: 10,
	maskPressureTokens: 150_000,
	maskPressurePct: 0.7,
	maskPerModel: {},
	playbookEnabled: true,
	playbookMaxEntries: 24,
	mmrEnabled: true,
	mmrLambda: 0.7,
};

export interface MaskModelOverride {
	enabled?: boolean;
	pressurePct?: number;
	keepLast?: number;
	polling?: number;
}

function sanitizeMaskPerModel(raw: unknown): Record<string, MaskModelOverride> {
	const out: Record<string, MaskModelOverride> = {};
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
	for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
		const id = key.trim().toLowerCase();
		if (!id || !value || typeof value !== 'object' || Array.isArray(value)) continue;
		const src = value as Record<string, unknown>;
		const entry: MaskModelOverride = {};
		if (typeof src.enabled === 'boolean') entry.enabled = src.enabled;
		if (typeof src.pressurePct === 'number' && src.pressurePct > 0 && src.pressurePct <= 1) entry.pressurePct = src.pressurePct;
		if (typeof src.keepLast === 'number' && Number.isFinite(src.keepLast) && src.keepLast >= 0) entry.keepLast = Math.floor(src.keepLast);
		if (typeof src.polling === 'number' && Number.isFinite(src.polling) && src.polling >= 1) entry.polling = Math.floor(src.polling);
		if (Object.keys(entry).length > 0) out[id] = entry;
	}
	return out;
}

export function mergeConfig(partial: Partial<DeepShrinkConfig> | null | undefined): DeepShrinkConfig {
	if (!partial || typeof partial !== 'object') return { ...DEFAULT_CONFIG };
	const out: DeepShrinkConfig = { ...DEFAULT_CONFIG };
	for (const k of Object.keys(out) as (keyof DeepShrinkConfig)[]) {
		const v = (partial as Record<string, unknown>)[k];
		const target = out[k];
		if (typeof v === 'boolean' && typeof target === 'boolean') (out as unknown as Record<string, unknown>)[k] = v;
		else if (typeof v === 'number' && typeof target === 'number') (out as unknown as Record<string, unknown>)[k] = v;
		else if (typeof v === 'string' && typeof target === 'string') (out as unknown as Record<string, unknown>)[k] = v;
	}
	
	if (partial.locale !== 'en' && partial.locale !== 'fr') out.locale = DEFAULT_CONFIG.locale;
	if (!['debug', 'info', 'warn', 'error'].includes(partial.logLevel ?? '')) out.logLevel = DEFAULT_CONFIG.logLevel;
	
	if (Array.isArray(partial.neverElidePrefixes) && partial.neverElidePrefixes.every(v => typeof v === 'string')) {
		out.neverElidePrefixes = partial.neverElidePrefixes;
	}
	out.maskPerModel = sanitizeMaskPerModel(partial.maskPerModel);
	return out;
}

export function isConfig(v: unknown): v is DeepShrinkConfig {
	if (!v || typeof v !== 'object') return false;
	const o = v as Record<string, unknown>;
	return typeof o.enabled === 'boolean' && typeof o.locale === 'string' && typeof o.logLevel === 'string';
}
