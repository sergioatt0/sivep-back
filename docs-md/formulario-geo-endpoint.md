# Dominio `formularioGeo` (formularios con georreferenciación)

Proxy autenticado a los endpoints de formularios con georreferenciación de SISDEP. SISDEP tiene una tabla por módulo (`formularioGeoPqrsd`, `formularioGeoOperativos`, `formularioGeoReiterativas` y `formularioGeoEstructuras`) y las rutas de detalle, edición y borrado llevan `:modulo`. SIVEP reenvía la respuesta del upstream tal cual al frontend, sin envolverla en `{ success, data }`.

Implementación: `src/app.ts` (bloque "Operativa — Formularios con georreferenciación (SIVEP)"). Entradas del índice: `GET /`. Tests: `tests/formulario-geo.test.js`.

## Resumen

| Atributo                 | Valor                                                                                   |
|--------------------------|-----------------------------------------------------------------------------------------|
| Métodos                  | `GET`, `POST`, `PATCH`, `DELETE`                                                        |
| Prefijo backend          | `/operativa/formularioGeo`                                                              |
| Upstream SISDEP          | `${SISDEP_BASE_URL}/api/operativa/formularioGeo`                                        |
| Módulos válidos          | `pqrsd`, `operativos`, `reiterativas`, `estructuras`                                    |
| Autenticación            | Header `x-access: <jwt>` en todas las rutas (obligatorio)                               |
| Validación de `modulo`   | Solo los cuatro módulos válidos; otro valor responde 400 local sin llamar a SISDEP       |
| Validación de `id`       | Debe ser numérico (regex `^\d+$`)                                                       |
| Timeout upstream         | 15 s                                                                                    |
| CORS                     | Sujeto a `ALLOWED_ORIGINS`                                                              |

## Rutas

| Método | Ruta SIVEP                                    | Ruta SISDEP                                          | Parámetros / body                                                                 |
|--------|-----------------------------------------------|------------------------------------------------------|-----------------------------------------------------------------------------------|
| GET    | `/operativa/formularioGeo`                    | `/api/operativa/formularioGeo`                       | Query: `modulo` (opcional), `idUsuario`, `fechaDesde`, `fechaHasta`. Se reenvía tal cual. |
| GET    | `/operativa/formularioGeo/paginated`          | `/api/operativa/formularioGeo/paginated`             | Query: `modulo` (requerido), `page`, `size`. Se reenvía tal cual.                 |
| GET    | `/operativa/formularioGeo/:modulo/:id`        | `/api/operativa/formularioGeo/{modulo}/{id}`         | `modulo` válido + `id` numérico. Sin query.                                       |
| POST   | `/operativa/formularioGeo`                    | `/api/operativa/formularioGeo`                       | JSON del formulario; `modulo` va en el body.                                      |
| PATCH  | `/operativa/formularioGeo/:modulo/:id`        | `/api/operativa/formularioGeo/{modulo}/{id}`         | `modulo` válido + `id` numérico + JSON.                                           |
| DELETE | `/operativa/formularioGeo/:modulo/:id`        | `/api/operativa/formularioGeo/{modulo}/{id}`         | `modulo` válido + `id` numérico.                                                  |

Reglas del proxy:

- `GET` sobre las rutas de lista reenvía `req.query` sin cambios. En la lista el `modulo` es opcional y lo valida SISDEP; en `/paginated` el `modulo` es requerido y lo valida SISDEP.
- En las rutas `/:modulo/:id`, SIVEP valida primero `modulo` contra la lista permitida y luego `id` con `requireNumericId`. Si `modulo` no es válido responde 400 sin llamar a SISDEP.
- `POST` y `PATCH` reenvían `req.body` tal cual (JSON ya soportado por `express.json` global); el proxy no añade ni descarta campos.
- `DELETE` no envía body.

## Orden de rutas en Express

`/paginated` se registra antes de `/:modulo/:id`. Express resuelve las rutas en orden de registro. Si `/:modulo/:id` se registrara primero, no habría captura directa de `/paginated` con dos segmentos, pero el orden correcto mantiene el contrato explícito y evita ambigüedades.

No cambiar el orden de este bloque.

## Campos

El contrato lo define SISDEP. Este proxy no valida ni transforma el body: los campos viajan tal cual. `id_usuario` nunca se envía en el body; SISDEP lo toma del token de la sesión.

| Campo | Tipo | Obligatorio | Módulo |
|-------|------|-------------|--------|
| `modulo` | texto (`pqrsd`, `operativos`, `reiterativas`, `estructuras`) | sí | todos |
| `fechaOperativo` | texto `yyyy-MM-dd` | sí | todos |
| `horaInicial` | texto `HH:MM` | sí | todos |
| `horaFinal` | texto `HH:MM` (mayor o igual que `horaInicial`) | sí | todos |
| `georeferenciacion` | objeto `{ lat, lng, source, accuracy }` | sí | todos |
| `codigo` | texto | no (SISDEP lo genera si falta) | todos |
| `usuario` | texto | no | todos |
| `resumen` | texto | no | todos |
| `ubicacion` | objeto (nomenclatura: `tipoVia1`, `numeroVia1`, `tipoVia2`, `numeroVia2`, `letraVia2`, `cardinalidad2`, `complemento`, `comuna`) | sí | `operativos`, `estructuras` |
| `radicado` | texto | sí | `pqrsd`, `reiterativas` |
| `procedimiento` | texto | sí | todos |
| `cantidad` | entero >= 1 | condicional | `pqrsd` (con `Sensibilizaciones`, `Incautación e Inventario` o `Desmonte de Modulos`) |
| `numerosActas` | texto | no | `pqrsd` |
| `hicisteOtroProcedimiento` | texto (`Sí` / `No`) | no | `pqrsd` |
| `otroProcedimiento` | texto | no | `pqrsd` |
| `habitantesCalleIntervenidos` | entero | no | `pqrsd` |
| `estructurasDesmontadas` | entero | no | `pqrsd` |
| `hallazgos` | texto | no | `pqrsd` |
| `numeroParticipantesEp` | entero | no | `pqrsd` |
| `responsable` | texto | sí en `reiterativas`; no en el resto | `pqrsd`, `reiterativas` |
| `otraEntidad` | texto | no | todos |
| `peso` | número > 0 | no | `estructuras` |
| `entidadesAcompanan` | lista de texto | no | todos |
| `desmonteEstructuras` | objeto `{ ubicacion, estructuras: [...] }` | no | `pqrsd` |
| `estructuras` | lista de `{ codigo, tipoEstructura, cantidad, pesoKg, descripcion }` | sí (al menos 1) | `estructuras` |
| `anexos` | lista de `{ idDocumento, nombre, tipoMime, tamanoBytes, enlace }` (máx. 6) | sí (3 a 6) en `reiterativas`; no en el resto | todos |

Reglas por módulo:

- `pqrsd`: exige `radicado` y `procedimiento`. Si el procedimiento es `Sensibilizaciones`, `Incautación e Inventario` o `Desmonte de Modulos`, exige `cantidad` entera >= 1.
- `operativos`: exige `procedimiento` y `ubicacion` con valores no vacíos en `tipoVia1`, `numeroVia1`, `tipoVia2`, `numeroVia2`, `letraVia2`, `cardinalidad2`, `complemento` y `comuna`.
- `reiterativas`: exige `radicado`, `procedimiento`, `responsable` y `anexos` con 3 a 6 elementos.
- `estructuras`: exige `procedimiento`, `ubicacion` (mismas reglas que `operativos`) y al menos una estructura con `tipoEstructura` no vacío y `cantidad` entera >= 1.
- `anexos`: máximo 6 en todos los módulos. Cada anexo exige `nombre` no vacío; `idDocumento`, `tipoMime`, `tamanoBytes` y `enlace` son opcionales.

Detalle de `georeferenciacion`: `lat` entre -90 y 90, `lng` entre -180 y 180 (el punto (0,0) no es válido), `source` opcional con `auto`, `map` o `manual`, `accuracy` opcional. Los campos que SISDEP agrega al responder son `id`, `idUsuario`, `creadoEn` y `actualizadoEn`.

## Anexos

Los anexos se suben antes de crear o editar el formulario, con `POST /archivos` (multipart con la parte `info` y la parte `file`):

- `folder`: `FormularioGeo`
- `path`: `archivos_uploaded/FormularioGeo`
- `esquema`: `sisdep_operativa`

La respuesta trae `idDocumento` (campo `archivos[].id`) y `nombreArchivo`. Después se leen con `GET /archivos/FormularioGeo/<nombreArchivo>`.

## Permisos en SISDEP

| Operación | Permiso exigido |
|-----------|-----------------|
| Leer (`GET`) | `solo_lectura` |
| Escribir o borrar (`POST`, `PATCH`, `DELETE`) | `operativa_sensibilizacion` |

## Ejemplos

Definir el token antes de los ejemplos:

```bash
TOKEN="<token devuelto por /login>"
```

### Listar formularios (con filtros)

```bash
curl -s "http://localhost:5001/operativa/formularioGeo?modulo=pqrsd&idUsuario=40&fechaDesde=2026-12-01&fechaHasta=2026-12-31" \
  -H "x-access: $TOKEN" \
  -H 'Accept: application/json'
```

### Listar paginado

```bash
curl -s "http://localhost:5001/operativa/formularioGeo/paginated?modulo=pqrsd&page=0&size=20" \
  -H "x-access: $TOKEN" \
  -H 'Accept: application/json'
```

### Detalle

```bash
curl -s "http://localhost:5001/operativa/formularioGeo/pqrsd/501" \
  -H "x-access: $TOKEN" \
  -H 'Accept: application/json'
```

### Crear

Body `pqrsd` mínimo válido (con `georeferenciacion`):

```bash
curl -s -X POST "http://localhost:5001/operativa/formularioGeo" \
  -H "x-access: $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{
    "modulo": "pqrsd",
    "fechaOperativo": "2026-12-29",
    "horaInicial": "08:00",
    "horaFinal": "10:00",
    "georeferenciacion": {
      "lat": 6.2518,
      "lng": -75.5683,
      "source": "auto",
      "accuracy": 5
    },
    "radicado": "RAD-2026-001",
    "procedimiento": "Sensibilizaciones",
    "cantidad": 2
  }'
```

### Editar

```bash
curl -s -X PATCH "http://localhost:5001/operativa/formularioGeo/pqrsd/501" \
  -H "x-access: $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{
    "resumen": "Jornada ajustada",
    "georeferenciacion": {
      "lat": 6.26,
      "lng": -75.57,
      "source": "manual",
      "accuracy": 8
    }
  }'
```

### Borrar

```bash
curl -s -X DELETE "http://localhost:5001/operativa/formularioGeo/pqrsd/501" \
  -H "x-access: $TOKEN"
```

## Respuestas

La forma de cada respuesta la define SISDEP. SIVEP no la modifica. Cada módulo usa su propia entidad:

| `modulo`       | Entidad en `entities`        |
|----------------|------------------------------|
| `pqrsd`        | `formularioGeoPqrsd`         |
| `operativos`   | `formularioGeoOperativos`    |
| `reiterativas` | `formularioGeoReiterativas`  |
| `estructuras`  | `formularioGeoEstructuras`   |

| Ruta                     | Código    | Forma del body (SISDEP)                                                     |
|--------------------------|-----------|-----------------------------------------------------------------------------|
| `GET /paginated`         | 200       | `{ "entities": { "formularioGeoPqrsd": { "<id>": { ...campos } } }, "name": "formularioGeoPqrsd", "totalCount": N, "totalPageCount": M }` |
| `GET` (lista)            | 200       | `{ "entities": { "formularioGeoPqrsd": { "<id>": { ...campos }, "<id2>": { ...campos } } } }` (varios ids) |
| `GET /:modulo/:id`       | 200       | `{ "entities": { "formularioGeoPqrsd": { "<id>": { ...campos } } } }`       |
| `POST`                   | 201 / 200 | `{ "entities": { "formularioGeoPqrsd": { "<id>": { ...campos } } } }`. 201 al crear; 200 si el `codigo` ya existe (devuelve el registro existente, sin duplicar). |
| `PATCH /:modulo/:id`     | 200       | `{ "entities": { "formularioGeoPqrsd": { "<id>": { ...campos } } } }`       |
| `DELETE /:modulo/:id`    | 200 / 204 | `{ "success": true, "id": <id> }` o 204 sin cuerpo según SISDEP.            |

La entidad mostrada corresponde a `modulo=pqrsd`; para los otros módulos cambia el nombre de la entidad según la tabla anterior. Cada nodo incluye los campos enviados más `id`, `idUsuario`, `creadoEn` y `actualizadoEn`.

Ejemplo de respuesta de un `POST` `pqrsd` (201):

```json
{
  "entities": {
    "formularioGeoPqrsd": {
      "15": {
        "id": 15,
        "codigo": "REC-PQRSD-20261229083000-A7K2M",
        "modulo": "pqrsd",
        "idUsuario": 223,
        "usuario": "ana.perez",
        "fechaOperativo": "2026-12-29",
        "horaInicial": "08:00",
        "horaFinal": "10:00",
        "georeferenciacion": {
          "lat": 6.2518,
          "lng": -75.5683,
          "source": "auto",
          "accuracy": 5.0
        },
        "radicado": "RAD-2026-001",
        "procedimiento": "Sensibilizaciones",
        "cantidad": 2,
        "creadoEn": "2026-12-29T08:31:04.12",
        "actualizadoEn": "2026-12-29T08:31:04.12"
      }
    }
  }
}
```

El shape exacto viene del serializador de SISDEP.

## Errores

| Código | Cuándo ocurre                                              | Body                                                                     |
|--------|------------------------------------------------------------|--------------------------------------------------------------------------|
| 400    | `modulo` fuera de la lista en `/:modulo/:id`               | `{ "success": false, "message": "Módulo inválido. Debe ser pqrsd, operativos, reiterativas o estructuras." }` |
| 400    | `id` no es numérico en `GET`, `PATCH` o `DELETE` con `/:modulo/:id` | `{ "success": false, "message": "ID inválido: debe ser numérico" }` |
| 400    | Regla de negocio incumplida (SISDEP)                       | El proxy reenvía el status y toma el texto de `errors[0].detail` o `errors[0].title`: `{ "success": false, "message": "<mensaje SISDEP>" }`. |
| 401    | Falta el header `x-access`                                 | `{ "success": false, "message": "Token no proporcionado" }`              |
| 401    | SISDEP responde 401 (sesión vencida)                       | `{ "success": false, "message": "<mensaje SISDEP>", "sesionVencida": true }` |
| 403    | SISDEP rechaza por permisos                                | `{ "success": false, "message": "<mensaje SISDEP>" }`                   |
| 404    | `id` inexistente en SISDEP                                 | `{ "success": false, "message": "<mensaje SISDEP>" }`                   |
| 500    | Error inesperado en el proxy                               | `{ "success": false, "message": "Error interno del proxy" }`             |
| 504    | SISDEP no responde (timeout de 15 s)                       | `{ "success": false, "message": "El servidor remoto no respondió" }`     |

El mensaje de SISDEP se toma de `errors[0].detail`, de `errors[0].title` o de `message`. Si no hay ninguno, el mensaje es `Error en el servidor remoto`.

## Campo `codigo` e idempotencia

- **Campo `codigo`**: es opcional en el body. Si falta, SISDEP lo genera con el formato `REC-<PQRSD|OP|REIT|EST>-<yyyyMMddHHmmss>-<5 alfanuméricos>`. SIVEP no agrega ni normaliza `codigo`: lo reenvía tal cual si el cliente lo envía y devuelve intacto el valor que responde SISDEP.
- **Idempotencia la aplica SISDEP por `codigo`**, no el proxy:
  - El mismo `POST` con el mismo `codigo` responde 200 con el registro existente y no crea un duplicado. El primer alta responde 201.
  - El proxy reenvía el request y la respuesta tal cual, sin deduplicar ni reintentar. No hay `Idempotency-Key` ni control local de duplicados en SIVEP.
  - Si el cliente no envía `codigo`, SISDEP lo genera y no hay idempotencia por reintento: un segundo `POST` idéntico crea otro registro. Para reintentar sin duplicar, enviar el mismo `codigo`.
  - `PATCH` es idempotente si se reenvía el mismo conjunto de campos. `DELETE` deja el registro borrado; un segundo intento puede responder 404. `GET` no tiene efectos secundarios.

## Autenticación

Todas las rutas exigen el header `x-access` con el JWT de `POST /login`.

| Caso                                    | Respuesta                                                              |
|-----------------------------------------|------------------------------------------------------------------------|
| Falta el header `x-access`              | 401 local, sin llamar a SISDEP.                                        |
| SISDEP responde 401 (token vencido)     | Se copia el código y se agrega `"sesionVencida": true` al body.        |
| SISDEP responde 403 (sin permiso)       | 403 con el mensaje de SISDEP. No lleva `sesionVencida`.                |

El JWT se reenvía a SISDEP en el header `x-access`.

## Variables de entorno relevantes

| Variable          | Descripción                                                  |
|-------------------|--------------------------------------------------------------|
| `SISDEP_BASE_URL` | Base URL del API SISDEP (sin slash final).                   |
| `ALLOWED_ORIGINS` | Lista de orígenes permitidos por CORS, separados por coma.   |

## Fuentes

- Implementación SIVEP: `src/app.ts` (bloque "Operativa — Formularios con georreferenciación (SIVEP)").
- Pruebas SIVEP: `tests/formulario-geo.test.js`.
- Contrato SISDEP: `sisdep-back/docs-md/formulario-geo-endpoint.md`.
- Rutas SISDEP: `/api/operativa/formularioGeo` (lista), `/api/operativa/formularioGeo/paginated`, `/api/operativa/formularioGeo/:modulo/:id`, alta, edición y borrado.
