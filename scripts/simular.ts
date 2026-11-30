// Simulación de SOLO LECTURA del cierre de la etapa 2 con los datos reales de un evento.
// Corre el algoritmo localmente con y sin protección contra copias duplicadas y muestra
// solo totales: nunca imprime listas de deseos, nombres ni ids de juegos (son privados).
// No escribe nada en la base: solo hace GET.
//
//   node --env-file=scripts/.env.produccion scripts/simular.ts [evento] [--tm ruta/a/tm.jar]
//
// [evento] es el id; si se omite, se usa el último evento en etapa 2 (wanting).
// Con --tm también corre TradeMaximizer (requiere Java: lo busca en JAVA, JAVA_HOME, el PATH y Program Files)
// sobre la misma entrada y compara. Los archivos de entrada y salida de TradeMaximizer
// quedan en scripts/salida/ (ignorada por git: contienen las listas de deseos, con
// códigos en lugar de nombres).
// Con --reporte escribe scripts/salida/reporte.md CON NOMBRES REALES de juegos y personas
// (para que un admin revise el resultado antes del cierre) y por consola solo cuenta problemas.
//
// scripts/.env.produccion (no se sube a git) lleva SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY
// (la "Secret key" sb_secret_... de Project Settings → API Keys, o la service_role legacy).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findTrades, type MatchItem, type MatchResult } from '../supabase/functions/_shared/matcher.ts';
import { writeReport } from './reporte.ts';

const URL_BASE = process.env.SUPABASE_URL?.replace(/\/$/, '');
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

/** Supabase devuelve como máximo 1000 filas por consulta (Max rows). */
const PAGE = 1000;

/** Carpeta para los archivos de TradeMaximizer (ignorada por git). */
const OUT_DIR = join(dirname(fileURLToPath(import.meta.url)), 'salida');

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

/** Resumen comparable de una corrida (nuestra o de TradeMaximizer). */
interface Summary {
  trades: number;
  groups: number;
  biggest: number;
  sumSquares: number;
  dupCases: number;
  ms: number;
}

/**
 * Ejecutable de Java: la variable JAVA, JAVA_HOME, el PATH o las carpetas de instalación
 * habituales en Windows (la terminal de VS Code no ve el PATH nuevo hasta reiniciar VS Code).
 */
function findJava(): string {
  const exe = process.platform === 'win32' ? 'java.exe' : 'java';
  const candidates: string[] = [];
  if (process.env.JAVA) candidates.push(process.env.JAVA);
  if (process.env.JAVA_HOME) candidates.push(join(process.env.JAVA_HOME, 'bin', exe));
  candidates.push('java');
  if (process.platform === 'win32') {
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
      if (!base) continue;
      for (const vendor of ['Eclipse Adoptium', 'Java', 'Microsoft', 'Zulu', 'Amazon Corretto']) {
        const dir = join(base, vendor);
        if (!existsSync(dir)) continue;
        for (const v of readdirSync(dir).sort().reverse()) candidates.push(join(dir, v, 'bin', exe));
      }
    }
  }
  for (const c of candidates) {
    if (c !== 'java' && !existsSync(c)) continue;
    try {
      execFileSync(c, ['-version'], { stdio: 'ignore' });
      return c;
    } catch {
      // probar el siguiente
    }
  }
  throw new Error('No encuentro Java. Instalalo (winget install EclipseAdoptium.Temurin.21.JRE) o definí JAVA=ruta\\java.exe.');
}

function parseArgs(argv: string[]) {
  let eventId: string | undefined;
  let tm: string | undefined;
  let report = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--tm') tm = argv[++i];
    else if (argv[i] === '--reporte') report = true;
    else if (!argv[i].startsWith('--')) eventId = argv[i];
    else throw new Error(`Opción desconocida: ${argv[i]}`);
  }
  if (argv.includes('--tm') && !tm) throw new Error('Falta la ruta después de --tm.');
  return { eventId, tm, report };
}

async function main() {
  if (!URL_BASE || !KEY) throw new Error('Faltan SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY (ver el encabezado del script).');
  const { eventId, tm, report } = parseArgs(process.argv.slice(2));
  if (tm && !existsSync(tm)) throw new Error(`No existe ${tm}.`);
  // Se busca antes de leer nada, para no fallar a mitad de camino.
  const java = tm ? findJava() : null;

  const q = eventId ? `id=eq.${encodeURIComponent(eventId)}` : 'status=eq.wanting&order=created_at.desc&limit=1';
  const [ev] = await get<EventRow[]>(`events?select=id,title,status&${q}`);
  if (!ev) throw new Error(eventId ? `No existe el evento ${eventId}.` : 'No hay ningún evento en etapa 2.');

  // Nombres solo con --reporte: sin esa opción el script no los lee.
  const extra = report ? ',title,condition,language,profiles(display_name)' : '';
  const rows = await getAll<{
    id: string;
    owner_id: string;
    bgg_id: number;
    title?: string;
    condition?: string;
    language?: string;
    profiles?: { display_name: string } | null;
  }>(`event_items?select=id,owner_id,bgg_id${extra}&event_id=eq.${ev.id}&order=created_at,id`);
  const ids = rows.map((r) => r.id);

  // Igual que advance-events: bloques de 200 juegos. Además se cuenta cuántas filas
  // trae cada bloque, para mostrar cuántos deseos perdía la versión sin paginar.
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
  /** Casos (persona, título) que reciben dos o más copias. `receives`: juego propio -> juego recibido. */
  function dupCases(receives: Iterable<[string, string]>): number {
    const count = new Map<string, number>();
    for (const [mine, got] of receives) {
      const key = `${ownerOf.get(mine)}|${bggOf.get(got)}`;
      count.set(key, (count.get(key) ?? 0) + 1);
    }
    return [...count.values()].filter((c) => c > 1).length;
  }

  function ours(list: MatchItem[]): { r: MatchResult; s: Summary } {
    const t = performance.now();
    const r = findTrades(list, { seed, iterations });
    const ms = Math.round(performance.now() - t);
    const st = r.stats;
    return {
      r,
      s: {
        trades: st.numTrades,
        groups: st.numGroups,
        biggest: Math.max(0, ...st.groupSizes),
        sumSquares: st.sumSquares,
        dupCases: dupCases(Object.entries(r.receives)),
        ms,
      },
    };
  }

  const sin = ours(items.map(({ group: _g, ...it }) => it));
  const con = ours(items);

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
      ? `Un bloque de 200 juegos trae ${maxChunk} deseos: la versión anterior de advance-events (sin paginar) habría perdido ${lostOld}.`
      : `Bloque más grande: ${maxChunk} deseos (límite 1000): ni la versión anterior perdía deseos.`,
  );
  console.log(
    `Protección: ${con.r.copyGroups.length} nodos intermedios, ${con.r.removedWants.length} opciones quitadas en ` +
      `${con.r.stats.duplicateRounds} vueltas.`,
  );

  const table: [string, Summary][] = [
    ['Nuestro, sin protección', sin.s],
    ['Nuestro, con protección', con.s],
  ];

  if (tm) {
    // Códigos sin datos personales: G0001... por juego, P01... por persona.
    const code = new Map(rows.map((r, i) => [r.id, `G${String(i + 1).padStart(4, '0')}`]));
    const byCode = new Map([...code].map(([id, c]) => [c, id]));
    const owners = [...new Set(rows.map((r) => r.owner_id))];
    const user = new Map(owners.map((o, i) => [o, `P${String(i + 1).padStart(2, '0')}`]));

    // 1. Como lo corrían antes: mismas opciones y los deseos tal cual.
    const raw = ['#! ALLOW-DUMMIES REQUIRE-USERNAMES', ''];
    for (const r of rows) {
      raw.push(`(${user.get(r.owner_id)}) ${code.get(r.id)} : ${(wants.get(r.id) ?? []).map((id) => code.get(id)).join(' ')}`);
    }

    // 2. Con la protección: como el archivo que guarda advance-events (dummies + opciones quitadas).
    const removed = new Set(con.r.removedWants.map((x) => `${x.item}|${x.wanted}`));
    const dummyFor = new Map<string, Map<string, string>>();
    const prot = ['#! ALLOW-DUMMIES REQUIRE-USERNAMES', ''];
    con.r.copyGroups.forEach((cg, k) => {
      const name = `%D${k + 1}`;
      for (const item of cg.items) {
        let m = dummyFor.get(item);
        if (!m) dummyFor.set(item, (m = new Map()));
        for (const c of cg.copies) m.set(c, name);
      }
      prot.push(`(${user.get(cg.owner)}) ${name} : ${cg.copies.map((id) => code.get(id)).join(' ')}`);
    });
    for (const r of rows) {
      const w = new Set<string>();
      for (const id of wants.get(r.id) ?? []) {
        if (!removed.has(`${r.id}|${id}`)) w.add(dummyFor.get(r.id)?.get(id) ?? code.get(id)!);
      }
      prot.push(`(${user.get(r.owner_id)}) ${code.get(r.id)} : ${[...w].join(' ')}`);
    }

    const dir = OUT_DIR;
    mkdirSync(dir, { recursive: true });
    function runTm(name: string, lines: string[]): Summary {
      const input = lines.join('\n') + '\n';
      writeFileSync(join(dir, `${name}-entrada.txt`), input);
      const t = performance.now();
      const out = execFileSync(java!, ['-jar', tm!], { input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      const ms = Math.round(performance.now() - t);
      writeFileSync(join(dir, `${name}-resultado.txt`), out);
      // Solo la sección TRADE LOOPS: "(P01) G0001  receives (P02) G0002", ciclos separados por línea vacía.
      const loops = out.split('TRADE LOOPS')[1]?.split('ITEM SUMMARY')[0] ?? '';
      const receives: [string, string][] = [];
      const sizes: number[] = [];
      let size = 0;
      for (const line of loops.split(/\r?\n/).slice(1)) {
        const m = /^\(\S+\)\s+(G\d+)\s+receives\s+\(\S+\)\s+(G\d+)/.exec(line.trim());
        if (m) {
          receives.push([byCode.get(m[1])!, byCode.get(m[2])!]);
          size++;
        } else if (size > 0) {
          sizes.push(size);
          size = 0;
        }
      }
      if (size > 0) sizes.push(size);
      const num = (re: RegExp) => Number(re.exec(out)?.[1] ?? NaN);
      const trades = num(/Num trades\s*=\s*(\d+)/);
      if (trades !== receives.length) throw new Error(`No pude leer la salida de TradeMaximizer (${name}): ver ${dir}.`);
      return {
        trades,
        groups: sizes.length,
        biggest: Math.max(0, ...sizes),
        sumSquares: sizes.reduce((a, x) => a + x * x, 0),
        dupCases: dupCases(receives),
        ms,
      };
    }

    table.push(['TradeMaximizer, como antes', runTm('tm-como-antes', raw)]);
    table.push(['TradeMaximizer, archivo de verificación', runTm('tm-verificacion', prot)]);
  }

  console.log('');
  const head = ['', 'Intercambios', 'Ciclos', 'Ciclo más grande', 'Suma cuadrados', 'Copias repetidas', 'ms'];
  const body = table.map(([name, s]) => [name, s.trades, s.groups, s.biggest, s.sumSquares, s.dupCases, s.ms].map(String));
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((r) => r[i].length)));
  const fmt = (r: string[]) => r.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join('  ');
  console.log(fmt(head));
  for (const r of body) console.log(fmt(r));
  console.log('');
  console.log('"Copias repetidas" = personas que recibirían 2 o más copias del mismo título.');
  console.log('"Suma cuadrados" = suma de los tamaños de ciclo al cuadrado: menor = ciclos más cortos.');
  if (tm) {
    console.log(
      '"Archivo de verificación" = la entrada que guarda advance-events (dummies + opciones quitadas). Sirve para ' +
        'comprobar la cantidad de intercambios; TradeMaximizer puede elegir otra solución con copias repetidas, ' +
        'porque la verificación final contra duplicados es nuestra.',
    );
  }
  if (tm) console.log(`Archivos de TradeMaximizer (con códigos, sin nombres) en ${OUT_DIR}.`);
  console.log('Tiempos medidos en esta máquina. Nada se escribió en la base.');

  if (report) {
    const path = join(OUT_DIR, 'reporte.md');
    mkdirSync(OUT_DIR, { recursive: true });
    const counts = writeReport(path, {
      eventTitle: ev.title,
      items: rows.map((r) => ({
        id: r.id,
        owner: r.owner_id,
        ownerName: r.profiles?.display_name ?? '(sin nombre)',
        bggId: r.bgg_id,
        title: r.title ?? '',
        condition: r.condition ?? '',
        language: r.language ?? '',
        wants: wants.get(r.id) ?? [],
      })),
      result: con.r,
    });
    console.log('');
    console.log(`Reporte CON NOMBRES REALES en ${path} (ignorado por git; no compartirlo: revela deseos).`);
    for (const [label, n] of counts) console.log(`  ${n === 0 ? 'OK ' : '>> '} ${label}: ${n}`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
