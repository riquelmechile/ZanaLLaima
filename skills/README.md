# Skills servidas por MCP

ZanaLLaima sirve estas skills con `zana_skill_list` y `zana_skill_load(name)`. Son instrucciones para el anfitrión, no capacidades: no autorizan escrituras ni sustituyen los gates del servidor.

- `zana-project-discovery`: entrevista y alternativas con fuentes oficiales.
- `zana-project-workspace`: persistencia del brief y del plan vinculados al cliente OAuth.
- `zana-project-bootstrap`: autorización administrativa previa a crear un repositorio (integración de ejecución pendiente).
- `zana-project-orchestrator`: coordinación de hitos y misiones dependientes.
- `zana-project-review-delegation`: paquetes 4R para contextos frescos, sin autoaprobar.
- `zana-project-delivery`: gates de entrega y separación de autorizaciones.
- `zana-odd`: flujo de la conversación autora por la vía rápida (`zana_mission_init` → escribir → PR → `zana_review_request` → `zana_merge`).
- `zana-pr`: commits, cuerpo del PR, plan de pruebas y línea `Risk:`. `zana-odd` la resume en el paso del PR.
- `zana-4r`: conversación revisora en una sola carga. Incluye los cuatro lentes (risk, readability, reliability, resilience), las reglas del verificador, la regla de convergencia para las rondas siguientes y el cierre con una llamada a `zana_review_finalize` con `lenses`.
- `review-discipline`, `review-risk`, `review-readability`, `review-reliability`, `review-resilience`: detalle opcional de cada lente; `zana-4r` basta para revisar.

Procedencia de los lentes `review-*` y `review-discipline`: adaptados al español desde los agentes `review-*` de [Gentleman-Programming/gentle-shell](https://github.com/Gentleman-Programming/gentle-shell) en el commit `3210886c79360a9f47ac3ca0cd2c1edf43b2432e` (licencia MIT, Copyright (c) 2025 Mario Zechner), tal como los vendoriza `panter-ai@1a99048` en `vendor/gentle-shell/assets/agents/`. Queda pendiente compararlos con la copia de referencia y alinearlos si difieren (ver `ROADMAP.md`).
