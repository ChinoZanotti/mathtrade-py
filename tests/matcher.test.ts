import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { findTrades, type MatchItem } from '../supabase/functions/_shared/matcher.ts';

const JAR = process.env.TM_JAR ?? '';

test('ejemplo de las instrucciones de TradeMaximizer', () => {
  const items: MatchItem[] = [
    { id: '1', owner: 'alice', wants: [{ id: '3', rank: 1 }, { id: '2', rank: 2 }, { id: '6', rank: 3 }] },
    { id: '2', owner: 'betty', wants: [{ id: '1', rank: 1 }, { id: '6', rank: 2 }, { id: '4', rank: 3 }, { id: '3', rank: 4 }] },
    { id: '3', owner: 'craig', wants: [{ id: '6', rank: 1 }, { id: '2', rank: 2 }] },
    { id: '4', owner: 'david', wants: [{ id: '2', rank: 1 }] },
    { id: '5', owner: 'ethan', wants: [1, 2, 3, 4, 6].map((x, i) => ({ id: String(x), rank: i + 1 })) },
    { id: '6', owner: 'fiona', wants: [{ id: '1', rank: 1 }, { id: '2', rank: 2 }] },
  ];
  const r = findTrades(items);
  assert.equal(r.stats.numTrades, 5);
  assert.equal(r.stats.totalCost, 7);
  assert.deepEqual(r.unmatched, ['5']);
  assert.equal(r.stats.sumSquares, 13);
});

test('sin intercambios posibles', () => {
  const r = findTrades([
    { id: 'a', owner: 'x', wants: [] },
    { id: 'b', owner: 'y', wants: [{ id: 'a' }] },
  ]);
  assert.equal(r.stats.numTrades, 0);
  assert.deepEqual(r.unmatched.sort(), ['a', 'b']);
});

test('nunca intercambia con uno mismo ni entre juegos del mismo dueño', () => {
  const r = findTrades([
    { id: 'a', owner: 'x', wants: [{ id: 'b' }] },
    { id: 'b', owner: 'x', wants: [{ id: 'a' }] },
  ]);
  assert.equal(r.stats.numTrades, 0);
});

test('cada dueño recibe exactamente un juego por cada juego entregado', () => {
  const r = findTrades(randomInstance(60, 15, 1, true), { seed: 7, iterations: 5 });
  const received = new Set(Object.values(r.receives));
  assert.equal(received.size, Object.keys(r.receives).length);
  assert.deepEqual(new Set(Object.keys(r.receives)), received);
});

function rng(seed: number) {
  let a = seed;
  return () => {
    a = (a * 1664525 + 1013904223) % 4294967296;
    return a / 4294967296;
  };
}

function randomInstance(nItems: number, nUsers: number, seed: number, ranked: boolean): MatchItem[] {
  const r = rng(seed);
  const items: MatchItem[] = [];
  for (let i = 0; i < nItems; i++) items.push({ id: `I${i}`, owner: `U${Math.floor(r() * nUsers)}`, wants: [] });
  for (const it of items) {
    const k = Math.floor(r() * 6);
    const picks = new Set<string>();
    for (let t = 0; t < k; t++) {
      const o = items[Math.floor(r() * nItems)];
      if (o.id !== it.id) picks.add(o.id);
    }
    it.wants = [...picks].map((id, idx) => ({ id, rank: ranked ? idx + 1 : undefined }));
  }
  return items;
}

test('coincide con tm.jar (cantidad de trades y costo total)', { skip: !JAR || !existsSync(JAR) }, () => {
  for (let seed = 1; seed <= 40; seed++) {
    const ranked = seed % 2 === 0;
    // Un dueño distinto por juego: tm.jar permite que un dueño intercambie consigo mismo, nosotros no.
    const nItems = 20 + seed * 3;
    const items = randomInstance(nItems, nItems, seed, ranked).map((it, i) => ({ ...it, owner: `U${i}` }));
    const lines = [ranked ? '#! LINEAR-PRIORITIES HIDE-ERRORS' : '#! LINEAR-PRIORITIES SMALL-STEP=0 HIDE-ERRORS'];
    for (const it of items) lines.push(`(${it.owner}) ${it.id} : ${it.wants.map((w) => w.id).join(' ')}`);
    const out = execFileSync('java', ['-jar', JAR], { input: lines.join('\n') + '\n', encoding: 'utf8' });
    const trades = Number(/Num trades\s*=\s*(\d+)/.exec(out)?.[1]);
    const cost = Number(/Total cost\s*=\s*(\d+)/.exec(out)?.[1]);
    const mine = findTrades(items);
    assert.equal(mine.stats.numTrades, trades, `seed ${seed}: trades`);
    assert.equal(mine.stats.totalCost, cost, `seed ${seed}: costo`);
  }
});

// --- Copias duplicadas (group) ---

/** Verifica que nadie reciba dos juegos del mismo grupo y que todo trade sea uno que el dueño marcó. */
function assertValid(items: MatchItem[], r: ReturnType<typeof findTrades>) {
  const byId = new Map(items.map((it) => [it.id, it]));
  const seen = new Set<string>();
  for (const [mine, got] of Object.entries(r.receives)) {
    const it = byId.get(mine)!;
    assert.ok(it.wants.some((w) => w.id === got), `${mine} recibe ${got} sin haberlo marcado`);
    const group = byId.get(got)!.group;
    if (group === undefined) continue;
    const key = `${it.owner}|${group}`;
    assert.ok(!seen.has(key), `${it.owner} recibe dos copias de ${group}`);
    seen.add(key);
  }
}

test('nadie recibe dos copias del mismo juego', () => {
  // U ofrece A y B; por cada uno marcó una copia distinta de Catan.
  const items: MatchItem[] = [
    { id: 'A', owner: 'U', wants: [{ id: 'C1' }] },
    { id: 'B', owner: 'U', wants: [{ id: 'C2' }] },
    { id: 'C1', owner: 'V', wants: [{ id: 'A' }], group: 'catan' },
    { id: 'C2', owner: 'W', wants: [{ id: 'B' }], group: 'catan' },
  ];
  // Sin grupos, U se lleva los dos Catan.
  const sin = findTrades(items.map(({ group: _g, ...it }) => it));
  assert.equal(sin.stats.numTrades, 4);
  const r = findTrades(items);
  assert.equal(r.stats.numTrades, 2);
  assert.equal(r.removedWants.length, 1);
  assert.equal(r.stats.duplicateRounds, 1);
  assertValid(items, r);
});

test('tras evitar el duplicado busca otro intercambio para el juego que quedó libre', () => {
  const items: MatchItem[] = [
    { id: 'A', owner: 'U', wants: [{ id: 'C1', rank: 1 }] },
    { id: 'B', owner: 'U', wants: [{ id: 'C2', rank: 1 }, { id: 'X', rank: 2 }] },
    { id: 'C1', owner: 'V', wants: [{ id: 'A' }], group: 'catan' },
    { id: 'C2', owner: 'W', wants: [{ id: 'B' }], group: 'catan' },
    { id: 'X', owner: 'Y', wants: [{ id: 'B' }] },
  ];
  const r = findTrades(items);
  assertValid(items, r);
  assert.equal(r.stats.numTrades, 4);
  const got = new Set([r.receives.A, r.receives.B]);
  assert.ok(got.has('X'));
  assert.equal([...got].filter((g) => g.startsWith('C')).length, 1);
});

test('se queda con la copia de mejor prioridad', () => {
  const items: MatchItem[] = [
    { id: 'A', owner: 'U', wants: [{ id: 'C1', rank: 3 }] },
    { id: 'B', owner: 'U', wants: [{ id: 'C2', rank: 1 }] },
    { id: 'C1', owner: 'V', wants: [{ id: 'A' }], group: 'catan' },
    { id: 'C2', owner: 'W', wants: [{ id: 'B' }], group: 'catan' },
  ];
  const r = findTrades(items);
  assert.equal(r.receives.B, 'C2');
  assert.equal(r.receives.A, undefined);
  assert.deepEqual(r.removedWants, [{ item: 'A', wanted: 'C1' }]);
});

test('distintas personas sí pueden recibir copias del mismo juego', () => {
  const items: MatchItem[] = [
    { id: 'A', owner: 'U', wants: [{ id: 'C1' }] },
    { id: 'B', owner: 'Z', wants: [{ id: 'C2' }] },
    { id: 'C1', owner: 'V', wants: [{ id: 'A' }], group: 'catan' },
    { id: 'C2', owner: 'W', wants: [{ id: 'B' }], group: 'catan' },
  ];
  const r = findTrades(items);
  assert.equal(r.stats.numTrades, 4);
  assert.equal(r.stats.duplicateRounds, 0);
});

test('instancias al azar con grupos: sin duplicados y solo trades marcados', () => {
  for (let seed = 1; seed <= 30; seed++) {
    const r0 = rng(seed * 101);
    // Pocos títulos para forzar muchas copias repetidas.
    const items = randomInstance(80, 12, seed, seed % 2 === 0).map((it) => ({ ...it, group: `g${Math.floor(r0() * 15)}` }));
    // Más deseos para que haya conflictos.
    for (const it of items) {
      for (let t = 0; t < 4; t++) {
        const o = items[Math.floor(r0() * items.length)];
        if (o.id !== it.id && !it.wants.some((w) => w.id === o.id)) it.wants.push({ id: o.id });
      }
    }
    const r = findTrades(items, { seed, iterations: 3 });
    assertValid(items, r);
    const received = new Set(Object.values(r.receives));
    assert.deepEqual(new Set(Object.keys(r.receives)), received);
  }
});

test('mismas copias en varios juegos: nodo intermedio, una sola copia', () => {
  const items: MatchItem[] = [
    { id: 'A', owner: 'U', wants: [{ id: 'C1' }, { id: 'C2' }] },
    { id: 'B', owner: 'U', wants: [{ id: 'C1' }, { id: 'C2' }] },
    { id: 'C1', owner: 'V', wants: [{ id: 'A' }, { id: 'B' }], group: 'catan' },
    { id: 'C2', owner: 'W', wants: [{ id: 'A' }, { id: 'B' }], group: 'catan' },
  ];
  const r = findTrades(items);
  assertValid(items, r);
  assert.equal(r.stats.numTrades, 2);
  assert.equal(r.removedWants.length, 0);
  assert.deepEqual(r.copyGroups, [{ owner: 'U', group: 'catan', items: ['A', 'B'], copies: ['C1', 'C2'] }]);
});

/** Cota superior del óptimo con la restricción: un nodo por (dueño, título) con la unión de las copias. */
function upperBound(items: MatchItem[]): number {
  const byId = new Map(items.map((i) => [i.id, i]));
  const dummies = new Map<string, MatchItem>();
  const out = items.map((it) => {
    const wants = new Set<string>();
    for (const w of it.wants) {
      const id = `%${it.owner}|${byId.get(w.id)!.group}`;
      let d = dummies.get(id);
      if (!d) dummies.set(id, (d = { id, owner: `%${it.owner}`, wants: [] }));
      if (!d.wants.some((x) => x.id === w.id)) d.wants.push({ id: w.id });
      wants.add(id);
    }
    return { id: it.id, owner: it.owner, wants: [...wants].map((id) => ({ id })) };
  });
  const r = findTrades([...out, ...dummies.values()]);
  return Object.keys(r.receives).filter((k) => !k.startsWith('%')).length;
}

test('con mismas copias por título llega al óptimo', () => {
  for (let seed = 1; seed <= 25; seed++) {
    const r0 = rng(seed * 7919);
    const items: MatchItem[] = [];
    for (let i = 0; i < 50; i++) items.push({ id: `I${i}`, owner: `U${Math.floor(r0() * 15)}`, wants: [], group: `g${Math.floor(r0() * 8)}` });
    // Cada usuario busca 1 o 2 títulos: todas las copias ajenas, desde todos sus juegos.
    const favs = new Map<string, string[]>();
    for (const it of items) {
      if (!favs.has(it.owner)) favs.set(it.owner, [`g${Math.floor(r0() * 8)}`, `g${Math.floor(r0() * 8)}`].slice(0, 1 + Math.floor(r0() * 2)));
      it.wants = items.filter((o) => o.owner !== it.owner && favs.get(it.owner)!.includes(o.group!)).map((o) => ({ id: o.id }));
    }
    const r = findTrades(items, { seed, iterations: 3 });
    assertValid(items, r);
    assert.equal(r.removedWants.length, 0, `seed ${seed}`);
    assert.equal(r.stats.numTrades, upperBound(items), `seed ${seed}`);
  }
});

test('con copias repetidas coincide con tm.jar usando dummies y opciones quitadas', { skip: !JAR || !existsSync(JAR) }, () => {
  for (let seed = 1; seed <= 20; seed++) {
    const r0 = rng(seed * 31337);
    const items: MatchItem[] = [];
    for (let i = 0; i < 40; i++) items.push({ id: `I${i}`, owner: `U${Math.floor(r0() * 12)}`, wants: [], group: `g${Math.floor(r0() * 8)}` });
    for (const it of items) {
      const others = items.filter((o) => o.owner !== it.owner);
      const fav = `g${Math.floor(r0() * 8)}`;
      const ids = new Set(others.filter((o) => o.group === fav).map((o) => o.id));
      if (seed % 2 === 0) for (let t = 0; t < 3; t++) ids.add(others[Math.floor(r0() * others.length)].id);
      it.wants = [...ids].map((id) => ({ id }));
    }
    const mine = findTrades(items);
    assertValid(items, mine);
    // Mismo formato que arma advance-events.
    const removed = new Set(mine.removedWants.map((x) => `${x.item}|${x.wanted}`));
    const dummyFor = new Map<string, Map<string, string>>();
    const lines = ['#! ALLOW-DUMMIES LINEAR-PRIORITIES SMALL-STEP=0 REQUIRE-USERNAMES HIDE-ERRORS'];
    mine.copyGroups.forEach((cg, k) => {
      for (const item of cg.items) {
        if (!dummyFor.has(item)) dummyFor.set(item, new Map());
        for (const c of cg.copies) dummyFor.get(item)!.set(c, `%D${k + 1}`);
      }
      lines.push(`(${cg.owner}) %D${k + 1} : ${cg.copies.join(' ')}`);
    });
    for (const it of items) {
      const w = new Set<string>();
      for (const x of it.wants) if (!removed.has(`${it.id}|${x.id}`)) w.add(dummyFor.get(it.id)?.get(x.id) ?? x.id);
      lines.push(`(${it.owner}) ${it.id} : ${[...w].join(' ')}`);
    }
    const out = execFileSync('java', ['-jar', JAR], { input: lines.join('\n') + '\n', encoding: 'utf8' });
    const trades = Number(/Num trades\s*=\s*(\d+)/.exec(out)?.[1]);
    assert.equal(mine.stats.numTrades, trades, `seed ${seed}: trades`);
  }
});
