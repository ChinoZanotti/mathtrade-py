# Math Trade (mathtrade-py)

Web app para organizar Math Trades de juegos de mesa (comunidad de Paraguay). Dueño del proyecto: Chino. Responder y comentar el código en **español**; la interfaz de usuario también está en español.

## Cómo funciona un evento
Etapas (`events.status`): `upcoming` → `listing` → `wanting` → `processing` → `finished`.
1. Los usuarios crean cuenta y se inscriben (`event_participants`).
2. `listing` (~1 mes): cada uno carga sus juegos (`event_items`), buscándolos en BGG. Estado e idioma obligatorios.
3. `wanting` (~1 mes): cada uno ve el catálogo y, por cada juego propio, marca los juegos por los que lo cambiaría (`item_wants`).
4. Al cerrar, `advance-events` corre el algoritmo y guarda `trades`, `event_results` y `event_inputs`.
5. En el evento presencial se **retiene por ciclo**: en `/admin/events/:id/intercambios` los admins marcan cada juego que llega a la mesa (Recepción, `trades.received_at`) y un juego se entrega (`delivered_at`) recién cuando todos los juegos de su ciclo están en la mesa. A la hora de corte los ciclos incompletos se cancelan (`cancelled_at`) y lo que estaba en mesa se devuelve (`returned_at`). Las reglas las hace cumplir el trigger `trades_guard` (0007). El participante ve el estado en solo lectura y, por `my_trade_cycles`, solo cuántos juegos faltan en su ciclo, nunca quiénes.

En *Administrar*, cada evento tiene un panel de participantes (`/admin/events/:id/participantes`): inscriptos, quién cargó juegos y su email. El email sale de `auth.users` mediante la función `admin_event_participants`, que solo responde a admins.

Las etapas **nunca avanzan solas por fecha** (decisión de Chino): siempre las inicia un admin desde *Administrar*, y ahí `advance-events` manda los emails a los inscriptos. Las fechas del evento son solo las previstas. No agregar cron ni avance automático.

## Stack
- `web/`: React 18 + Vite + TypeScript, react-router, `@supabase/supabase-js`. CSS plano con variables en `web/src/styles.css`. Estilo "Caja de juego" (colores tipo meeple, botones tipo ficha, color por etapa), **solo tema claro** (no agregar modo oscuro), títulos en Outfit y texto en Nunito (Google Fonts en `web/index.html`).
- `supabase/migrations/`: esquema Postgres + RLS (la seguridad vive acá, no en el frontend).
- `supabase/functions/`: Edge Functions en Deno (`bgg-search`, `advance-events`) y código compartido en `_shared/`.
- `tests/`: tests del algoritmo con `node:test`.

## Comandos
- `npm test`: tests del algoritmo (Node 22.18+ ejecuta `.ts` directamente).
- `TM_JAR=/ruta/tm.jar npm run test:jar`: además compara contra TradeMaximizer (requiere Java). Los archivos con dummy items necesitan la opción `ALLOW-DUMMIES`.
- `npm --prefix web install` y `npm --prefix web run dev`: frontend en desarrollo.
- `npm --prefix web run build`: typecheck (`tsc --noEmit`) + build. Debe pasar siempre.
- `npm run seed -- usuarios|juegos|deseos|borrar`: datos de prueba (usuarios `pruebaNN@mathtrade.test`, clave `prueba1234`). Usa la service role key de `scripts/.env` (ver `scripts/.env.example`). Solo desarrollo: **nunca contra producción** (el script se niega, salvo `borrar`).
- Sin `BGG_TOKEN`, `bgg-search` responde con la lista fija de `_shared/demo-games.ts` (`demo: true`) y no toca la cache.
- `npm run simular -- [evento] [--tm ruta/tm.jar] [--reporte]`: simulación de **solo lectura** del cierre de la etapa 2 con los datos reales (con y sin protección de copias, tiempos, deseos que se perderían por el límite de filas). Con `--tm` también corre TradeMaximizer sobre la misma entrada (como lo corrían antes: `#! ALLOW-DUMMIES REQUIRE-USERNAMES`, y con el archivo de verificación de `advance-events`, que sirve para comprobar la cantidad de intercambios pero no garantiza que TradeMaximizer evite copias repetidas) y muestra una tabla comparativa. Solo imprime totales; los archivos de TradeMaximizer quedan en `scripts/salida/` (ignorada por git, con códigos en vez de nombres). Con `--reporte` escribe `scripts/salida/reporte.md` **con nombres reales** (resultado por persona, ciclos y chequeos: copias con distinto id de BGG, recibir un juego igual a uno propio, juegos sin opciones, consistencia); por consola solo cuenta problemas. Lee `scripts/.env.produccion` (ignorado por git).
- Edge Functions: `npx deno check --node-modules-dir=none supabase/functions/<nombre>/index.ts` para tipos (sin salida = sin errores; el flag evita que Deno busque dependencias en `node_modules`); deploy con `supabase functions deploy <nombre>`.
- Consultas con muchas filas: Supabase corta en 1000 filas (Max rows) **sin avisar**. Toda lectura que pueda superar eso se pagina con `.range()` y un orden estable.

## Reglas importantes
- `supabase/functions/_shared/matcher.ts` es el corazón: no usar dependencias, debe correr igual en Deno y Node. Todo cambio ahí exige `npm test` y, si es posible, `test:jar`.
- Semántica del matcher: un juego propio se cambia por **uno** de los que el dueño marcó; nunca se intercambia entre juegos del mismo dueño; `rank` opcional (1 = más deseado), sin rank todos cuestan igual; nadie recibe dos copias del mismo juego (`group` = `bgg_id`). Si el dueño marcó las mismas copias de un título en todos los juegos con que lo busca, se usa un nodo intermedio exacto (dummy item de TradeMaximizer); si no, se quita la opción menos prioritaria y se vuelve a resolver. Nunca se agregan opciones que el dueño no marcó. El archivo de TradeMaximizer (`event_inputs`) refleja ambas cosas.
- Las listas de deseos (`item_wants`) son **privadas**: solo las ve el dueño del juego. No exponerlas en consultas, resultados ni logs.
- Toda tabla nueva lleva RLS activada y políticas explícitas. Las escrituras de resultados solo las hace `service_role` desde la Edge Function.
- No subir secretos: `web/.env` está en `.gitignore`. Los secretos de las funciones (`BGG_TOKEN`, `RESEND_API_KEY`, `APP_URL`, `EMAIL_FROM`) se configuran con `supabase secrets set`.
- La API de BGG exige token y se consulta solo desde `bgg-search`, nunca desde el navegador.
- Cambios de esquema: nueva migración numerada (`0002_...sql`), no editar `0001_init.sql` una vez desplegada.

## Pendientes / ideas
- UI para priorizar opciones por juego (la base de datos y el algoritmo ya soportan `rank`).
- Producción: https://mathtrade.com.py (Render con `render.yaml`; DNS en Cloudflare, registros en "DNS only"). Emails de Supabase Auth por SMTP de Resend desde `no-reply@mathtrade.com.py`, con "Confirm email" activo.
- Para eventos de más de ~1000 juegos, correr el algoritmo fuera de la Edge Function (es O(n³) por iteración).
