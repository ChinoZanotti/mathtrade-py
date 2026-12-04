import { useCallback, useEffect, useMemo, useState } from 'react';
import { supabase } from '../lib/supabase';
import type { EventItem, TradeEvent, Trade } from '../lib/types';
import ItemCard from '../components/ItemCard';
import SkeletonItems from '../components/Skeleton';
import { friendlyError } from '../lib/errors';
import { fetchAll } from '../lib/fetchAll';

interface Stats {
  numItems: number;
  numTrades: number;
  numGroups: number;
  groupSizes: number[];
}

export default function ResultsStage({ event, userId }: { event: TradeEvent; userId: string }) {
  const [items, setItems] = useState<EventItem[] | null>(null);
  const [trades, setTrades] = useState<Trade[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  // Por cada juego que recibo: cuántos juegos de su ciclo faltan en la mesa (solo la cantidad).
  const [missing, setMissing] = useState<Map<string, number>>(new Map());
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    const [it, tr, rs, mc] = await Promise.all([
      fetchAll<EventItem>((from, to) =>
        supabase
          .from('event_items')
          .select('*, profiles:profiles!owner_id(display_name)')
          .eq('event_id', event.id)
          .order('id')
          .range(from, to),
      ),
      supabase.from('trades').select('*').eq('event_id', event.id).order('cycle_no').order('cycle_position'),
      supabase.from('event_results').select('stats').eq('event_id', event.id).maybeSingle(),
      supabase.rpc('my_trade_cycles', { p_event: event.id }),
    ]);
    if (it.error || tr.error) return setError(friendlyError(it.error ?? tr.error, 'No pudimos cargar los resultados.'));
    setItems(it.data);
    setTrades(tr.data as Trade[]);
    setStats((rs.data?.stats as Stats | undefined) ?? null);
    // Si falla, simplemente no se muestra el estado de retención.
    setMissing(new Map(((mc.data ?? []) as { item_id: string; missing: number }[]).map((r) => [r.item_id, r.missing])));
  }, [event.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const byId = useMemo(() => new Map((items ?? []).map((i) => [i.id, i])), [items]);
  // Para cada juego: quién lo recibe (el dueño del juego cuya fila "recibe" este).
  const receiverOf = useMemo(() => {
    const m = new Map<string, string>();
    for (const t of trades) m.set(t.receives_item_id, t.item_id);
    return m;
  }, [trades]);
  const tradeByItem = useMemo(() => new Map(trades.map((t) => [t.item_id, t])), [trades]);
  // Los ciclos completos solo se muestran a los admins, en /admin/events/:id/intercambios.

  if (error)
    return (
      <div className="alert error" role="alert">
        <p className="alert-text">{error}</p>
        <button className="btn small" onClick={() => void load()}>
          Reintentar
        </button>
      </div>
    );
  if (!items) return <SkeletonItems count={3} label="Cargando resultados…" />;

  const myItems = items.filter((i) => i.owner_id === userId);
  const myTraded = myItems.filter((i) => tradeByItem.has(i.id));
  const myUntraded = myItems.filter((i) => !tradeByItem.has(i.id));

  return (
    <section>
      <h2>Resultados</h2>
      {stats && (
        <p className="muted">
          Se concretaron <strong>{stats.numTrades}</strong> intercambios de {stats.numItems} juegos, en {stats.numGroups}{' '}
          {stats.numGroups === 1 ? 'grupo' : 'grupos'}.
        </p>
      )}

      <h3>Tus intercambios</h3>
      {myTraded.length > 0 && (
        <p className="alert">
          El día del evento llevá tus juegos a la mesa de la organización. Cada juego se entrega recién cuando llegaron{' '}
          <strong>todos los juegos de su ciclo</strong>; si un ciclo no se completa, se cancela y cada uno recupera su juego.
        </p>
      )}
      {myItems.length === 0 && <p className="muted">No cargaste juegos en este evento.</p>}
      <div className="stack">
        {myTraded.map((mi) => {
          const t = tradeByItem.get(mi.id)!;
          const getting = byId.get(t.receives_item_id);
          const sendToItem = byId.get(receiverOf.get(mi.id) ?? '');
          // La fila de quien recibe mi juego: ahí está el estado de mi juego.
          const out = tradeByItem.get(receiverOf.get(mi.id) ?? '');
          const left = missing.get(mi.id);
          return (
            <div key={mi.id} className="card trade">
              <div className="trade-col">
                <p className="small muted">Entregás</p>
                <ItemCard item={mi} mine showOwner={false} />
                {sendToItem && (
                  <p className="small">
                    Se lo entregás a <strong>{sendToItem.profiles?.display_name}</strong>{' '}
                    {out?.returned_at ? (
                      <span className="pill">Te lo devolvimos</span>
                    ) : out?.cancelled_at ? (
                      <span className="pill">
                        {out.received_at ? 'Ciclo cancelado: retirá tu juego en la mesa' : 'Ciclo cancelado'}
                      </span>
                    ) : out?.delivered_at ? (
                      <span className="pill ok">Entregado ✓</span>
                    ) : out?.received_at ? (
                      <span className="pill ok">En la mesa ✓</span>
                    ) : (
                      <span className="pill warn">Llevalo a la mesa</span>
                    )}
                  </p>
                )}
              </div>
              <div className="arrow" aria-hidden>
                ⇄
              </div>
              <div className="trade-col">
                <p className="small muted">Recibís</p>
                {getting && <ItemCard item={getting} />}
                {getting && (
                  <p className="small">
                    Te lo entrega <strong>{getting.profiles?.display_name}</strong>{' '}
                    {t.delivered_at ? (
                      <span className="pill ok">Recibido ✓</span>
                    ) : t.cancelled_at ? (
                      <span className="pill">Ciclo cancelado</span>
                    ) : left === undefined ? null : left > 0 ? (
                      <span className="pill warn">
                        Retenido: {left === 1 ? 'falta' : 'faltan'} {left} {left === 1 ? 'juego' : 'juegos'} del ciclo
                        {!out?.received_at && ' (contando el tuyo)'}
                      </span>
                    ) : (
                      <span className="pill ok">Listo para retirar</span>
                    )}
                  </p>
                )}
              </div>
            </div>
          );
        })}
        {myUntraded.map((mi) => (
          <div key={mi.id} className="card muted-card">
            <ItemCard item={mi} mine showOwner={false} />
            <p className="small muted">No hubo intercambio para este juego. Te lo quedás.</p>
          </div>
        ))}
      </div>
    </section>
  );
}
