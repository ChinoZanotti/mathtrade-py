import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import { supabase } from '../lib/supabase';
import { fetchAll } from '../lib/fetchAll';
import { friendlyError } from '../lib/errors';
import type { EventItem, TradeEvent, Trade } from '../lib/types';

// Retención por ciclo: un juego se entrega recién cuando todos los juegos de su ciclo están
// en la mesa. Así, si alguien no aparece, nadie de su ciclo da un juego sin recibir otro.
// La regla también la hace cumplir la base de datos (trigger trades_guard, 0007).

type View = 'reception' | 'delivery' | 'cycles' | 'returns';
type ReceptionFilter = 'missing' | 'table' | 'all';
type DeliveryFilter = 'pending' | 'delivered' | 'all';
type CycleFilter = 'incomplete' | 'complete' | 'cancelled' | 'all';

const RECEPTION_FILTERS: { value: ReceptionFilter; label: string }[] = [
  { value: 'missing', label: 'Faltan llegar' },
  { value: 'table', label: 'En mesa' },
  { value: 'all', label: 'Todos' },
];
const DELIVERY_FILTERS: { value: DeliveryFilter; label: string }[] = [
  { value: 'pending', label: 'Pendientes' },
  { value: 'delivered', label: 'Entregados' },
  { value: 'all', label: 'Todos' },
];
const CYCLE_FILTERS: { value: CycleFilter; label: string }[] = [
  { value: 'incomplete', label: 'Incompletos' },
  { value: 'complete', label: 'Completos' },
  { value: 'cancelled', label: 'Cancelados' },
  { value: 'all', label: 'Todos' },
];

/** Cada cuánto se recarga sola la pantalla, para ver lo que marcan los otros admins. */
const REFRESH_MS = 15_000;

// Un juego intercambiado: `item` lo trae `giver` y se lo lleva `receiver` (dueño de trade.item_id).
interface Game {
  trade: Trade;
  item: EventItem;
  giver: string;
  receiver: string;
  cycle: Cycle;
}

interface Cycle {
  no: number;
  /** Número para mostrar (1, 2, 3…), estable aunque se filtre. */
  n: number;
  games: Game[];
  /** Juegos que todavía no llegaron a la mesa. */
  missing: Game[];
  cancelled: boolean;
  /** No cancelado y con todos los juegos en la mesa: se puede entregar. */
  complete: boolean;
  delivered: number;
  returned: number;
}

const norm = (s: string) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
const byText = (a: string, b: string) => a.localeCompare(b, 'es');
const matches = (g: Game, q: string) => !q || norm(`${g.giver} ${g.receiver} ${g.item.title}`).includes(q);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function groupBy(games: Game[], key: (g: Game) => string) {
  const m = new Map<string, Game[]>();
  for (const g of games) m.set(key(g), [...(m.get(key(g)) ?? []), g]);
  return [...m.entries()].sort(([a], [b]) => byText(a, b));
}

function saveError(error: { message: string; code?: string }) {
  // Los avisos del trigger (P0001) ya vienen en español y explican la regla.
  if (error.code === 'P0001') return error.message;
  return friendlyError(error, 'No se pudo guardar. Probá de nuevo.');
}

export default function AdminTrades() {
  const { id } = useParams();
  const [event, setEvent] = useState<TradeEvent | null>(null);
  const [items, setItems] = useState<EventItem[] | null>(null);
  const [trades, setTrades] = useState<Trade[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [view, setView] = useState<View>('reception');
  const [recFilter, setRecFilter] = useState<ReceptionFilter>('missing');
  const [delFilter, setDelFilter] = useState<DeliveryFilter>('pending');
  const [cycFilter, setCycFilter] = useState<CycleFilter>('incomplete');
  const [loading, setLoading] = useState(false);
  // Juegos tocados desde el último cambio de filtro: siguen a la vista aunque ya no coincidan,
  // para que la fila no desaparezca de golpe y el admin no pierda el lugar.
  const [keep, setKeep] = useState<Set<string>>(new Set());
  const saving = useRef(0);

  const load = useCallback(async () => {
    setLoading(true);
    const [ev, it, tr] = await Promise.all([
      supabase.from('events').select('*').eq('id', id!).maybeSingle(),
      fetchAll<EventItem>((from, to) =>
        supabase
          .from('event_items')
          .select('*, profiles:profiles!owner_id(display_name)')
          .eq('event_id', id!)
          .order('id')
          .range(from, to),
      ),
      fetchAll<Trade>((from, to) =>
        supabase.from('trades').select('*').eq('event_id', id!).order('item_id').range(from, to),
      ),
    ]);
    setLoading(false);
    if (ev.error || !ev.data) return setError('No encontramos el evento.');
    if (it.error || tr.error) return setError(friendlyError(it.error ?? tr.error, 'No pudimos cargar los intercambios.'));
    // Si mientras tanto alguien guardó algo, esta lectura puede ser vieja: la próxima la corrige.
    if (saving.current > 0) return;
    setEvent(ev.data as TradeEvent);
    setItems(it.data);
    setTrades(tr.data);
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, REFRESH_MS);
    return () => clearInterval(t);
  }, [load]);

  useEffect(() => setKeep(new Set()), [view, query, recFilter, delFilter, cycFilter]);

  const { games, cycles } = useMemo(() => {
    const byId = new Map((items ?? []).map((i) => [i.id, i]));
    const byCycle = new Map<number, Trade[]>();
    for (const t of trades) byCycle.set(t.cycle_no, [...(byCycle.get(t.cycle_no) ?? []), t]);
    const games: Game[] = [];
    const cycles: Cycle[] = [];
    [...byCycle.entries()]
      .sort(([a], [b]) => a - b)
      .forEach(([no, list], idx) => {
        const cycle: Cycle = { no, n: idx + 1, games: [], missing: [], cancelled: false, complete: false, delivered: 0, returned: 0 };
        for (const t of list.sort((a, b) => a.cycle_position - b.cycle_position)) {
          const item = byId.get(t.receives_item_id);
          const receiverItem = byId.get(t.item_id);
          if (!item || !receiverItem) continue;
          const g: Game = {
            trade: t,
            item,
            giver: item.profiles?.display_name ?? '—',
            receiver: receiverItem.profiles?.display_name ?? '—',
            cycle,
          };
          cycle.games.push(g);
          if (!t.received_at) cycle.missing.push(g);
          if (t.cancelled_at) cycle.cancelled = true;
          if (t.delivered_at) cycle.delivered++;
          if (t.returned_at) cycle.returned++;
        }
        cycle.complete = !cycle.cancelled && cycle.missing.length === 0;
        cycles.push(cycle);
        games.push(...cycle.games);
      });
    return { games, cycles };
  }, [items, trades]);

  /** Guarda `values` en las filas indicadas, con actualización optimista. Ante un error recarga. */
  async function save(values: Partial<Trade>, col: 'item_id' | 'cycle_no', vals: (string | number)[]) {
    if (!vals.length) return;
    const match = (t: Trade) => vals.includes(t[col]);
    if (col === 'item_id') setKeep((prev) => new Set([...prev, ...(vals as string[])]));
    setTrades((prev) => prev.map((t) => (match(t) ? { ...t, ...values } : t)));
    saving.current++;
    const { data, error } = await supabase.from('trades').update(values).eq('event_id', id!).in(col, vals).select('item_id');
    saving.current--;
    if (error || !data?.length) {
      setError(error ? saveError(error) : 'No se pudo guardar (¿tenés permisos de administrador?).');
      await load();
    } else {
      setError(null);
    }
  }

  const now = () => new Date().toISOString();
  const ids = (list: Game[]) => list.map((g) => g.trade.item_id);
  const receive = (list: Game[]) => save({ received_at: now() }, 'item_id', ids(list));
  const unreceive = (g: Game) => save({ received_at: null }, 'item_id', [g.trade.item_id]);
  const deliver = (list: Game[]) => save({ delivered_at: now() }, 'item_id', ids(list));
  const undeliver = (g: Game) => save({ delivered_at: null }, 'item_id', [g.trade.item_id]);
  const giveBack = (g: Game) => save({ returned_at: now() }, 'item_id', [g.trade.item_id]);
  const ungiveBack = (g: Game) => save({ returned_at: null }, 'item_id', [g.trade.item_id]);

  function cancelCycles(list: Cycle[]) {
    const inTable = list.reduce((s, c) => s + c.games.length - c.missing.length, 0);
    const what = list.length === 1 ? `el ciclo ${list[0].n}` : `${list.length} ciclos incompletos`;
    if (!confirm(`¿Cancelar ${what}?\n\nSus juegos no se intercambian: hay ${plural(inTable, 'juego', 'juegos')} en la mesa para devolver a sus dueños (lo ves en Devoluciones). Se puede reabrir mientras no se haya devuelto nada.`))
      return;
    void save({ cancelled_at: now() }, 'cycle_no', list.map((c) => c.no));
  }
  function reopenCycle(c: Cycle) {
    if (!confirm(`¿Reabrir el ciclo ${c.n}? Vuelve a esperar los juegos que faltan.`)) return;
    void save({ cancelled_at: null }, 'cycle_no', [c.no]);
  }

  if (error && !event) return <p className="alert error">{error}</p>;
  if (!event || !items) return <p className="muted">Cargando…</p>;

  const q = norm(query.trim());
  const kept = (g: Game) => keep.has(g.trade.item_id);
  const total = games.length;
  const inTable = games.filter((g) => g.trade.received_at).length;
  const delivered = games.filter((g) => g.trade.delivered_at).length;
  const active = cycles.filter((c) => !c.cancelled);
  const incomplete = active.filter((c) => !c.complete);
  const cancelled = cycles.filter((c) => c.cancelled);
  const missingGames = incomplete.reduce((s, c) => s + c.missing.length, 0);
  const showReturns = cancelled.length > 0;
  const currentView = view === 'returns' && !showReturns ? 'reception' : view;

  // A quién falta buscar: dueños de juegos que no llegaron, en ciclos no cancelados.
  const missingPeople = groupBy(
    incomplete.flatMap((c) => c.missing),
    (g) => g.giver,
  ).sort(([, a], [, b]) => b.length - a.length);

  return (
    <div className="trades-admin">
      <p className="small">
        <Link to="/admin">← Administrar</Link>
      </p>
      <h1>Intercambios y entregas</h1>
      <p className="muted">
        <Link to={`/events/${event.id}`}>{event.title}</Link>
      </p>

      {event.status !== 'finished' ? (
        <p className="alert">Este evento todavía no tiene resultados.</p>
      ) : (
        <>
          <div className="card callout">
            <div className="row between">
              <p className="delivery-progress">
                <strong>{inTable}</strong> de {total} juegos en mesa · <strong>{delivered}</strong> {delivered === 1 ? 'entregado' : 'entregados'}
              </p>
              <button className="btn ghost small" disabled={loading} onClick={() => void load()}>
                Actualizar
              </button>
            </div>
            <div className="progress" aria-hidden>
              <span style={{ width: total ? `${(inTable / total) * 100}%` : 0 }} />
            </div>
            <p className="small muted cycle-summary">
              {plural(active.length - incomplete.length, 'ciclo completo', 'ciclos completos')} ·{' '}
              {plural(incomplete.length, 'incompleto', 'incompletos')}
              {missingGames > 0 && <> ({missingGames === 1 ? 'falta' : 'faltan'} {plural(missingGames, 'juego', 'juegos')})</>}
              {cancelled.length > 0 && <> · {plural(cancelled.length, 'cancelado', 'cancelados')}</>}
            </p>
            <p className="small">
              Un juego se entrega recién cuando <strong>todos los juegos de su ciclo</strong> están en la mesa.
            </p>
          </div>

          <div className="toolbar trades-toolbar">
            <input
              className="search"
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Buscar por persona o juego…"
              aria-label="Buscar por persona o juego"
            />
            <div className="segmented" role="group" aria-label="Ver">
              {(
                [
                  ['reception', 'Recepción'],
                  ['delivery', 'Entrega'],
                  ['cycles', 'Ciclos'],
                  ...(showReturns ? [['returns', 'Devoluciones']] : []),
                ] as [View, string][]
              ).map(([v, label]) => (
                <button key={v} aria-pressed={currentView === v} className={currentView === v ? 'on' : ''} onClick={() => setView(v)}>
                  {label}
                </button>
              ))}
            </div>
          </div>

          {error && (
            <p className="alert error" role="alert">
              {error}
            </p>
          )}
          {total === 0 && <p className="muted">No hubo intercambios en este evento.</p>}

          {total > 0 && currentView === 'reception' && (
            <Reception
              games={games.filter(
                (g) =>
                  matches(g, q) &&
                  (kept(g) ||
                    recFilter === 'all' ||
                    (recFilter === 'missing' ? !g.trade.received_at : Boolean(g.trade.received_at))),
              )}
              allGames={games}
              filter={recFilter}
              setFilter={setRecFilter}
              onReceive={receive}
              onUndo={unreceive}
            />
          )}

          {total > 0 && currentView === 'delivery' && (
            <Delivery
              games={games.filter(
                (g) =>
                  matches(g, q) &&
                  (kept(g) ||
                    delFilter === 'all' ||
                    (delFilter === 'delivered'
                      ? Boolean(g.trade.delivered_at)
                      : !g.trade.delivered_at && !g.cycle.cancelled)),
              )}
              filter={delFilter}
              setFilter={setDelFilter}
              onDeliver={deliver}
              onUndo={undeliver}
            />
          )}

          {total > 0 && currentView === 'cycles' && (
            <>
              {missingPeople.length > 0 && (
                <div className="card">
                  <p className="small">
                    <strong>Faltan llegar juegos de:</strong>{' '}
                    {missingPeople.map(([name, list], i) => (
                      <span key={name}>
                        {i > 0 && ', '}
                        {name} ({list.length})
                      </span>
                    ))}
                  </p>
                  <p className="small muted">
                    Los emails están en <Link to={`/admin/events/${event.id}/participantes`}>Participantes</Link>.
                  </p>
                </div>
              )}
              <div className="row between">
                <div className="chips-row">
                  {CYCLE_FILTERS.map((f) => (
                    <button key={f.value} className={`chip ${cycFilter === f.value ? 'on' : ''}`} onClick={() => setCycFilter(f.value)}>
                      {f.label}
                    </button>
                  ))}
                </div>
                {incomplete.length > 0 && (
                  <button className="btn danger small" onClick={() => cancelCycles(incomplete)}>
                    Cancelar incompletos ({incomplete.length})
                  </button>
                )}
              </div>
              <Cycles
                cycles={cycles
                  .filter((c) => !q || c.games.some((g) => matches(g, q)))
                  .filter(
                    (c) =>
                      cycFilter === 'all' ||
                      (cycFilter === 'cancelled' ? c.cancelled : cycFilter === 'complete' ? c.complete : !c.cancelled && !c.complete),
                  )}
                onCancel={(c) => cancelCycles([c])}
                onReopen={reopenCycle}
              />
            </>
          )}

          {total > 0 && currentView === 'returns' && (
            <Returns
              games={games.filter((g) => g.cycle.cancelled && g.trade.received_at && matches(g, q))}
              onReturn={giveBack}
              onUndo={ungiveBack}
            />
          )}
        </>
      )}
    </div>
  );
}

function Thumb({ item }: { item: EventItem }) {
  return item.thumbnail_url ? (
    <img src={item.thumbnail_url} alt="" loading="lazy" className="thumb small" />
  ) : (
    <span className="thumb small placeholder" aria-hidden>
      🎲
    </span>
  );
}

function Chips<T extends string>({ options, value, onChange }: { options: { value: T; label: string }[]; value: T; onChange: (v: T) => void }) {
  return (
    <div className="chips-row">
      {options.map((f) => (
        <button key={f.value} className={`chip ${value === f.value ? 'on' : ''}`} onClick={() => onChange(f.value)}>
          {f.label}
        </button>
      ))}
    </div>
  );
}

function GameRow({ g, detail, done, children }: { g: Game; detail: ReactNode; done?: boolean; children: ReactNode }) {
  return (
    <li className={`game-row ${done ? 'done' : ''}`}>
      <Thumb item={g.item} />
      <span className="delivery-body">
        <span className="delivery-title">{g.item.title}</span>
        <span className="small muted">{detail}</span>
      </span>
      <span className="game-actions">{children}</span>
    </li>
  );
}

/** Recepción: los juegos que trae cada persona a la mesa (check-in). */
function Reception({
  games,
  allGames,
  filter,
  setFilter,
  onReceive,
  onUndo,
}: {
  games: Game[];
  allGames: Game[];
  filter: ReceptionFilter;
  setFilter: (f: ReceptionFilter) => void;
  onReceive: (list: Game[]) => void;
  onUndo: (g: Game) => void;
}) {
  const groups = groupBy(games, (g) => g.giver);
  return (
    <>
      <Chips options={RECEPTION_FILTERS} value={filter} onChange={setFilter} />
      {groups.length === 0 && <p className="muted">No hay juegos que coincidan.</p>}
      <div className="stack">
        {groups.map(([giver, list]) => {
          const pending = allGames.filter((g) => g.giver === giver && !g.trade.received_at);
          return (
            <div key={giver} className="card">
              <div className="row between">
                <h3 className="delivery-giver">{giver}</h3>
                {pending.length === 0 ? (
                  <span className="pill ok">Todo en mesa ✓</span>
                ) : pending.length > 1 ? (
                  <button
                    className="btn small"
                    onClick={() => {
                      if (confirm(`¿Llegaron los ${pending.length} juegos de ${giver}?`)) onReceive(pending);
                    }}
                  >
                    Llegaron los {pending.length}
                  </button>
                ) : (
                  <span className="pill warn">1 por traer</span>
                )}
              </div>
              <ul className="game-list">
                {list
                  .sort((a, b) => byText(a.item.title, b.item.title))
                  .map((g) => (
                    <GameRow
                      key={g.trade.item_id}
                      g={g}
                      done={Boolean(g.trade.received_at)}
                      detail={
                        <>
                          → a <strong>{g.receiver}</strong> · ciclo {g.cycle.n}
                          {g.cycle.cancelled && <> · ciclo cancelado</>}
                        </>
                      }
                    >
                      {g.trade.received_at ? (
                        <>
                          <span className="pill ok">En mesa ✓</span>
                          {!g.trade.delivered_at && g.cycle.delivered === 0 && (
                            <button className="btn ghost small" onClick={() => onUndo(g)}>
                              Deshacer
                            </button>
                          )}
                        </>
                      ) : (
                        <button className="btn primary small" onClick={() => onReceive([g])}>
                          Llegó
                        </button>
                      )}
                    </GameRow>
                  ))}
              </ul>
            </div>
          );
        })}
      </div>
    </>
  );
}

/** Entrega: lo que se lleva cada persona; solo se entrega lo de ciclos completos. */
function Delivery({
  games,
  filter,
  setFilter,
  onDeliver,
  onUndo,
}: {
  games: Game[];
  filter: DeliveryFilter;
  setFilter: (f: DeliveryFilter) => void;
  onDeliver: (list: Game[]) => void;
  onUndo: (g: Game) => void;
}) {
  const order = (g: Game) => (g.trade.delivered_at ? 3 : g.cycle.cancelled ? 2 : g.cycle.complete ? 0 : 1);
  const groups = groupBy(games, (g) => g.receiver);
  return (
    <>
      <Chips options={DELIVERY_FILTERS} value={filter} onChange={setFilter} />
      {groups.length === 0 && <p className="muted">No hay entregas que coincidan.</p>}
      <div className="stack">
        {groups.map(([receiver, list]) => {
          const ready = list.filter((g) => order(g) === 0);
          return (
            <div key={receiver} className="card">
              <div className="row between">
                <h3 className="delivery-giver">{receiver} se lleva</h3>
                {ready.length > 1 && (
                  <button className="btn primary small" onClick={() => onDeliver(ready)}>
                    Entregar los {ready.length} disponibles
                  </button>
                )}
              </div>
              <ul className="game-list">
                {list
                  .sort((a, b) => order(a) - order(b) || byText(a.item.title, b.item.title))
                  .map((g) => (
                    <GameRow
                      key={g.trade.item_id}
                      g={g}
                      done={Boolean(g.trade.delivered_at)}
                      detail={
                        <>
                          de <strong>{g.giver}</strong> · ciclo {g.cycle.n}
                        </>
                      }
                    >
                      {g.trade.delivered_at ? (
                        <>
                          <span className="pill ok">Entregado ✓</span>
                          <button className="btn ghost small" onClick={() => onUndo(g)}>
                            Deshacer
                          </button>
                        </>
                      ) : g.cycle.cancelled ? (
                        <span className="pill">Ciclo cancelado</span>
                      ) : g.cycle.complete ? (
                        <button className="btn primary small" onClick={() => onDeliver([g])}>
                          Entregar
                        </button>
                      ) : (
                        <span className="pill warn">Retenido: {g.cycle.missing.length === 1 ? 'falta' : 'faltan'} {plural(g.cycle.missing.length, 'juego', 'juegos')} del ciclo</span>
                      )}
                    </GameRow>
                  ))}
              </ul>
            </div>
          );
        })}
      </div>
    </>
  );
}

function Cycles({ cycles, onCancel, onReopen }: { cycles: Cycle[]; onCancel: (c: Cycle) => void; onReopen: (c: Cycle) => void }) {
  // Incompletos primero, y entre ellos los que menos juegos esperan (se resuelven con una llamada).
  const rank = (c: Cycle) => (c.cancelled ? 2 : c.complete ? 1 : 0);
  const sorted = [...cycles].sort((a, b) => rank(a) - rank(b) || a.missing.length - b.missing.length || a.n - b.n);
  if (sorted.length === 0) return <p className="muted">Ningún ciclo coincide.</p>;
  return (
    <>
      <p className="small muted">En cada ciclo, cada persona entrega su juego a la siguiente y recibe el de la anterior.</p>
      <div className="stack">
        {sorted.map((c) => {
          const total = c.games.length;
          return (
            <div key={c.no} className="card">
              <div className="row between">
                <p className="small muted cycle-head">
                  Ciclo {c.n} · {total - c.missing.length}/{total} en mesa
                  {c.delivered > 0 && <> · {plural(c.delivered, 'entregado', 'entregados')}</>}
                </p>
                {c.cancelled ? (
                  <span className="pill">Cancelado</span>
                ) : c.complete ? (
                  <span className="pill ok">Completo, listo para entregar</span>
                ) : (
                  <span className="pill warn">{c.missing.length === 1 ? 'Falta' : 'Faltan'} {c.missing.length} de {total}</span>
                )}
              </div>
              <div className="progress thin" aria-hidden>
                <span style={{ width: `${((total - c.missing.length) / total) * 100}%` }} />
              </div>
              <ul className="cycle">
                {c.games.map((g) => (
                  <li key={g.trade.item_id}>
                    <strong>{g.receiver}</strong> recibe <em>{g.item.title}</em> de {g.giver}
                    {g.trade.returned_at ? (
                      <span className="pill">Devuelto</span>
                    ) : g.trade.delivered_at ? (
                      <span className="pill ok">Entregado ✓</span>
                    ) : g.trade.received_at ? (
                      <span className="pill ok">En mesa</span>
                    ) : (
                      <span className="pill warn">Esperando</span>
                    )}
                  </li>
                ))}
              </ul>
              {!c.cancelled && !c.complete && c.delivered === 0 && (
                <p className="cycle-actions">
                  <button className="btn ghost small" onClick={() => onCancel(c)}>
                    Cancelar ciclo
                  </button>
                </p>
              )}
              {c.cancelled && c.returned === 0 && (
                <p className="cycle-actions">
                  <button className="btn ghost small" onClick={() => onReopen(c)}>
                    Reabrir ciclo
                  </button>
                </p>
              )}
            </div>
          );
        })}
      </div>
    </>
  );
}

/** Devoluciones: juegos en mesa de ciclos cancelados, agrupados por dueño. */
function Returns({ games, onReturn, onUndo }: { games: Game[]; onReturn: (g: Game) => void; onUndo: (g: Game) => void }) {
  const groups = groupBy(games, (g) => g.giver);
  return (
    <>
      <p className="small muted">
        Juegos de ciclos cancelados que están en la mesa: vuelven a su dueño. No se devuelve lo que no llegó.
      </p>
      {groups.length === 0 && <p className="muted">No hay juegos para devolver.</p>}
      <div className="stack">
        {groups.map(([owner, list]) => (
          <div key={owner} className="card">
            <h3 className="delivery-giver">Devolver a {owner}</h3>
            <ul className="game-list">
              {list
                .sort((a, b) => byText(a.item.title, b.item.title))
                .map((g) => (
                  <GameRow key={g.trade.item_id} g={g} done={Boolean(g.trade.returned_at)} detail={<>ciclo {g.cycle.n}</>}>
                    {g.trade.returned_at ? (
                      <>
                        <span className="pill ok">Devuelto ✓</span>
                        <button className="btn ghost small" onClick={() => onUndo(g)}>
                          Deshacer
                        </button>
                      </>
                    ) : (
                      <button className="btn primary small" onClick={() => onReturn(g)}>
                        Devolver
                      </button>
                    )}
                  </GameRow>
                ))}
            </ul>
          </div>
        ))}
      </div>
    </>
  );
}
