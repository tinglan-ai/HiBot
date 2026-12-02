export interface RetrievalHit { key: string; score?: number }

export function fuseRRF<T extends RetrievalHit>(semantic: T[] = [], keyword: T[] = [], options: { wSemantic?: number; wKeyword?: number; k?: number } = {}): Array<T & { score: number }> {
  const wS = options.wSemantic ?? 0.6;
  const wK = options.wKeyword ?? 0.4;
  const k = options.k ?? 60;
  const map = new Map<string, { hit: T; score: number }>();
  const add = (hits: T[], weight: number) => {
    const unique = new Map<string, T>();
    for (const hit of hits) if (!unique.has(hit.key)) unique.set(hit.key, hit);
    [...unique.values()].forEach((hit, index) => {
      const score = weight / (k + index + 1);
      const current = map.get(hit.key);
      if (current) current.score += score;
      else map.set(hit.key, { hit, score });
    });
  };
  add(semantic, wS);
  add(keyword, wK);
  return [...map.values()]
    .toSorted((a, b) => b.score - a.score || a.hit.key.localeCompare(b.hit.key))
    .map(({ hit, score }) => ({ ...hit, score }));
}
