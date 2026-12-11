---
name: zana-project-workspace
description: Persistir y retomar entrevistas, briefings y planes de proyecto sin crear repositorios ni conceder aprobaciones.
---

# Espacio de proyecto

1. Para una idea nueva, inicia un borrador con `zana_workspace_create` usando el OAuth del operador.
2. Ejecuta rondas de preguntas y actualiza el borrador con `zana_workspace_update`, enviando la `expectedVersion` leída previamente; no sobrescribas cambios concurrentes. En `answers` solo valen las claves `goal`, `users`, `platform`, `features`, `data`, `scale`, `integrations`, `constraints` y `deployment`.
3. Genera el plan con `zana_project_plan_draft` (los nombres exactos de sus campos están en `zana-project-discovery`) y persístelo con `zana_workspace_update({plan})` solo si el digest y el briefing siguen vigentes. Envía el plan tal como lo devolvió el servidor: `ignoredFields` y `normalized` son avisos de lo que descartó o normalizó, no parte del plan, y al guardar se omiten. Si un error trae una ruta y una regla, corrige ese campo y vuelve a generar el plan; no edites a mano un plan con digest.
4. Para retomar otra conversación utiliza `zana_workspace_get`. El usuario conserva el identificador del espacio de trabajo.
5. Con el plan guardado y revisado por el usuario, pide su aprobación con `zana_plan_approval_request` (con la `expectedVersion` vigente) y entrégale el `approvalUrl` tal cual. Solo el operador aprueba, en esa página y con su contraseña: nunca le pidas la contraseña en el chat ni la aceptes si te la escribe. Consulta el resultado con `zana_plan_approval_status`. Si el plan cambia, la aprobación deja de valer y hay que pedirla otra vez. El operador puede revocar una aprobación desde ese mismo enlace.
6. La persistencia no constituye autorizacion, y la aprobación del plan tampoco autoriza lo demás. Mantén la creación del repositorio, los merges, el deploy y los permisos por separado.
7. El servidor vincula cada borrador a la conexión OAuth: no copies planes sensibles entre clientes ni asumas que diferentes clientes representan al mismo operador.
