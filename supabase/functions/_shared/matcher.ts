// Motor de Math Trade: encuentra el máximo número de intercambios simultáneos
// (ciclos) y, entre esas soluciones, el de menor costo total según prioridades.
//
// Modelo (igual que TradeMaximizer): cada juego ofrecido es un nodo. Si el dueño
// del juego A acepta recibir el juego B, hay una arista A -> B con costo = rank.
// Se busca una asignación perfecta (cada juego "recibe" exactamente un juego,
// incluido él mismo = no intercambia, con costo enorme) de costo mínimo.
// Resolver la asignación con el algoritmo húngaro garantiza el máximo de trades.
//
// Copias duplicadas: si los juegos traen `group` (p. ej. el id de BGG), nadie
// recibe dos juegos del mismo grupo. Se resuelve, se buscan los duplicados, a
// cada uno se le quita la opción menos prioritaria y se vuelve a resolver.
// Solo se quitan opciones, nunca se agregan: cada intercambio sigue siendo uno
// que el dueño marcó. Cada vuelta quita al menos una opción, así que termina.
//
// Sin dependencias: corre igual en Deno (Edge Functions) y Node (tests).

export interface MatchWant {
  /** id del juego deseado */
  id: string;
  /** Prioridad (1 = la más deseada). Si se omite, todos cuestan lo mismo. */
  rank?: number;
}

export interface MatchItem {
  id: string;
  owner: string;
  wants: MatchWant[];
  /** Juegos con el mismo grupo son copias del mismo título: nadie recibe dos. */
  group?: string;
}

export interface MatchOptions {
  /** Semilla para desempates reproducibles. */
  seed?: number;
  /** Cantidad de soluciones aleatorias a probar (se elige la de menor suma de cuadrados). */
  iterations?: number;
  /** Costo de no intercambiar un juego. Debe ser mucho mayor que cualquier rank. */
  nontradeCost?: number;
}

export interface MatchResult {
  /** Cada ciclo lista juegos [a, b, c]: el dueño de a recibe b, el de b recibe c, el de c recibe a. */
  cycles: string[][];
  /** itemId -> itemId que recibe su dueño (solo juegos que intercambian). */
  receives: Record<string, string>;
  /** itemId -> itemId que recibe el juego que se entrega (a quién se envía). */
  sendsTo: Record<string, string>;
  /** Juegos sin intercambio. */
  unmatched: string[];
  /** Opciones quitadas para evitar copias duplicadas: el dueño de `item` no recibirá `wanted`. */
  removedWants: { item: string; wanted: string }[];
  stats: {
    numItems: number;
    numTrades: number;
    totalCost: number;
    numGroups: number;
    groupSizes: number[];
    sumSquares: number;
    /** Vueltas extra del algoritmo para evitar duplicados (0 si no hubo). */
    duplicateRounds: number;
  };
}

const DEFAULT_NONTRADE_COST = 1_000_000_000;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled(n: number, rnd: (() => number) | null): number[] {
  const p = Array.from({ length: n }, (_, i) => i);
  if (!rnd) return p;
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [p[i], p[j]] = [p[j], p[i]];
  }
  return p;
}

/**
 * Algoritmo húngaro (versión O(n^3) con potenciales). `cost` es n x n, 0-indexada.
 * Devuelve assign[i] = columna asignada a la fila i.
 */
function hungarian(cost: Float64Array[], n: number): number[] {
  const INF = Number.POSITIVE_INFINITY;
  const u = new Float64Array(n + 1);
  const v = new Float64Array(n + 1);
  const p = new Int32Array(n + 1); // p[j] = fila asignada a la columna j (1-indexado)
  const way = new Int32Array(n + 1);
  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Float64Array(n + 1).fill(INF);
    const used = new Uint8Array(n + 1);
    do {
      used[j0] = 1;
      const i0 = p[j0];
      let delta = INF;
      let j1 = 0;
      const row = cost[i0 - 1];
      for (let j = 1; j <= n; j++) {
        if (used[j]) continue;
        const cur = row[j - 1] - u[i0] - v[j];
        if (cur < minv[j]) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j] < delta) {
          delta = minv[j];
          j1 = j;
        }
      }
      for (let j = 0; j <= n; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);
    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }
  const assign = new Array<number>(n);
  for (let j = 1; j <= n; j++) assign[p[j] - 1] = j - 1;
  return assign;
}

export function findTrades(items: MatchItem[], options: MatchOptions = {}): MatchResult {
  const nontrade = options.nontradeCost ?? DEFAULT_NONTRADE_COST;
  const iterations = Math.max(1, options.iterations ?? 1);

  const index = new Map<string, number>();
  items.forEach((it, i) => {
    if (index.has(it.id)) throw new Error(`Juego duplicado: ${it.id}`);
    index.set(it.id, i);
  });

  // Aristas válidas: sin autointercambio, sin juegos de uno mismo, sin duplicados.
  const edges: Map<number, number>[] = items.map(() => new Map());
  items.forEach((it, i) => {
    it.wants.forEach((w) => {
      const j = index.get(w.id);
      if (j === undefined || j === i) return;
      if (items[j].owner === it.owner) return;
      const c = w.rank === undefined ? 1 : Math.max(1, w.rank);
      const prev = edges[i].get(j);
      if (prev === undefined || c < prev) edges[i].set(j, c);
    });
  });

  const rnd = options.seed !== undefined || iterations > 1 ? mulberry32(options.seed ?? 1) : null;

  const removedWants: { item: string; wanted: string }[] = [];
  if (!items.some((it) => it.group !== undefined)) {
    return buildResult(items, edges, solve(items, edges, nontrade, iterations, rnd), removedWants, 0);
  }

  // Fase 1: quitar opciones hasta que no haya duplicados. Cada vuelta usa una
  // sola iteración (puede haber decenas de vueltas si hay muchas copias).
  let rounds = 0;
  let assign = solve(items, edges, nontrade, 1, rnd);
  for (;;) {
    const losers = duplicateLosers(items, edges, assign, rnd);
    if (losers.length === 0) break;
    for (const [i, j] of losers) {
      edges[i].delete(j);
      removedWants.push({ item: items[i].id, wanted: items[j].id });
    }
    rounds++;
    assign = solve(items, edges, nontrade, 1, rnd);
  }

  // Fase 2: con las opciones que quedaron, probar las demás iteraciones para
  // achicar los ciclos, descartando las soluciones que vuelvan a tener duplicados.
  // Todas tienen la misma cantidad de trades y el mismo costo (son óptimas).
  if (iterations > 1) {
    const valid = (a: number[]) => duplicateLosers(items, edges, a, null).length === 0;
    const other = solve(items, edges, nontrade, iterations - 1, rnd, valid);
    if (other && groupStats(other).sumSquares < groupStats(assign).sumSquares) assign = other;
  }
  return buildResult(items, edges, assign, removedWants, rounds);
}

/**
 * Busca dueños que reciben dos o más juegos del mismo grupo. Por cada caso deja
 * la opción de menor costo (desempate al azar si hay semilla) y devuelve las
 * demás aristas [juego propio, juego recibido] para quitarlas.
 */
function duplicateLosers(
  items: MatchItem[],
  edges: Map<number, number>[],
  assign: number[],
  rnd: (() => number) | null,
): [number, number][] {
  const byKey = new Map<string, number[]>();
  assign.forEach((j, i) => {
    const group = items[j].group;
    if (j === i || group === undefined) return;
    const key = JSON.stringify([items[i].owner, group]);
    const list = byKey.get(key);
    if (list) list.push(i);
    else byKey.set(key, [i]);
  });
  const losers: [number, number][] = [];
  for (const list of byKey.values()) {
    if (list.length < 2) continue;
    const cost = (i: number) => edges[i].get(assign[i]) ?? 0;
    const min = Math.min(...list.map(cost));
    const best = list.filter((i) => cost(i) === min);
    const keep = best[rnd ? Math.floor(rnd() * best.length) : 0];
    for (const i of list) if (i !== keep) losers.push([i, assign[i]]);
  }
  return losers;
}

/**
 * Corre `iterations` asignaciones con permutaciones al azar y devuelve la de menor
 * suma de cuadrados entre las que cumplen `accept` (null si ninguna la cumple).
 */
function solve(
  items: MatchItem[],
  edges: Map<number, number>[],
  nontrade: number,
  iterations: number,
  rnd: (() => number) | null,
): number[];
function solve(
  items: MatchItem[],
  edges: Map<number, number>[],
  nontrade: number,
  iterations: number,
  rnd: (() => number) | null,
  accept: (assign: number[]) => boolean,
): number[] | null;
function solve(
  items: MatchItem[],
  edges: Map<number, number>[],
  nontrade: number,
  iterations: number,
  rnd: (() => number) | null,
  accept?: (assign: number[]) => boolean,
): number[] | null {
  const n = items.length;
  const forbidden = (n + 1) * nontrade;
  let best: { assign: number[]; sumSquares: number } | null = null;
  for (let it = 0; it < iterations; it++) {
    const rowPerm = shuffled(n, rnd);
    const colPerm = shuffled(n, rnd);
    // Matriz permutada: fila r representa al juego rowPerm[r]; columna c, al juego colPerm[c].
    const cost: Float64Array[] = new Array(n);
    for (let r = 0; r < n; r++) {
      const i = rowPerm[r];
      const row = new Float64Array(n).fill(forbidden);
      for (let c = 0; c < n; c++) {
        const j = colPerm[c];
        if (j === i) row[c] = nontrade;
        else {
          const e = edges[i].get(j);
          if (e !== undefined) row[c] = e;
        }
      }
      cost[r] = row;
    }
    const a = hungarian(cost, n);
    const assign = new Array<number>(n);
    for (let r = 0; r < n; r++) assign[rowPerm[r]] = colPerm[a[r]];
    if (accept && !accept(assign)) continue;
    const { sumSquares } = groupStats(assign);
    if (!best || sumSquares < best.sumSquares) best = { assign, sumSquares };
  }

  if (best) return best.assign;
  return accept ? null : [];
}

function groupStats(assign: number[]) {
  const seen = new Uint8Array(assign.length);
  const sizes: number[] = [];
  for (let s = 0; s < assign.length; s++) {
    if (seen[s] || assign[s] === s) continue;
    let size = 0;
    let k = s;
    while (!seen[k]) {
      seen[k] = 1;
      size++;
      k = assign[k];
    }
    sizes.push(size);
  }
  return { sizes, sumSquares: sizes.reduce((acc, x) => acc + x * x, 0) };
}

function buildResult(
  items: MatchItem[],
  edges: Map<number, number>[],
  assign: number[],
  removedWants: { item: string; wanted: string }[],
  duplicateRounds: number,
): MatchResult {
  const n = items.length;
  const seen = new Uint8Array(n);
  const cycles: string[][] = [];
  const receives: Record<string, string> = {};
  const sendsTo: Record<string, string> = {};
  const unmatched: string[] = [];
  let totalCost = 0;
  let numTrades = 0;

  for (let s = 0; s < n; s++) {
    if (assign[s] === s) {
      unmatched.push(items[s].id);
      seen[s] = 1;
    }
  }
  for (let s = 0; s < n; s++) {
    if (seen[s]) continue;
    const cycle: string[] = [];
    let k = s;
    while (!seen[k]) {
      seen[k] = 1;
      cycle.push(items[k].id);
      const next = assign[k];
      receives[items[k].id] = items[next].id;
      sendsTo[items[next].id] = items[k].id;
      totalCost += edges[k].get(next) ?? 0;
      numTrades++;
      k = next;
    }
    cycles.push(cycle);
  }
  const groupSizes = cycles.map((c) => c.length);
  return {
    cycles,
    receives,
    sendsTo,
    unmatched,
    removedWants,
    stats: {
      numItems: n,
      numTrades,
      totalCost,
      numGroups: cycles.length,
      groupSizes,
      sumSquares: groupSizes.reduce((acc, x) => acc + x * x, 0),
      duplicateRounds,
    },
  };
}
