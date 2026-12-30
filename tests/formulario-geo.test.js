'use strict';

// IMPORTANTE: estas vars deben fijarse antes de require('../dist/app.js')
// porque app.ts las lee a nivel de módulo.
process.env.NODE_ENV = 'test';
process.env.ALLOWED_ORIGINS = 'http://localhost:3000';

const { test, before, after, beforeEach, describe } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const TOKEN = 'tok-formulario-geo';
const PREFIJO = '/api/operativa/formularioGeo';

const MODULOS = ['pqrsd', 'operativos', 'reiterativas', 'estructuras'];
const ENTIDAD_POR_MODULO = {
  pqrsd: 'formularioGeoPqrsd',
  operativos: 'formularioGeoOperativos',
  reiterativas: 'formularioGeoReiterativas',
  estructuras: 'formularioGeoEstructuras'
};

const REGISTRO = {
  id: 501,
  idUsuario: 40,
  modulo: 'pqrsd',
  codigo: 'REC-PQRSD-20261229083000-A7K2M',
  fechaOperativo: '2026-12-29',
  horaInicial: '08:00',
  horaFinal: '10:00',
  georeferenciacion: { lat: 6.2518, lng: -75.5683, source: 'auto', accuracy: 5 },
  radicado: 'RAD-2026-001',
  procedimiento: 'Sensibilizaciones',
  cantidad: 2
};

const entidad = (modulo, registro) => ({
  entities: { [ENTIDAD_POR_MODULO[modulo]]: { [registro.id]: registro } }
});

const LISTA = entidad('pqrsd', REGISTRO);
const PAGINA = {
  entities: { formularioGeoPqrsd: { 501: REGISTRO } },
  name: 'formularioGeoPqrsd',
  totalCount: 1,
  totalPageCount: 1
};

// Mock de SISDEP: registra método, ruta, query, headers y body JSON.
function startSisdepMock() {
  return new Promise((resolve) => {
    let respuestaDelete = 'sin-cuerpo'; // 'sin-cuerpo' (204) | 'con-cuerpo' (202 + JSON)
    const requests = [];

    const server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        let body = null;
        if (raw) {
          try { body = JSON.parse(raw); } catch { body = raw; }
        }
        const url = new URL(req.url, 'http://x');
        requests.push({
          method: req.method,
          path: url.pathname,
          query: Object.fromEntries(url.searchParams),
          headers: req.headers,
          body
        });

        const ok = (status, json) => {
          res.statusCode = status;
          if (json === undefined) return res.end();
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(json));
        };

        if (req.headers['x-access'] === 'vencido') {
          return ok(401, { errors: [{ title: 'Sin acceso', detail: 'Token vencido' }] });
        }

        const p = url.pathname;

        if (p === `${PREFIJO}/paginated` && req.method === 'GET') {
          return ok(200, PAGINA);
        }
        if (p === PREFIJO && req.method === 'GET') {
          return ok(200, LISTA);
        }
        if (p === PREFIJO && req.method === 'POST') {
          const modulo = MODULOS.includes(body?.modulo) ? body.modulo : 'pqrsd';
          if (body?.codigo === 'COD-REPETIDO') {
            return ok(200, entidad(modulo, { ...REGISTRO, ...body, id: 501, modulo }));
          }
          return ok(201, entidad(modulo, { id: 601, ...(body || {}), modulo }));
        }
        const m = p.match(/^\/api\/operativa\/formularioGeo\/(pqrsd|operativos|reiterativas|estructuras)\/(\d+)$/);
        if (m) {
          const modulo = m[1];
          const id = Number(m[2]);
          if (id === 999) return ok(404, { errors: [{ title: 'No encontrado', detail: 'Formulario no encontrado' }] });
          if (req.method === 'GET') return ok(200, entidad(modulo, { ...REGISTRO, id, modulo }));
          if (req.method === 'PATCH') {
            return ok(200, entidad(modulo, { ...REGISTRO, ...(body || {}), id, modulo }));
          }
          if (req.method === 'DELETE') {
            return respuestaDelete === 'con-cuerpo' ? ok(202, { id }) : ok(204, undefined);
          }
        }

        return ok(404, { message: 'Ruta mock no reconocida: ' + req.method + ' ' + url.pathname });
      });
    });

    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        port: server.address().port,
        requests,
        clear: () => { requests.length = 0; },
        setDeleteResponse: (r) => { respuestaDelete = r; }
      });
    });
  });
}

function httpRequest(port, method, path, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const data = body !== undefined ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request({
      host: '127.0.0.1', port, path, method,
      headers: { ...headers, ...(data ? { 'Content-Length': data.length, 'Content-Type': 'application/json' } : {}) }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed;
        try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = raw; }
        resolve({ status: res.statusCode, body: parsed, texto: raw });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

describe('Formularios con georreferenciación (proxy a SISDEP)', () => {
  let sisdep;
  let appServer;
  let port;
  const llamadas = (metodo, ruta) => sisdep.requests.filter((r) => r.method === metodo && r.path === ruta);

  before(async () => {
    sisdep = await startSisdepMock();
    process.env.SISDEP_BASE_URL = `http://127.0.0.1:${sisdep.port}`;
    const { app } = require('../dist/app.js');
    appServer = app.listen(0, '127.0.0.1');
    await new Promise((r) => appServer.once('listening', r));
    port = appServer.address().port;
  });
  beforeEach(() => {
    sisdep.clear();
    sisdep.setDeleteResponse('sin-cuerpo');
  });
  after(async () => {
    appServer.closeAllConnections?.();
    await new Promise((r) => appServer.close(r));
    await new Promise((r) => sisdep.server.close(r));
  });

  describe('Índice y autenticación', () => {
    test('GET / lista el bloque de formularioGeo con ruta por módulo', async () => {
      const { status, body } = await httpRequest(port, 'GET', '/');
      assert.equal(status, 200);
      const entrada = body.endpoints.find((e) => e.path === '/operativa/formularioGeo[/:modulo/:id]');
      assert.ok(entrada, 'el índice debe incluir /operativa/formularioGeo[/:modulo/:id]');
      assert.equal(entrada.method, 'GET|POST|PATCH|DELETE');
      assert.match(entrada.description, /georreferenci/i);
    });

    const RUTAS_PROTEGIDAS = [
      ['GET', '/operativa/formularioGeo/paginated'],
      ['GET', '/operativa/formularioGeo'],
      ['GET', '/operativa/formularioGeo/pqrsd/501'],
      ['POST', '/operativa/formularioGeo'],
      ['PATCH', '/operativa/formularioGeo/pqrsd/501'],
      ['DELETE', '/operativa/formularioGeo/pqrsd/501']
    ];

    for (const [metodo, ruta] of RUTAS_PROTEGIDAS) {
      test(`${metodo} ${ruta} sin x-access responde 401 Token no proporcionado`, async () => {
        const body = metodo === 'POST' || metodo === 'PATCH' ? {} : undefined;
        const { status, body: respuesta } = await httpRequest(port, metodo, ruta, {}, body);
        assert.equal(status, 401);
        assert.equal(respuesta.success, false);
        assert.equal(respuesta.message, 'Token no proporcionado');
        assert.equal(sisdep.requests.length, 0);
      });
    }
  });

  describe('Consultas', () => {
    test('GET lista reenvía la query (modulo, idUsuario, fechas) y hace passthrough del 200', async () => {
      const query = 'modulo=pqrsd&idUsuario=40&fechaDesde=2026-10-01&fechaHasta=2026-10-31';
      const { status, body } = await httpRequest(port, 'GET', `/operativa/formularioGeo?${query}`, { 'x-access': TOKEN });
      assert.equal(status, 200);
      assert.deepEqual(body, LISTA);

      const ultimo = llamadas('GET', PREFIJO)[0];
      assert.ok(ultimo, 'debe llamar al upstream');
      assert.equal(ultimo.headers['x-access'], TOKEN);
      assert.deepEqual(ultimo.query, {
        modulo: 'pqrsd',
        idUsuario: '40',
        fechaDesde: '2026-10-01',
        fechaHasta: '2026-10-31'
      });
    });

    test('GET /paginated reenvía modulo, page y size y no se confunde con /:modulo/:id', async () => {
      const { status, body } = await httpRequest(port, 'GET', '/operativa/formularioGeo/paginated?modulo=pqrsd&page=1&size=10', { 'x-access': TOKEN });
      assert.equal(status, 200);
      assert.deepEqual(body, PAGINA);

      assert.equal(sisdep.requests.length, 1);
      const ultimo = llamadas('GET', `${PREFIJO}/paginated`)[0];
      assert.ok(ultimo, 'debe llegar a /paginated');
      assert.equal(ultimo.headers['x-access'], TOKEN);
      assert.deepEqual(ultimo.query, { modulo: 'pqrsd', page: '1', size: '10' });
    });

    for (const modulo of MODULOS) {
      test(`GET /:modulo/:id con modulo=${modulo} reenvía a /api/operativa/formularioGeo/${modulo}/501`, async () => {
        const { status, body } = await httpRequest(port, 'GET', `/operativa/formularioGeo/${modulo}/501`, { 'x-access': TOKEN });
        assert.equal(status, 200);
        assert.deepEqual(body, entidad(modulo, { ...REGISTRO, id: 501, modulo }));

        const ultimo = llamadas('GET', `${PREFIJO}/${modulo}/501`)[0];
        assert.ok(ultimo, `debe llamar a ${PREFIJO}/${modulo}/501`);
        assert.equal(ultimo.headers['x-access'], TOKEN);
      });
    }

    const RUTAS_MODULO_INVALIDO = [
      ['GET', '/operativa/formularioGeo/invalido/501'],
      ['PATCH', '/operativa/formularioGeo/sensibilizacion/501'],
      ['DELETE', '/operativa/formularioGeo/invalido/501']
    ];

    for (const [metodo, ruta] of RUTAS_MODULO_INVALIDO) {
      test(`${metodo} ${ruta} responde 400 por módulo inválido y no llama a SISDEP`, async () => {
        const body = metodo === 'PATCH' ? {} : undefined;
        const { status, body: respuesta } = await httpRequest(port, metodo, ruta, { 'x-access': TOKEN }, body);
        assert.equal(status, 400);
        assert.equal(respuesta.success, false);
        assert.equal(respuesta.message, 'Módulo inválido. Debe ser pqrsd, operativos, reiterativas o estructuras.');
        assert.equal(sisdep.requests.length, 0);
      });
    }

    const RUTAS_ID_INVALIDO = [
      ['GET', '/operativa/formularioGeo/pqrsd/abc'],
      ['PATCH', '/operativa/formularioGeo/pqrsd/abc'],
      ['DELETE', '/operativa/formularioGeo/pqrsd/abc']
    ];

    for (const [metodo, ruta] of RUTAS_ID_INVALIDO) {
      test(`${metodo} ${ruta} responde 400 ID inválido y no llama a SISDEP`, async () => {
        const body = metodo === 'PATCH' ? {} : undefined;
        const { status, body: respuesta } = await httpRequest(port, metodo, ruta, { 'x-access': TOKEN }, body);
        assert.equal(status, 400);
        assert.equal(respuesta.success, false);
        assert.equal(respuesta.message, 'ID inválido: debe ser numérico');
        assert.equal(sisdep.requests.length, 0);
      });
    }
  });

  describe('Escrituras', () => {
    test('POST hace passthrough del 201, reenvía el body con modulo y responde entities.formularioGeoPqrsd', async () => {
      const nuevo = {
        modulo: 'pqrsd',
        fechaOperativo: '2026-12-29',
        horaInicial: '08:00',
        horaFinal: '10:00',
        georeferenciacion: { lat: 6.2518, lng: -75.5683, source: 'auto', accuracy: 5 },
        radicado: 'RAD-2026-001',
        procedimiento: 'Sensibilizaciones',
        cantidad: 2
      };
      const { status, body } = await httpRequest(port, 'POST', '/operativa/formularioGeo', { 'x-access': TOKEN }, nuevo);
      assert.equal(status, 201);
      assert.ok(body.entities.formularioGeoPqrsd['601']);
      assert.equal(body.entities.formularioGeoPqrsd['601'].modulo, 'pqrsd');

      const ultimo = llamadas('POST', PREFIJO)[0];
      assert.ok(ultimo);
      assert.equal(ultimo.headers['x-access'], TOKEN);
      assert.match(ultimo.headers['content-type'], /application\/json/);
      assert.deepEqual(ultimo.body, nuevo);
    });

    test('POST con codigo repetido hace passthrough del 200 con el registro existente', async () => {
      const repetido = {
        modulo: 'pqrsd',
        codigo: 'COD-REPETIDO',
        radicado: 'RAD-2026-001',
        procedimiento: 'Sensibilizaciones',
        cantidad: 2
      };
      const { status, body } = await httpRequest(port, 'POST', '/operativa/formularioGeo', { 'x-access': TOKEN }, repetido);
      assert.equal(status, 200);
      assert.equal(body.entities.formularioGeoPqrsd['501'].id, 501);
      assert.equal(body.entities.formularioGeoPqrsd['501'].codigo, 'COD-REPETIDO');

      const ultimo = llamadas('POST', PREFIJO)[0];
      assert.ok(ultimo);
      assert.deepEqual(ultimo.body, repetido);
    });

    test('PATCH /:modulo/:id hace passthrough del 200 y reenvía el body', async () => {
      const cambios = { resumen: 'Jornada ajustada', georeferenciacion: { lat: 6.26, lng: -75.57, source: 'manual', accuracy: 8 } };
      const { status, body } = await httpRequest(port, 'PATCH', '/operativa/formularioGeo/reiterativas/501', { 'x-access': TOKEN }, cambios);
      assert.equal(status, 200);
      assert.deepEqual(body, entidad('reiterativas', { ...REGISTRO, ...cambios, id: 501, modulo: 'reiterativas' }));

      const ultimo = llamadas('PATCH', `${PREFIJO}/reiterativas/501`)[0];
      assert.ok(ultimo);
      assert.equal(ultimo.headers['x-access'], TOKEN);
      assert.deepEqual(ultimo.body, cambios);
    });

    test('DELETE /:modulo/:id hace passthrough del 202 con el body del upstream', async () => {
      sisdep.setDeleteResponse('con-cuerpo');
      const { status, body } = await httpRequest(port, 'DELETE', '/operativa/formularioGeo/estructuras/501', { 'x-access': TOKEN });
      assert.equal(status, 202);
      assert.deepEqual(body, { id: 501 });

      const ultimo = llamadas('DELETE', `${PREFIJO}/estructuras/501`)[0];
      assert.ok(ultimo);
      assert.equal(ultimo.headers['x-access'], TOKEN);
    });

    test('DELETE /:modulo/:id propaga el 204 sin cuerpo del upstream', async () => {
      const { status, texto } = await httpRequest(port, 'DELETE', '/operativa/formularioGeo/operativos/501', { 'x-access': TOKEN });
      assert.equal(status, 204);
      assert.equal(texto, '');
      assert.ok(llamadas('DELETE', `${PREFIJO}/operativos/501`)[0]);
    });
  });

  describe('Errores del upstream', () => {
    test('un 401 de SISDEP se propaga con sesionVencida', async () => {
      const { status, body } = await httpRequest(port, 'GET', '/operativa/formularioGeo/paginated?modulo=pqrsd&page=0&size=10', { 'x-access': 'vencido' });
      assert.equal(status, 401);
      assert.equal(body.success, false);
      assert.equal(body.sesionVencida, true);
      assert.equal(body.message, 'Token vencido');
    });

    test('un 404 de SISDEP se propaga con su mensaje y sin sesionVencida', async () => {
      const { status, body } = await httpRequest(port, 'GET', '/operativa/formularioGeo/pqrsd/999', { 'x-access': TOKEN });
      assert.equal(status, 404);
      assert.equal(body.success, false);
      assert.equal(body.message, 'Formulario no encontrado');
      assert.equal(body.sesionVencida, undefined);
    });
  });
});
