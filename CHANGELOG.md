# Registro de cambios

## [Sin publicar]

## [0.11.0] - 2026-12-11

Vía rápida: el servidor maneja solo la maquinaria (unidad, lease, checks, cierre, avisos) y el modelo queda con cinco pasos: `zana_mission_init` → escribir → PR → `zana_review_request` → `zana_merge`. Las tools anteriores siguen funcionando. No cambia ninguna compuerta: escritura solo en la rama de la misión, merge solo con CI verde y review de la cuenta revisora sobre el SHA exacto, revisión en una sesión distinta y de solo lectura.

### Autor

- `zana_mission_init` acepta solo `objective` y `github`: unidad `code` por defecto, presupuesto de vía rápida (lease de 1 h, misión de 7 días, 8 rondas de revisión) y unidad arrancada para la sesión que llama. La respuesta trae `unit` y `next`. Los errores de validación terminan con un ejemplo mínimo.
- Lease automático: al escribir por `zana_ds_github` o completar, el servidor renueva o recupera el lease de la sesión autora sin gastar intentos y arranca la unidad de código lista. `zana_correction_start` y `zana_mission_adopt` dejan la unidad ligada a la sesión.
- Slot de misión: una misión terminal se archiva sola al iniciar otra; una sin actividad por `ZANA_MISSION_IDLE_PARK_HOURS` (6 por defecto, 0 lo apaga) se cancela y archiva con `AUTO_PARKED_IDLE` solo si no pierde trabajo entregado (sin PR abierto, sin ticket vigente, sin APPROVE por fusionar) y la creó el mismo cliente; si no, `MISSION_ACTIVE` dice qué hay y qué hacer. `zana_mission_cancel` acepta `expectedMissionId`.
- `zana_mission_status` y `zana_next_batch` sin misión responden un estado neutro en vez de error.
- Al traspasar una unidad a otra sesión (adopción) rotan su token y su generación: el paquete que la sesión anterior obtuvo por `zana_start_batch` deja de valer. El estacionamiento revalida la inactividad dentro de la misma transacción que cancela.
- `zana_review_request` inicia los checks si faltan, espera hasta unos 30 s y responde `CHECKS_PENDING` o `CHECKS_FAILED` sin emitir ticket ni gastar ronda, y `CHECKS_STALLED` si a los 10 minutos ningún check corrió sobre el SHA; con checks verdes completa sola la unidad de código y relee el head antes de emitir el ticket (`HEAD_MOVED`).
- `zana_merge` acepta `summary`, cierra y archiva la misión tras `MERGED` y devuelve `next` con los hitos listos de la corrida. El margen para cerrar se adapta al deadline de tool (antes, con el mínimo de 5 s, nunca cerraba). El reintento sobre una misión ya fusionada es idempotente, igual que `zana_mission_close` y `zana_mission_archive` después del cierre automático.

### Revisión

- `zana_review_finalize` acepta los cuatro lentes en `lenses`, en una sola llamada; `zana_review_diff` acepta `pages`.
- `zana_review_claim` es idempotente para la sesión que ya reclamó (antes un corte tras reclamar dejaba el ticket trabado), responde `claimed:false` cuando no hay nada pendiente, trae `procedure`, `round` y el SHA y veredicto de la ronda anterior, y tolera que falle la lectura de checks.
- Tickets que se destraban solos: uno `CLAIMED` sin actividad por `ZANA_REVIEW_CLAIM_IDLE_MINUTES` (30) vuelve a `OPEN` y se reavisa, y la sesión que lo tenía sigue en solo lectura; uno `OPEN` sin reclamar recibe hasta 16 recordatorios cada `ZANA_REVIEW_REMIND_MINUTES` (15) antes de `EXPIRED`.
- Skill `zana-4r` en una sola carga, con los cuatro lentes y una regla de convergencia para las rondas siguientes.

### Avisos y trabajo pendiente

- Suscripciones de eventos: tope de 16 por cliente con reemplazo de la más antigua, TTL de hasta 30 días, renovación deslizante con cada entrega aceptada, 30 días de gracia tras vencer y borrado con respuesta 410.
- Un aviso sin suscripción ya no se descarta: queda `UNDELIVERED` y se entrega cuando el cliente se suscribe. `/health` informa `undelivered`, `graced` y `missing`.
- `zana_session_status` devuelve `pending` y `pendingHint`: revisiones listas, revisión terminada, misión activa, hitos listos, entrega lista y monitores que faltan. Una conversación nueva se pone al día con una llamada.

### Checks

- `zana_checks_start` ya no revienta si el workflow configurado no existe o no admite `workflow_dispatch`: usa los check runs del CI propio del repo (`fallback: REPO_CI`). Nuevos códigos `NO_CI`, `CHECKS_DISPATCH_FAILED` y `UNKNOWN_CHECK`.
- `zana_checks_status` acepta `waitSeconds` (0 a 40) para esperar en el servidor.

### Plan y límites

- `zana_project_plan_draft` tolera campos de más (`ignoredFields`), normaliza textos recuperables (`normalized`, y `truncated` cuando recorta), acepta `checkedAt` como alias y explica cada error con ruta y regla. La descripción de la tool trae un ejemplo con los nombres exactos.
- Valores por defecto: presupuesto de líneas del PR 1200 (`ZANA_PR_LINE_BUDGET` sigue mandando), tope de la ronda de corrección 600 y hasta 12 rondas de revisión configurables.

### Superficie MCP

- `destructiveHint` queda solo en las tools que de verdad destruyen o comprometen (merge, cancelaciones, extensión de presupuesto, creación y configuración de repositorio, inicio de corrida, REST administrativo); el resto de las escrituras se declara aditivo y se agrega `openWorldHint`.
- Instrucciones del servidor y skills `zana-odd` y `zana-project-orchestrator` reescritas para la vía rápida.
- `cross-spawn` actualizado por la auditoría de dependencias de CI.

### Incluido desde la versión anterior

- Corrección por conversaciones abiertas después de 4R APPROVE en el head vigente: GraphQL paginado, nueva unidad acotada `fix-threads-*`, presupuesto de corrección existente y nuevo ticket obligatorio. Entrega bloqueada cuando queden hilos pendientes o falle su consulta.
- `zana_merge` libera la adopción tras rechazo del merge por GitHub, sin afectar merges exitosos ni unidades con lease vivo; se documenta el cierre de hilos en la skill de orquestación.


- Las diferencias de modelo/esfuerzo del anfitrión ya no bloquean lotes ni revisiones: `HOST_REPORTED_MISMATCH` registra `reported` acotado y `allowed` permanece `true` por compatibilidad. Pruebas para reserva de unidades, capacidad y revisión.

- MCP: patrones de schemas portables para clientes no JavaScript; conserva validación Unicode en el handler y registra `rpc=result|error:<código>|-` sin exponer contenidos ni bufferizar SSE.

- MCP Events `events/list` añade `ttlMs: 0` y `cacheScope: private` por identidad OAuth en 2025 y 2026; el HTTP registra método, ruta sin query, estado y duración de todas las rutas, preservando era, método RPC y cliente de `/mcp` sin datos sensibles.

- Soporte dual de MCP 2025 (sesiones existentes) y 2026-07-28 (descubrimiento y herramientas por petición) sin duplicar el catálogo, con aislamiento OAuth, panel MCP Apps, MCP Events y contadores seguros en `/health` local.

## [0.10.0] - 2026-11-18

### Orquestador de hitos (B1–C6)

- La corrida aprobada de hitos ya se persiste, proyecta a memoria y expone el siguiente hito; `RESERVED_TOPIC` protege `hito:`/`proyecto:` y el primer inicio retira entradas previas de esos espacios.
- La memoria distingue `origin: server|session` y `zana_project_next` informa `memoryStale` mientras una proyección esté pendiente.
- La memoria de proyectos endurece `reservedTopic` frente a marcas Unicode e invisibles y conserva los registros posteriores al recorte estricto de 4 KB, con origen de sesión en contexto y búsqueda.
- Las misiones se enlazan a hitos o trabajos fuera del plan y actualizan la corrida al fusionarse o cancelarse, con memoria transaccional y evidencia de los gates.
- B2b: resúmenes de cierre con prefijo de hito/parte o fuera del plan generado en el servidor; los escritores de una corrida requieren su clientId OAuth antes de marcar sesión; cancelación tras merge no vuelve el hito a PENDING.
- B2b R2: ownership por misión antes de marcar escritor, cancelación sin evidencia inventada, RUN_CORRUPT tolerado, prefijos reservados y recuperación de outsidePlan desde auditoría tras retención de 50; regresiones y gates.
- B2c: zana_merge preserva MERGED, headSha y mergeCommitSha ante fallos de auditoría y expone AUDIT_UNAVAILABLE, dejando la parte pendiente de reconciliación y reteniendo la evidencia de gates de la misma llamada. Cancel detecta PR fusionados aun sin ticket, consulta GitHub con estado all, recupera mergeCommitSha faltante cuando existe auditoría MERGED, serializa con merge y revalida la identidad de misión en la transacción. Session rebind respeta al dueño del hito y el prefijo del servidor normaliza Cf, U+2028, U+2029, U+0085, VT y FF; RESERVED_PREFIX no rechaza [hitos]. RUN_CORRUPT ya no bloquea close/cancel/start_batch. Un merge humano sin auditoría requiere reconciliación de operador usando cancel/archive del CLI. INVALID_BASE mantiene su prefijo explícito; TOOL_DEADLINE puede preceder un merge ya realizado.
- C1: `zana_project_reconcile` certifica en servidor CI, revisión por SHA y merge para adjuntar partes; libera intentos inactivos sin PR fusionado. `zana_mission_init` rechaza PRIOR_PR_OPEN. El CLI no reconcilia la corrida.
- C2: reconcile elige PR fusionado único o valida todos los PR antes de liberar, usa la misión canónica y rechaza acciones desconocidas; cancelación explícita de corrida con control de dueño, revisión y memoria, más regresiones de seguridad.
- C3: separa motivo de cancelación de memoria servidor, conserva revisiones entre corridas, elige el PR más nuevo en release y conecta la guía operativa del orquestador con conciliación y seguridad.
- C4: orquestación de cierre/archivo de hitos, política de PR y merge, documentación y propagación RUN_CORRUPT; tests de herramientas y orden de PR.
- C5: cierre seguro tras merge/attach, autorización exclusiva de HITOS, release condicional y cierre externo de PR; ROADMAP histórico, herramientas MCP reales y códigos completos.
- C6: aclara cierre de misiones fuera del plan sin campo run, sincroniza guías de merge y elimina redundancias; refuerza pruebas de códigos completos.
### Entrega (D1, D2)

- D1: incorpora verificación de entrega de hitos v2 mediante ascendencia en GitHub y checks requeridos sobre el HEAD de la rama base; tool MCP de solo lectura, sin despliegue.
- D2 (#110): **Cambio de acceso:** `zana_project_delivery_status` queda restringida al dueño OAuth de la corrida; la revisora y cualquier otro cliente reciben `RUN_OTHER_CLIENT`. Errores precisos `MILESTONE_COMMIT_MISSING` (compare 404), `BASE_MOVED` y `RUN_CHANGED` sustituyen respuestas genéricas `GITHUB_UNAVAILABLE` o `PROJECT_INCOMPLETE`.

### Eventos (E1)

- E1 (#109): eventos MCP de hito DONE y corrida READY_TO_DELIVER, solo al OAuth dueño, punteros sin texto del modelo y cola idempotente dentro de la transacción; un error de cola se registra sin revertir la parte fusionada. La revisión r4 añade suscripción HTTP/JSON-RPC a eventos de proyecto, propagación del error si se abortó la transacción y flush después del commit. Documentados los monitores y sus pruebas.

### Tickets vencidos (F1, F2)

- F1 R4: calcula rondas efectivas desde tickets EXPIRED/ABANDONED sin veredicto (hasta 5), mantiene reviewCount y restore R11 intactos; notifica EXPIRED en barridos y, desde F2, también en vencimientos perezosos y filtra avisos obsoletos.
- F2 (#111): notificación EXPIRED también en expiraciones perezosas, sin esperar al barrido periódico, con deduplicación y envío en microtask.
### Otros

- Seguimiento 4R #77: restore y adopción invalidan la excepción del monitor (época monótona), `SESSION_WROTE_ELSEWHERE` bloquea toda sesión escritora, diagnóstico de sesión, clasificación correcta de auditoría y regresiones sin skips.
- El monitor revisor anterior al ticket solo reutiliza una sesión nacida después de la época de marca, con reclamo previo de esa misma encarnación y sin escrituras ni autoría. `zana_ds_github` `index`/`read` no marca; `write` o desconocida sí. Las marcas y la época sobreviven a restore/cuarentena (se conserva la época máxima), se auditan rechazos downstream `REFUSED` y no se marca a una revisora cuyo write se rechaza previamente. Las sesiones previas al despliegue y las de un rollback sin marca requieren recrear el monitor; el servidor no ve conversaciones ni conectores externos.
- `zana_bootstrap_setup` conecta el setup de repositorios nuevos al servidor MCP y al panel: revisora Write, protección `zana/4r`, checks por repositorio y auditoría sin secretos; corrige timestamps, errores y visibilidad de `runSeq`.
- Núcleo idempotente para preparar repositorios recién creados: revisora con Write, protección de la rama default y detección del workflow configurado.
- La protección de rama de repositorios administrados exige `zana/4r`, no el job lanzado por `workflow_dispatch`; es una segunda llave que no autentica al publicador ni sustituye la verificación de CI e identidad de `zana_merge`. La adopción vigente se elige por `seq` (orden de inserción) en vez de `created_at`; el corte respecto del último ticket finalizado y el vencimiento del lease siguen usando la hora del servidor (limitación conocida ante retrocesos del reloj).

## [0.9.0] - 2026-11-12

Tercera versión publicada (tag `v0.9.0`). GPT ya puede llevar un proyecto desde la idea hasta un repositorio creado y revisado: aprobación con un clic en un panel, creación del repo, acceso GitHub del orquestador y la 4R automática por evento.

- **Panel MCP Apps de aprobación:** `zana_project_approval_panel` entrega la vista y el nonce solo en `_meta`; `zana_panel_decide` es app-only, requiere negociación UI y audita la decisión sin nonce. Mantiene el flujo con la página del operador cuando el cliente no muestra paneles; la vista ejecuta el bootstrap únicamente tras aprobación.
- **Creación del repositorio (bootstrap).** `zana_bootstrap_execute` crea en GitHub el repositorio de una operación que el operador autorizó, con un token aparte (`ZANA_BOOTSTRAP_GITHUB_TOKEN`; el de misiones no crea repositorios). Una autorización vale para un solo intento. Antes de gastarla comprueba que la cuenta del token sea la dueña, que el repo siga permitido y que el nombre esté libre. Si GitHub lo rechaza, guarda la causa y hace falta una autorización nueva; si el resultado es incierto no reintenta: `zana_bootstrap_reconcile` mira en GitHub y adopta el repositorio solo si lleva en su descripción la marca de algún intento autorizado de esa operación (cada intento tiene la suya y queda en el historial de la operación) y es de la cuenta, la visibilidad y la fecha de ese intento; un intento reemplazado que termina creando tarde no deja el repositorio huérfano, y lo que resuelve un intento viejo nunca reabre uno posterior; durante el primer minuto tras el intento responde `RECONCILE_TOO_EARLY` en vez de darlo por no creado. Solo crea repositorios de la cuenta del token (no de organizaciones), y el token de bootstrap no puede ser el de misiones. El repositorio nace con un commit inicial y sin CI, revisora ni protección de rama: eso es la parte siguiente.
- Acceso GitHub completo opcional para el orquestador mediante `zana_github_request`, con token separado, alcance reviewer restringido y auditoría sin secretos.
- **Avisos de revisión lista (MCP Events).** El servidor anuncia el evento `zana.review.ready` y atiende `events/list`, `events/subscribe` y `events/unsubscribe`. Un monitor del mismo cliente (una tarea o automatización del anfitrión) se suscribe con su callback; al emitir un ticket el servidor le manda un webhook firmado con solo el id del ticket, y la ejecución que despierta lo reclama con `zana_review_claim` sin el código `ZR-` (con ese id, o sin argumentos). Es una sesión nueva, así que la separación entre autor y revisor se mantiene con las reglas de siempre; el flujo manual con el código sigue igual. Un 2xx del anfitrión solo confirma que recibió el aviso: que despertó se ve cuando una sesión nueva reclama. `/health` local muestra las cuentas y `remote-revoke` borra las suscripciones del cliente revocado.
- Adopción segura de misiones entre sesiones OAuth: solo la generación `MISSION_ADOPT` más reciente conserva y renueva el lease; una adopción posterior invalida la anterior. Aviso MCP `zana.review.done` tras finalizar una 4R.
- **Aprobación del plan por el operador.** Dos tools nuevas: `zana_plan_approval_request` pide aprobar el plan guardado en un borrador y devuelve un enlace; `zana_plan_approval_status` dice si el plan vigente está aprobado. La decisión se toma en la página `/operator/approve` del propio servidor, con la clave de consentimiento del operador, y la página muestra el plan completo. La aprobación vale para el digest exacto del plan: otro contenido no está aprobado, y volver al contenido aprobado la recupera. El operador puede revocarla desde la misma página. Solicitudes con vencimiento de una hora, bloqueo a los 6 fallos, máximo de 20 al día por cliente y auditoría de cada decisión. Todavía ninguna tool consume la aprobación; aprobar el plan no crea repositorios, no fusiona y no despliega. (En esta misma versión la consumen el panel y `zana_bootstrap_execute`.)
- **Autorización para crear el repositorio.** `zana_bootstrap_request` registra el intento de crear un repositorio (dueño, nombre y visibilidad) para un borrador con el plan aprobado, y pide al operador que lo autorice en `/operator/approve`; `zana_bootstrap_status` lo consulta. Es una autorización distinta de la del plan: vale para ese intento exacto, vence a las 24 horas y cuelga de la aprobación del plan con la que se pidió (si esa se revoca, no vuelve). Todavía no se crea nada en GitHub: la ejecución llega después. (En esta misma versión la consume `zana_bootstrap_execute`.)
- **Borradores: el plan se guarda en su forma canónica.** `zana_workspace_update` guarda el plan normalizado (el mismo contenido sobre el que se calcula el digest), no el texto tal como llegó.
- **Medición del protocolo nuevo.** El servidor sigue rechazando las llamadas de la revisión MCP 2026-07-28, pero ahora cuenta las de clientes autenticados (cantidad, última vez, versión y método declarados) y lo muestra solo en el `/health` local. Sirve para saber si el cliente ya intenta el protocolo nuevo antes de abrirlo.
- **Diagnóstico del cliente MCP.** `zana_session_status` informa además lo que el cliente declaró al conectarse: nombre, versión, versión del protocolo negociada y capacidades (`sampling`, `elicitation`, `roots`, `tasks`, extensiones). Sirve para saber qué puede pedirle el servidor; no decide ningún permiso.

## [0.8.0] - 2026-11-11

Segunda versión publicada (tag `v0.8.0`). Primer paso de "una misión" a "un proyecto completo desde una idea".

- **Entrevista y plan de proyecto.** Cinco tools de solo lectura: `zana_discovery_start`, `zana_discovery_questions`, `zana_discovery_answer`, `zana_project_plan_draft` y `zana_bootstrap_prepare`. Arman un brief por rondas, exigen al menos dos alternativas con fuentes HTTPS fechadas, validan hitos y dependencias y dejan el plan como borrador con huella; no crean repos, no escriben y no autorizan nada. Skills nuevas `zana-project-discovery`, `zana-project-bootstrap`, `zana-project-orchestrator`, `zana-project-review-delegation`, `zana-project-delivery` y `zana-project-workspace`.
- **Borradores de proyecto.** `zana_workspace_create`, `_get`, `_update`, `_list` y `_set_archived` guardan brief y plan por cliente OAuth, con control de versión optimista. Otro cliente recibe `WORKSPACE_NOT_FOUND`.
- **Contratos sin conectar.** `project-orchestrator`, `project-review-delegation`, `project-delivery` y `project-events` entran con sus tests, pero ninguna tool los ejecuta todavía. De `project-bootstrap` solo está conectada la preparación (`zana_bootstrap_prepare` arma la propuesta y `zana_workspace_update` valida el plan con él); `executeBootstrap`, que crearía el repo, no lo llama ninguna tool. Las skills `zana-project-bootstrap`, `-orchestrator`, `-review-delegation` y `-delivery` se sirven igual, pero describen flujos que el servidor todavía no respalda.

- **Repos permitidos por cuenta.** `ZANA_GITHUB_REPOS` acepta `owner/*` además de `owner/repo`: todos los repos de esa cuenta quedan permitidos, incluidos los que se creen después, sin editar el servidor ni reiniciarlo por cada repo nuevo. El comodín solo vale para una cuenta nombrada con un login válido (no hay `*` ni `*/*`), y lo que no es un `owner/repo` válido nunca está permitido. `ZANA_REPO_CHECKS_JSON` acepta overrides para repos cubiertos por el comodín. No cambia ningún otro gate: escritura solo en `zana/<missionId>`, CI sobre el SHA exacto, revisión y merge. `SECURITY.md` explica qué CI cuenta y que el servidor no verifica la protección de rama.

- **Borradores OAuth más seguros:** redacción de credenciales antes de almacenar ideas y respuestas, rechazo de planes con secretos (sin invalidar silenciosamente su digest), redacción defensiva al leer datos antiguos y cuota dura de 50 workspaces por cliente incluyendo archivados. Pendiente la migración a tabla propia, recuperación administrativa tras nuevo OAuth y limpieza operator-only de filas legadas.

- **Corrección del contrato de entrega de proyecto (`project-delivery`, sin conectar):** `assessProjectDelivery` ya no exige `mergeable:true` en un PR `merged:true` (GitHub responde `null` tras el merge) ni asume que el último hito del arreglo es el último integrado; el verificador de GitHub que reciba deberá acreditar la integración de todos los SHA de hitos y el CI y la 4R del SHA final. Ese verificador todavía no existe en el backend, y `zana_delivery_status` y `zana_merge` no cambian.

- **CI por repositorio, gate de entrega y política downstream coherentes.** `ZANA_REPO_CHECKS_JSON` permite definir workflow y checks requeridos por repo autorizado; `zana_checks_status`, `zana_delivery_status` y `zana_merge` evalúan la misma política de ese repo sobre el SHA exacto. `actions_run_trigger` solo admite el workflow efectivo del repositorio. Pruebas adversariales cubren los dos fallos del gate y el merge.

- **Lecturas de archivos sin aviso de "materializar archivos".** El GitHub MCP devuelve cada archivo como recurso embebido, ChatGPT lo trata como archivo adjunto y pedía aprobación en cada lectura (39 avisos en una tarde de trabajo real). Ahora un recurso de texto llega como texto: una línea con su origen y luego el contenido exacto (`inlineResources`). Un enlace a recurso (lo que devuelve el GitHub MCP para archivos grandes) no trae contenido y queda en una línea con su origen y su nombre. Un binario queda como llegó.

## [0.7.0] - 2026-11-10

Primera versión que se publica (tag `v0.7.0`). Incluye el modo remoto de la 0.6.0, que no llegó a publicarse, y lo que mostraron el primer deploy y las primeras misiones reales con la app de ChatGPT.

- **Pulido tras las primeras misiones reales:**
  - **Transportes MCP.** ChatGPT abre uno por tool call y no lo cierra: tres misiones llenaron el tope de 200. El que solo sirvió a una conversación, o no hizo ninguna llamada, se suelta a los 5 minutos; el que es la identidad de su sesión conserva las 2 horas. Un transporte con un POST en vuelo no se desaloja ni por ocioso ni por tope, y solo si todos están ocupados `/mcp` responde 503. Esa protección dura el plazo de una tool más 15 s: una llamada cancelada sin cerrar la conexión deja el stream abierto y, sin ese tope, fijaría el transporte. Con el tope lleno se desaloja primero uno que no sea identidad de su sesión. `maxSessions` menor que 1 se rechaza al crear el servidor.
  - **Borradores.** `create_pull_request` con `draft: true` responde `DRAFT_NOT_ALLOWED`, y `zana_review_request` sobre un PR en borrador responde `PULL_REQUEST_DRAFT`. La autora no puede sacar un PR de borrador y un borrador no se puede mergear.
  - **Nota de checks.** La `note` de "solo checks saltados" llega también a `zana_delivery_status` (`ci.note`) y al texto de `CHECKS_NOT_GREEN`. `zana-odd` pone tope a esa espera.
  - **Audit.** Una tool que falla guarda en `detail.error` los primeros 300 caracteres de su error, ya redactado.
- **Una corrida de Actions por unidad:** la plantilla de `docs/checks-workflow.md` pasa a solo `workflow_dispatch` (antes corría en cada push a `zana/**` y otra vez en `pull_request`), con la receta para saltar el CI propio del repo en las ramas `zana/**`. `zana-odd` pide juntar los cambios en pocos commits, probar antes en el entorno del anfitrión si existe (sin citarlo como evidencia) y llamar `zana_checks_start` una vez por SHA terminado. `evaluateRuns` deja en `PENDING` con una `note` (antes `FAILURE` con `failures` vacío) al SHA que solo tiene checks saltados o neutros: con el CI propio saltado, ese check aparece antes que la corrida real e invitaba a un commit de corrección. Ningún consumidor cambia: todos exigen `SUCCESS`. Las instrucciones del servidor y `AGENTS.md` ya no dicen "no hay shell": dicen que lo probado fuera de Actions no es evidencia y que solo se escribe con `zana_ds_github`.
- **Sesión por conversación de ChatGPT:** ChatGPT abre una sesión MCP nueva en casi cada tool call (observado en el primer deploy: tres `Mcp-Session-Id` distintos en tres llamadas seguidas), así que la unidad `RUNNING` quedaba en una sesión que ya no existía y la escritura siguiente respondía `NO_RUNNING_UNIT`. Ahora la sesión de ZanaLLaima sale de `_meta["openai/session"]` de cada `tools/call` (id anonimizado de la conversación del Apps SDK): `oai-` + 32 hex del SHA-256 de `clientId`, host y el valor, que no se guarda crudo. Sin el campo, o con un valor fuera de 1-128 ASCII imprimible (sin espacio inicial), sigue mandando la sesión del transporte. `createServer(getSession)` pasa el contexto de la llamada a `getSession`; si la sesión no se puede resolver la tool no corre y responde `SESSION_UNAVAILABLE` redactado. `zana_session_status` trae `session.source` (`conversation` o `transport`). Con el tope de 200 transportes lleno, `/mcp` cierra el más viejo en vez de responder 503. **Al desplegar:** lo atado a sesiones de transporte no se migra. Una unidad `RUNNING` con lease vigente pasa a la conversación con `zana_session_rebind`; vencido, `zana_recover_expired` → `zana_unit_retry` → `zana_start_batch`. Un ticket `CLAIMED` u `OPEN` previo se abandona con `remote-ticket-abandon`, y una misión con todas sus unidades completas antes del deploy se mergea con `remote-merge`.
- **Hallazgos causales en la 4R (PR3):** cada hallazgo de `zana_review_lens_submit` exige `origin` (`INTRODUCED`, `ACTIVATED`, `WORSENED`, `PREEXISTING` o `UNKNOWN`; `INVALID_FINDING` si falta) y acepta `proof` (hasta 2000 caracteres). Un `PREEXISTING` sin `proof` con `archivo:línea` (ruta con `/` o `.`), o ubicado en un archivo que el PR modifica (lista `pulls/files` del SHA del ticket, guardada en el ticket, con `previous_filename` en los renames; ruta canonizada y comparada por segmentos sin mayúsculas), o sin esa lista (falta o truncada), se guarda como `UNKNOWN` (`originDowngraded`): `PREEXISTING` solo sirve para defectos en archivos que el PR no toca y la prueba sigue siendo palabra de la revisora. `blocking` también exige esa prueba a las filas guardadas. Solo bloquea un BLOCKER/CRITICAL que no sea `PREEXISTING`, en el veredicto, `CHANGES_REQUESTED_SAME_SHA` y los tickets abiertos del merge; los lentes guardados sin `origin` siguen bloqueando. El hash del lente incluye `origin` y `proof`; la review muestra el origen, una columna de preexistentes y la sección "Pendientes preexistentes (no bloquean)". El claim trae `base` y `baseSha` (merge-base). La sección de pendientes va después del veredicto. **Al desplegar:** un ticket `CLAIMED` con el esquema viejo cacheado falla la validación; desplegar sin tickets `CLAIMED` o usar `remote-ticket-abandon`. Skills `zana-4r`, `review-discipline` y `review-*` explican cómo clasificar. La redacción de `Bearer <token>` ya no cruza saltos de línea (fundía dos líneas del diff que ve la revisora).
- **Rondas de corrección acotadas (PR7):** tras un `REQUEST_CHANGES` finalizado, `zana_review_request` mide el compare JSON `prevSha...sha` (método nuevo `compareFiles`, renames por ambos nombres) antes del ticket: solo archivos del PR del ticket anterior (`touched`) o tests (`CORRECTION_OUT_OF_SCOPE`, hasta 10 rutas), a lo más `min(200, ceil(líneas del PR / 2))` líneas sin lockfiles (`OVER_CORRECTION_BUDGET`) y, sin medida (compare fallido, 300 archivos o más, ticket viejo sin `touched`), `CORRECTION_UNMEASURED`. Rutas comparadas exactas y tests solo en `tests/`, `test/` o `__tests__/` de la raíz o `*.test.<ext>`/`*.spec.<ext>`; un compare `diverged` o sin `files` también es `CORRECTION_UNMEASURED`. Cada rechazo guarda su medición (`pendingCorrection`) y `zana_budget_extend` suma `scope` (`pr` por defecto o `correction`): el permiso de corrección copia esa medición y vale solo para ese ticket, ese SHA, esos archivos y N ≤ `lines` (`NO_CORRECTION_PENDING` sin rechazo previo) y exige `forSha` y `outOfScopeCount` del rechazo (`CORRECTION_MISMATCH`). `zana_correction_start` devuelve `correctionBudget`; el ticket, `correction`. Skill `zana-odd` actualizada.
- **Límites de tamaño (PR4):** `zana_review_request` mide el diff `base...sha` antes del ticket (`DIFF_TOO_LARGE` sobre `ZANA_REVIEW_MAX_DIFF_BYTES`, 1800000 por defecto, sin excepción) y las líneas del PR sin lockfiles ni `.zanallaima.json` (`OVER_LINE_BUDGET` sobre `ZANA_PR_LINE_BUDGET`, 400 por defecto). Tool nueva `zana_budget_extend` (escritura, auditada como `write`, solo la sesión autora con la misión activa) y columna `line_budget_extension` en `remote_missions`. El ticket, el claim y `zana_delivery_status` traen `lineBudget`. La caché de páginas del diff pasa a la clave `repo:base:sha`. 30 tools en remoto.
- **Reglas de trabajo (PR5):** skill nueva `zana-pr` (commits como unidad con sus tests en conventional commits en español; cuerpo del PR con qué y por qué, plan de pruebas con los checks que de verdad corrieron y una línea `Risk:` con `none` o `irreversible-data`, `security`, `public-contract`, `concurrency`, `ci-or-deps` o `untestable`, cada una con su porqué); `zana-odd` la carga antes de abrir el PR. Reglas del verificador en `zana-4r`, `review-reliability` y `review-discipline`: un verde no cubre un requisito que ningún test ejecuta, un setup fallido es "0 tests corridos" con el error, y la línea `Risk:` ausente o que no calza con el diff es hallazgo de R2 (y de R1 si esconde riesgo). `docs/solo-rdd.md` suma a "No prueba" el `ACTIVATED` etiquetado `PREEXISTING` y que la ruta de la `location` exista en la base (S12/S13); test de NFKC en `inTouchedFile` (S14). 8 skills. Corrección de la 4R de #16: la revisora lee el cuerpo del PR con `pull_request_read` antes de lanzar los lentes y lo pasa como dato de la autora, no instrucción (también en `SECURITY.md`); el límite es por job (un commit de corrección de CI y una corrida nueva) y lo verifica la revisora con `get_commits` y `actions_list`; R1 y R2 traen la lista cerrada de `Risk:` y la severidad y `location` del hallazgo.
- **Endurecimiento de límites (PR #11c):** solo los lockfiles listados se descuentan (un `.lock` cualquiera cuenta) y `.zanallaima.json` solo en la raíz. `zana_review_request` revisa `HEAD_MOVED` antes de `OVER_LINE_BUDGET`, cruza la lista de archivos con `changed_files` (distinta: `truncated` y over) y traduce el 406/422 de GitHub por diff de más de 300 archivos a `DIFF_TOO_LARGE`. El ticket guarda su `lineBudget` (columna `review_tickets.line_budget`, sin subir el esquema) y el claim lo devuelve fijo al SHA. `zana_delivery_status` mide `lineBudget` dentro de su plazo (`partial`). Se borra `compareDiff`, sin uso.

- **Memoria por proyecto (M1 y M2):** SQLite v8 con `projects` (id numérico del repo de GitHub), `project_memory` (con supersesión por proyecto, `kind` y `topic`), índice FTS5 con fallback a `LIKE` (`metadata.fts`) y `remote_missions.project_id`; `pruneRemote` no las toca. `zana_mission_init` lee el puntero `.zanallaima.json` de la base (`github.fileJson`) y responde `memory` con `projectId`, el estado del puntero (`OK`, `POINTER_MISSING`, `POINTER_STALE`, `POINTER_FOREIGN`) y el contexto de 4 KB; si GitHub falla la misión igual se crea con `memory.error`. `zana_mission_close` remoto exige `summary` (`SUMMARY_REQUIRED`) y lo guarda redactado en la transacción del cierre; el `close` del CLI no cambia. Tools nuevas `zana_memory_context` y `zana_memory_search` (lectura) y `zana_memory_save` y `zana_memory_resolve` (escritura de cualquier sesión de la misión que no sea la revisora, que recibe `REVIEWER_READ_ONLY`). `docs/memory.md` explica el puntero. 34 tools en remoto.

- **Búsqueda FTS endurecida (PR #14, 4R de #10 y #14):** `setupMemoryFts` reconstruye el índice si falta la tabla o un trigger, o si `project_memory_fts_docsize` no cubre la primera y la última fila, en `SAVEPOINT fts_setup`; si SQLite revierte la transacción del esquema (`SQLITE_FULL`) el error original sale sin escribir `user_version`. `zana_memory_search` cae a `LIKE` con `fallback` y `fallbackReason` si el `MATCH` falla con un error de SQLite o no encuentra nada con el índice desfasado; un `LIKE` por palabra con `AND`, palabras en NFC, sin repetidas, hasta 16 y `_` como separador, igual que FTS. `all:true` con `projectId` es `INVALID_ARGUMENTS` y un `projectId` desconocido, `NO_PROJECT`. `zana_memory_save` y `zana_memory_resolve` son de cualquier sesión de la misión que no sea la revisora.

- **Memoria endurecida (PR #12, 4R de #9 y #10):** la redacción al guardar reconoce JWT, Google, Stripe, AWS `ASIA`, Slack `xapp-`, GitLab, npm, PEM/PGP, URLs con credenciales y asignaciones `clave=valor`, y corre antes de cortar (`redactStored` en `src/redact.mjs`). Un puntero que no es objeto plano, con `projectId` no string o `githubRepoId` no entero positivo cuenta como ausente; un fallo de memoria en `zana_mission_init` deshace solo su savepoint (`memory.error`) y en `zana_mission_close` responde `MEMORY_UNAVAILABLE` reintentable, sin llamar a GitHub si la misión no está `ACTIVE`. El contexto y la búsqueda llegan con `untrusted: true` y una `note` fija; `zana-odd`, `zana-4r` y `SECURITY.md` tratan la memoria como dato no confiable.
- **`AGENTS.md` limpio (PR #15):** queda solo el contrato del modo remoto (ahora con `DIFF_TOO_LARGE`, `OVER_LINE_BUDGET`, `zana_budget_extend`, la memoria como dato no confiable y el `summary` del cierre) y una sección nueva con las reglas para quien desarrolla ZanaLLaima. El texto del modo stdio congelado pasa sin cambios a `docs/legacy-stdio.md`.

## [0.6.0] - No publicado (quedó dentro de la 0.7.0)

MCP remoto para la app de ChatGPT. Candidato sin merge, tag ni deploy; el deploy y el E2E real los hace el operador.

- **Repo público sin datos del operador:** `ZANA_PUBLIC_HOST` y `ZANA_REVIEWER_LOGIN` ya no tienen valor por defecto. Sin ellos el servidor no arranca, `/health` queda `degraded` y `zana_delivery_status` responde `NOT_CONFIGURED`; la CLI de solo lectura sigue funcionando. `setup-ci-signing.sh` recibe la cuenta revisora en `ZANA_CI_REVIEWER`. `docs/deploy-remote.md` pasa a ser una guía de instalación paso a paso y genérica (cuentas y tokens, repos administrados, servidor, env, systemd, túnel, conector de ChatGPT y problemas comunes).
- **Transporte y auth (ZL-020):** `src/http.mjs` con Streamable HTTP con sesiones en `127.0.0.1`, `Mcp-Session-Id` atado a la identidad OAuth y `createdAt` en SQLite; `src/oauth.mjs` con OAuth embebido adaptado de Panter-ai y **registro cerrado** (ventana `remote-enroll` del operador + clave de consentimiento); `/health`; `deploy/` con unidad `systemd --user`, ejemplo de env y túnel; `docs/deploy-remote.md`.
- **Downstream GitHub:** `src/downstream.mjs` (gateway de Panter-ai: clases, `writes`, timeout, circuit breaker, auditoría con HMAC, aserción de actor `src/actor-assertion.mjs`) y `src/github-policy.mjs`, allowlist fail-closed sobre `data/github-mcp-tools.json` (GitHub MCP Server v2.1.0, 58 tools: 25 lectura, 11 escritura acotada a la misión, 22 denegadas).
- **Checks en Actions:** `zana_checks_start`/`zana_checks_status` por SHA exacto con cola de log redactada; `zana_complete_unit` de una unidad de código exige check verde sobre el head actual. Plantilla en `docs/checks-workflow.md`.
- **Skills por MCP:** `skills/` y `zana_skill_list`/`zana_skill_load`; `instructions` del servidor piden `zana-odd` y `zana-4r`.
- **Revisión remota:** `zana_review_request`/`claim`/`lens_submit`/`finalize`, sesión revisora en solo lectura, review con `ZANA_REVIEWER_TOKEN` y `commit_id` = SHA, status `zana/4r`; `zana_delivery_status` (adaptado de `github-delivery.ts`) y `zana_merge` con `sha` = head verificado y `ZANA_MERGE_ENABLED`.
- **SQLite v7:** tablas remotas, recibos de lente en `review_receipts`, reviews en `review_archive`; restore/adopt fusionan los hechos remotos de forma monótona sin cambiar sus pasos.
- **Ronda de corrección 1 (4R sobre `0afb0d6`):** tests negativos previos `acb98ed`, `b3eadb0`, `cd6880d`, `659d5bb` y `106a8fa` (CI rojo en el run `42132143570`). C1 `zana_correction_start` y la unidad de código RUNNING hasta la aprobación (hilo Codex `4487289918`); C2 CLI con `--env-file`/`ZANA_ENV_FILE`, rutas absolutas y DB existente; C3 TTL de tickets reclamados (`ABANDONED`), un ticket nuevo invalida los vivos y `remote-tickets`/`remote-ticket-abandon`; C4 diff paginado obligatorio (`zana_review_diff`, `DIFF_NOT_FULLY_READ`); C5 `ZANA_DISTINCT_REVIEWER_CLIENT` (`SAME_CLIENT`). Además: `CHANGES_REQUESTED_SAME_SHA`, claves exactas y rutas sin `%?#`, head exacto, autoría del merge, actividad solo tras éxito, `zana_session_rebind`, review adoptada y merge releído si se pierde la respuesta, `/health` degradado, plazos por tool y breaker REST, retención por categoría, head revalidado al completar (hilo `4487289925`), `zana_mission_archive` (hilo `4487307037`) y permisos completos de los tokens (hilo `4487307043`).
- **Ronda de corrección 2 (4R sobre `0a217f0`):** tras mergear `main` (`a41d114`), tests negativos previos `85c2ca4` (P1), `e6fc23a` (W1) y `a8dbe5f` (W2), con CI rojo en el run `42145306139`; fixes en `eb49b1e`. P1 `zana_correction_start` revalida el último ticket dentro de la transacción de la misión; W1 un `REQUEST_CHANGES` o un lente BLOCKER/CRITICAL bloquea un ticket nuevo sobre ese SHA en cualquier estado (esperar el TTL no lo libera, solo `remote-ticket-abandon`); W2 `SAME_CLIENT` contra todos los clientes con actividad en la misión (`remote_activity.client_id`); W3 flujo nuevo: la unidad se completa con checks verdes **antes** de `zana_review_request` y las correcciones van por `zana_correction_start` (test del flujo completo); W6 escritura sin `ALLOWED_KEYS` denegada y reportada; W7 `/health` público solo con `status`, versión y conteos (`remote-health` para el detalle). R3-C1: `8d56f0d` agrega tests que matan 35 mutaciones de los guards nuevos. Además: cada `remote-*` exige solo su DB, el prune no deja recibos huérfanos, la CLI avisa si el env del shell difiere del archivo por defecto, y las skills y docs (W4, W5) con el flujo y los códigos reales.
- **Ronda de corrección 3 (4R sobre `747a18d`):** test negativo previo `07260d2` (CI rojo en el run `42152588735`); fixes `6c26288` y `f0724a8`. P1 (GPT-A) `zana_review_request` rechaza con `UNIT_STILL_RUNNING` y el `next` de `zana_correction_start` incluye `zana_complete_unit`; P1 (Codex `4488325482`) reemplazo de tickets y publicación serializados por misión, transiciones condicionales, revalidación antes de publicar, auditoría `INCONSISTENT` y el ticket vigente como autoridad del merge; P2 (Codex `4488325486`) logs por id de job de Actions; H1 el prune no borra tickets de la misión activa; H4 `client_id` rellenado al migrar; H5 restore/adopt con `client_id` y `operator_released`, `remote-ticket-abandon` no abandona un ticket con review publicada y `Object.hasOwn` en `ALLOWED_KEYS`.
- **Ronda de corrección 4 (4R sobre `62f462a`):** test negativo previo `10fe720`; fix `d5f3f94`. P1 (GPT-A y Codex `4488725360`) `zana_merge` y `remote-merge` corren con el lock por misión y releen en la DB el ticket vigente justo antes de `github.merge` (`NOT_READY` si cambió, también entre procesos). W1 tests de lease vencido con la unidad RUNNING; W2/W3 docs de las escrituras no condicionales, la respuesta de finalize reemplazado y el E2E; W4 hint de `UNIT_STILL_RUNNING` con el camino del lease vencido.
- **Superficie:** 29 tools en remoto; `zana_apply_write`, la revisión local con `git-evidence` y la administración del storage siguen solo en stdio/CLI (24 tools en stdio, sin cambios).
- `@modelcontextprotocol/client@2.4.0` pasa a dependencia de producción (lo usa el gateway).
- Congelados: endurecimiento de `git-evidence`, `zana_apply_write`, grants Ed25519, aislamiento de OS y warnings de la ronda 11 (`ROADMAP.md`).

## [0.5.2] - No publicado

- **R11-C1 (restore):** el restore offline sin `--force-data-loss` se rechaza con `CONSUMED_BUDGET` si la DB viva tiene trabajo RUNNING o si su ledger de presupuesto consumido registra más intentos o generaciones de lease que el backup. Test negativo previo `d4f8de8` (hilo Codex `4485193503`). Con `--force-data-loss` se conserva `max(viva, backup)` por unidad, y en `storage-adopt-quarantine` el máximo entre la cuarentena elegida y sus hermanas legibles. La `revision` se fusiona en todo restore y queda por sobre cada fuente legible.
- **R11-C1b (restore):** ledger `consumed_budget` por misión y unidad, que incluye misiones archivadas y se fusiona en cada restore y adopt, para que pasar por otra misión (A→B→A) no reinicie el presupuesto. Test negativo previo `88de027` (lente R2 sobre `cc8f61e`). También cubre una misión archivada o reemplazada (test previo `bcea605`).
- **R11-C1c (adopt):** una cuarentena o `.aborted.*` hermana ilegible rechaza el adopt con `UNREADABLE_SOURCE` salvo `--force-data-loss`; la fuente omitida queda en `skippedSources` del evento y del resultado. El restore ciego fusiona el ledger de las copias legibles. La CLI imprime el código de error (`[CODE] mensaje`).
- **R11-C1d/e (ledger):** claves validadas (UUID de misión, id de unidad) en mapas sin prototipo y contadores enteros ≥ 0; un ledger corrupto da `INVALID_LEDGER` y, con `--force-data-loss`, se reconstruye desde las unidades (`ledgerRebuilt`). El restore informa `blind` y `skippedSources`. Una unidad `OUTCOME_UNKNOWN` conserva su generación. Una fusión que deja el total sobre el límite ya no impide cancelar ni archivar. Tests negativos previos `9969e84` y `a7a251e`. Modelo de amenaza documentado en `docs/sqlite-storage.md`.
- **R11 final:** el ledger y `mission_archive` del backup se validan en todo restore, ciego incluido; el adopt con `--force-data-loss` mueve las filas archivadas corruptas a `mission_archive_corrupt`; las claves aceptan ids legacy no UUID; una hermana con ledger inválido se etiqueta `INVALID_LEDGER`; la re-ejecución del adopt tras un crash devuelve `skippedSources` y `ledgerRebuilt`. Tests negativos previos `f561a9c` y cobertura de ramas `af8cd06`. El restore ciego también aplica el ledger propio del backup a sus unidades (P1 de la revisión con criterio Codex de GPT-A, test negativo previo `5876100`). Con `--force-data-loss`, contadores dañados de una unidad activa viva se omiten del ledger (test previo `4e3715f`). Al mover una fila archivada corrupta se deja un cerco de consumo desconocido para esa misión, y el adopt registra un solo evento por cuarentena (tests previos `79cfa10`). El adopt forzado publica agotada una unidad activa con contadores dañados (P1 de la re-revisión de GPT-A, test previo `50c35aa`). Una unidad PENDING que ya usó `maxUnitAttempts` no vuelve a arrancar: el límite por unidad se aplica también al iniciar, no solo en `retry` (CRITICAL preexistente, test previo `554acc1`). El adopt marca la copia preparada (`adoption_prepared`) para distinguir la re-ejecución tras un crash de una copia que reusa un UUID ya adoptado. La marca se borra antes de quitar el segundo nombre de la cuarentena, así un fallo ahí cae en la rama `recovered` (P1 de GPT-A y WARNING R4 sobre `e52189b`). `next` informa una unidad agotada como bloqueo explícito. Las rondas de revisión consumidas (`reviewCount`) entran al ledger y el restore no las devuelve sin force (P1 de Codex en el hilo `4486129319`, test previo `5853394`). Un `review_count` activo inválido da `INVALID_LEDGER` y, con `--force-data-loss`, se publica agotado (P1 de GPT-A sobre `52b7221`, test previo `2fe3793`).
- Congelados por el cambio a MCP remoto: endurecimiento de `git-evidence`, `zana_apply_write`, grants de escritura y aislamiento de OS. Ver `ROADMAP.md`.

## [0.5.1] - No publicado

Correcciones R10 sobre la revisión 4R de `7b6f3b1`: gramática exacta de autoignore Python, fusión monotónica de revocaciones y nonces durante adopción de cuarentena con cerco ciego, y repositorios `.git` anidados fail-closed. Hardening de config/atributos Git, epoch durable, crash de flock y benchmark con `.gitignore` rastreado. Candidato pendiente de revisión independiente, sin tag, merge ni deploy.

## [0.5.0] - No publicado

Rediseños de verificación Git y recuperación SQLite, y cierre de la ronda 9. **No es un release**; nueva 4R independiente requerida.

- El verificador deja de confiar en árboles/blobs del almacén de objetos del candidato. Re-hashea en Node el único commit leído en entorno aislado y reconstruye el árbol exclusivamente desde el worktree. **Sustituye explícitamente el método de verificación completa de objetos de R7**; elimina sus llamadas para evitar ejecución involuntaria y carreras. El índice únicamente impide aceptar cambios staged.
- El restore deja de buscar la **cuarentena más reciente**. El diario durable identifica un UUID y los renames exactos de principal/WAL/SHM; los checkpoints exclusivos y el replay/abort preservan revocaciones, nonces y eventos. La primera publicación del diario ahora usa temporal + fsync + link exclusivo y recupera marcadores incompletos sin movimientos.
- R9 C1: prefijo `./` en check-ignore para rutas con dos puntos y otros pathspecs. R9 C2: materialización de directorios en shadow antes de resolver negaciones. R9 C3: uso de bytes de `.gitignore` rastreados comprobados contra el índice antes de copiar al shadow. R9 C4: autoignore Python `*` sin archivos rastreados en el directorio. R9 C5: publicación inicial atómica del diario. R9 C6: documentación de frontera de confianza y recuperación alineada al código y comprobada en todos los Markdown.
- **WARNING R9 restantes:** bloqueo offline interproceso `flock` compartido por restore, abort y cleanup (`1282824`, test negativo `90acfd5`); adopción extraordinaria por UUID exacto y `--confirm` cuando la DB viva se perdió y no existe diario (`6b8e37e`, test negativo `88cf88d`). Se registra `QUARANTINE_ADOPTED` antes de publicar la base y se conservan los nonces y las revocaciones de esa cuarentena. El resto de validaciones incluye epoch futuro limitado a `now`, parser de Git config legacy y rechazo de remotos peligrosos, Git anidados y `text=auto` LF seguro.
- **Rendimiento y regresión:** omitir el shadow de ignorados cuando no hay `.gitignore` rastreado (`007ab84`); benchmark 5000 archivos en 3400 directorios con umbral fijo de 1 segundo. La matriz `tests/r8-git-matrix.test.mjs` contiene **66 escenarios únicos** con 0 falsos positivos y 0 falsos negativos contra porcelain `-uall --ignore-submodules=none`. Los hooks de crash verifican journal-ready, cuarentena y cada rename alcanzable; no equivalen a instrumentar cada syscall de disco.
- Mantener los controles de firma CI en `workflow_run` desde `main`, el reviewer humano y `prevent_self_review`; ninguna prueba sustituye una aprobación 4R independiente.
- Los tests negativos por CRITICAL se registraron en commits anteriores a los fixes. No se reduce cobertura, umbrales ni gates. No hay merge, tag, deploy ni aprobación.


## [0.4.2] - No publicado

Cierre técnico de hallazgos 4R sobre `79d4494`, sujeto a nueva revisión independiente y sin autorización de release.

- **CRITICAL 1, integridad Git (`3159629`):** verificación completa de objetos alcanzables desde HEAD con `git fsck --full --strict`, sin `--connectivity-only`; submódulos incluidos. Bloqueo de grafts y shallow. Negativos `tests/git-object-integrity-r7.test.mjs` publicados en `b2d69dd`, ampliados con commit, árbol raíz y pack.
- **CRITICAL 2, operador (`a6c7593`):** checklist CI `workflow_run` actualizado: firma exclusivamente desde `main`, reviewer requerido y `ci-attestation.yml`. Pruebas negativas documentales `0584e6b`.
- **CRITICAL 3, restore (`877ba6c`, `d56f5ff`):** cuarentena más reciente como DB viva después de SIGKILL, fusión monotónica de revocaciones y nonces, restore ciego exige `forceDataLoss` y revoca todo, epoch de firmas; nuevo `storage-restore-abort` exclusivamente CLI. Negativos `247bc59`.
- **CRITICAL 4, temporales (`cf9f8e1`):** inspección y limpieza best-effort que informa errores sin bloquear `storage-status`, `recover-expired` ni `RECONCILE_WRITE`. Negativos `71cdaaa`.
- **WARNING Git (`ed6fe16`, `d762dc4`, `a9cfd92`, `72cc0ac`):** exclusiones limitadas a `.gitignore` comprometidos, comparación de bit propietario con `core.fileMode`, rechazo explícito de atributos de normalización y hashing en lote `--stdin-paths`. Benchmark 5.000 archivos en menos de un segundo, sin bajar umbrales.
- **WARNING fronteras y recuperación (`27a5b3d`, `f239928`, `975bdfa`):** nombres reservados tras NFKC/casefold, inventario de restores huérfanos/sidecars y `reconcile-view` local que no expone tokens vía MCP.
- **WARNING firma CI (`799714d`, `164d19e`):** Ed25519 generado a temporal en directorio privado y movimiento sin clobber; `prevent_self_review=true` y eliminación de helper muerto.
- **WARNING restore (`2879814`, `7fec1af`):** separación de `inspectLive`, `mergeSecurityFacts`, `swapAtomically`; errores guard con código tipado. Política de W6 original sobre locks I/O se mantiene explícitamente documentada.
- Sin merge, aprobación, tag, release ni despliegue; gates de firma CI real, aislamiento del host y revisión 4R independiente todavía pendientes.


## [0.4.1] - No publicado

Correcciones P1 de la revisión Codex sobre `dc2c443`; la revisión 4R independiente sigue `CHANGES_REQUESTED` y requiere nueva evaluación del SHA.

- **P1-a, submódulos:** `observeGit()` dejó de usar `git status` y dejó de ejecutar filtros configurables antes de validar cada submódulo. Se comparan entradas del índice, árbol de `HEAD`, modos y contenido sin filtros de forma recursiva. Pruebas negativas con filtros maliciosos a uno y dos niveles.
- **P1-b, config efectiva:** `git hash-object --no-filters` impide usar `config.worktree`, `include`, `includeIf` y `.gitattributes` para ejecutar filtros u ocultar contenido. El índice conserva el rechazo de flags ocultos, y todas las llamadas mantienen desactivados fsmonitor, hooks, caché y protocolos.
- **P1-c, restauración:** antes del intercambio atómico, `restoreBackup()` conserva los nonces consumidos y todas las revocaciones de la base viva; ni `forceDataLoss` puede deshacerlas. Una base viva ilegible exige `forceDataLoss` y revoca todos los grants del respaldo. Cuatro negativos confirmados rojos antes del fix en CI #41956409060.
- **P1 tercera iteración, reemplazo de objetos Git:** deshabilitar `git replace` sobre todas las llamadas, también submódulos, con `--no-replace-objects` y `GIT_NO_REPLACE_OBJECTS=1`; pruebas negativas con árbol reemplazado en raíz y submódulo (`280821c`, `tests/git-evidence-replace-r6.test.mjs`).
- **P2 tercera iteración, gitlink tipo symlink:** validar con `lstat` el propio directorio del gitlink **antes** de resolver su ruta; un enlace a una copia interna del submódulo ya no valida (`7ee211f`, `tests/git-evidence-gitlink-symlink-r6.test.mjs`).
- **P2 nuevo de Codex:** impedir que symlinks en directorios intermedios de archivos rastreados, aunque apunten dentro del repositorio, permitan observar limpio un árbol con rutas movidas. Inspección componente por componente con `lstat`; regresión negativa a uno y dos niveles en `tests/git-evidence-symlink-parent-r6.test.mjs`. Corrección `d14711e`.
- **Pruebas adicionales:** detección de symlinks, tipos, modos, gitlinks, paths y cambios de evidencia, sin rebajar umbrales de cobertura.
- Candidato sin release, merge, tag ni deploy. Atestación real y nueva revisión independiente pendientes.


## [0.4.0] - No publicado

Revisión independiente 4R del PR #1; candidato sin autorización de release.

- **CRITICAL C1:** firma CI separada con `workflow_run` desde el código protegido de `main` (opción B). Nunca se instala ni ejecuta código del PR con `ZANA_CI_SIGNING_KEY`; GitHub API verifica run, matriz, SHA, árbol, base y workflow CI confiable. El environment `ci-attestation` exige configuración humana del reviewer independiente y permite solo `main`.
- **CRITICAL C2:** desactivar Git `core.fsmonitor`, caché no rastreados, hooks y protocolos; rechazo conservador de filtros ejecutables locales. Pruebas negativas de hooks root/submódulo y filtro.
- **Rutas:** política `validateRelativePath`/`inScope` compartida, rechazo `.git`/`.zana` y estado fuera del workspace de efectos.
- **Evidencia y filesystem:** reconciliación con predicado `trim` único, cierre de file descriptors en errores y rechazo de PEM privado como clave pública.
- **SQLite:** rollback condicional preserva error original; prueba `RAISE(ROLLBACK)`.
- **WARNING W6:** efecto y recibo permanecen bajo `BEGIN IMMEDIATE` para preservar fencing de grant; timeout cooperativo de 5 s antes del `rename`, sin garantía de cancelación del kernel.
- **WARNING W7:** nombres temporales persistidos en intención; storage-status enumera huérfanos, recover-expired/reconciliación limpian; regresión SIGKILL antes de rename.
- **WARNING W8:** restores offline sobre temporal con migración a esquema actual; rechazan recibos nuevos o intents inciertos salvo flag `--force-data-loss`; pruebas de rollback.
- **WARNING W9-W10:** versión MCP desde package.json, docs de v6 y recibos corregidas; heartbeat prueba el reloj después del retorno.
- Candidato no liberado. Llave CI placeholder, aislamiento de host y revisión humana del último SHA pendientes. Sin merge, tag ni deploy.

## [0.3.3] - No publicado

- **P2, evidencia RDD Git de submódulos anidados:** además de inspeccionar los flags de índice de cada gitlink, \`observeGit()\` consulta el estado de cada worktree con \`--ignore-submodules=none\`, propagando cualquier cambio hasta la raíz. Corrige ocultación de contenido en un segundo nivel con \`submodule.inner.ignore=all\`.
- **Regresión negativa:** repositorios Git reales \`root/lib/inner\`, configuración de ignorar cambios solo en \`lib\`, modificación rastreada dentro de \`inner\` y rechazo de la comparación contra el candidato congelado.
- Sin release ni aprobación. \`keys/ci-verifier.pub\` permanece placeholder, el gate \`releaseAuthorized\` continúa falso y la atestación CI auténtica queda pendiente del operador.

## [0.3.2] - No publicado

- P1 seguridad: intención WRITE vinculada al grant original y test negativo de revocación más regrant.
- P2 seguridad: rechazo de flags ocultos Git assume-unchanged y skip-worktree en RDD.
- P2 seguridad adicional: inspección forzada de contenido de submódulos ignorados, con prueba Git real.
- Script humano idempotente para firma CI con --dry-run; atestación desactivada hasta revisión.
- Preflight distingue llave pública válida de placeholder sin dar autorización de release.
- Checklist humano para invitación, atestación, E2E y merge manual.

No hubo merge, tag ni despliegue.

## [0.3.1] - No publicado

Correcciones tras revisión del bot de GitHub sobre `a36120b4d0a03f61445dbfcff32e382390e95e14`. Cuatro commits independientes, sin merge, tag, release ni deploy.

### Corregido

- **P1, SQLite (0dfbc8d):** cola asíncrona por ruta absoluta de base de datos antes de abrir y bloquear las transacciones. Comparte la exclusión local con autorizaciones y archivado; libera la cola incluso tras errores. Pruebas de espera de 200 ms, ocho mutaciones por MCP stdio y estrés multiproceso.
- **P2, permisos de archivos (931921a):** reemplazos atómicos conservan bits seguros `mode & 0o777`, eliminan setuid/setgid/sticky, y archivos nuevos quedan `0600`. Recibos de permisos previos y posteriores en SQLite v6, con migración conservadora desde v5.
- **P2, heartbeat (44d9a44):** el CLI deja la duración omitida como `undefined`; el controlador aplica el mínimo entre 300 segundos y el presupuesto de la misión. Test CLI y MCP con un límite de 60 segundos.
- **P2, heartbeat de lease prolongado (0fbe62a):** renovar con duración omitida o menor no recorta una reserva vigente; se conserva el plazo más largo sin superar el deadline de misión. Tests para 600 s, extensiones explícitas, deadline y presupuestos de 60 s.
- **P2, cancelación de RDD (2603dbf):** al cancelar una misión se invalidan los paquetes RDD en RUNNING y sus tokens, pero se conserva la evidencia de lentes finalizados. Los archivos de misión cancelada pueden archivarse sin exigir completar trabajo abandonado; tests con SQLite y rechazo de tokens obsoletos.
- **P2, RDD (2b91918):** una revisión invalidada puede reabrirse con el mismo SHA de feature solo si cambió la base, la rama destino o el árbol congelado. La reapertura consume una ronda y archiva la evidencia anterior; no reemplaza revisiones activas.

### Puertas pendientes

Sin firma CI auténtica, aislamiento operativo del host, E2E de Codex ni aprobación independiente de GitHub. `releaseAuthorized` permanece en `false`.

## [0.3.0] - No publicado

Versión candidata en PR #1. Sin tag, release ni despliegue.

### Añadido

- \`zana_apply_write\`: frontera de efectos locales con permiso firmado Ed25519, lease, rutas y comprobación de preimagen; 24 herramientas MCP.
- Intenciones durables, recibos de SHA previos y posteriores y estado \`OUTCOME_UNKNOWN\` ante caídas antes de confirmar el recibo. Esquema SQLite v5.
- Anclaje Linux por descriptores y rechazo de rutas con symlinks, hardlinks o destinos irregulares.
- Emisor opcional de atestaciones CI Ed25519 y job de GitHub Actions de ámbito restringido; depende del secreto y llave pública provistos por el operador.
- Pruebas adversariales de filesystem, permisos, firmas, recuperaciones, CLI y control de capacidades.
- Guías de conexión a Codex CLI y ejecución humana del E2E.

### Modificado

- Parser CLI exportable y probado, manteniendo los comandos existentes.
- Umbrales globales de cobertura: 92 % líneas, 85 % ramas y 90 % funciones, sin ningún archivo de \`src/\` por debajo de 80 % de ramas.
- README consolidado y documentación de seguridad, almacenamiento, gobernanza y roadmap sincronizada.

### Pendiente antes de liberar

- Llaves reales de operador y CI, environment protegido y atestación CI emitida por GitHub.
- Verificación de aislamiento del sistema operativo y E2E Codex por el operador.
- Revisión independiente, aprobación de PR sobre SHA exacto y decisión humana de merge.
