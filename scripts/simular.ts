// Simulación de SOLO LECTURA del cierre de la etapa 2 con los datos reales de un evento.
// Corre el algoritmo localmente con y sin protección contra copias duplicadas y muestra
// solo totales: nunca imprime listas de deseos, nombres ni ids de juegos (son privados).
// No escribe nada: solo hace GET.
//
//   node --env-file=scripts/.env.produccion scripts/simular.ts [evento]
//
// [evento] es el id; si se omite, se usa el último evento en etapa 2 (wanting).
// scripts/.env.produccion (no se sube a git) lleva SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY
// (la "Secret key" sb_secret_... de Project Settings → API Keys, o la service_role legacy).
import { findTrades, type MatchItem, type MatchResult } from '../supabase/functions/_shared/matcher.ts';

const URL_BASE = process.env.SUPABASE_URL?.replace(/\/$/, '');
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

/** Supabase devuelve como máximo 1000 filas por consulta (Max rows). */
const PAGE = 1000;

async function get<T>(path: string): Promise<T> {
  // Las claves nuevas (sb_secret_...) no son JWT: van solo en `apikey`. Las legacy (eyJ...) también en Authorization.
  const headers: Record<string, string> = { apikey: KEY! };
  if (KEY!.startsWith('eyJ')) headers.Authorization = `Bearer ${KEY}`;
  const res = await fetch(`${URL_BASE}/rest/v1/${path}`, { headers });
  const text = await res.text();
  if (!res.ok) throw new Error(`GET ${path.split('?')[0]} → ${res.status}: ${text}`);
  return JSON.parse(text) as T;
}

/** Todas las filas, de a páginas. `query` debe tener un order estable. */
async function getAll<T>(query: string): Promise<T[]> {
  const out: T[] = [];
  for (let offset = 0;; offset += PAGE) {
    const rows = await get<T[]>(`${query}&limit=${PAGE}&offset=${offset}`);
    out.push(...rows);
    if (rows.length < PAGE) return out;
  }
}

interface EventRow {
  id: string;
  title: string;
  status: string;
}

async function main() {
  if (!URL_BASE || !KEY) throw new Error('Faltan SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY (ver el encabezado del script).');
  const eventId = process.argv[2];
  const q = eventId ? `id=eq.${encodeURIComponent(eventId)}` : 'status=eq.wanting&order=created_at.desc&limit=1';
  const [ev] = await get<EventRow[]>(`events?select=id,title,status&${q}`);
  if (!ev) throw new Error(eventId ? `No existe el evento ${eventId}.` : 'No hay ningún evento en etapa 2.');

  const rows = await getAll<{ id: string; owner_id: string; bgg_id: number }>(
    `event_items?select=id,owner_id,bgg_id&event_id=eq.${ev.id}&order=created_at,id`,
  );
  const ids = rows.map((r) => r.id);

  // Igual que advance-events: bloques de 200 juegos. Además se cuenta cuántas filas
  // trae cada bloque, para detectar si la función perdía deseos por el límite de 1000.
  const wants = new Map<string, string[]>();
  let totalWants = 0;
  let maxChunk = 0;
  let lostOld = 0;
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = await getAll<{ item_id: string; wanted_item_id: string }>(
      `item_wants?select=item_id,wanted_item_id&item_id=in.(${ids.slice(i, i + 200).join(',')})&order=item_id,wanted_item_id`,
    );
    maxChunk = Math.max(maxChunk, chunk.length);
    lostOld += Math.max(0, chunk.length - PAGE);
    totalWants += chunk.length;
    for (const w of chunk) {
      const list = wants.get(w.item_id) ?? [];
      list.push(w.wanted_item_id);
      wants.set(w.item_id, list);
    }
  }

  const items: MatchItem[] = rows.map((r) => ({
    id: r.id,
    owner: r.owner_id,
    wants: (wants.get(r.id) ?? []).map((id) => ({ id })),
    group: String(r.bgg_id),
  }));

  // Mismas iteraciones que advance-events.
  const n = items.length;
  const iterations = n <= 150 ? 30 : n <= 400 ? 5 : 1;
  const seed = 1;

  const ownerOf = new Map(rows.map((r) => [r.id, r.owner_id]));
  const bggOf = new Map(rows.map((r) => [r.id, r.bgg_id]));
  /** Casos (persona, título) que reciben dos o más copias. */
  function duplicates(r: MatchResult): { cases: number; extraCopies: number } {
    const count = new Map<string, number>();
    for (const [mine, got] of Object.entries(r.receives)) {
      const key = `${ownerOf.get(mine)}|${bggOf.get(got)}`;
      count.set(key, (count.get(key) ?? 0) + 1);
    }
    let cases = 0;
    let extraCopies = 0;
    for (const c of count.values()) {
      if (c > 1) {
        cases++;
        extraCopies += c - 1;
      }
    }
    return { cases, extraCopies };
  }

  function timed(list: MatchItem[]) {
    const t = performance.now();
    const r = findTrades(list, { seed, iterations });
    return { r, ms: Math.round(performance.now() - t) };
  }

  const sin = timed(items.map(({ group: _g, ...it }) => it));
  const con = timed(items);
  const dSin = duplicates(sin.r);
  const dCon = duplicates(con.r);

  const people = new Set(rows.map((r) => r.owner_id)).size;
  const titles = new Set(rows.map((r) => r.bgg_id)).size;
  const repeated =
    [...rows.reduce((m, r) => m.set(r.bgg_id, (m.get(r.bgg_id) ?? 0) + 1), new Map<number, number>()).values()].filter(
      (c) => c > 1,
    ).length;
  const withWants = [...wants.values()].filter((l) => l.length > 0).length;

  console.log(`Evento: "${ev.title}" (etapa: ${ev.status})`);
  console.log(`Datos: ${n} juegos de ${people} personas, ${titles} títulos distintos (${repeated} con más de una copia).`);
  console.log(`Deseos: ${totalWants} en total, ${withWants} juegos con al menos uno. Iteraciones: ${iterations}.`);
  console.log(
    maxChunk > PAGE
      ? `ATENCIÓN: un bloque de 200 juegos trae ${maxChunk} deseos. La versión actual de advance-events (sin paginar) perdería ${lostOld}.`
      : `Bloque más grande: ${maxChunk} deseos (límite 1000): la versión actual de advance-events no pierde deseos.`,
  );
  console.log('');
  console.log(`Sin protección: ${sin.r.stats.numTrades} intercambios, ${sin.r.stats.numGroups} ciclos, ${sin.ms} ms.`);
  console.log(
    `  Personas que recibirían copias repetidas de un título: ${dSin.cases} casos (${dSin.extraCopies} copias de más).`,
  );
  console.log(`Con protección: ${con.r.stats.numTrades} intercambios, ${con.r.stats.numGroups} ciclos, ${con.ms} ms.`);
  console.log(
    `  Copias repetidas: ${dCon.cases} casos. Nodos intermedios: ${con.r.copyGroups.length}. ` +
      `Opciones quitadas: ${con.r.removedWants.length} en ${con.r.stats.duplicateRounds} vueltas.`,
  );
  console.log('');
  console.log('Tiempo medido en esta máquina: en Supabase puede ser distinto. Nada se escribió en la base.');
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
