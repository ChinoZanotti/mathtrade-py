// Reporte para admins CON NOMBRES REALES: resultado simulado del cierre de la etapa 2 y
// chequeos automáticos para detectar problemas antes de cerrar. Lo usa simular.ts --reporte.
// El archivo revela listas de deseos (privadas): se escribe en scripts/salida/ (ignorada por git).
import { writeFileSync } from 'node:fs';
import type { MatchResult } from '../supabase/functions/_shared/matcher.ts';

export interface ReportItem {
  id: string;
  owner: string;
  ownerName: string;
  bggId: number;
  title: string;
  condition: string;
  language: string;
  /** ids de los juegos que el dueño aceptaría a cambio de este. */
  wants: string[];
}

const CONDITIONS: Record<string, string> = {
  nuevo: 'nuevo',
  como_nuevo: 'como nuevo',
  buen_estado: 'buen estado',
  mucho_uso: 'mucho uso',
  faltan_piezas: 'faltan piezas',
};

/** Nombre comparable: sin acentos, paréntesis, años, ediciones ni signos. */
export function normTitle(t: string): string {
  return t
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .replace(/\b(19|20)\d\d\b/g, ' ')
    .replace(/\b(\d+(st|nd|rd|th)|segunda|second|third|tercera|revised|revisada|deluxe|big box)\b/g, ' ')
    .replace(/\b(edicion|edition|ed)\b\.?/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Familia: la parte antes de ":" o " - " (las expansiones suelen compartirla con el base). */
export function family(t: string): string {
  return normTitle(t.split(/:| - | – /)[0]);
}

/** Escribe el reporte y devuelve [chequeo, cantidad de casos] para mostrar por consola. */
export function writeReport(
  path: string,
  data: { eventTitle: string; items: ReportItem[]; result: MatchResult },
): [string, number][] {
  const { items, result } = data;
  const byId = new Map(items.map((i) => [i.id, i]));

  // Nombres únicos: si dos personas comparten nombre visible, se agrega un sufijo del id.
  const nameCount = new Map<string, number>();
  for (const o of new Set(items.map((i) => i.owner))) {
    const n = items.find((i) => i.owner === o)!.ownerName;
    nameCount.set(n, (nameCount.get(n) ?? 0) + 1);
  }
  const who = (owner: string) => {
    const n = items.find((i) => i.owner === owner)!.ownerName;
    return nameCount.get(n)! > 1 ? `${n} [${owner.slice(0, 4)}]` : n;
  };
  const game = (i: ReportItem) =>
    `**${i.title}** (${CONDITIONS[i.condition] ?? i.condition}, ${i.language}; BGG ${i.bggId})`;

  // receives[A] = B: el dueño de A recibe B. sendsTo[A] = C: A va al dueño de C.
  const receivedBy = new Map<string, ReportItem[]>(); // persona -> juegos que recibe
  const givenBy = new Map<string, ReportItem[]>(); // persona -> juegos que entrega
  for (const [mine, got] of Object.entries(result.receives)) {
    const m = byId.get(mine)!;
    const g = byId.get(got)!;
    (receivedBy.get(m.owner) ?? receivedBy.set(m.owner, []).get(m.owner)!).push(g);
    (givenBy.get(m.owner) ?? givenBy.set(m.owner, []).get(m.owner)!).push(m);
  }

  const sections: string[] = [];
  const counts: [string, number][] = [];
  function check(title: string, help: string, lines: string[]) {
    counts.push([title, lines.length]);
    sections.push(`### ${lines.length === 0 ? '✅' : '⚠️'} ${title} (${lines.length})\n\n_${help}_\n`);
    if (lines.length) sections.push(lines.map((l) => `- ${l}`).join('\n') + '\n');
  }

  // 1. Consistencia del resultado (debería dar siempre 0).
  {
    const lines: string[] = [];
    const seen = new Map<string, number>();
    for (const [mine, got] of Object.entries(result.receives)) {
      const m = byId.get(mine)!;
      const g = byId.get(got)!;
      if (m.owner === g.owner) lines.push(`${who(m.owner)} recibe un juego propio: ${game(g)}`);
      if (!m.wants.includes(got)) lines.push(`${who(m.owner)} recibe ${game(g)} a cambio de ${game(m)} sin haberlo marcado`);
      seen.set(got, (seen.get(got) ?? 0) + 1);
    }
    for (const [id, c] of seen) if (c > 1) lines.push(`${game(byId.get(id)!)} se entrega ${c} veces`);
    for (const [owner, got] of receivedBy) {
      const ids = got.map((g) => g.bggId);
      for (const id of new Set(ids)) {
        if (ids.filter((x) => x === id).length > 1) {
          lines.push(`${who(owner)} recibe dos copias de ${game(got.find((g) => g.bggId === id)!)} (mismo id de BGG)`);
        }
      }
    }
    check(
      'Errores de consistencia',
      'Juegos que vuelven a su dueño, intercambios que nadie marcó, juegos entregados dos veces o dos copias ' +
        'con el mismo id de BGG para la misma persona. Debería ser siempre 0.',
      lines,
    );
  }

  // 2. Mismo nombre, distinto id de BGG en el catálogo: el algoritmo no los ve como copias.
  {
    const groups = new Map<string, ReportItem[]>();
    for (const i of items) {
      const k = normTitle(i.title);
      (groups.get(k) ?? groups.set(k, []).get(k)!).push(i);
    }
    const lines: string[] = [];
    for (const list of groups.values()) {
      const ids = new Set(list.map((i) => i.bggId));
      if (ids.size < 2) continue;
      lines.push(list.map((i) => `${game(i)} de ${who(i.owner)}`).join(' · '));
    }
    check(
      'Posibles copias con distinto id de BGG (catálogo)',
      'Mismo nombre normalizado pero distinto id de BGG: la protección no los trata como copias del mismo juego. ' +
        'Pueden ser ediciones distintas (bien) o el mismo juego cargado con otro id (revisar).',
      lines,
    );
  }

  // 3. Alguien recibiría dos juegos con el mismo nombre (no detectados como copias).
  {
    const same: string[] = [];
    const fam: string[] = [];
    for (const [owner, got] of receivedBy) {
      for (let a = 0; a < got.length; a++) {
        for (let b = a + 1; b < got.length; b++) {
          if (got[a].bggId === got[b].bggId) continue; // mismo id: lo cubre "Errores de consistencia"
          if (normTitle(got[a].title) === normTitle(got[b].title)) same.push(`${who(owner)} recibe ${game(got[a])} y ${game(got[b])}`);
          else if (family(got[a].title) === family(got[b].title) && family(got[a].title).length >= 3) {
            fam.push(`${who(owner)} recibe ${game(got[a])} y ${game(got[b])}`);
          }
        }
      }
    }
    check(
      'Recibiría dos juegos con el mismo nombre',
      'Probables copias del mismo juego cargadas con distinto id de BGG.',
      same,
    );
    check(
      'Recibiría dos juegos de la misma familia',
      'Mismo nombre antes de ":" o " - ". Suele ser un juego base y su expansión (puede estar bien).',
      fam,
    );
  }

  // 4. Recibe un juego igual a uno suyo (que entrega o que se queda).
  {
    const gives: string[] = [];
    const keeps: string[] = [];
    for (const [owner, got] of receivedBy) {
      const mine = items.filter((i) => i.owner === owner);
      const given = new Set((givenBy.get(owner) ?? []).map((i) => i.id));
      for (const g of got) {
        for (const m of mine) {
          if (m.bggId !== g.bggId && normTitle(m.title) !== normTitle(g.title)) continue;
          const line = `${who(owner)} recibe ${game(g)} y tenía ${game(m)}`;
          (given.has(m.id) ? gives : keeps).push(line);
        }
      }
    }
    check(
      'Recibe un juego igual a uno que entrega',
      'Cambia un juego por otra copia del mismo (p. ej. por mejor estado o idioma). Puede ser intencional.',
      gives,
    );
    check(
      'Recibe un juego igual a uno que se queda',
      'Su copia no se intercambia y recibe otra: terminaría con dos copias.',
      keeps,
    );
  }

  // 5. Juegos sin deseos: el dueño no eligió nada (todavía) para ese juego.
  {
    const byOwner = new Map<string, ReportItem[]>();
    for (const i of items) if (i.wants.length === 0) (byOwner.get(i.owner) ?? byOwner.set(i.owner, []).get(i.owner)!).push(i);
    const lines = [...byOwner]
      .map(([owner, list]) => {
        const total = items.filter((i) => i.owner === owner).length;
        const all = list.length === total ? ' **(ninguno de sus juegos)**' : '';
        return `${who(owner)}: ${list.length} de ${total}${all} — ${list.map((i) => i.title).join(', ')}`;
      })
      .sort((a, b) => a.localeCompare(b));
    check(
      'Personas con juegos sin opciones elegidas',
      'Esos juegos no pueden intercambiarse. Sirve para avisarles antes del cierre.',
      lines,
    );
  }

  // 6. Marcó opciones pero no consigue ningún intercambio.
  {
    const lines: string[] = [];
    for (const owner of new Set(items.map((i) => i.owner))) {
      const mine = items.filter((i) => i.owner === owner);
      const withWants = mine.filter((i) => i.wants.length > 0);
      if (withWants.length && !givenBy.has(owner)) {
        lines.push(`${who(owner)}: ${withWants.length} juegos con opciones (${withWants.reduce((a, i) => a + i.wants.length, 0)} opciones en total)`);
      }
    }
    check(
      'Personas que no consiguen ningún intercambio',
      'Marcaron opciones pero no entran en ningún ciclo. Más opciones les darían más chances.',
      lines.sort((a, b) => a.localeCompare(b)),
    );
  }

  // Detalle por persona.
  const owners = [...new Set(items.map((i) => i.owner))].sort((a, b) => who(a).localeCompare(who(b)));
  const sendsTo = result.sendsTo;
  const detail: string[] = [];
  for (const owner of owners) {
    detail.push(`### ${who(owner)}\n`);
    for (const i of items.filter((x) => x.owner === owner)) {
      const got = result.receives[i.id];
      if (got) {
        const g = byId.get(got)!;
        const to = byId.get(sendsTo[i.id])!;
        detail.push(`- Entrega ${game(i)} a ${who(to.owner)} y recibe ${game(g)} de ${who(g.owner)}`);
      } else {
        detail.push(`- ${game(i)}: no se intercambia${i.wants.length === 0 ? ' (sin opciones elegidas)' : ` (${i.wants.length} opciones)`}`);
      }
    }
    detail.push('');
  }

  // Ciclos: en [a, b, c] el dueño de a recibe b, el de b recibe c y el de c recibe a.
  const cycles = result.cycles
    .map((c) => c.map((id) => byId.get(id)!))
    .sort((a, b) => b.length - a.length)
    .map((c, k) => {
      const steps = c.map((it, p) => {
        const next = c[(p + 1) % c.length];
        return `${p + 1}. ${who(it.owner)} recibe ${game(next)} de ${who(next.owner)}`;
      });
      return `### Ciclo ${k + 1} (${c.length} personas)\n\n${steps.join('\n')}\n`;
    });

  const s = result.stats;
  const out = [
    `# Reporte de simulación: ${data.eventTitle}`,
    '',
    `> **Privado: contiene listas de deseos.** Generado ${new Date().toLocaleString('es-PY')}. ` +
      'Es UNA solución posible: al cerrar, el algoritmo desempata al azar y quién recibe qué puede cambiar ' +
      '(la cantidad de intercambios no). Los chequeos del catálogo y de juegos sin opciones no dependen de eso.',
    '',
    `**${s.numTrades} intercambios** de ${s.numItems} juegos en ${s.numGroups} ciclos (tamaños: ${s.groupSizes.slice().sort((a, b) => b - a).join(', ')}). ` +
      `Protección de copias: ${result.copyGroups.length} nodos intermedios, ${result.removedWants.length} opciones quitadas.`,
    '',
    '## Chequeos',
    '',
    ...sections,
    '## Por persona',
    '',
    ...detail,
    '## Ciclos',
    '',
    ...cycles,
  ];
  writeFileSync(path, out.join('\n'));
  return counts;
}
