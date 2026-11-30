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
// recibe dos juegos del mismo grupo. Nunca se cambia un juego por una copia que
// el dueño no marcó para ese juego. Dos mecanismos:
// 1. Nodo intermedio exacto (como los "dummy items" de TradeMaximizer): si un
//    dueño marcó exactamente las mismas copias de un título (con el mismo rank)
//    en todos los juegos con que lo busca, esos juegos apuntan a un nodo que
//    recibe una sola de esas copias. No pierde intercambios.
// 2. Corrección por vueltas para el resto: se resuelve, se buscan duplicados, a
//    cada uno se le quita la opción menos prioritaria y se vuelve a resolver.
//    Cada vuelta quita al menos una opción, así que termina. Es una heurística:
//    puede perder algún intercambio respecto del óptimo.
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

export interface CopyGroup {
  owner: string;
  group: string;
  items: string[];
  copies: string[];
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
  /**
   * Nodos intermedios usados: el dueño busca el título desde `items`, todos con las
   * mismas `copies`, y recibe a lo sumo una (equivale a un dummy item de TradeMaximizer).
   */
  copyGroups: CopyGroup[];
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
    const g: Graph = { items, edges, nontrade, dummies: [], viaDummy: new Map() };
    return buildResult(items, edges, solve(g, iterations, rnd), removedWants, [], 0);
  }

  const g: Graph = { items, edges, nontrade, ...exactDummies(items, edges) };

  // Fase 1: quitar opciones hasta que no haya duplicados. Cada vuelta usa una
  // sola iteración (puede haber decenas de vueltas si hay muchas copias).
  // Los grupos con nodo intermedio nunca generan duplicados: no se tocan.
  let rounds = 0;
  let assign = solve(g, 1, rnd);
  for (;;) {
    const losers = duplicateLosers(items, edges, assign, rnd);
    if (losers.length === 0) break;
    for (const [i, j] of losers) {
      if (!edges[i].delete(j)) throw new Error('Error interno: duplicado sin opción para quitar');
      removedWants.push({ item: items[i].id, wanted: items[j].id });
    }
    rounds++;
    assign = solve(g, 1, rnd);
  }

  // Fase 2: con las opciones que quedaron, probar las demás iteraciones para
  // achicar los ciclos, descartando las soluciones que vuelvan a tener duplicados.
  // Todas tienen la misma cantidad de trades y el mismo costo (son óptimas).
  if (iterations > 1) {
    const valid = (a: number[]) => duplicateLosers(items, edges, a, null).length === 0;
    const other = solve(g, iterations - 1, rnd, valid);
    if (other && groupStats(other).sumSquares < groupStats(assign).sumSquares) assign = other;
  }
  const copyGroups = g.dummies.map((d) => ({
    owner: items[d.members[0]].owner,
    group: d.group,
    items: d.members.map((i) => items[i].id),
    copies: d.copies.map(([j]) => items[j].id),
  }));
  return buildResult(items, edges, assign, removedWants, copyGroups, rounds);
}

interface Dummy {
  group: string;
  /** Juegos del dueño que buscan el título (todos con las mismas copias). */
  members: number[];
  /** [copia, costo]: el costo es el mismo desde cualquier miembro. */
  copies: [number, number][];
}

interface Graph {
  items: MatchItem[];
  edges: Map<number, number>[];
  nontrade: number;
  dummies: Dummy[];
  /** juego -> (grupo -> índice del nodo intermedio por el que lo busca). */
  viaDummy: Map<number, Map<string, number>>;
}

/**
 * Nodos intermedios exactos: por cada (dueño, título) buscado desde dos o más
 * juegos, si todos marcaron las mismas copias con el mismo costo.
 */
function exactDummies(items: MatchItem[], edges: Map<number, number>[]) {
  // clave (dueño, grupo) -> juego -> (copia -> costo)
  const wanted = new Map<string, Map<number, Map<number, number>>>();
  edges.forEach((m, i) => {
    for (const [j, c] of m) {
      const group = items[j].group;
      if (group === undefined) continue;
      const key = JSON.stringify([items[i].owner, group]);
      let byItem = wanted.get(key);
      if (!byItem) wanted.set(key, (byItem = new Map()));
      let copies = byItem.get(i);
      if (!copies) byItem.set(i, (copies = new Map()));
      copies.set(j, c);
    }
  });
  const dummies: Dummy[] = [];
  const viaDummy = new Map<number, Map<string, number>>();
  for (const [key, byItem] of wanted) {
    if (byItem.size < 2) continue;
    const [first, ...rest] = [...byItem.values()];
    // Con una sola copia no hay duplicado posible: un nodo más solo agrandaría la matriz.
    if (first.size < 2) continue;
    const same =rest.every((m) => m.size === first.size && [...first].every(([j, c]) => m.get(j) === c));
    if (!same) continue;
    const group = (JSON.parse(key) as [string, string])[1];
    const members = [...byItem.keys()];
    for (const i of members) {
      let m = viaDummy.get(i);
      if (!m) viaDummy.set(i, (m = new Map()));
      m.set(group, dummies.length);
    }
    dummies.push({ group, members, copies: [...first] });
  }
  return { dummies, viaDummy };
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
 * La asignación devuelta es solo entre juegos: los nodos intermedios se colapsan
 * (si A recibe el nodo D y D recibe la copia C, A recibe C).
 */
function solve(g: Graph, iterations: number, rnd: (() => number) | null): number[];
function solve(
  g: Graph,
  iterations: number,
  rnd: (() => number) | null,
  accept: (assign: number[]) => boolean,
): number[] | null;
function solve(
  g: Graph,
  iterations: number,
  rnd: (() => number) | null,
  accept?: (assign: number[]) => boolean,
): number[] | null {
  const { items, edges, nontrade, dummies, viaDummy } = g;
  const n = items.length;
  // Nodos: 0..n-1 juegos, n..n+d-1 intermedios.
  const total = n + dummies.length;
  const forbidden = (total + 1) * nontrade;
  let best: { assign: number[]; sumSquares: number } | null = null;
  for (let it = 0; it < iterations; it++) {
    const rowPerm = shuffled(total, rnd);
    const colPerm = shuffled(total, rnd);
    const colOf = new Int32Array(total);
    for (let c = 0; c < total; c++) colOf[colPerm[c]] = c;
    // Matriz permutada: fila r representa al nodo rowPerm[r]; columna c, al nodo colPerm[c].
    const cost: Float64Array[] = new Array(total);
    for (let r = 0; r < total; r++) {
      const i = rowPerm[r];
      const row = new Float64Array(total).fill(forbidden);
      if (i < n) {
        row[colOf[i]] = nontrade;
        const via = viaDummy.get(i);
        for (const [j, e] of edges[i]) {
          const group = items[j].group;
          if (via && group !== undefined && via.has(group)) continue;
          row[colOf[j]] = e;
        }
        // Recibir el nodo intermedio no cuesta: el costo está en la copia que reciba.
        if (via) for (const k of via.values()) row[colOf[n + k]] = 0;
      } else {
        // Un intermedio sin usar no cuenta como juego sin intercambio.
        row[colOf[i]] = 0;
        for (const [j, e] of dummies[i - n].copies) row[colOf[j]] = e;
      }
      cost[r] = row;
    }
    const a = hungarian(cost, total);
    const full = new Array<number>(total);
    for (let r = 0; r < total; r++) full[rowPerm[r]] = colPerm[a[r]];
    const assign = new Array<number>(n);
    for (let i = 0; i < n; i++) {
      let j = full[i];
      if (j >= n) j = full[j];
      if (j >= n) throw new Error('Error interno: nodo intermedio sin copia');
      assign[i] = j;
    }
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
  copyGroups: CopyGroup[],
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
    copyGroups,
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
