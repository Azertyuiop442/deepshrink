import { buildIdf, type IdfTable } from '../core/relevance.ts';
import { emptyIndex, indexAdd, indexRemoveMany, indexQuery, indexPathLookup, type TermIndex } from '../core/termindex.ts';
import type { BlobStoreState } from '../core/store.ts';

export interface TermIndexCtx {
	state: BlobStoreState;
	blobContents: Map<string, string>;
}

export class TermIndexer {
	private index: TermIndex | undefined;
	private indexedHashes = new Set<string>();
	private epoch = 0;
	private idfCache: { epoch: number; corpus: number; table: IdfTable } | undefined;

	get size(): number {
		return this.index?.size ?? 0;
	}

	get blobs(): number {
		return this.indexedHashes.size;
	}

	ingest(hash: string, content: string, path?: string): void {
		indexAdd((this.index ??= emptyIndex()), { hash, content, path });
		this.indexedHashes.add(hash);
		this.epoch++;
	}

	forget(hashes: Set<string>): void {
		if (hashes.size === 0) return;
		for (const h of hashes) this.indexedHashes.delete(h);
		indexRemoveMany(this.index, hashes);
		this.epoch++;
	}

	reset(): void {
		this.index = undefined;
		this.indexedHashes.clear();
		this.idfCache = undefined;
		this.epoch++;
	}

	ensure(ctx: TermIndexCtx): void {
		const idx = (this.index ??= emptyIndex());
		const stale: string[] = [];
		for (const hash of this.indexedHashes) {
			if (!ctx.state.blobs.has(hash)) stale.push(hash);
		}
		if (stale.length > 0) this.forget(new Set(stale));
		let added = false;
		for (const [hash, meta] of ctx.state.blobs) {
			if (this.indexedHashes.has(hash)) continue;
			const content = ctx.blobContents.get(hash);
			if (content === undefined) continue;
			indexAdd(idx, { hash, content, path: meta.realPath ?? meta.filePath });
			this.indexedHashes.add(hash);
			added = true;
		}
		if (added) this.epoch++;
	}

	query(tokens: string[], ctx: TermIndexCtx): string[] {
		this.ensure(ctx);
		return indexQuery(this.index!, tokens);
	}

	pathLookup(q: string, ctx: TermIndexCtx): string[] {
		this.ensure(ctx);
		return indexPathLookup(this.index!, q);
	}

	idf(ctx: TermIndexCtx): IdfTable | undefined {
		if (this.index === undefined) return undefined;
		this.ensure(ctx);
		if (!this.idfCache || this.idfCache.epoch !== this.epoch || this.idfCache.corpus !== ctx.state.blobs.size) {
			this.idfCache = { epoch: this.epoch, corpus: ctx.state.blobs.size, table: buildIdf(this.index, ctx.state.blobs.size) };
		}
		return this.idfCache.table;
	}
}
