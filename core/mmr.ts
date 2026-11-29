function lineSet(text: string): Set<string> {
	const set = new Set<string>();
	for (const line of text.split('\n')) {
		const t = line.trim();
		if (t) set.add(t);
	}
	return set;
}

export function contentSimilarity(a: string, b: string): number {
	const sa = lineSet(a);
	const sb = lineSet(b);
	if (sa.size === 0 || sb.size === 0) return 0;
	let inter = 0;
	for (const line of sa) if (sb.has(line)) inter++;
	return inter / (sa.size + sb.size - inter);
}

export function mmrRerank<T>(items: T[], relevance: number[], similarity: (a: T, b: T) => number, lambda: number): T[] {
	if (items.length <= 2 || lambda >= 1) return [...items];
	const max = relevance.reduce((a, v) => Math.max(a, v), 0);
	const rel = max > 0 ? relevance.map(v => v / max) : relevance.map(() => 0);
	const remaining = items.map((_, i) => i);
	const picked: number[] = [];
	while (remaining.length > 0) {
		let bestPos = 0;
		let bestScore = -Infinity;
		for (let p = 0; p < remaining.length; p++) {
			const i = remaining[p];
			let maxSim = 0;
			for (const j of picked) {
				const sim = similarity(items[i], items[j]);
				if (sim > maxSim) maxSim = sim;
			}
			const score = lambda * rel[i] - (1 - lambda) * maxSim;
			if (score > bestScore) {
				bestScore = score;
				bestPos = p;
			}
		}
		picked.push(remaining[bestPos]);
		remaining.splice(bestPos, 1);
	}
	return picked.map(i => items[i]);
}
