import dotenv from 'dotenv';
import http from 'http';
import express, {NextFunction, Request, Response} from 'express';
import axios, { AxiosRequestConfig } from 'axios';
import cors from 'cors';
import path from 'path';
const app = express();

interface PersonaResponse {
  nombres: string;
  apellidos: string;
  tipoDocumento: string;
  documento: string;
  biometricData?: {
    image?: string;
  };
  actividadEconomicaActual: string;
  claseVenta: string;
  solicitudDeAutorizacion?: {
    fechaFinal?: string;
    radicadoMercurio?: string;
  }[];
}

// This ensures that we do not overwrite NODE_ENV if it is already defined
if (!process.env.NODE_ENV) {
  console.warn("NODE_ENV no está definido. Se usará 'development' como valor predeterminado.");
  process.env.NODE_ENV = 'development';
}

// Configure dotenv according to the environment
if (process.env.NODE_ENV === 'development') {
  // quiet: dotenv 17 imprime un banner promocional en cada arranque; sin esto
  // queda en los logs del contenedor.
  dotenv.config({ path: path.resolve(__dirname, '../.env.development.local'), quiet: true });
  console.log("Entorno de desarrollo configurado.");
} else if (process.env.NODE_ENV === 'production') {
  // .env is not loaded in production, since AWS takes care of the environment variables
  console.log("Entorno de producción configurado.");
} else {
  console.warn("Entorno desconocido. No se cargaron configuraciones específicas.");
}

// Detect the environment (production or development)
const isProduction = process.env.NODE_ENV === 'production';
const port = isProduction ? Number(process.env.PORT) || 8080 : 5001;

/** Recorta las barras finales sin expresiones regulares: recorrido lineal, sin backtracking. */
function sinBarrasFinales(url: string): string {
  let fin = url.length;
  while (fin > 0 && url[fin - 1] === '/') fin--;
  return url.slice(0, fin);
}

const sisdepBaseUrl = sinBarrasFinales(process.env.SISDEP_BASE_URL || 'https://www.medellin.gov.co/sisdep/back');

function buildImageAllowedOrigins(sisdepBase: string): string[] {
  const defaults = 'https://www.medellin.gov.co,https://medellin.gov.co';
  const origins = new Set<string>();

  for (const entrada of (process.env.IMAGE_ALLOWED_ORIGINS || defaults).split(',')) {
    const limpia = entrada.trim();
    if (!limpia) continue;
    try {
      // Se guarda el origen normalizado (esquema + host + puerto). Si la entrada
      // trae ruta se ignora: la comparacion es por origen, no por prefijo.
      origins.add(new URL(limpia).origin);
    } catch {
      // Entrada mal formada: se descarta en vez de admitirla a ciegas.
    }
  }

  try {
    origins.add(new URL(sisdepBase).origin);
  } catch {
    // SISDEP_BASE_URL inválida: solo se usan los orígenes del env.
  }

  return [...origins];
}

/**
 * Decide si el proxy de imagenes puede ir a esta URL.
 *
 * Antes se comparaba con `startsWith` sobre la cadena, y eso deja pasar dominios
 * ajenos que apenas comparten el prefijo:
 *
 *   https://medellin.gov.co.otro-dominio/x.png   -> host real: medellin.gov.co.otro-dominio
 *   https://medellin.gov.co@otro-dominio/x.png   -> host real: otro-dominio
 *
 * Importa porque el handler reenvia el `x-access` de quien llama en la cabecera:
 * una URL asi se lleva el token del usuario a un servidor ajeno.
 *
 * Se compara el origen ya parseado, que es lo unico que no se puede disfrazar.
 */
function esImagenPermitida(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }

  // Solo http/https: descarta file:, data:, gopher: y demas esquemas.
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;

  // Credenciales embebidas: el host real es el de despues de la arroba.
  if (parsed.username || parsed.password) return false;

  return imageAllowedOrigins.includes(parsed.origin);
}

const imageAllowedOrigins = buildImageAllowedOrigins(sisdepBaseUrl);

// Middleware for handling JSON data and forms
// Express 5 cambio el parser de query de 'extended' a 'simple'. Este backend
// reenvia req.query tal cual a SISDEP en casi todos los endpoints, asi que se deja
// el comportamiento de Express 4 para que ningun filtro cambie de forma en el camino.
app.set('query parser', 'extended');

app.use(express.json({ limit: "10mb" })); // 📌 Permite JSON grande (Base64)
app.use(express.urlencoded({ extended: true, limit: "10mb" })); // 📌 Permite datos codificados en URLs

// This line is similar to the above code
const allowedOrigins = process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',') : [];

// CORS configuration options
const corsOptions = {
  origin: (origin: string | undefined, callback: (err: Error | null, allow: boolean) => void) => {

    // Allow requests from allowed or no origins (eg. Postman)
    if (!origin || allowedOrigins.includes(origin)) {
      callback(null, true);
    } else {
      callback(new Error("Origen no permitido por CORS"), false);  // Reject the request by Cors
    }
  },
  methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],  // Allowed HTTP methods
  allowedHeaders: ["Content-Type", 'x-access', 'Accept'],
  credentials: true,// Allowed HTTP headers
};

app.use((_req: Request, res: Response, next: NextFunction) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  if (isProduction) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

app.use(cors(corsOptions));

// Routes
app.get('/', (req: Request, res: Response) => {
  res.json({
    message: 'API SIVEP funcionando correctamente',
    status: 'success',
    endpoints: [
      {
        method: "GET",
        path: "/",
        description: "Información sobre los endpoints disponibles en la API."
      },
      {
        method: "GET",
        path: "/proxy-image?url=",
        description: "Proxy para imágenes que valida dominios permitidos y requiere autenticación."
      },
      {
        method: "POST",
        path: "/login",
        description: "Autenticación contra SISDEP (username y password). Devuelve token, usuario, si es temporal, su fecha de vencimiento y cuándo vence la sesión."
      },
      {
        method: "PATCH",
        path: "/usuario/password",
        description: "Cambia la contraseña del usuario de la sesión (SISDEP exige una clave segura), requiere token."
      },
      {
        method: "GET",
        path: "/recuperar/:documento",
        description: "Solicita el correo de recuperación de contraseña de SISDEP."
      },
      {
        method: "GET",
        path: "/operativa/sensibilizacion",
        description: "Lista sensibilizaciones con filtros (idSectorInterno, idPersona, idTareaOperativa, numeroSerie, esNn, completo, fechas). También /paginated."
      },
      {
        method: "GET",
        path: "/operativa/sensibilizacion/:id",
        description: "Detalle: sensibilización, puesto de venta, titular y fichas formal/informal en una sola llamada."
      },
      {
        method: "POST",
        path: "/operativa/sensibilizacion",
        description: "Crea una sensibilización con ventero o sin ventero (NN, exige territorio). idUsuario sale de la sesión."
      },
      {
        method: "PATCH",
        path: "/operativa/sensibilizacion/:id",
        description: "Edita, completa o asigna vendedor. Verifica el permiso de escritura del grupo y envía el registro completo."
      },
      {
        method: "POST/PATCH",
        path: "/operativa/sensibilizacion/:id/formal | /informal",
        description: "Crea o edita la ficha de formales o de informales."
      },
      {
        method: "GET",
        path: "/operativa/sensibilizacion/:id/historial",
        description: "Bitácora de cambios de la sensibilización."
      },
      {
        method: "GET|POST|PATCH|DELETE",
        path: "/operativa/reconocimientoIncautacion[/:id]",
        description: "CRUD de reconocimientos de incautación: lista (también /paginated) y detalle por /:id; alta, edición y borrado. Datos: elementos incautados, señales de reconocimiento, usuario de la diligencia e id de persona."
      },
      {
        method: "POST|PATCH|DELETE",
        path: "/operativa/actaInventario[/:id]",
        description: "Acta de inventario: serial único, PDF (pdfActa), esNn, dirección de incautación, funcionario que acompaña y enlace al reconocimiento por idReconocimientoIncautacion. Lista en /paginated y /stream; alta y edición multipart (parte 'info' + archivo)."
      },
      {
        method: "GET|POST|PATCH|DELETE",
        path: "/operativa/formularioGeo[/:modulo/:id]",
        description: "Formularios con georreferenciación por módulo (pqrsd, operativos, reiterativas, estructuras): lista (también /paginated), detalle, alta, edición y borrado. Proxy a SISDEP."
      },
      {
        method: "GET",
        path: "/operativa/sectorInterno",
        description: "Territorios."
      },
      {
        method: "GET",
        path: "/dominios/tipoSensibilizacion | actividadProhibida | sitioProhibido | claseVenta",
        description: "Catálogos del formulario de sensibilización."
      },
      {
        method: "GET",
        path: "/ventero/:id/puesto",
        description: "Puesto de venta (datos_venta) de un ventero."
      },
      {
        method: "POST|PATCH",
        path: "/ventero/datosVenta[/:id]",
        description: "Puesto de venta (datos_venta) de un ventero: crear/actualizar (incluye idDireccion)."
      },
      {
        method: "GET",
        path: "/archivos?modulo=&idModulo= y /archivos/:id",
        description: "Archivos de un registro (fotos, firmas) y ficha de un archivo."
      },
      {
        method: "GET",
        path: "/ventero-completo/:id",
        description: "Obtiene información combinada de ventero y persona para un ID específico, requiere token de autenticación."
      },
      {
        method: "GET",
        path: "/ventero/:id/expediente",
        description: "Obtiene el expediente completo del ventero (ventero, persona, dirección, datos de venta) desde SISDEP, requiere token de autenticación."
      },
      {
        method: "GET",
        path: "/ventero-por-documento/:documento",
        description: "Busca un ventero por número de documento usando SISDEP, requiere token de autenticación."
      },
      {
        method: "GET|POST|PATCH|DELETE",
        path: "/dominios/tipoReporteSivep[/:id]",
        description: "CRUD del catálogo de prioridades de Reporte SIVEP (1=Grave, 2=Media, 3=Baja, 4=En prioridad). Proxy a SISDEP."
      },
      {
        method: "GET|POST|PATCH|DELETE",
        path: "/social/reporteSivep[/:id]",
        description: "CRUD de reportes SIVEP sobre venteros. Incluye GET /paginated con query params estándar. Proxy a SISDEP."
      },
      {
        method: "POST",
        path: "/archivos",
        description: "Sube foto/firma a SISDEP (multipart con partes 'info' y 'file'). Devuelve { archivos: [{ id, fullPath, ... }] }."
      },
      {
        method: "GET",
        path: "/archivos/:folder/:filename",
        description: "Descarga binaria de un archivo guardado en SISDEP, requiere token. Stream passthrough."
      },
      {
        method: "GET",
        path: "/archivos/evidencias-oferta/:idOferta/:filename",
        description: "Descarga una evidencia de oferta institucional (carpeta anidada por idOferta). Requiere token. Stream passthrough."
      },
      {
        method: "GET",
        path: "/dominios/{municipio|comuna|barrio|nomenclaturaVial|orientacion}",
        description: "Catálogos maestros usados para construir direcciones. Proxy a SISDEP."
      },
      {
        method: "POST",
        path: "/general/direccion/validar",
        description: "Valida si una dirección ya existe en SISDEP antes de crearla. Devuelve `existe`, `id` y `similares`."
      },
      {
        method: "GET|POST|PATCH",
        path: "/general/direccion[/:id]",
        description: "CRUD de direcciones estructuradas (intersección de vías + barrio/comuna/municipio + geolocalización)."
      },
      {
        method: "GET",
        path: "/general/direccionCompleta/{paginated|count|excel}",
        description: "Listado enriquecido de direcciones con nombres de barrio/comuna/municipio resueltos."
      },
      {
        method: "GET",
        path: "/regulaciones/autorizacion",
        description: "Busca autorizaciones (con datos del ventero) por radicado mercurio. Filtros por query params: ?radicadoMercurio= (exacto), ?contains= (parcial), ?documento=, ?fechaInicial__gte=. Proxy a la vista SolicitudAutorizacionReporte de SISDEP."
      },
      {
        method: "GET|POST|PATCH|DELETE",
        path: "/social/oferta[/:id]",
        description: "Oferta institucional FO-GGOL-015 v5: lista (también /paginated), detalle, alta, edición y borrado. Incluye GET /prellenado/:idVentero. Proxy a SISDEP (módulos solo_lectura/social_ofertas y social_registro_ventero en el prellenado)."
      },
      {
        method: "GET|POST|PATCH|DELETE",
        path: "/social/necesidad[/:id]",
        description: "Necesidad asociada a la oferta institucional: lista (también /paginated), detalle, alta, edición y borrado. Proxy a SISDEP (módulo personas)."
      },
      {
        method: "GET|POST|PATCH|DELETE",
        path: "/social/participanteOferta[/:id]",
        description: "Participante y seguimiento de la oferta institucional: lista (también /paginated), detalle, alta, edición y borrado. Proxy a SISDEP."
      },
      {
        method: "GET|POST",
        path: "/social/evidenciasOferta[/:id]",
        description: "Evidencias de la oferta institucional: lista (también /paginated), detalle y alta multipart (parte 'info' + archivo). Sin edición ni borrado: SISDEP las rechaza."
      },
      {
        method: "GET",
        path: "/dominios/{tipoOferta|tipoNecesidad|tipoConocimiento|tipoEvidencia|nacionalidad|parentesco|ocupacion|escolaridad|estadoCivil|sexo|tipoDocumento|programaOEntidad|remisionOferta}",
        description: "Catálogos del formulario de oferta institucional. Proxy a SISDEP."
      },
      {
        method: "POST",
        path: "/social/reportes/reporteOfertasInstitucionalesIndex/excel",
        description: "Reporte Excel de ofertas institucionales (body JSON con los ids). Reenvía content-type y content-disposition. Stream passthrough."
      }
    ]
  });
});

const asyncHandler = (fn: Function) => {
  return (req: Request, res: Response, next: NextFunction) => {
    return Promise.resolve(fn(req, res, next)).catch(next);
  };
};

const proxyImageHandler = asyncHandler(async (req: Request, res: Response) => {
  const authToken = req.headers['x-access'];
  const imageUrl = req.query.url as string;

  // 1. Strong validations
  if (!authToken) {
    return res.status(401).json({
      success: false,
      message: 'Token de autenticación requerido'
    });
  }

  if (!imageUrl) {
    return res.status(400).json({
      success: false,
      message: 'Parámetro URL requerido'
    });
  }

  // 2. Allow only specific domains
  if (!esImagenPermitida(imageUrl)) {
    return res.status(403).json({
      success: false,
      message: 'Dominio no permitido'
    });
  }

  try {
    // 3. Axios configuration and timeout
    const axiosConfig: AxiosRequestConfig = {
      responseType: 'arraybuffer',
      timeout: 10000,
      headers: {
        'x-access': Array.isArray(authToken) ? authToken[0] : authToken,
        'Accept': 'image/*'
      },
      validateStatus: () => true // Para manejar todos los estados manualmente
    };

    // 4. Get the image using Axios
    const response = await axios.get(imageUrl, axiosConfig);

    // 5. Validate response status and content type
    if (response.status !== 200) {
      return res.status(response.status).json({
        success: false,
        message: `Error ${response.status} al obtener la imagen`
      });
    }

    const contentType = response.headers['content-type'] as string | undefined;
    if (!contentType?.startsWith('image/')) {
      return res.status(400).json({
        success: false,
        message: 'El recurso no es una imagen válida'
      });
    }

    // 6. Configure response headers
    res.set({
      'Content-Type': contentType,
      'Content-Length': response.headers['content-length'],
      'Cache-Control': 'public, max-age=3600'
    });

    // 7. Send the image data
    res.send(response.data);

  } catch (error: any) {
    console.error('Error en proxy-image:', error?.message);

    if (error.code === 'ECONNABORTED') {
      return res.status(504).json({
        success: false,
        message: 'Timeout al conectar con el servidor de imágenes'
      });
    }

    res.status(500).json({
      success: false,
      message: 'Error interno del servidor',
      details: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
});

app.get('/proxy-image', proxyImageHandler);
app.get('/api/proxy-image', proxyImageHandler);

interface LoginCredentials {
  username: string;
  password: string;
}

interface ExternalLoginResponse {
  status: string;
  idGrupo: number;
  token: string;
  idUser: number;
}

interface UserDetailsResponse {
  entities: {
    usuario: {
      [key: number]: {
        id: number;
        nombre: string;
        apellido: string;
        email: string;
        esActivo: boolean;
        idGrupo: number;
        esTemporal?: boolean;
        fechaVencimiento?: string | null;
      };
    };
  };
}

/**
 * Login contra SISDEP. SIVEP no valida contraseñas: las valida SISDEP (Argon2id
 * + pepper con migración desde bcrypt, LDAP para quien no tiene clave local,
 * usuario activo con grupo y vigencia de los usuarios temporales). Aquí solo se
 * traducen sus respuestas para el front de SIVEP.
 */
app.post('/login', asyncHandler(async (req: Request, res: Response) => {
  const { username, password } = (req.body || {}) as LoginCredentials;

  if (!username || !password) {
    return res.status(400).json({
      success: false,
      codigo: 'DATOS_INCOMPLETOS',
      message: 'Usuario y contraseña son requeridos'
    });
  }

  try {
    // 1. Autenticación en SISDEP
    const loginResponse = await axios.post<ExternalLoginResponse>(
      `${sisdepBaseUrl}/login`,
      { username, password },
      { timeout: 15000, headers: { 'Content-Type': 'application/json' } }
    );

    if (!loginResponse.data.token || loginResponse.data.status !== 'logged!, welcome board') {
      return res.status(401).json({
        success: false,
        codigo: 'CREDENCIALES_INVALIDAS',
        message: 'Autenticación fallida'
      });
    }

    // 2. Datos del usuario (incluye si es temporal y hasta cuándo)
    const userDetailsResponse = await axios.get<UserDetailsResponse>(
      `${sisdepBaseUrl}/api/seguridad/usuario/ego`,
      {
        timeout: 10000,
        headers: { 'x-access': `${loginResponse.data.token}`, 'Content-Type': 'application/json' }
      }
    );

    const userData = userDetailsResponse.data?.entities?.usuario?.[loginResponse.data.idUser];
    if (!userData || !userData.esActivo) {
      return res.status(403).json({
        success: false,
        codigo: 'USUARIO_INACTIVO',
        message: 'El usuario no está activo en el sistema'
      });
    }

    res.json({
      success: true,
      token: loginResponse.data.token,
      user: {
        id: loginResponse.data.idUser,
        grupo: loginResponse.data.idGrupo,
        nombre: userData.nombre,
        apellido: userData.apellido,
        email: userData.email,
        activo: userData.esActivo,
        esTemporal: userData.esTemporal === true,
        fechaVencimiento: userData.fechaVencimiento ?? null,
        sesionExpira: expiracionDelToken(loginResponse.data.token)
      }
    });

  } catch (error: any) {
    if (error.code === 'ECONNABORTED' || error.name === 'AbortError') {
      return res.status(504).json({ success: false, message: 'El servicio no respondió a tiempo' });
    }

    if (axios.isAxiosError(error) && error.response) {
      const status = error.response.status;
      const message = mensajeSisdep(error.response.data, 'Error en el servicio');

      // SISDEP responde 400 o 401 cuando rechaza el acceso; para el front es un 401.
      if (status === 400 || status === 401) {
        return res.status(401).json({ success: false, codigo: codigoDeAcceso(message), message });
      }
      return res.status(status).json({
        success: false,
        message: status === 403 ? 'Acceso no autorizado' : message
      });
    }

    if (axios.isAxiosError(error)) {
      return res.status(504).json({ success: false, message: 'El servicio no respondió a tiempo' });
    }

    res.status(500).json({ success: false, message: 'Error interno del servidor' });
  }
}));

/**
 * Cambio de contraseña del usuario de la sesión. SISDEP exige una clave segura
 * (nbvcxz): si no lo es, responde 409 con las sugerencias, que se devuelven tal cual.
 */
app.patch('/usuario/password', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const password = (req.body || {}).password;
  if (!password || typeof password !== 'string') {
    return res.status(400).json({ success: false, message: 'La nueva contraseña es requerida' });
  }
  try {
    await axios.patch(
      `${sisdepBaseUrl}/api/seguridad/usuario/ego/password`,
      { password },
      buildAxiosConfig(authToken)
    );
    res.json({ success: true, message: 'Contraseña actualizada' });
  } catch (error: any) {
    if (error.response?.status === 409) {
      return res.status(409).json({
        success: false,
        codigo: 'CLAVE_NO_SEGURA',
        message: mensajeSisdep(error.response.data, 'La contraseña no es suficientemente segura')
      });
    }
    handleProxyError(error, res, 'PATCH /api/seguridad/usuario/ego/password');
  }
}));

/**
 * Solicitud de recuperación de contraseña. SISDEP envía el correo solo si el
 * documento existe y siempre responde lo mismo, para no revelar qué usuarios
 * hay. El enlace del correo lleva al front de SISDEP (la cuenta es la misma).
 */
app.get('/recuperar/:documento', asyncHandler(async (req: Request, res: Response) => {
  const documento = String(req.params.documento ?? '').trim();
  if (!/^[0-9A-Za-z.-]{3,30}$/.test(documento)) {
    return res.status(400).json({ success: false, message: 'Documento inválido' });
  }
  try {
    await axios.get(`${sisdepBaseUrl}/reset/${encodeURIComponent(documento)}`, { timeout: 15000 });
    res.json({
      success: true,
      message: 'Si el documento está registrado, se enviará un correo con el enlace para restablecer la contraseña.'
    });
  } catch (error: any) {
    handleProxyError(error, res, 'GET /reset/:documento');
  }
}));

app.get('/ventero-completo/:id', asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const authToken = req.headers['x-access'];

  if (!authToken) {
    return res.status(401).json({ success: false, message: 'Token no proporcionado' });
  }

  try {
    // Create proper axios config object
    const axiosConfig = {
      headers: {
        'x-access': Array.isArray(authToken) ? authToken[0] : authToken,
        'Content-Type': 'application/json'
      },
      timeout: 10000
    };

    const [venteroResponse, personaResponse] = await Promise.all([
      axios.get(`${sisdepBaseUrl}/api/ventero/ventero/${id}`, axiosConfig),
      axios.get(`${sisdepBaseUrl}/api/ventero/persona/${id}`, axiosConfig)
    ]);

    res.json({
      success: true,
      ventero: venteroResponse.data,
      persona: personaResponse.data
    });

  } catch (error: any) {
    console.error('Error en proxy:', error?.message);

    if (error.response) {
      // Api error
      res.status(error.response.status).json({
        success: false,
        message: mensajeSisdep(error.response.data, 'Error en el servidor remoto'),
        ...marcaSesionVencida(error.response.status)
      });
    } else if (error.request) {
      // No response from the server
      res.status(504).json({
        success: false,
        message: 'El servidor remoto no respondió'
      });
    } else {
      // Configuration issue or other error
      res.status(500).json({
        success: false,
        message: 'Error interno del proxy'
      });
    }
  }
}));

app.get('/ventero/:id/expediente', asyncHandler(async (req: Request, res: Response) => {
  const id = String(req.params.id ?? '');
  const authToken = req.headers['x-access'];

  if (!authToken) {
    return res.status(401).json({ success: false, message: 'Token no proporcionado' });
  }

  if (!/^\d+$/.test(id)) {
    return res.status(400).json({ success: false, message: 'ID inválido: debe ser numérico' });
  }

  try {
    const axiosConfig = {
      headers: {
        'x-access': Array.isArray(authToken) ? authToken[0] : authToken,
        'Content-Type': 'application/json'
      },
      timeout: 15000
    };

    const expedienteResponse = await axios.get(
      `${sisdepBaseUrl}/api/ventero/ventero/${id}/expediente`,
      axiosConfig
    );

    res.status(200).json(expedienteResponse.data);

  } catch (error: any) {
    console.error('Error en /ventero/:id/expediente:', error.message);

    if (error.response) {
      res.status(error.response.status).json({
        success: false,
        message: mensajeSisdep(error.response.data, 'Error en el servidor remoto'),
        ...marcaSesionVencida(error.response.status)
      });
    } else if (error.request) {
      res.status(504).json({
        success: false,
        message: 'El servidor remoto no respondió'
      });
    } else {
      res.status(500).json({
        success: false,
        message: 'Error interno del proxy'
      });
    }
  }
}));

app.get('/ventero-por-documento/:documento', asyncHandler(async (req: Request, res: Response) => {
  const documento = String(req.params.documento ?? '');
  const authToken = req.headers['x-access'];

  if (!authToken) {
    return res.status(401).json({ success: false, message: 'Token no proporcionado' });
  }

  if (!/^\d+$/.test(documento)) {
    return res.status(400).json({ success: false, message: 'Documento inválido: debe ser numérico' });
  }

  try {
    const axiosConfig = {
      headers: {
        'x-access': Array.isArray(authToken) ? authToken[0] : authToken,
        'Content-Type': 'application/json'
      },
      timeout: 15000
    };

    const personaResponse = await axios.get(
      `${sisdepBaseUrl}/api/ventero/persona?documento=${encodeURIComponent(documento)}`,
      axiosConfig
    );

    res.status(200).json(personaResponse.data);

  } catch (error: any) {
    console.error('Error en /ventero-por-documento/:documento:', error.message);

    if (error.response) {
      res.status(error.response.status).json({
        success: false,
        message: mensajeSisdep(error.response.data, 'Error en el servidor remoto'),
        ...marcaSesionVencida(error.response.status)
      });
    } else if (error.request) {
      res.status(504).json({
        success: false,
        message: 'El servidor remoto no respondió'
      });
    } else {
      res.status(500).json({
        success: false,
        message: 'Error interno del proxy'
      });
    }
  }
}));

// ============================================================
// Reporte SIVEP — proxy a SISDEP
// Dominio: /api/dominios/tipoReporteSivep
// Reporte: /api/social/reporteSivep
// ============================================================

function buildAxiosConfig(authToken: string | string[], query?: any): AxiosRequestConfig {
  return {
    headers: {
      'x-access': Array.isArray(authToken) ? authToken[0] : authToken,
      'Content-Type': 'application/json'
    },
    params: query,
    timeout: 15000
  };
}

/**
 * Mensaje de error que devuelve SISDEP. Acepta el contrato actual
 * {"errors":[{"title","detail"}]} y el anterior {"message"}.
 */
function mensajeSisdep(data: any, porDefecto: string): string {
  const primero = Array.isArray(data?.errors) ? data.errors[0] : undefined;
  const detalle = primero?.detail || primero?.title || data?.message;
  return typeof detalle === 'string' && detalle.trim() ? detalle : porDefecto;
}

/** Un 401 de SISDEP en un endpoint con token significa sesión vencida o inválida. */
function marcaSesionVencida(status: number | undefined): { sesionVencida?: true } {
  return status === 401 ? { sesionVencida: true } : {};
}

/** Clasifica el rechazo del login para que el front no dependa del texto. */
function codigoDeAcceso(mensaje: string): string {
  if (/acceso temporal venci/i.test(mensaje)) return 'ACCESO_TEMPORAL_VENCIDO';
  if (/no activad|sin permisos|no tiene grupo/i.test(mensaje)) return 'USUARIO_INACTIVO';
  return 'CREDENCIALES_INVALIDAS';
}

/**
 * Fecha (ISO) en que vence el token de SISDEP, leída del claim "exp" sin
 * verificar la firma: solo informa al front cuándo tendrá que volver a entrar.
 * Para un temporal coincide con el fin de su último día de acceso.
 */
function expiracionDelToken(token: string): string | null {
  try {
    const payload = token.split('.')[1];
    const json = JSON.parse(Buffer.from(payload.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    return typeof json.exp === 'number' ? new Date(json.exp * 1000).toISOString() : null;
  } catch {
    return null;
  }
}

function handleProxyError(error: any, res: Response, route: string) {
  console.error(`Error en ${route}:`, error.message);
  if (error.response) {
    res.status(error.response.status).json({
      success: false,
      message: mensajeSisdep(error.response.data, 'Error en el servidor remoto'),
        ...marcaSesionVencida(error.response.status)
    });
  } else if (error.request) {
    res.status(504).json({
      success: false,
      message: 'El servidor remoto no respondió'
    });
  } else {
    res.status(500).json({
      success: false,
      message: 'Error interno del proxy'
    });
  }
}

function requireToken(req: Request, res: Response): string | string[] | null {
  const authToken = req.headers['x-access'];
  if (!authToken) {
    res.status(401).json({ success: false, message: 'Token no proporcionado' });
    return null;
  }
  return authToken;
}

function requireNumericId(req: Request, res: Response): string | null {
  const id = String(req.params.id ?? '');
  if (!/^\d+$/.test(id)) {
    res.status(400).json({ success: false, message: 'ID inválido: debe ser numérico' });
    return null;
  }
  return id;
}

/** Igual que requireNumericId, para un param de ruta con otro nombre. */
function requireNumericParam(req: Request, res: Response, nombre: string): string | null {
  const valor = String(req.params[nombre] ?? '');
  if (!/^\d+$/.test(valor)) {
    res.status(400).json({ success: false, message: `${nombre} inválido: debe ser numérico` });
    return null;
  }
  return valor;
}

// --- Dominio: tipoReporteSivep ---

app.get('/dominios/tipoReporteSivep', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/dominios/tipoReporteSivep`,
      buildAxiosConfig(authToken, req.query)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/dominios/tipoReporteSivep');
  }
}));

app.get('/dominios/tipoReporteSivep/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/dominios/tipoReporteSivep/${id}`,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/dominios/tipoReporteSivep/:id');
  }
}));

app.post('/dominios/tipoReporteSivep', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.post(
      `${sisdepBaseUrl}/api/dominios/tipoReporteSivep`,
      req.body,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'POST /api/dominios/tipoReporteSivep');
  }
}));

app.patch('/dominios/tipoReporteSivep/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  try {
    const upstream = await axios.patch(
      `${sisdepBaseUrl}/api/dominios/tipoReporteSivep/${id}`,
      req.body,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'PATCH /api/dominios/tipoReporteSivep/:id');
  }
}));

app.delete('/dominios/tipoReporteSivep/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  try {
    const upstream = await axios.delete(
      `${sisdepBaseUrl}/api/dominios/tipoReporteSivep/${id}`,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data ?? { success: true });
  } catch (error: any) {
    handleProxyError(error, res, 'DELETE /api/dominios/tipoReporteSivep/:id');
  }
}));

// --- Reporte SIVEP ---
// IMPORTANTE: /paginated debe registrarse antes que /:id para que Express
// no capture "paginated" como id dinámico.

app.get('/social/reporteSivep/paginated', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/social/reporteSivep/paginated`,
      buildAxiosConfig(authToken, req.query)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/social/reporteSivep/paginated');
  }
}));

app.get('/social/reporteSivep', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/social/reporteSivep`,
      buildAxiosConfig(authToken, req.query)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/social/reporteSivep');
  }
}));

app.get('/social/reporteSivep/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/social/reporteSivep/${id}`,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/social/reporteSivep/:id');
  }
}));

app.post('/social/reporteSivep', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.post(
      `${sisdepBaseUrl}/api/social/reporteSivep`,
      req.body,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'POST /api/social/reporteSivep');
  }
}));

app.patch('/social/reporteSivep/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  try {
    const upstream = await axios.patch(
      `${sisdepBaseUrl}/api/social/reporteSivep/${id}`,
      req.body,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'PATCH /api/social/reporteSivep/:id');
  }
}));

app.delete('/social/reporteSivep/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  try {
    const upstream = await axios.delete(
      `${sisdepBaseUrl}/api/social/reporteSivep/${id}`,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data ?? { success: true });
  } catch (error: any) {
    handleProxyError(error, res, 'DELETE /api/social/reporteSivep/:id');
  }
}));

// ============================================================
// Regulaciones — Autorizaciones (vista de reporte) — proxy a SISDEP
// Permite buscar autorizaciones por radicado mercurio del ventero.
// La vista ya trae los datos del ventero (nombres, apellidos, documento)
// junto al radicadoMercurio, motivo, fechas y dirección.
// Filtros vía query params (los resuelve el GenericController en SISDEP):
//   ?radicadoMercurio=2024-123   → coincidencia exacta
//   ?contains=2024               → búsqueda parcial (ILIKE en campos texto)
//   ?documento=10203040          → autorizaciones de un ventero
//   ?fechaInicial__gte=2026-01-01T00:00:00 → operadores de rango
// ============================================================

app.get('/regulaciones/autorizacion', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/regulaciones/reportes/SolicitudAutorizacionReporte`,
      buildAxiosConfig(authToken, req.query)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/regulaciones/reportes/SolicitudAutorizacionReporte');
  }
}));

// ============================================================
// Archivos — proxy del endpoint genérico SISDEP
// POST /api/archivos        : sube multipart, devuelve { archivos: [{ id, fullPath, ... }] }
// GET  /api/archivos/:folder/:filename : sirve el binario guardado
// ============================================================

// POST: passthrough del stream multipart. NO usar express.json — el body
// llega como stream binario porque su Content-Type es multipart/form-data.
app.post('/archivos', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;

  const contentType = req.headers['content-type'];
  if (!contentType || !contentType.startsWith('multipart/form-data')) {
    return res.status(400).json({
      success: false,
      message: 'Content-Type debe ser multipart/form-data'
    });
  }

  try {
    const upstream = await axios.post(
      `${sisdepBaseUrl}/api/archivos`,
      req,
      {
        headers: {
          'x-access': Array.isArray(authToken) ? authToken[0] : authToken,
          'content-type': contentType,
          ...(req.headers['content-length'] ? { 'content-length': req.headers['content-length'] } : {})
        },
        maxBodyLength: 50 * 1024 * 1024,
        maxContentLength: 50 * 1024 * 1024,
        timeout: 60000
      }
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'POST /api/archivos');
  }
}));

// GET: descarga de las evidencias de oferta. SISDEP las guarda en
// evidencias-oferta/<idOferta>/<timestamp>.<ext> y las sirve con la ruta con comodín
// /api/archivos/evidencias-oferta/*file (permiso social_ofertas, sin registrar el
// documento en sisdep_anexos). Esa ruta anidada no cabe en /archivos/:folder/:filename,
// así que se reenvía con su propio handler, antes de la ruta genérica.
app.get('/archivos/evidencias-oferta/:idOferta/:filename', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;

  const idOferta = requireNumericParam(req, res, 'idOferta');
  if (!idOferta) return;
  const filename = String(req.params.filename ?? '');
  // Defensa básica contra path traversal — Express ya decodifica %2F.
  if (/[\\/]/.test(filename) || filename.includes('..')) {
    return res.status(400).json({ success: false, message: 'Ruta inválida' });
  }

  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/archivos/evidencias-oferta/${idOferta}/${encodeURIComponent(filename)}`,
      {
        headers: {
          'x-access': Array.isArray(authToken) ? authToken[0] : authToken
        },
        responseType: 'stream',
        timeout: 30000,
        validateStatus: () => true
      }
    );

    // Si el upstream devolvió error como JSON, propagar status + body legible.
    if (upstream.status >= 400) {
      let body = '';
      for await (const chunk of upstream.data) body += chunk.toString();
      let parsed: any = { message: body || 'Error en el servidor remoto' };
      try { parsed = JSON.parse(body); } catch { /* mantener texto */ }
      return res.status(upstream.status).json({
        success: false,
        message: mensajeSisdep(parsed, 'Error en el servidor remoto'),
        ...marcaSesionVencida(upstream.status)
      });
    }

    if (upstream.headers['content-type']) res.set('Content-Type', upstream.headers['content-type'] as string);
    if (upstream.headers['content-length']) res.set('Content-Length', upstream.headers['content-length'] as string);
    if (upstream.headers['cache-control']) res.set('Cache-Control', upstream.headers['cache-control'] as string);
    res.status(upstream.status);
    upstream.data.on('error', () => res.destroy());
    upstream.data.pipe(res);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/archivos/evidencias-oferta/:idOferta/:filename');
  }
}));

// GET: descarga binaria del archivo guardado. Stream passthrough.
app.get('/archivos/:folder/:filename', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;

  const folder = String(req.params.folder ?? '');
  const filename = String(req.params.filename ?? '');
  // Defensa básica contra path traversal — Express ya decodifica %2F.
  if (/[\\/]/.test(folder) || /[\\/]/.test(filename) || folder.includes('..') || filename.includes('..')) {
    return res.status(400).json({ success: false, message: 'Ruta inválida' });
  }

  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/archivos/${encodeURIComponent(folder)}/${encodeURIComponent(filename)}`,
      {
        headers: {
          'x-access': Array.isArray(authToken) ? authToken[0] : authToken
        },
        responseType: 'stream',
        timeout: 30000,
        validateStatus: () => true
      }
    );

    // Si el upstream devolvió error como JSON, propagar status + body legible.
    if (upstream.status >= 400) {
      let body = '';
      for await (const chunk of upstream.data) body += chunk.toString();
      let parsed: any = { message: body || 'Error en el servidor remoto' };
      try { parsed = JSON.parse(body); } catch { /* mantener texto */ }
      return res.status(upstream.status).json({
        success: false,
        message: mensajeSisdep(parsed, 'Error en el servidor remoto'),
        ...marcaSesionVencida(upstream.status)
      });
    }

    if (upstream.headers['content-type']) res.set('Content-Type', upstream.headers['content-type'] as string);
    if (upstream.headers['content-length']) res.set('Content-Length', upstream.headers['content-length'] as string);
    if (upstream.headers['cache-control']) res.set('Cache-Control', upstream.headers['cache-control'] as string);
    res.status(upstream.status);
    upstream.data.pipe(res);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/archivos/:folder/:filename');
  }
}));

// ============================================================
// Direcciones — proxy a SISDEP
// Catálogos: municipio, comuna, barrio, nomenclaturaVial, orientacion
// Core: /api/general/direccion (+ /validar)
// Vista enriquecida: /api/general/direccionCompleta
// ============================================================

function proxyGetCatalogo(path: string) {
  return asyncHandler(async (req: Request, res: Response) => {
    const authToken = requireToken(req, res);
    if (!authToken) return;
    try {
      const upstream = await axios.get(
        `${sisdepBaseUrl}${path}`,
        buildAxiosConfig(authToken, req.query)
      );
      res.status(upstream.status).json(upstream.data);
    } catch (error: any) {
      handleProxyError(error, res, `GET ${path}`);
    }
  });
}

app.get('/dominios/municipio', proxyGetCatalogo('/api/dominios/municipio'));
app.get('/dominios/comuna', proxyGetCatalogo('/api/dominios/comuna'));
app.get('/dominios/barrio', proxyGetCatalogo('/api/dominios/barrio'));
app.get('/dominios/nomenclaturaVial', proxyGetCatalogo('/api/dominios/nomenclaturaVial'));
app.get('/dominios/orientacion', proxyGetCatalogo('/api/dominios/orientacion'));

// --- Direccion core ---

app.post('/general/direccion/validar', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.post(
      `${sisdepBaseUrl}/api/general/direccion/validar`,
      req.body,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'POST /api/general/direccion/validar');
  }
}));

app.post('/general/direccion', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const cuerpo: any = { ...(req.body || {}) };
  if (Object.prototype.hasOwnProperty.call(cuerpo, 'localizacion')) {
    cuerpo.localizacion = normalizarPunto3D(cuerpo.localizacion);
  }
  try {
    const upstream = await axios.post(
      `${sisdepBaseUrl}/api/general/direccion`,
      cuerpo,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'POST /api/general/direccion');
  }
}));

app.get('/general/direccion', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/general/direccion`,
      buildAxiosConfig(authToken, req.query)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/general/direccion');
  }
}));

app.get('/general/direccion/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/general/direccion/${id}`,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/general/direccion/:id');
  }
}));

app.patch('/general/direccion/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  const cuerpo: any = { ...(req.body || {}) };
  if (Object.prototype.hasOwnProperty.call(cuerpo, 'localizacion')) {
    cuerpo.localizacion = normalizarPunto3D(cuerpo.localizacion);
  }
  try {
    const upstream = await axios.patch(
      `${sisdepBaseUrl}/api/general/direccion/${id}`,
      cuerpo,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'PATCH /api/general/direccion/:id');
  }
}));

// --- direccionCompleta (vista) ---

app.get('/general/direccionCompleta/paginated', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/general/direccionCompleta/paginated`,
      buildAxiosConfig(authToken, req.query)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/general/direccionCompleta/paginated');
  }
}));

app.get('/general/direccionCompleta/count', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/general/direccionCompleta/count`,
      buildAxiosConfig(authToken, req.query)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/general/direccionCompleta/count');
  }
}));

app.get('/general/direccionCompleta/excel', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/general/direccionCompleta/excel`,
      {
        headers: {
          'x-access': Array.isArray(authToken) ? authToken[0] : authToken
        },
        params: req.query,
        responseType: 'stream',
        timeout: 60000,
        validateStatus: () => true
      }
    );

    if (upstream.status >= 400) {
      let body = '';
      for await (const chunk of upstream.data) body += chunk.toString();
      let parsed: any = { message: body || 'Error en el servidor remoto' };
      try { parsed = JSON.parse(body); } catch { /* texto plano */ }
      return res.status(upstream.status).json({
        success: false,
        message: mensajeSisdep(parsed, 'Error en el servidor remoto'),
        ...marcaSesionVencida(upstream.status)
      });
    }

    if (upstream.headers['content-type']) res.set('Content-Type', upstream.headers['content-type'] as string);
    if (upstream.headers['content-length']) res.set('Content-Length', upstream.headers['content-length'] as string);
    if (upstream.headers['content-disposition']) res.set('Content-Disposition', upstream.headers['content-disposition'] as string);
    res.status(upstream.status);
    upstream.data.pipe(res);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/general/direccionCompleta/excel');
  }
}));

// ============================================================
// Sensibilizaciones — proxy a SISDEP (módulo Operativa)
//
// SIVEP usa los mismos usuarios y permisos de SISDEP. Reglas que se aplican
// aquí antes de llamar a SISDEP:
//   - idUsuario (quien registra) sale del token de la sesión, no del cliente.
//   - esNn y territorio (texto, obsoleto) no se aceptan: esNn lo calcula SISDEP.
//   - Una sensibilización sin ventero (NN) exige territorio (idSectorInterno),
//     igual que el formulario de SISDEP.
//   - numeroSerie es único: se verifica antes de enviar.
//   - Los PATCH de SISDEP no verifican el permiso de escritura (pendiente de
//     seguridad): SIVEP lo verifica con los permisos del grupo del usuario.
//   - Se edita enviando el registro completo (actual + cambios), para que un
//     PATCH parcial no deje en blanco campos que no se mandaron.
//   - `elementosEspacioPublico` (acta FO-GGOL-018 v10) viaja anidado, como
//     `datosVenta`: no es un campo de la fila y se reenvía aparte. Su ausencia
//     deja el bloque guardado; `[]` lo borra.
//   - No se exponen borrados ni el historial general de solicitudes.
// ============================================================

const MODULO_SENSIBILIZACION = 34;

const CAMPOS_SENSIBILIZACION = [
  'fecha', 'idTipo', 'numeroSerie', 'idPersona', 'idTareaOperativa', 'idSectorInterno',
  'idDatosVenta', 'nombreEstablecimiento', 'observaciones', 'esPqrsd', 'radicadoEntrada',
  'fechaRadicado', 'retiraElementosEspacioPublico', 'personaInformada', 'firmaQuienDiligencia',
  'nombreQuienLlena', 'documentoQuienLlena', 'numeroPeto', 'servicioPertenece', 'localizacion',
  'latitud', 'longitud', 'fotoProcedimiento', 'fotoActa', 'completo', 'idActividadProhibida',
  'idSitioProhibido',
  // Cierre del acta FO-GGOL-018 v10 (los valida y normaliza SISDEP).
  'balizasTipo', 'otraActividadProhibida', 'correoNotificacion', 'cargoQuienLlena',
  'nombreTestigo', 'documentoTestigo'
];
const CAMPOS_FORMAL = [
  'nombreEstablecimiento', 'cumpleActividadEconomica', 'autoAvisosPublicitarios',
  'cantiAvisosPublicitarios', 'autoMesasSillas', 'cantiMesasSillas', 'autoJuegosMecanicos',
  'cantiJuegosMecanicos', 'autoBazares', 'cantiBazares', 'realizaActividadProhibida'
];
const CAMPOS_INFORMAL = [
  'cumpleClaseVenta', 'cumpleActividadEconomica', 'ocupacionAprovechamiento',
  'aprovechamientoEconomico', 'actividadProhibida',
  // Mismas preguntas del bloque de elementos que la ficha formal (SISDEP las
  // agregó en V20261104.1). Siguen la regla de la ficha: lo no enviado va en false.
  'autoAvisosPublicitarios', 'cantiAvisosPublicitarios', 'autoMesasSillas', 'cantiMesasSillas',
  'autoJuegosMecanicos', 'cantiJuegosMecanicos', 'autoBazares', 'cantiBazares'
];
const FILTROS_SENSIBILIZACION = [
  'idSectorInterno', 'idPersona', 'idTareaOperativa', 'idDatosVenta', 'numeroSerie', 'esNn',
  'completo', 'idUsuario', 'idTipo', 'fecha__gte', 'fecha__lte', 'fecha__between',
  'page', 'size', 'sort'
];

/** Solo los campos permitidos de un objeto. */
function soloCampos(origen: any, campos: string[]): Record<string, any> {
  const r: Record<string, any> = {};
  for (const c of campos) if (origen && Object.prototype.hasOwnProperty.call(origen, c)) r[c] = origen[c];
  return r;
}

/**
 * Nombres de las claves de un objeto que no están en la lista permitida (más
 * las excepciones que sí se reenvían por otra vía). Sirve para registrar las
 * pérdidas silenciosas al reenviar: solo nombres, nunca valores.
 */
function clavesDescartadas(origen: any, permitidas: string[], excepto: string[] = []): string[] {
  if (!origen || typeof origen !== 'object') return [];
  return Object.keys(origen).filter((c) => !permitidas.includes(c) && !excepto.includes(c));
}

/**
 * Claves que viajan anidadas dentro de la sensibilización y se reenvían por su
 * propia vía, no como campos de la fila. `elementosEspacioPublico` es la tabla
 * del acta v10 (una fila por elemento) y `datosVenta` el puesto de venta.
 */
const CLAVES_ANIDADAS_SENSIBILIZACION = ['datosVenta', 'elementosEspacioPublico'];

/**
 * Filas del bloque de elementos del espacio público, o `undefined` si la clave no
 * llega. Una lista vacía es válida y significa "borrar las filas".
 */
function elementosEspacioPublico(origen: any): any[] | undefined {
  return Array.isArray(origen?.elementosEspacioPublico) ? origen.elementosEspacioPublico : undefined;
}

/** La clave llegó con algo que no es una lista: SISDEP no puede deserializarla. */
function elementosMalFormados(origen: any): boolean {
  return !!origen
    && Object.prototype.hasOwnProperty.call(origen, 'elementosEspacioPublico')
    && !Array.isArray(origen.elementosEspacioPublico);
}

/**
 * Normaliza un punto a WKT 3D ("POINT Z (lng lat z)") para SISDEP.
 * Acepta GeoJSON {type:'Point',coordinates:[lng,lat(,z)]} y WKT 2D "POINT (lng lat)".
 * Los numeros se mantienen sin reformatear. Cualquier otro valor se devuelve sin cambios.
 */
function normalizarPunto3D(valor: any): any {
  if (valor && typeof valor === 'object' && !Array.isArray(valor)) {
    if (String(valor.type || '').toLowerCase() !== 'point') return valor;
    const c = valor.coordinates;
    if (!Array.isArray(c) || c.length < 2 || c[0] == null || c[1] == null) return valor;
    const z = c.length > 2 && c[2] != null ? c[2] : 0;
    return `POINT Z (${c[0]} ${c[1]} ${z})`;
  }
  if (typeof valor === 'string') {
    const m = valor.trim().match(/^POINT\s*(Z\s*)?\(\s*([^)]+?)\s*\)$/i);
    if (!m || m[1]) return valor;
    const p = m[2].split(/\s+/);
    if (p.length < 2 || p.length > 3) return valor;
    if (!p.every((n) => /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(n))) return valor;
    return `POINT Z (${p[0]} ${p[1]} ${p[2] ?? '0'})`;
  }
  return valor;
}

/** Filas de una respuesta genérica de SISDEP: {"entities":{"<entidad>":{"<id>":{...}}}}. */
function entidades(data: any, nombre: string): any[] {
  const m = data?.entities?.[nombre];
  return m && typeof m === 'object' ? Object.values(m) : [];
}

/**
 * Claims del token de SISDEP (userId, groupId y, desde los varios grupos, groupIds). Sin
 * verificar firma: SISDEP la verifica en cada llamada.
 */
function reclamosDelToken(token: string | string[]): { userId?: number; groupId?: number; groupIds?: number[] } {
  try {
    const t = Array.isArray(token) ? token[0] : token;
    const payload = JSON.parse(Buffer.from(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    return {
      userId: payload.userId,
      groupId: payload.groupId,
      groupIds: Array.isArray(payload.groupIds) ? payload.groupIds : undefined
    };
  } catch {
    return {};
  }
}

/**
 * ¿El usuario puede escribir en el módulo? Misma regla de SISDEP: un usuario puede tener varios
 * grupos y sus permisos son la suma de los de todos; el grupo 0 siempre puede.
 *
 * Se pregunta a SISDEP por los permisos ya sumados (GET /api/seguridad/usuario/ego/permisos),
 * que además usa los grupos vigentes del usuario y no los del momento del login. Si ese SISDEP
 * todavía no tiene el endpoint (404), se usa la consulta anterior por el grupo principal. La
 * consulta va con el token del usuario, así que un token inválido falla aquí con 401.
 */
async function puedeEscribir(token: string | string[], idModulo: number): Promise<boolean | 'sin_sesion'> {
  const { groupId, groupIds } = reclamosDelToken(token);
  if (groupId === 0 || (groupIds || []).includes(0)) return true;
  if (typeof groupId !== 'number') return 'sin_sesion';
  try {
    const r = await axios.get(`${sisdepBaseUrl}/api/seguridad/usuario/ego/permisos`, buildAxiosConfig(token));
    if (r.data?.esAdministrador === true) return true;
    return Object.values(r.data?.permisos || {})
      .some((p: any) => p?.idModuloSistema === idModulo && p?.escribir === true);
  } catch (e: any) {
    if (e?.response?.status !== 404) throw e;
  }
  const r = await axios.get(
    `${sisdepBaseUrl}/api/seguridad/permisoModuloGrupo`,
    buildAxiosConfig(token, { idGrupo: groupId, idModuloSistema: idModulo })
  );
  return entidades(r.data, 'permisoModuloGrupo')
    .some((p: any) => p.idGrupo === groupId && p.idModuloSistema === idModulo && p.escribir === true);
}

/** Respuesta cuando puedeEscribir no autoriza: token ilegible (401) o sin permiso (403). */
function sinPermiso(res: Response, motivo: boolean | 'sin_sesion' = false) {
  if (motivo === 'sin_sesion') {
    return res.status(401).json({ success: false, message: 'Token inválido', sesionVencida: true });
  }
  return res.status(403).json({
    success: false,
    codigo: 'SIN_PERMISO',
    message: 'No tiene permiso para registrar o editar sensibilizaciones'
  });
}

/** ¿Ya existe otra sensibilización con ese número de serie? */
async function numeroSerieOcupado(token: string | string[], numeroSerie: string, exceptoId?: number): Promise<boolean> {
  const r = await axios.get(
    `${sisdepBaseUrl}/api/operativa/sensibilizacion`,
    buildAxiosConfig(token, { numeroSerie })
  );
  return entidades(r.data, 'sensibilizacion')
    .some((s: any) => s.numeroSerie === numeroSerie && s.id !== exceptoId);
}

/** Validación común de creación y edición. Devuelve el mensaje de error o null. */
function validarSensibilizacion(s: Record<string, any>): string | null {
  if (!s.numeroSerie || typeof s.numeroSerie !== 'string' || !s.numeroSerie.trim()) return 'El número de serie (consecutivo del acta) es obligatorio';
  if (s.idTipo === undefined || s.idTipo === null) return 'El tipo de sensibilización es obligatorio';
  if (!s.fecha) return 'La fecha es obligatoria';
  if ((s.idPersona === undefined || s.idPersona === null) && (s.idSectorInterno === undefined || s.idSectorInterno === null)) {
    return 'Una sensibilización sin ventero (NN) debe tener territorio (idSectorInterno)';
  }
  return null;
}

function idDeFicha(nombre: string) {
  return nombre === 'formal' ? 'sensibilizacionFormales' : 'sensibilizacionInformales';
}

// --- Catálogos que usa el formulario ---
app.get('/dominios/tipoSensibilizacion', proxyGetCatalogo('/api/dominios/tipoSensibilizacion'));
app.get('/dominios/actividadProhibida', proxyGetCatalogo('/api/dominios/actividadProhibida'));
app.get('/dominios/sitioProhibido', proxyGetCatalogo('/api/dominios/sitioProhibido'));
app.get('/dominios/claseVenta', proxyGetCatalogo('/api/dominios/claseVenta'));
// Territorios (sectores internos)
app.get('/operativa/sectorInterno', proxyGetCatalogo('/api/operativa/sectorInterno'));

// Puesto de venta de un ventero (datos_venta)
app.get('/ventero/:id/puesto', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  try {
    const r = await axios.get(`${sisdepBaseUrl}/api/ventero/datosVenta`, buildAxiosConfig(authToken, { idVentero: id }));
    res.json(entidades(r.data, 'datosVenta'));
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/ventero/datosVenta');
  }
}));

// ============================================================
// Escritura del puesto de venta (datos_venta)
//
// SISDEP exige que el cuerpo del PATCH traiga el mismo `id` de la ruta, y su
// update escribe solo las claves presentes: una clave con null borra la columna.
// `datos_venta` tiene NOT NULL en idClaseVenta, idVentero y desActividadEconomica,
// y su id_ventero es UNIQUE, así que el POST se vuelve idempotente (upsert):
// se lee el puesto actual, se fusiona y, si ya existe, se actualiza con PATCH.
// ============================================================

/** Columnas NOT NULL de datos_venta: un null explícito rompe la escritura en SISDEP. */
const CAMPOS_PUESTO_NO_NULOS = ['idClaseVenta', 'idVentero', 'desActividadEconomica'];

/** Número entero (acepta "300" del front; rechaza null, decimales y texto). */
function enteroDe(valor: any): number | null {
  if (typeof valor === 'number') return Number.isInteger(valor) ? valor : null;
  if (typeof valor === 'string' && /^[+-]?\d+$/.test(valor.trim())) return Number(valor);
  return null;
}

/** Un puesto de datos_venta desde la respuesta de SISDEP (entidad suelta o entities). */
function unPuesto(data: any): Record<string, any> | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (data.entities) return entidades(data, 'datosVenta')[0] ?? null;
  return data;
}

/**
 * Fusión para el PATCH: el registro actual primero (para completar lo que no
 * llega), los cambios encima y el id de la ruta. Después se quitan los null de
 * las columnas NOT NULL, que SISDEP escribiría como NULL.
 */
function fusionarPuesto(actual: Record<string, any> | null, cambios: Record<string, any>, id: number): Record<string, any> {
  const datos: Record<string, any> = { ...(actual ?? {}), ...(cambios ?? {}), id };
  for (const campo of CAMPOS_PUESTO_NO_NULOS) {
    if (datos[campo] === null) delete datos[campo];
  }
  return datos;
}

/** Detalle de error de SISDEP: {"errors":[{"detail"}]}, {"detail"} o {"message"}. */
function detalleSisdep(data: any): string {
  const primero = Array.isArray(data?.errors) ? data.errors[0] : undefined;
  const detalle = primero?.detail || primero?.title || data?.detail || data?.message;
  return typeof detalle === 'string' ? detalle : '';
}

const TTL_CATALOGO_CLASE_VENTA = 5 * 60 * 1000; // 5 minutos
let cacheClaseVenta: { ids: number[]; expira: number } | null = null;

/**
 * Ids válidos del catálogo de clase de venta, con caché de 5 minutos.
 * Devuelve null cuando el catálogo no responde o viene vacío: en ese caso no se
 * bloquea la escritura (fail-open) y SISDEP decide.
 */
async function idsClaseVenta(authToken: string | string[]): Promise<number[] | null> {
  if (cacheClaseVenta && cacheClaseVenta.expira > Date.now()) return cacheClaseVenta.ids;
  try {
    const r = await axios.get(`${sisdepBaseUrl}/api/dominios/claseVenta`, buildAxiosConfig(authToken));
    const filas = Array.isArray(r.data) ? r.data : entidades(r.data, 'claseVenta');
    const ids = filas.map((f: any) => enteroDe(f?.id)).filter((n: number | null): n is number => n !== null);
    if (!ids.length) return null;
    cacheClaseVenta = { ids, expira: Date.now() + TTL_CATALOGO_CLASE_VENTA };
    return ids;
  } catch {
    return null;
  }
}

/**
 * Validación previa del puesto de venta. Devuelve el mensaje (422) o null.
 * Con `exigirCreacion` se exigen los tres campos obligatorios; sin ella solo se
 * revisa lo que llega. Si el catálogo no responde no se bloquea idClaseVenta.
 */
async function validarPuestoVenta(
  authToken: string | string[],
  datos: Record<string, any>,
  exigirCreacion: boolean,
  exigirVentero = true
): Promise<string | null> {
  if (datos.idVentero !== undefined && datos.idVentero !== null) {
    if (enteroDe(datos.idVentero) === null) return 'El campo idVentero debe ser un entero';
  } else if (exigirCreacion && exigirVentero) {
    return 'El campo idVentero es obligatorio';
  }
  if (datos.idClaseVenta === undefined) {
    if (exigirCreacion) return 'El campo idClaseVenta es obligatorio';
  } else {
    const idClase = enteroDe(datos.idClaseVenta);
    if (idClase === null) return 'El campo idClaseVenta debe ser un entero';
    const catalogo = await idsClaseVenta(authToken);
    if (catalogo && !catalogo.includes(idClase)) {
      return 'El campo idClaseVenta no existe en el catálogo de clase de venta';
    }
  }
  if (exigirCreacion && (typeof datos.desActividadEconomica !== 'string' || !datos.desActividadEconomica.trim())) {
    return 'El campo desActividadEconomica no puede estar vacío';
  }
  return null;
}

/** Respuesta 422 para datos inválidos del puesto de venta. */
function datosInvalidos(res: Response, message: string) {
  return res.status(422).json({ success: false, codigo: 'DATOS_INVALIDOS', message });
}

/**
 * Traduce los errores de escritura del puesto de venta. Un 403 se explica con
 * el módulo que falta. Un 409 genérico ("viola una regla de negocio") casi
 * siempre es el idClaseVenta (llave foránea o NOT NULL), así que se nombra.
 * El resto se propaga como siempre.
 */
function responderErrorPuestoVenta(error: any, res: Response, route: string, enviado: Record<string, any>) {
  const estado = error?.response?.status;
  if (estado === 403) {
    return res.status(403).json({
      success: false,
      codigo: 'SIN_PERMISO',
      message: 'Sin permiso para escribir el puesto de venta (módulo registro de ventero)'
    });
  }
  if (estado === 409 && Object.prototype.hasOwnProperty.call(enviado, 'idClaseVenta')) {
    const detalle = detalleSisdep(error.response?.data);
    if (!detalle || /regla de negocio/i.test(detalle)) {
      return datosInvalidos(res, 'El campo idClaseVenta no es válido para el catálogo de clase de venta');
    }
  }
  return handleProxyError(error, res, route);
}

/**
 * Puesto de venta de una sensibilización (objeto `datosVenta` anidado en el POST o
 * el PATCH de la sensibilización). Devuelve el puesto guardado, o null si ya
 * respondió con error.
 *
 * - Con vendedor (idVentero): el puesto del ventero, creado o actualizado (upsert).
 *   Si el ventero no tiene puesto y la sensibilización traía uno sin titular (NN),
 *   ese puesto pasa a ser del ventero.
 * - NN (idVentero null): un puesto SIN ventero (V20261019.1 en SISDEP). Si la
 *   sensibilización ya tenía su puesto sin titular, se actualiza; si no, se crea.
 *
 * Así una NN guarda dirección, clase de venta y actividad (antes se perdían).
 */
async function guardarPuestoDeSensibilizacion(
  authToken: string | string[],
  res: Response,
  pedido: Record<string, any>,
  idVentero: number | null,
  idPuestoActual: number | null,
  idSectorInterno: number | null = null
): Promise<{ puesto: Record<string, any>; creado: boolean } | null> {
  // El id y el titular los decide SIVEP, no el cliente.
  const { id: _id, idVentero: _titular, ...cambios } = pedido ?? {};
  let actual: Record<string, any> | null = null;
  if (idVentero !== null) {
    try {
      const r = await axios.get(`${sisdepBaseUrl}/api/ventero/datosVenta`, buildAxiosConfig(authToken, { idVentero }));
      actual = entidades(r.data, 'datosVenta')[0] ?? null;
    } catch {
      actual = null;
    }
  }
  if (!actual && idPuestoActual !== null) {
    try {
      const r = await axios.get(`${sisdepBaseUrl}/api/ventero/datosVenta/${idPuestoActual}`, buildAxiosConfig(authToken));
      const previo = unPuesto(r.data);
      // Solo se reutiliza un puesto sin titular (el de la NN).
      if (previo && (previo.idVentero === null || previo.idVentero === undefined)) actual = previo;
    } catch {
      actual = null;
    }
  }

  const idActual = actual ? enteroDe(actual.id) : null;

  // Cada puesto tiene su propia dirección (datos_venta.id_direccion es UNIQUE). SISDEP
  // solo devuelve un 409 genérico, así que se verifica antes para decir el motivo real.
  const idDireccion = enteroDe(cambios.idDireccion);
  if (idDireccion !== null) {
    try {
      const r = await axios.get(`${sisdepBaseUrl}/api/ventero/datosVenta`, buildAxiosConfig(authToken, { idDireccion }));
      const otro = entidades(r.data, 'datosVenta').find((d: any) => enteroDe(d?.id) !== idActual);
      if (otro) {
        datosInvalidos(res, `La dirección ${idDireccion} ya pertenece a otro puesto de venta: cree una dirección nueva`
          + ' para este puesto (POST /general/direccion).');
        return null;
      }
    } catch {
      // Si no se puede verificar, decide SISDEP.
    }
  }

  if (actual && idActual !== null) {
    const datos = fusionarPuesto(actual, cambios, idActual);
    if (idVentero !== null) datos.idVentero = idVentero;
    else delete datos.idVentero;
    const invalido = await validarPuestoVenta(authToken, datos, false, false);
    if (invalido) {
      datosInvalidos(res, invalido);
      return null;
    }
    try {
      const r = await axios.patch(`${sisdepBaseUrl}/api/ventero/datosVenta/${idActual}`, datos, buildAxiosConfig(authToken));
      return { puesto: unPuesto(r.data) ?? datos, creado: false };
    } catch (error: any) {
      responderErrorPuestoVenta(error, res, 'PATCH /api/ventero/datosVenta/:id', datos);
      return null;
    }
  }

  const datos: Record<string, any> = { ...cambios };
  if (idVentero !== null) datos.idVentero = idVentero;
  // Igual que el formulario de SISDEP: el puesto nuevo toma el territorio de la sensibilización.
  if (datos.idSectorInterno === undefined && idSectorInterno !== null) datos.idSectorInterno = idSectorInterno;
  const invalido = await validarPuestoVenta(authToken, datos, true, false);
  if (invalido) {
    datosInvalidos(res, invalido);
    return null;
  }
  try {
    const r = await axios.post(`${sisdepBaseUrl}/api/ventero/datosVenta`, datos, buildAxiosConfig(authToken));
    return { puesto: unPuesto(r.data) ?? datos, creado: true };
  } catch (error: any) {
    responderErrorPuestoVenta(error, res, 'POST /api/ventero/datosVenta', datos);
    return null;
  }
}

/** Borra un puesto recién creado cuando la sensibilización no se pudo guardar (mejor esfuerzo). */
async function deshacerPuesto(authToken: string | string[], idPuesto: number | null) {
  if (idPuesto === null) return;
  try {
    await axios.delete(`${sisdepBaseUrl}/api/ventero/datosVenta/${idPuesto}`, buildAxiosConfig(authToken));
  } catch {
    console.warn(`No se pudo deshacer el puesto de venta ${idPuesto} tras un error al guardar la sensibilización`);
  }
}

// POST idempotente: si el ventero ya tiene puesto se actualiza; si no, se crea.
app.post('/ventero/datosVenta', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  // El id lo asigna SISDEP: el que envíe el cliente se descarta.
  const { id: _ignorado, ...cambios } = req.body ?? {};
  const idVentero = enteroDe(cambios.idVentero);

  // ¿El ventero ya tiene puesto? Se busca por idVentero para no chocar con el UNIQUE.
  let actual: Record<string, any> | null = null;
  if (idVentero !== null) {
    try {
      const r = await axios.get(`${sisdepBaseUrl}/api/ventero/datosVenta`, buildAxiosConfig(authToken, { idVentero }));
      actual = entidades(r.data, 'datosVenta')[0] ?? null;
    } catch {
      // Fail-open: si no se puede leer, se intenta crear como antes.
    }
  }

  const idActual = actual ? enteroDe(actual.id) : null;
  if (actual && idActual !== null) {
    const datos = fusionarPuesto(actual, cambios, idActual);
    const invalido = await validarPuestoVenta(authToken, datos, false);
    if (invalido) return datosInvalidos(res, invalido);
    try {
      const upstream = await axios.patch(
        `${sisdepBaseUrl}/api/ventero/datosVenta/${idActual}`,
        datos,
        buildAxiosConfig(authToken)
      );
      return res.status(upstream.status).json(upstream.data);
    } catch (error: any) {
      return responderErrorPuestoVenta(error, res, 'PATCH /api/ventero/datosVenta/:id', datos);
    }
  }

  const datos: Record<string, any> = { ...cambios };
  if (idVentero !== null) datos.idVentero = idVentero;
  const invalido = await validarPuestoVenta(authToken, datos, true);
  if (invalido) return datosInvalidos(res, invalido);
  try {
    const upstream = await axios.post(
      `${sisdepBaseUrl}/api/ventero/datosVenta`,
      datos,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    responderErrorPuestoVenta(error, res, 'POST /api/ventero/datosVenta', datos);
  }
}));

app.patch('/ventero/datosVenta/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  const idNumero = Number(id);
  const cambios: Record<string, any> = { ...(req.body ?? {}) };
  // Se lee el puesto actual para enviar el registro completo: SISDEP exige el id
  // en el cuerpo y no debe perder los campos que no llegan en el PATCH.
  let actual: Record<string, any> | null = null;
  try {
    const r = await axios.get(`${sisdepBaseUrl}/api/ventero/datosVenta/${id}`, buildAxiosConfig(authToken));
    actual = unPuesto(r.data);
  } catch {
    // Fail-open: sin lectura se reenvía solo lo que mandó el cliente.
  }
  const datos = fusionarPuesto(actual, cambios, idNumero);
  const invalido = await validarPuestoVenta(authToken, datos, false);
  if (invalido) return datosInvalidos(res, invalido);
  try {
    const upstream = await axios.patch(
      `${sisdepBaseUrl}/api/ventero/datosVenta/${id}`,
      datos,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    responderErrorPuestoVenta(error, res, 'PATCH /api/ventero/datosVenta/:id', datos);
  }
}));

// --- Listados ---
function proxyListaSensibilizaciones(sufijo: string) {
  return asyncHandler(async (req: Request, res: Response) => {
    const authToken = requireToken(req, res);
    if (!authToken) return;
    try {
      const r = await axios.get(
        `${sisdepBaseUrl}/api/operativa/sensibilizacion${sufijo}`,
        buildAxiosConfig(authToken, soloCampos(req.query, FILTROS_SENSIBILIZACION))
      );
      res.status(r.status).json(r.data);
    } catch (error: any) {
      handleProxyError(error, res, `GET /api/operativa/sensibilizacion${sufijo}`);
    }
  });
}
app.get('/operativa/sensibilizacion', proxyListaSensibilizaciones(''));
app.get('/operativa/sensibilizacion/paginated', proxyListaSensibilizaciones('/paginated'));

// --- Detalle completo en una sola llamada (evita el 414 de pedir fichas por ids) ---
app.get('/operativa/sensibilizacion/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  try {
    const [venta, formales, informales] = await Promise.all([
      axios.get(`${sisdepBaseUrl}/api/operativa/sensibilizacion/${id}/venta`, buildAxiosConfig(authToken)),
      axios.get(`${sisdepBaseUrl}/api/operativa/sensibilizacionFormales`, buildAxiosConfig(authToken, { idSensibilizacion: id })),
      axios.get(`${sisdepBaseUrl}/api/operativa/sensibilizacionInformales`, buildAxiosConfig(authToken, { idSensibilizacion: id }))
    ]);
    const { datosVenta = null, titular = null, ...sensibilizacion } = venta.data || {};
    res.json({
      sensibilizacion,
      datosVenta,
      titular,
      formal: entidades(formales.data, 'sensibilizacionFormales')[0] ?? null,
      informal: entidades(informales.data, 'sensibilizacionInformales')[0] ?? null
    });
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/operativa/sensibilizacion/:id');
  }
}));

// --- Bitácora de cambios de una sensibilización ---
app.get('/operativa/sensibilizacion/:id/historial', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  try {
    const r = await axios.get(`${sisdepBaseUrl}/api/historial/sensibilizacion/${id}`, buildAxiosConfig(authToken));
    res.status(r.status).json(r.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/historial/sensibilizacion/:id');
  }
}));

// --- Crear (con ventero o NN) ---
app.post('/operativa/sensibilizacion', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const { userId } = reclamosDelToken(authToken);
  // `datosVenta` (puesto de venta) y `elementosEspacioPublico` (acta v10) se guardan
  // aparte; esNn y territorio los calcula SISDEP.
  const descartadas = clavesDescartadas(req.body, CAMPOS_SENSIBILIZACION, [...CLAVES_ANIDADAS_SENSIBILIZACION, 'esNn', 'territorio']);
  if (descartadas.length) {
    console.warn(`POST /operativa/sensibilizacion: claves descartadas del cuerpo: ${descartadas.join(', ')}`);
  }
  const puestoPedido = req.body?.datosVenta && typeof req.body.datosVenta === 'object' && !Array.isArray(req.body.datosVenta)
    ? req.body.datosVenta : null;
  if (elementosMalFormados(req.body)) {
    return datosInvalidos(res, 'El campo elementosEspacioPublico debe ser una lista');
  }
  const elementos = elementosEspacioPublico(req.body);
  const datos: Record<string, any> = { completo: false, ...soloCampos(req.body, CAMPOS_SENSIBILIZACION), idUsuario: userId };
  // `[]` es una lista válida (deja el acta sin filas); solo se omite si no llega.
  if (elementos) datos.elementosEspacioPublico = elementos;
  if (typeof datos.numeroSerie === 'string') datos.numeroSerie = datos.numeroSerie.trim();
  // Si no llega la geometría, se deriva en WKT a partir de lat/long (longitud primero).
  if ((datos.localizacion === undefined || datos.localizacion === null)
      && typeof datos.latitud === 'number' && typeof datos.longitud === 'number') {
    datos.localizacion = `POINT (${datos.longitud} ${datos.latitud})`;
  }
  const invalido = validarSensibilizacion(datos);
  if (invalido) return res.status(422).json({ success: false, codigo: 'DATOS_INVALIDOS', message: invalido });
  if (typeof userId !== 'number') return res.status(401).json({ success: false, message: 'Token inválido', sesionVencida: true });
  try {
    if (await numeroSerieOcupado(authToken, datos.numeroSerie)) {
      return res.status(409).json({ success: false, codigo: 'NUMERO_SERIE_REPETIDO', message: `El número de serie ${datos.numeroSerie} ya está registrado` });
    }
    let puesto: { puesto: Record<string, any>; creado: boolean } | null = null;
    if (puestoPedido) {
      const idVentero = enteroDe(datos.idPersona);
      puesto = await guardarPuestoDeSensibilizacion(authToken, res, puestoPedido, idVentero, null,
        enteroDe(datos.idSectorInterno));
      if (!puesto) return;
      // En NN el enlace lo manda SIVEP; con vendedor SISDEP lo deriva del ventero.
      if (idVentero === null) datos.idDatosVenta = enteroDe(puesto.puesto.id);
    }
    let r;
    try {
      r = await axios.post(`${sisdepBaseUrl}/api/operativa/sensibilizacion`, datos, buildAxiosConfig(authToken));
    } catch (error: any) {
      if (puesto?.creado && enteroDe(datos.idPersona) === null) await deshacerPuesto(authToken, enteroDe(puesto.puesto.id));
      throw error;
    }
    const creada = entidades(r.data, 'sensibilizacion')[0] ?? r.data;
    res.status(201).json({
      success: true,
      sensibilizacion: creada,
      ...(puesto ? { datosVenta: puesto.puesto } : {}),
      ...(descartadas.length ? { camposDescartados: descartadas } : {})
    });
  } catch (error: any) {
    handleProxyError(error, res, 'POST /api/operativa/sensibilizacion');
  }
}));

// --- Editar / completar / asignar vendedor ---
app.patch('/operativa/sensibilizacion/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  try {
    const permiso = await puedeEscribir(authToken, MODULO_SENSIBILIZACION);
    if (permiso !== true) return sinPermiso(res, permiso);

    const actualResp = await axios.get(`${sisdepBaseUrl}/api/operativa/sensibilizacion/${id}`, buildAxiosConfig(authToken));
    const actual = entidades(actualResp.data, 'sensibilizacion')[0];
    if (!actual) return res.status(404).json({ success: false, message: 'Sensibilización no encontrada' });

    // `motivo` no se pierde: se reenvía como motivo_cambio, por eso no se avisa.
    const descartadas = clavesDescartadas(req.body, CAMPOS_SENSIBILIZACION, [...CLAVES_ANIDADAS_SENSIBILIZACION, 'motivo', 'esNn', 'territorio']);
    if (descartadas.length) {
      console.warn(`PATCH /operativa/sensibilizacion/:id: claves descartadas del cuerpo: ${descartadas.join(', ')}`);
    }
    const cambios = soloCampos(req.body, CAMPOS_SENSIBILIZACION);
    const base = soloCampos(actual, CAMPOS_SENSIBILIZACION);
    // La ubicación vuelve de SISDEP como objeto; se reenvía en WKT a partir de lat/long.
    delete base.localizacion;
    // Si el payload cambia lat/long, la geometría usa las coordenadas nuevas; el
    // localizacion explícito del payload gana luego en el merge {...base, ...cambios}.
    const latitud = typeof cambios.latitud === 'number' ? cambios.latitud : actual.latitud;
    const longitud = typeof cambios.longitud === 'number' ? cambios.longitud : actual.longitud;
    if (typeof latitud === 'number' && typeof longitud === 'number') {
      base.localizacion = `POINT (${longitud} ${latitud})`;
    }
    if (elementosMalFormados(req.body)) {
      return datosInvalidos(res, 'El campo elementosEspacioPublico debe ser una lista');
    }
    // Sin la clave, SISDEP conserva el bloque guardado (el PATCH es parcial).
    const elementos = elementosEspacioPublico(req.body);
    const datos: Record<string, any> = { ...base, ...cambios, id: Number(id), idUsuario: actual.idUsuario };
    if (elementos) datos.elementosEspacioPublico = elementos;
    if (typeof datos.numeroSerie === 'string') datos.numeroSerie = datos.numeroSerie.trim();
    const invalido = validarSensibilizacion(datos);
    if (invalido) return res.status(422).json({ success: false, codigo: 'DATOS_INVALIDOS', message: invalido });
    if (cambios.numeroSerie !== undefined && datos.numeroSerie !== actual.numeroSerie
        && await numeroSerieOcupado(authToken, datos.numeroSerie, Number(id))) {
      return res.status(409).json({ success: false, codigo: 'NUMERO_SERIE_REPETIDO', message: `El número de serie ${datos.numeroSerie} ya está registrado` });
    }
    const puestoPedido = req.body?.datosVenta && typeof req.body.datosVenta === 'object' && !Array.isArray(req.body.datosVenta)
      ? req.body.datosVenta : null;
    let puesto: { puesto: Record<string, any>; creado: boolean } | null = null;
    if (puestoPedido) {
      const idVentero = enteroDe(datos.idPersona);
      puesto = await guardarPuestoDeSensibilizacion(authToken, res, puestoPedido, idVentero, enteroDe(actual.idDatosVenta),
        enteroDe(datos.idSectorInterno));
      if (!puesto) return;
      if (idVentero === null) datos.idDatosVenta = enteroDe(puesto.puesto.id);
    }
    const motivo = typeof req.body?.motivo === 'string' ? req.body.motivo : undefined;
    const r = await axios.patch(
      `${sisdepBaseUrl}/api/operativa/sensibilizacion/${id}`,
      motivo ? { ...datos, motivo_cambio: motivo } : datos,
      buildAxiosConfig(authToken)
    );
    const editada = entidades(r.data, 'sensibilizacion')[0] ?? r.data;
    res.json({
      success: true,
      sensibilizacion: editada,
      ...(puesto ? { datosVenta: puesto.puesto } : {}),
      ...(descartadas.length ? { camposDescartados: descartadas } : {})
    });
  } catch (error: any) {
    handleProxyError(error, res, 'PATCH /api/operativa/sensibilizacion/:id');
  }
}));

// --- Ficha de formales / informales (una por sensibilización) ---
function campoFicha(tipo: string) {
  return tipo === 'formal' ? CAMPOS_FORMAL : CAMPOS_INFORMAL;
}

function crearFicha(tipo: 'formal' | 'informal') {
  return asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  const entidad = idDeFicha(tipo);
  try {
    const existente = entidades(
      (await axios.get(`${sisdepBaseUrl}/api/operativa/${entidad}`, buildAxiosConfig(authToken, { idSensibilizacion: id }))).data,
      entidad
    )[0];
    if (existente) {
      return res.status(409).json({ success: false, codigo: 'FICHA_EXISTENTE', message: `La sensibilización ya tiene ficha ${tipo}; use PATCH para editarla` });
    }
    // Las preguntas sí/no de la ficha son obligatorias en la base: lo no enviado va en false.
    const datos: Record<string, any> = {};
    for (const c of campoFicha(tipo)) if (c !== 'nombreEstablecimiento') datos[c] = false;
    Object.assign(datos, soloCampos(req.body, campoFicha(tipo)), { idSensibilizacion: Number(id) });
    const r = await axios.post(`${sisdepBaseUrl}/api/operativa/${entidad}`, datos, buildAxiosConfig(authToken));
    res.status(201).json({ success: true, [tipo]: entidades(r.data, entidad)[0] ?? r.data });
  } catch (error: any) {
    handleProxyError(error, res, `POST /api/operativa/${entidad}`);
  }
});
}

function editarFicha(tipo: 'formal' | 'informal') {
  return asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  const entidad = idDeFicha(tipo);
  try {
    const permiso = await puedeEscribir(authToken, MODULO_SENSIBILIZACION);
    if (permiso !== true) return sinPermiso(res, permiso);
    const actual = entidades(
      (await axios.get(`${sisdepBaseUrl}/api/operativa/${entidad}`, buildAxiosConfig(authToken, { idSensibilizacion: id }))).data,
      entidad
    )[0];
    if (!actual) {
      return res.status(404).json({ success: false, message: `La sensibilización no tiene ficha ${tipo}; créela con POST` });
    }
    const datos = {
      ...soloCampos(actual, campoFicha(tipo)),
      ...soloCampos(req.body, campoFicha(tipo)),
      id: actual.id,
      idSensibilizacion: Number(id)
    };
    const motivo = typeof req.body?.motivo === 'string' ? req.body.motivo : undefined;
    const r = await axios.patch(
      `${sisdepBaseUrl}/api/operativa/${entidad}/${actual.id}`,
      motivo ? { ...datos, motivo } : datos,
      buildAxiosConfig(authToken)
    );
    res.json({ success: true, [tipo]: entidades(r.data, entidad)[0] ?? r.data });
  } catch (error: any) {
    handleProxyError(error, res, `PATCH /api/operativa/${entidad}/:id`);
  }
});
}

app.post('/operativa/sensibilizacion/:id/formal', crearFicha('formal'));
app.post('/operativa/sensibilizacion/:id/informal', crearFicha('informal'));
app.patch('/operativa/sensibilizacion/:id/formal', editarFicha('formal'));
app.patch('/operativa/sensibilizacion/:id/informal', editarFicha('informal'));

// ============================================================
// Operativa — Incautaciones (reconocimiento + acta de inventario)
// Proxy passthrough a SISDEP. Las respuestas se conservan tal cual.
// ============================================================

// IMPORTANTE: /paginated y /stream deben registrarse antes que /:id para que
// Express no capture "paginated" o "stream" como id dinámico.

// --- Reconocimiento de incautación ---

app.get('/operativa/reconocimientoIncautacion/paginated', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/operativa/reconocimientoIncautacion/paginated`,
      buildAxiosConfig(authToken, req.query)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/operativa/reconocimientoIncautacion/paginated');
  }
}));

app.get('/operativa/reconocimientoIncautacion', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/operativa/reconocimientoIncautacion`,
      buildAxiosConfig(authToken, req.query)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/operativa/reconocimientoIncautacion');
  }
}));

app.get('/operativa/reconocimientoIncautacion/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/operativa/reconocimientoIncautacion/${id}`,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/operativa/reconocimientoIncautacion/:id');
  }
}));

app.post('/operativa/reconocimientoIncautacion', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.post(
      `${sisdepBaseUrl}/api/operativa/reconocimientoIncautacion`,
      req.body,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'POST /api/operativa/reconocimientoIncautacion');
  }
}));

app.patch('/operativa/reconocimientoIncautacion/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  try {
    const upstream = await axios.patch(
      `${sisdepBaseUrl}/api/operativa/reconocimientoIncautacion/${id}`,
      req.body,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'PATCH /api/operativa/reconocimientoIncautacion/:id');
  }
}));

app.delete('/operativa/reconocimientoIncautacion/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  try {
    const upstream = await axios.delete(
      `${sisdepBaseUrl}/api/operativa/reconocimientoIncautacion/${id}`,
      buildAxiosConfig(authToken)
    );
    // Axios convierte un cuerpo vacío en "", no en null.
    res.status(upstream.status).json(upstream.data || { success: true });
  } catch (error: any) {
    handleProxyError(error, res, 'DELETE /api/operativa/reconocimientoIncautacion/:id');
  }
}));

// --- Acta de inventario ---

app.get('/operativa/actaInventario/paginated', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/operativa/actaInventario/paginated`,
      buildAxiosConfig(authToken, req.query)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/operativa/actaInventario/paginated');
  }
}));

app.get('/operativa/actaInventario/stream', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/operativa/actaInventario/stream`,
      buildAxiosConfig(authToken, req.query)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/operativa/actaInventario/stream');
  }
}));

app.get('/operativa/actaInventario', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/operativa/actaInventario`,
      buildAxiosConfig(authToken, req.query)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/operativa/actaInventario');
  }
}));

app.get('/operativa/actaInventario/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/operativa/actaInventario/${id}`,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/operativa/actaInventario/:id');
  }
}));

// POST: passthrough del stream multipart (parte "info" en JSON + PDF opcional).
// NO usar express.json — el body llega como stream binario multipart/form-data.
app.post('/operativa/actaInventario', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;

  const contentType = req.headers['content-type'];
  if (!contentType || !contentType.startsWith('multipart/form-data')) {
    return res.status(400).json({
      success: false,
      message: 'Content-Type debe ser multipart/form-data'
    });
  }

  try {
    const upstream = await axios.post(
      `${sisdepBaseUrl}/api/operativa/actaInventario`,
      req,
      {
        headers: {
          'x-access': Array.isArray(authToken) ? authToken[0] : authToken,
          'content-type': contentType,
          ...(req.headers['content-length'] ? { 'content-length': req.headers['content-length'] } : {})
        },
        maxBodyLength: 50 * 1024 * 1024,
        maxContentLength: 50 * 1024 * 1024,
        timeout: 60000
      }
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'POST /api/operativa/actaInventario');
  }
}));

// PATCH: mismo passthrough multipart; SISDEP reemplaza el PDF si viene archivo.
app.patch('/operativa/actaInventario/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;

  const contentType = req.headers['content-type'];
  if (!contentType || !contentType.startsWith('multipart/form-data')) {
    return res.status(400).json({
      success: false,
      message: 'Content-Type debe ser multipart/form-data'
    });
  }

  try {
    const upstream = await axios.patch(
      `${sisdepBaseUrl}/api/operativa/actaInventario/${id}`,
      req,
      {
        headers: {
          'x-access': Array.isArray(authToken) ? authToken[0] : authToken,
          'content-type': contentType,
          ...(req.headers['content-length'] ? { 'content-length': req.headers['content-length'] } : {})
        },
        maxBodyLength: 50 * 1024 * 1024,
        maxContentLength: 50 * 1024 * 1024,
        timeout: 60000
      }
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'PATCH /api/operativa/actaInventario/:id');
  }
}));

app.delete('/operativa/actaInventario/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  try {
    const upstream = await axios.delete(
      `${sisdepBaseUrl}/api/operativa/actaInventario/${id}`,
      buildAxiosConfig(authToken)
    );
    // Axios convierte un cuerpo vacío en "", no en null.
    res.status(upstream.status).json(upstream.data || { success: true });
  } catch (error: any) {
    handleProxyError(error, res, 'DELETE /api/operativa/actaInventario/:id');
  }
}));

// ============================================================
// Operativa — Formularios con georreferenciación (SIVEP)
// Proxy passthrough a SISDEP. Las respuestas se conservan tal cual.
// SISDEP tiene una tabla por módulo (formularioGeoPqrsd, etc.).
// ============================================================

const MODULOS_FORMULARIO_GEO = ['pqrsd', 'operativos', 'reiterativas', 'estructuras'];

function requireModuloFormularioGeo(req: Request, res: Response): string | null {
  const modulo = String(req.params.modulo ?? '');
  if (!MODULOS_FORMULARIO_GEO.includes(modulo)) {
    res.status(400).json({
      success: false,
      message: 'Módulo inválido. Debe ser pqrsd, operativos, reiterativas o estructuras.'
    });
    return null;
  }
  return modulo;
}

// IMPORTANTE: /paginated debe registrarse antes que /:modulo/:id para que
// Express no capture "paginated" como módulo dinámico.

app.get('/operativa/formularioGeo/paginated', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/operativa/formularioGeo/paginated`,
      buildAxiosConfig(authToken, req.query)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/operativa/formularioGeo/paginated');
  }
}));

app.get('/operativa/formularioGeo', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/operativa/formularioGeo`,
      buildAxiosConfig(authToken, req.query)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/operativa/formularioGeo');
  }
}));

app.get('/operativa/formularioGeo/:modulo/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const modulo = requireModuloFormularioGeo(req, res);
  if (!modulo) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/operativa/formularioGeo/${modulo}/${id}`,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/operativa/formularioGeo/:modulo/:id');
  }
}));

app.post('/operativa/formularioGeo', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.post(
      `${sisdepBaseUrl}/api/operativa/formularioGeo`,
      req.body,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'POST /api/operativa/formularioGeo');
  }
}));

app.patch('/operativa/formularioGeo/:modulo/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const modulo = requireModuloFormularioGeo(req, res);
  if (!modulo) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  try {
    const upstream = await axios.patch(
      `${sisdepBaseUrl}/api/operativa/formularioGeo/${modulo}/${id}`,
      req.body,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'PATCH /api/operativa/formularioGeo/:modulo/:id');
  }
}));

app.delete('/operativa/formularioGeo/:modulo/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const modulo = requireModuloFormularioGeo(req, res);
  if (!modulo) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  try {
    const upstream = await axios.delete(
      `${sisdepBaseUrl}/api/operativa/formularioGeo/${modulo}/${id}`,
      buildAxiosConfig(authToken)
    );
    // Axios convierte un cuerpo vacío en "", no en null.
    res.status(upstream.status).json(upstream.data || { success: true });
  } catch (error: any) {
    handleProxyError(error, res, 'DELETE /api/operativa/formularioGeo/:modulo/:id');
  }
}));

// --- Archivos (fotos y firmas): listar por módulo y ver la ficha de un archivo ---
app.get('/archivos', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const filtros = soloCampos(req.query, ['modulo', 'idModulo', 'idPersona', 'folder']);
  if (!filtros.modulo && !filtros.idPersona) {
    return res.status(400).json({ success: false, message: 'Indique modulo (y idModulo) o idPersona' });
  }
  try {
    const r = await axios.get(`${sisdepBaseUrl}/api/archivos`, buildAxiosConfig(authToken, filtros));
    res.status(r.status).json(r.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/archivos');
  }
}));

app.get('/archivos/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  try {
    const r = await axios.get(`${sisdepBaseUrl}/api/archivos/${id}`, buildAxiosConfig(authToken));
    res.status(r.status).json(r.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/archivos/:id');
  }
}));

// ============================================================
// Ofertas institucionales (FO-GGOL-015 v5) — proxy a SISDEP
// Recursos: /api/social/oferta, /api/social/necesidad,
//           /api/social/participanteOferta, /api/social/evidenciasOferta
// Los payloads y las respuestas se reenvían tal cual; los permisos
// (social_ofertas, personas y social_registro_ventero en el prellenado)
// los aplica SISDEP con el token del usuario.
// ============================================================

// IMPORTANTE: /paginated y /prellenado deben registrarse antes que /:id para que
// Express no capture "paginated" ni "prellenado" como id dinámico.

// --- Oferta ---

app.get('/social/oferta/paginated', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/social/oferta/paginated`,
      buildAxiosConfig(authToken, req.query)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/social/oferta/paginated');
  }
}));

// Prellenado del formulario: ventero, persona, dirección, integrantes, autorización y estudio.
app.get('/social/oferta/prellenado/:idVentero', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const idVentero = requireNumericParam(req, res, 'idVentero');
  if (!idVentero) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/social/oferta/prellenado/${idVentero}`,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/social/oferta/prellenado/:idVentero');
  }
}));

app.get('/social/oferta', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/social/oferta`,
      buildAxiosConfig(authToken, req.query)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/social/oferta');
  }
}));

app.get('/social/oferta/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/social/oferta/${id}`,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/social/oferta/:id');
  }
}));

app.post('/social/oferta', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.post(
      `${sisdepBaseUrl}/api/social/oferta`,
      req.body,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'POST /api/social/oferta');
  }
}));

app.patch('/social/oferta/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  try {
    const upstream = await axios.patch(
      `${sisdepBaseUrl}/api/social/oferta/${id}`,
      req.body,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'PATCH /api/social/oferta/:id');
  }
}));

app.delete('/social/oferta/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  try {
    const upstream = await axios.delete(
      `${sisdepBaseUrl}/api/social/oferta/${id}`,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data ?? { success: true });
  } catch (error: any) {
    handleProxyError(error, res, 'DELETE /api/social/oferta/:id');
  }
}));

// --- Necesidad (la crea el formulario antes de la oferta) ---

app.get('/social/necesidad/paginated', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/social/necesidad/paginated`,
      buildAxiosConfig(authToken, req.query)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/social/necesidad/paginated');
  }
}));

app.get('/social/necesidad', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/social/necesidad`,
      buildAxiosConfig(authToken, req.query)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/social/necesidad');
  }
}));

app.get('/social/necesidad/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/social/necesidad/${id}`,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/social/necesidad/:id');
  }
}));

app.post('/social/necesidad', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.post(
      `${sisdepBaseUrl}/api/social/necesidad`,
      req.body,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'POST /api/social/necesidad');
  }
}));

app.patch('/social/necesidad/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  try {
    const upstream = await axios.patch(
      `${sisdepBaseUrl}/api/social/necesidad/${id}`,
      req.body,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'PATCH /api/social/necesidad/:id');
  }
}));

app.delete('/social/necesidad/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  try {
    const upstream = await axios.delete(
      `${sisdepBaseUrl}/api/social/necesidad/${id}`,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data ?? { success: true });
  } catch (error: any) {
    handleProxyError(error, res, 'DELETE /api/social/necesidad/:id');
  }
}));

// --- Participante de la oferta (verificación y seguimiento) ---

app.get('/social/participanteOferta/paginated', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/social/participanteOferta/paginated`,
      buildAxiosConfig(authToken, req.query)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/social/participanteOferta/paginated');
  }
}));

app.get('/social/participanteOferta', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/social/participanteOferta`,
      buildAxiosConfig(authToken, req.query)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/social/participanteOferta');
  }
}));

app.get('/social/participanteOferta/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/social/participanteOferta/${id}`,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/social/participanteOferta/:id');
  }
}));

app.post('/social/participanteOferta', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.post(
      `${sisdepBaseUrl}/api/social/participanteOferta`,
      req.body,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'POST /api/social/participanteOferta');
  }
}));

app.patch('/social/participanteOferta/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  try {
    const upstream = await axios.patch(
      `${sisdepBaseUrl}/api/social/participanteOferta/${id}`,
      req.body,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'PATCH /api/social/participanteOferta/:id');
  }
}));

app.delete('/social/participanteOferta/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  try {
    const upstream = await axios.delete(
      `${sisdepBaseUrl}/api/social/participanteOferta/${id}`,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data ?? { success: true });
  } catch (error: any) {
    handleProxyError(error, res, 'DELETE /api/social/participanteOferta/:id');
  }
}));

// --- Evidencias de la oferta (solo lectura y alta: SISDEP rechaza PATCH y DELETE) ---

app.get('/social/evidenciasOferta/paginated', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/social/evidenciasOferta/paginated`,
      buildAxiosConfig(authToken, req.query)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/social/evidenciasOferta/paginated');
  }
}));

app.get('/social/evidenciasOferta', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/social/evidenciasOferta`,
      buildAxiosConfig(authToken, req.query)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/social/evidenciasOferta');
  }
}));

app.get('/social/evidenciasOferta/:id', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  const id = requireNumericId(req, res);
  if (!id) return;
  try {
    const upstream = await axios.get(
      `${sisdepBaseUrl}/api/social/evidenciasOferta/${id}`,
      buildAxiosConfig(authToken)
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'GET /api/social/evidenciasOferta/:id');
  }
}));

// POST: passthrough del stream multipart (parte "info" en JSON + el archivo de la evidencia).
// NO usar express.json — el body llega como stream binario multipart/form-data.
app.post('/social/evidenciasOferta', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;

  const contentType = req.headers['content-type'];
  if (!contentType || !contentType.startsWith('multipart/form-data')) {
    return res.status(400).json({
      success: false,
      message: 'Content-Type debe ser multipart/form-data (parte info + archivo)'
    });
  }

  try {
    const upstream = await axios.post(
      `${sisdepBaseUrl}/api/social/evidenciasOferta`,
      req,
      {
        headers: {
          'x-access': Array.isArray(authToken) ? authToken[0] : authToken,
          'content-type': contentType,
          ...(req.headers['content-length'] ? { 'content-length': req.headers['content-length'] } : {})
        },
        maxBodyLength: 50 * 1024 * 1024,
        maxContentLength: 50 * 1024 * 1024,
        timeout: 60000
      }
    );
    res.status(upstream.status).json(upstream.data);
  } catch (error: any) {
    handleProxyError(error, res, 'POST /api/social/evidenciasOferta');
  }
}));

// --- Catálogos del formulario ---
app.get('/dominios/tipoOferta', proxyGetCatalogo('/api/dominios/tipoOferta'));
app.get('/dominios/tipoNecesidad', proxyGetCatalogo('/api/dominios/tipoNecesidad'));
app.get('/dominios/tipoConocimiento', proxyGetCatalogo('/api/dominios/tipoConocimiento'));
app.get('/dominios/tipoEvidencia', proxyGetCatalogo('/api/dominios/tipoEvidencia'));
app.get('/dominios/nacionalidad', proxyGetCatalogo('/api/dominios/nacionalidad'));
app.get('/dominios/parentesco', proxyGetCatalogo('/api/dominios/parentesco'));
app.get('/dominios/ocupacion', proxyGetCatalogo('/api/dominios/ocupacion'));
app.get('/dominios/escolaridad', proxyGetCatalogo('/api/dominios/escolaridad'));
app.get('/dominios/estadoCivil', proxyGetCatalogo('/api/dominios/estadoCivil'));
app.get('/dominios/sexo', proxyGetCatalogo('/api/dominios/sexo'));
app.get('/dominios/tipoDocumento', proxyGetCatalogo('/api/dominios/tipoDocumento'));
app.get('/dominios/programaOEntidad', proxyGetCatalogo('/api/dominios/programaOEntidad'));
app.get('/dominios/remisionOferta', proxyGetCatalogo('/api/dominios/remisionOferta'));

// --- Reporte Excel de ofertas (SISDEP exige los ids en el body) ---
app.post('/social/reportes/reporteOfertasInstitucionalesIndex/excel', asyncHandler(async (req: Request, res: Response) => {
  const authToken = requireToken(req, res);
  if (!authToken) return;
  try {
    const upstream = await axios.post(
      `${sisdepBaseUrl}/api/social/reportes/reporteOfertasInstitucionalesIndex/excel`,
      req.body,
      {
        headers: {
          'x-access': Array.isArray(authToken) ? authToken[0] : authToken,
          'Content-Type': 'application/json'
        },
        responseType: 'stream',
        timeout: 60000,
        validateStatus: () => true
      }
    );

    if (upstream.status >= 400) {
      let body = '';
      for await (const chunk of upstream.data) body += chunk.toString();
      let parsed: any = { message: body || 'Error en el servidor remoto' };
      try { parsed = JSON.parse(body); } catch { /* texto plano */ }
      return res.status(upstream.status).json({
        success: false,
        message: mensajeSisdep(parsed, 'Error en el servidor remoto'),
        ...marcaSesionVencida(upstream.status)
      });
    }

    if (upstream.headers['content-type']) res.set('Content-Type', upstream.headers['content-type'] as string);
    if (upstream.headers['content-length']) res.set('Content-Length', upstream.headers['content-length'] as string);
    if (upstream.headers['content-disposition']) res.set('Content-Disposition', upstream.headers['content-disposition'] as string);
    res.status(upstream.status);
    upstream.data.on('error', () => res.destroy());
    upstream.data.pipe(res);
  } catch (error: any) {
    handleProxyError(error, res, 'POST /api/social/reportes/reporteOfertasInstitucionalesIndex/excel');
  }
}));

export { app };

// HTTP plano. En producción, el TLS lo termina un reverse proxy (nginx/ALB/etc.).
if (process.env.NODE_ENV !== 'test') {
  http.createServer(app).listen(port, '0.0.0.0', () => {
    console.log(`Servidor HTTP corriendo en el puerto ${port} (${isProduction ? 'producción' : 'desarrollo'})`);
  });
}
