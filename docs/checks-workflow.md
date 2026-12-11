# Plantilla del workflow de checks para repos administrados

Los tests que cuentan corren en GitHub Actions. Lo recomendado es que cada repo donde se abran misiones (los que cubre `ZANA_GITHUB_REPOS`, por nombre o con `owner/*`) tenga un workflow `workflow_dispatch`. Por defecto se llama como `ZANA_CHECKS_WORKFLOW` (`zana-checks.yml`), salvo que el operador configure un override explícito por repositorio mediante `ZANA_REPO_CHECKS_JSON`. Con eso basta: `zana_checks_start` lo dispara **una vez por SHA**, cuando la autora terminó de escribir. Así una misión gasta una corrida, y no una por cada push. Un repo que no lo tiene igual puede trabajar con su CI propio: ver [Repos sin el workflow de checks](#repos-sin-el-workflow-de-checks-fallback-al-ci-propio).

**Lo agrega el operador o GPT con `ZANA_GITHUB_FULL_ACCESS` ya activo.** `zana_bootstrap_setup` prepara la revisora y la protección del repositorio nuevo, pero solo informa `workflow=MISSING` si falta el archivo de checks: no instala la plantilla.

```yaml
name: zana-checks
on:
  workflow_dispatch:
permissions:
  contents: read
concurrency:
  group: zana-checks-${{ github.ref }}
  cancel-in-progress: true
jobs:
  test:
    name: test
    runs-on: ubuntu-24.04
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2
        with:
          persist-credentials: false
      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0
        with:
          node-version: '22'
      - run: npm ci --ignore-scripts
      - run: npm test
```

Adaptar los pasos al lenguaje del repo. El nombre de un required check es el nombre del *check run* (el `name` del job, aquí `test`), no el nombre del workflow. **No configures ese job como required status check:** los checks de `workflow_dispatch` no cuentan para la protección del PR. Exige `zana/4r`: `zana_review_finalize` lo publica en `success` solo con APPROVE y en `failure` con REQUEST_CHANGES, después de exigir CI verde sobre ese SHA.

`zana/4r` es una segunda llave contra merges accidentales, no una prueba de identidad: GitHub no verifica quién publicó el estado. Una identidad con Write, un workflow con `statuses: write` o el token de acceso completo podría publicar `success`; además, el éxito de un ticket reemplazado permanece en el SHA y esta protección no exige CI por sí sola. La garantía fuerte está en `zana_merge` y `zana_delivery_status`, que verifican CI sobre el SHA exacto y que la review y el estado sean de `ZANA_REVIEWER_LOGIN`. Fusionar fuera de `zana_merge` no tiene esa red. Mantén también una aprobación obligatoria.

Reglas:

- El job debe producir check runs sobre el SHA del commit (`zana_checks_status` lee `GET /commits/{sha}/check-runs`).
- Si se configura `ZANA_REQUIRED_CHECKS`, esos nombres deben existir; si no, cuentan todos los check runs del SHA. En overrides por repo, `requiredChecks` es obligatorio y no vacío.
- Sin secretos en el workflow; `permissions: contents: read`.
- **Costo.** En un repo privado cada corrida se paga. No agregues `push` ni `pull_request` a este workflow: con `push` corre en cada commit de la rama, y con `pull_request` corre otra vez sobre el mismo SHA.
- **Si el repo ya tiene su propio CI en `pull_request`**, sáltalo en las ramas de ZanaLLaima con `if: ${{ !startsWith(github.head_ref, 'zana/') }}` en el job (un job saltado no se cobra). Para ZanaLLaima un check saltado no prueba nada: un SHA que solo tiene checks saltados queda `PENDING` hasta que corra el workflow de checks. Tres cosas a saber:
  - GitHub cuenta un check requerido saltado como aprobado. Lo que exige la corrida real es ZanaLLaima, que pide al menos un check exitoso sobre el SHA; un PR `zana/**` aprobado a mano por fuera de ZanaLLaima no tiene esa red.
  - Si en las ramas `zana/**` corren otros workflows (lint, CodeQL), su éxito también cuenta como "un check exitoso". Para que solo valga el de checks, pon el nombre de su job en `ZANA_REQUIRED_CHECKS`. En la configuración global es una sola lista; con `ZANA_REPO_CHECKS_JSON` cada repo puede exigir sus propios jobs.
  - La protección con `zana/4r` también alcanza los PR que no son de ZanaLLaima, pero estos no pueden obtener un ticket 4R porque no son PR de una misión. Quedan bloqueados salvo que el operador use un ruleset o bypass separado, o fusione por su cuenta asumiendo el riesgo; no intentes satisfacer la protección con el nombre del job de `zana-checks`.
- `zana_checks_start` dispara `workflow_dispatch` sobre la rama de la misión solo si ese SHA no tiene ya un run de este workflow. El run disparado corre sobre el head de la rama en ese momento; el estado siempre se lee por SHA exacto.

## Repos sin el workflow de checks (fallback al CI propio)

`zana_checks_start` ya no falla porque el repo no tenga el workflow configurado. Según lo que GitHub responda al dispatch:

| Respuesta al dispatch | Qué hace `zana_checks_start` |
| --- | --- |
| 404 (el workflow no existe en el repo) o 422 (existe, pero sin `workflow_dispatch`) | Registra el check igual y devuelve `dispatched: false`, `fallback: "REPO_CI"`, las corridas que el SHA ya tenga en `associatedRuns` y una `note` con la causa. El veredicto sale de los check runs que ese SHA tenga de **cualquier** workflow: el CI propio del repo, disparado por el push o por el PR. |
| 404 o 422, y el repo no tiene ningún workflow (`GET /repos/{repo}/actions/workflows` con `total_count` 0) | Error `NO_CI`: no hay nada que pueda probar el SHA. Hay que instalar `.github/workflows/<workflow>` (la plantilla de arriba; `zana_bootstrap_setup` revisa si está) o pedirle al usuario que configure CI. No se registra ningún check. |
| 403, 5xx, error de red o circuito abierto | Error `CHECKS_DISPATCH_FAILED: <causa corta>`. No hay fallback ni check registrado: se reintenta `zana_checks_start`. Un 403 suele ser el permiso de Actions (escritura) del token autor. |

Si la consulta de workflows falla o no se puede leer, sigue el fallback: `NO_CI` solo se responde con el dato en la mano.

El fallback no relaja nada:

- El estado se sigue leyendo sobre el SHA exacto, y hace falta al menos un check exitoso. Sin corridas sobre ese SHA el estado queda `PENDING`: si el CI del repo corre en `pull_request`, primero hay que abrir el PR.
- Los `requiredChecks` (globales o del override por repo) se siguen exigiendo por nombre: el CI propio tiene que producir esos check runs o `missing` los lista y el estado no pasa de `PENDING`.
- Un check saltado no prueba nada. Si el CI propio se salta en las ramas `zana/**` (la regla de costo de arriba) y no existe el workflow de checks, nadie prueba el SHA: instala el workflow o deja correr el CI propio en esas ramas.
- La fila del check guarda el workflow configurado, así que el fallback no dispara `CHECKS_POLICY_CHANGED`; un cambio real de la configuración lo sigue disparando.
- En un repo privado el CI propio corre (y se paga) en cada push o PR; el workflow de checks sigue siendo la opción de una corrida por SHA.

## Espera en el servidor (`waitSeconds`)

`zana_checks_status` acepta `waitSeconds` (entero de 0 a 40; por defecto 0, que responde de inmediato como siempre). Con `waitSeconds > 0`, mientras el estado sea `PENDING` el servidor vuelve a leer los check runs cada 5 s hasta que el estado cambie o se cumpla el tiempo. **Lo recomendado es `waitSeconds: 30`**, en vez de sondear a mano llamada tras llamada.

- La espera nunca pasa del plazo de la tool: se corta 5 s antes de `ZANA_TOOL_DEADLINE_MS` (con los 45 s por defecto, el máximo real son 40 s) para dejar tiempo a las lecturas finales. Con un plazo de 5 s no hay espera.
- La respuesta agrega `waitedMs` (lo que esperó el servidor; 0 si no hizo falta). Si sigue `PENDING`, trae `next` con la indicación de volver a llamar con `waitSeconds: 30`.
- Si GitHub falla en una de las re-consultas, la espera termina con el último `PENDING` leído y la causa en `waitError`; un fallo en la primera lectura se informa como error, igual que antes.
- `SUCCESS`, `FAILURE` (con `failures[].logTail`) y `UNKNOWN` cortan la espera en el acto.
- Un valor fuera de rango responde `INVALID_WAIT`. Un `checkId` que no existe responde `UNKNOWN_CHECK`: hay que llamar `zana_checks_start`, o `zana_review_request`, que inicia los checks solo.


## CI específico por repositorio (opcional)

En el entorno **del servidor** (no en el código ni en herramientas del modelo):

~~~sh
ZANA_REPO_CHECKS_JSON='{"operador/frontend":{"workflow":"zana-node.yml","requiredChecks":["test","lint"]},"operador/backend":{"workflow":"zana-python.yml","requiredChecks":["pytest"]}}'
~~~

Ambos repositorios deben estar cubiertos por `ZANA_GITHUB_REPOS` (por nombre o con `owner/*`) y tener sus workflows instalados previamente por el operador. Los nombres de workflow son archivos, no rutas, y cada entrada debe contener exactamente `workflow` y `requiredChecks` (1 a 20 nombres distintos). Errores o repositorios desconocidos impiden iniciar el servidor. En ausencia de la variable, se mantiene el comportamiento global anterior.

`zana_checks_start` utiliza el workflow definido para el repositorio de la misión y `zana_checks_status` verifica los jobs correspondientes sobre el SHA exacto. Un cambio de nombre de workflow después del dispatch invalida ese checkId y exige iniciar otro. La configuración no otorga acceso a nuevos repositorios, no instala CI y no permite escribir `.github/workflows/**`.
