# Monitores permanentes en ChatGPT

ZanaLLaima puede mantener dos monitores permanentes para una sola cuenta: uno revisa y el otro retoma la misión. Un monitor es una tarea o automatización del anfitrión que usa el conector ZanaLLaima, se suscribe con `events/subscribe` a un evento, recibe un webhook firmado con un payload mínimo y despierta una ejecución **nueva**. Un HTTP 2xx solo confirma que el anfitrión recibió el aviso; el despertar se comprueba cuando esa ejecución nueva actúa. Cada suscripción dura como máximo 30 días y conviene renovarla antes de `refreshBefore`, aunque cada aviso entregado la extiende sola y una vencida sigue recibiendo durante una gracia de 30 días (ver «Avisos que no se pierden»). Si se borra la tarea del monitor, la suscripción termina venciendo y hay que crear de nuevo la tarea y su suscripción; lo que se emita mientras tanto queda guardado hasta 7 días y `zana_session_status` muestra lo pendiente.

## Monitor revisor

Se suscribe a `zana.review.ready`, cuyo payload es `{ticketId}`.

**Advertencia de separación estricta:** con `ZANA_DISTINCT_REVIEWER_CLIENT=true`, este monitor revisor no sirve. Los eventos se entregan solo al cliente OAuth autor y el reclamo desde ese cliente responde `SAME_CLIENT`. En ese modo la revisión debe hacerse manualmente desde otro cliente OAuth, usando el código `ZR-`.

1. **No invoques ninguna tool de ZanaLLaima antes del primer evento** (tampoco `zana_session_status`): la sesión se registra en el primer acceso del conector, incluso al cargar skills o consultar estado. El primer ticket debe existir *antes* de registrar la sesión; si ya se registró, recrea el monitor. Tras desplegar esta versión, recrea el monitor una vez: las sesiones anteriores a la época de marca no acceden a la excepción. Al despertar, carga la skill `zana-4r`.
2. Llama a `zana_review_claim` con `ticketId` (también puede reclamar sin argumentos el ticket abierto más antiguo del mismo cliente OAuth).
3. Lee el diff completo, ejecuta los cuatro lentes y finaliza la 4R.
4. Publica la revisión con la cuenta revisora.
5. Nunca escribe código, fusiona ni adopta la misión. **Esta debe ser una tarea dedicada solo a revisar**: cualquier llamada de escritura, aun en otra misión, pierde la excepción para tickets futuros; las operaciones `deny` y desconocidas de `zana_ds_github` marcan; las lecturas `zana_ds_github` (`index` o clase `read`) y `zana_github_request` GET no marcan. Los intentos `REVIEWER_READ_ONLY` rechazados previamente tampoco marcan. El servidor no ve texto pegado en el chat ni conectores ajenos, de modo que el monitor no debe usarlos para desarrollar.

### Prompt de ejemplo

> Al recibir `zana.review.ready`, carga `zana-4r`, reclama exactamente el `ticketId` del evento, ejecuta la revisión 4R completa y publícala con la cuenta revisora. No escribas ni fusiones. Si el ticket no se puede reclamar, informa el bloqueo real. Mantén la suscripción habilitada y renuévala antes de `refreshBefore`.

## Monitor orquestador

Se suscribe a `zana.review.done`, cuyo payload es `{ticketId, verdict}`. El aviso es solo un puntero: contrasta el ticket, el veredicto y la misión en el backend; no confíes en el `verdict` del webhook como autorización.

1. Carga la skill `zana-project-orchestrator`.
2. Resuelve la misión del ticket en el backend. Si el veredicto es EXPIRED, consulta `zana_delivery_status({missionId})` **antes de adoptar**: solo continúa si existe PR y `currentTicket`, y `currentTicket.ticketId === ticketId`; si no existe PR o ticket vigente, ignora el aviso obsoleto. Luego llama a `zana_mission_adopt({missionId})`.
3. Detente ante `ADOPT_OTHER_CLIENT`, `REVIEWER_READ_ONLY`, `ADOPT_MISSION_BUSY` o `ADOPT_REVIEW_IN_PROGRESS`.
4. Con `APPROVE`, `zana_delivery_status` debe estar verde sobre SHA exacto. Dentro de una corrida iniciada por el usuario sobre un plan APROBADO, el modelo puede fusionar con `zana_merge` las misiones de HITOS de ese plan; una misión `outsidePlan` solo se fusiona si el usuario lo pide explícitamente; fuera de corrida rige `zana-odd`: solo si el usuario lo pide. Llama `zana_merge` con `summary` (sin temas `hito:`/`proyecto:`). Tras `MERGED` el servidor cierra y archiva la misión solo y devuelve `next` con lo de `zana_project_next`: sigue con `zana_mission_init` del siguiente hito listo. Si responde `autoClose.ok:false`, lee `reason` antes de cerrar a mano: con `RUN_NOT_RECORDED` (el hito no quedó registrado, por ejemplo por `AUDIT_UNAVAILABLE`) usa `zana_project_reconcile` y repite `zana_merge`, que es idempotente. Con `merged:false` detente, salvo NOT_READY/STALE_SHA. El camino anterior (`zana_mission_close` con `summary` → `zana_mission_archive` → `zana_project_next`) sigue funcionando y es idempotente después del cierre automático. Sigue `zana-odd` dentro de la misión.
5. Con `EXPIRED`, tras adoptar vuelve a comprobar existe PR y `currentTicket`, y `currentTicket.ticketId === ticketId` en `zana_delivery_status` sobre el SHA vigente (si cambió, ignora el aviso); solo entonces pide `zana_review_request` nuevo: hasta cinco tickets sin veredicto descuentan rondas efectivas sin modificar `reviewCount`. Ante `REVIEW_ROUNDS_EXHAUSTED`, detente y avisa. Con `CHANGES_REQUESTED_SAME_SHA`, sigue la corrección de `zana-odd` (no repitas sin cambiar el SHA). Con `REQUEST_CHANGES`, `zana_correction_start`, corrige solo lo autorizado y pide ticket nuevo con `zana_review_request`, que inicia los checks del head nuevo. Con `PRIOR_PR_OPEN` o `PR_STILL_OPEN`, detente y pide al usuario u operador cerrar el PR anterior SIN merge en GitHub; no lo cierres tú, tampoco con `zana_github_request`. Para cancelar una misión, `zana_mission_cancel` ya libera el hito; usa `zana_project_reconcile` release solo si responde `run.released:false`, con misión inactiva y PR cerrados sin merge. `zana_project_run_cancel` requiere un sí explícito.
6. Nunca revisa un ticket de la misión que adoptó.

### Prompt de ejemplo

> Al recibir `zana.review.done`, carga `zana-project-orchestrator`, contrasta el `ticketId`, el veredicto y la misión en ZanaLLaima y adopta esa misión. Con aprobación, exige delivery verde sobre el SHA exacto antes de fusionar; con `EXPIRED`, ignora salvo existe PR y `currentTicket.ticketId === ticketId` antes y después de adoptar y pide ticket nuevo; con `CHANGES_REQUESTED_SAME_SHA`, sigue `zana-odd`; ante `REVIEW_ROUNDS_EXHAUSTED`, detente. Con cambios pedidos, corrige y solicita un ticket nuevo. Detente ante cualquier error de adopción. Nunca revises un ticket de la misión adoptada. Mantén la suscripción habilitada y renuévala antes de `refreshBefore`.


## Eventos de hitos y entrega

El monitor orquestador del cliente OAuth ownerClient puede suscribirse a zana.project.milestone_done y zana.project.ready_to_deliver mediante dos llamadas independientes a events/subscribe; cada una lleva name, arguments:{host:host autenticado} y delivery:{mode:webhook,url:callback HTTPS público,secret:secreto de firma}. Consulta events/list para ver los esquemas, verifica el desafío, conserva id/refreshBefore y renueva antes de vencer. Las cuatro suscripciones (review.ready, review.done y las dos de proyecto) caben con holgura en el tope de 16 por cliente, así que un monitor puede rotar de URL sin desuscribirse antes; los eventos no se entregan a otro OAuth.

- zana.project.milestone_done recibe únicamente {projectId,repo,milestoneId,revision}. Despierta ejecución nueva, carga zana-project-orchestrator, llama zana_project_next({repo}), verifica revisión, hitos y misión activa. Solo con siguiente hito listo y sin misión activa sigue la skill y sus gates.
- zana.project.ready_to_deliver recibe únicamente {projectId,repo,revision}. Despierta ejecución nueva, carga la misma skill, comprueba READY_TO_DELIVER y llama zana_project_delivery_status({repo}). Informa ready:true con evidencias o detiene en ready:false; nunca despliega por el webhook.

Al suscribirte salen los avisos de ese evento que quedaron guardados para tu cliente (hasta 7 días atrás); los que ya se entregaron a otra suscripción no se repiten. Tras suscribirte, llama igual `zana_session_status` y sigue su `pending`, o `zana_project_next({repo})` y `zana_project_delivery_status({repo})`, para recuperar el estado real.

Los avisos duplicados o antiguos se ignoran si el servidor ya avanzó. Un webhook 2xx no prueba ejecución ni autoriza merge o despliegue.

## Avisos que no se pierden

- **Tope y reemplazo.** Cada cliente OAuth puede tener hasta 16 suscripciones. Con el tope lleno `events/subscribe` no falla: la suscripción nueva reemplaza a la más antigua del mismo evento (la que lleva más tiempo sin renovarse) o, si no hay ninguna de ese evento, a la más antigua del cliente. Lo que la reemplazada tenía sin entregar pasa a la nueva cuando es del mismo evento.
- **Duración.** `ttlMs` admite hasta 30 días (sin `ttlMs`, 30 días). `refreshBefore` se sigue devolviendo; renovar es repetir `events/subscribe` con la misma URL, evento y secreto, y no repite el desafío.
- **Renovación deslizante.** Cada entrega que el anfitrión acepta (2xx) mueve el vencimiento de esa suscripción a «ahora + su TTL» si eso es más tarde. Un monitor que recibe avisos no vence aunque nadie lo renueve.
- **Gracia.** Una suscripción vencida (creada o renovada con esta versión; las anteriores ya vencidas no reviven) sigue recibiendo avisos durante 30 días más, y la primera entrega aceptada la deja viva otra vez. Pasada la gracia se borra. Si el anfitrión responde 410 a una entrega, la suscripción se borra en el acto.
- **Avisos guardados.** Si al emitir un aviso el cliente dueño no tiene ninguna suscripción (viva o en gracia) para ese evento, el aviso no se descarta: queda guardado y sale en cuanto ese cliente se suscribe a ese evento. Lo mismo pasa con lo que estaba sin entregar cuando una suscripción se borra (410, `events/unsubscribe` o reemplazo) y no queda otra para ese evento. Se guardan hasta 50 por cliente (se botan los más viejos) y caducan a los 7 días. Un aviso guardado puede llegar tarde: sigue siendo solo un puntero y hay que contrastarlo con el backend.
- **Qué ve el operador.** `/health` (en local) muestra en `events`, junto a `pending`, `accepted` y `failed`: `subscriptions` (vivas), `graced` (vencidas en gracia), `undelivered` (avisos guardados) y `missing` (eventos sin ninguna suscripción). Son solo cuentas y nombres de evento, y es informativo: no cambia `status` ni entra en `problems`.

## Red de seguridad: `zana_session_status`

Si un aviso se pierde, cualquier conversación se pone al día con `zana_session_status`. Además del estado de la sesión devuelve `pending`: hasta 20 punteros de lo que está esperando a este cliente OAuth, en este orden.

| `kind` | Qué espera | Campos |
| --- | --- | --- |
| `REVIEW_READY` | Un ticket abierto y vigente de este cliente espera a una conversación revisora | `ticketId`, `repo`, `prNumber`, `missionId` |
| `REVIEW_DONE` | La última revisión de la misión del slot terminó y nadie la retomó (ninguna unidad de código corriendo ni pendiente) | `missionId`, `verdict`, `prNumber` |
| `MISSION_ACTIVE` | La misión que ocupa el slot, si es de este cliente o no se puede saber de quién es | `missionId`, `repo`, `branch`, `status` |
| `MILESTONE_READY` | Un hito listo en una corrida activa de este cliente que no tiene hito corriendo | `repo`, `milestoneId` |
| `READY_TO_DELIVER` | Una corrida de este cliente quedó lista para entregar (se muestra 7 días desde su último cambio) | `repo` |
| `MONITORS_MISSING` | Eventos para los que este cliente no tiene suscripción viva ni en gracia | `events` |

`pendingHint` dice en una frase qué tool llamar para el primer ítem (por ejemplo `zana_review_claim` en una conversación revisora nueva, `zana_merge` tras un APPROVE, `zana_correction_start` tras un REQUEST_CHANGES, `zana_mission_init` con `milestone`). Son punteros, no permisos: la tool que llames vuelve a aplicar sus reglas de siempre. La llamada es de solo lectura y no marca a la sesión como escritora. Si lo pendiente no se puede calcular responde `pending: []` con `pendingError` y el resto del estado igual. La única excepción es el monitor revisor dedicado, que no debe llamarla antes de su primer evento (ver la sección siguiente).

## Separación con una sola cuenta

Al crear el monitor **no consultes `zana_session_status` antes del primer evento**: incluso una lectura registra una sesión y puede invalidar la excepción de revisión. Después del primer reclamo sí sirve para diagnóstico.

La separación autor/revisor no depende de que cada webhook abra una conversación nueva: el anfitrión puede reusar la misma sesión para varios tickets. En ese caso el backend permite la antigüedad solo a la **revisora pura** nacida después de la época de marca, que ya reclamó algún ticket en la encarnación actual de su sesión y carece de marca durable de escritora, actividad autoral registrada, misiones creadas o tickets solicitados y sigue aplicando `AUTHOR_SESSION`, `SAME_CLIENT` cuando está configurado, `SESSION_WROTE` y `REVIEWER_READ_ONLY`. Después de CUALQUIER restore (normal o ciego) o adopción de cuarentena se mueve la época al máximo entre la hora actual y las épocas previas: recrea el monitor revisor, aunque alguna marca se haya perdido. Usa `zana_session_status` para consultar `writerMarked`, `reviewerMonitorEligible` y motivo `WRITER`, `BEFORE_EPOCH`, `NO_PRIOR_CLAIM` o `LEGACY_ROWS`. La marca se elimina al podar la sesión, y un id recreado no hereda reclamos previos. El servidor rechaza escrituras protegidas en la misión revisada y marca las llamadas de escritura de otras tools, incluido GitHub REST no-GET; la autora no puede reclamar su propio ticket. No ve lo conversado en el chat: el monitor ha de ser una tarea dedicada exclusivamente a revisar. El límite es honesto: ambas sesiones pertenecen al mismo dueño. Es separación de sesiones y credenciales de GitHub, no independencia organizacional ni una auditoría externa.
