/**
 * Cliente de Shopify Admin API para leer pedidos y sus notas.
 *
 * AUTENTICACION (client credentials grant)
 * -----------------------------------------
 * La app se creo en el Dev Dashboard de Shopify bajo la organizacion del
 * comerciante, asi que no hay un token `shpat_` fijo en el admin: el token se
 * pide programaticamente con el Client ID + Client Secret.
 *
 *   POST https://{shop}.myshopify.com/admin/oauth/access_token
 *   grant_type=client_credentials
 *
 * El token expira a las 24h, asi que se cachea en memoria y se renueva un
 * minuto antes de expirar. Si una llamada devuelve 401 (token revocado o
 * scopes cambiados), se fuerza la renovacion y se reintenta una vez.
 *
 * SCOPES
 * ------
 * `read_orders` cubre solo los ultimos 60 dias de pedidos.
 * `read_all_orders` (que hay que declarar junto a `read_orders`) da acceso a
 * todo el historial.
 */

const { combineSignals } = require("./abort.js");

// En local carga el .env; en Vercel no hace nada (no hay archivo .env).
// dotenv no pisa las variables ya definidas, asi que en produccion manda Vercel.
// Va antes de leer las variables de entorno.
try {
  require("dotenv").config();
} catch {
  /* dotenv es opcional */
}

const SHOPIFY_SHOP = process.env.SHOPIFY_SHOP || "mondano-chile";
const API_VERSION = process.env.SHOPIFY_API_VERSION || "2026-10";
const REQUEST_TIMEOUT_MS = Number(process.env.SHOPIFY_TIMEOUT_MS || 20000);

// Cache del token: { token, expiresAt, scope, de }
let tokenCache = null;

// Ultimo error de la Admin API. Antes, cuando el secret estaba vencido, el
// bot caia en silencio (las politicas y la guia de tallas salian vacias) y
// el diagnostico de /health echaba la culpa a un scope que no era el
// problema. Con esto el error real se ve.
let ultimoErrorAdmin = null;

// Cache de pedidos: Map<nombre, { order, savedAt }>
const orderCache = new Map();
const ORDER_CACHE_MS = Number(process.env.SHOPIFY_ORDER_CACHE_MS || 60000);

/**
 * Pares de credenciales de la Admin API disponibles, en orden de preferencia.
 *
 * Shopify caduca el secret cuando se regenera en el panel del app. Como
 * aqui conviven SHOPIFY_CLIENT_* (la app que usa el bot) y
 * SHOPIFY_ADMIN_CLIENT_* (la app de admin), se prueban ambos y se recuerda
 * el que responde: antes, con un secret vencido el bot se caia entero
 * (pedidos, catalogo, politicas y guia de tallas).
 *
 * @returns {Array<{id: string, secret: string, de: string}>}
 */
function paresCredenciales() {
  const pares = [];
  if (process.env.SHOPIFY_ADMIN_CLIENT_ID && process.env.SHOPIFY_ADMIN_CLIENT_SECRET) {
    pares.push({
      id: process.env.SHOPIFY_ADMIN_CLIENT_ID,
      secret: process.env.SHOPIFY_ADMIN_CLIENT_SECRET,
      de: "SHOPIFY_ADMIN_CLIENT_*",
    });
  }
  if (process.env.SHOPIFY_CLIENT_ID && process.env.SHOPIFY_CLIENT_SECRET) {
    pares.push({
      id: process.env.SHOPIFY_CLIENT_ID,
      secret: process.env.SHOPIFY_CLIENT_SECRET,
      de: "SHOPIFY_CLIENT_*",
    });
  }
  return pares;
}

/**
 * Pide (o renueva) el access token de la Admin API.
 *
 * @param {object} [options] { force } fuerza la renovacion.
 * @returns {Promise<string>} Access token.
 */
async function getAccessToken({ force = false } = {}) {
  if (
    !force &&
    tokenCache &&
    tokenCache.token &&
    Date.now() < tokenCache.expiresAt - 60_000
  ) {
    return tokenCache.token;
  }

  const pares = paresCredenciales();
  if (!pares.length) {
    throw new Error(
      "SHOPIFY_CLIENT_ID y SHOPIFY_CLIENT_SECRET no estan configurados"
    );
  }

  // Si ya sabemos que par funciona, se prueba primero ese.
  if (tokenCache && tokenCache.de) {
    pares.sort((a, b) => (a.de === tokenCache.de ? -1 : b.de === tokenCache.de ? 1 : 0));
  }

  let ultimoError = null;
  for (const par of pares) {
    try {
      const response = await fetch(
        `https://${SHOPIFY_SHOP}.myshopify.com/admin/oauth/access_token`,
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "client_credentials",
            client_id: par.id,
            client_secret: par.secret,
          }),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        }
      );

      if (!response.ok) {
        const detail = await response.text().catch(() => "");
        ultimoError = `Shopify token error ${response.status} (${par.de}): ${detail.slice(0, 120)}`;
        ultimoErrorAdmin = ultimoError;
        console.warn(`[shopify] ${par.de} no sirvio: ${response.status}`);
        continue;
      }

      const data = await response.json();
      tokenCache = {
        token: data.access_token,
        expiresAt: Date.now() + (Number(data.expires_in) || 86400) * 1000,
        scope: data.scope || null,
        de: par.de,
      };
      console.log(
        `[shopify] token renovado con ${par.de} (scopes: ${tokenCache.scope})`
      );
      return tokenCache.token;
    } catch (error) {
      ultimoError = `${par.de}: ${error.message}`;
      ultimoErrorAdmin = ultimoError;
      console.warn(`[shopify] fallo pidiendo token con ${par.de}: ${error.message}`);
    }
  }

  throw new Error(ultimoErrorAdmin || ultimoError || "no se pudo obtener un token de Shopify");
}

/**
 * Hace una llamada a la Admin API REST, renovando el token si hace falta.
 *
 * @param {string} path Ruta relativa, p.ej. "/orders.json".
 * @param {object} [options] { method, params, body }
 * @returns {Promise<object>} JSON de la respuesta.
 */
async function shopifyFetch(path, { method = "GET", params = {}, body, signal } = {}) {
  const url = new URL(
    `https://${SHOPIFY_SHOP}.myshopify.com/admin/api/${API_VERSION}${path}`
  );
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }

  const doRequest = async (token) =>
    fetch(url, {
      method,
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": token,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: combineSignals(signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)),
    });

  let token = await getAccessToken();
  let response = await doRequest(token);

  // 401 = token expirado/revocado: se renueva y se reintenta una vez.
  if (response.status === 401) {
    token = await getAccessToken({ force: true });
    response = await doRequest(token);
  }

  const text = await response.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }

  if (!response.ok) {
    throw new Error(
      `Shopify ${method} ${path} -> ${response.status}: ${text.slice(0, 200)}`
    );
  }

  return data;
}

/**
 * Normaliza un identificador de pedido al nombre de Shopify.
 * Acepta "MON3007", "mon-3007", "#MON3007" y devuelve "MON3007".
 *
 * @param {string} value Identificador.
 * @returns {string|null}
 */
function normalizeOrderName(value) {
  if (!value) return null;
  const digits = String(value)
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .replace(/^MON/, "")
    .replace(/^#/, "");
  if (!/^\d{3,}$/.test(digits)) return null;
  return `MON${digits}`;
}

/**
 * Lee un pedido por su nombre (MON3007) usando GraphQL.
 *
 * IMPORTANTE: hay que usar GraphQL y no REST. Con `read_all_orders` la
 * conexion `orders` de GraphQL devuelve los 3700+ pedidos del historico
 * (desde 2021), mientras que REST `/orders.json` solo devuelve 76 y
 * `?name=` no encuentra los antiguos (p.ej. MON4500 responde vacio).
 *
 * @param {string} orderName Nombre del pedido.
 * @param {object} [options] { fresh } ignora la cache.
 * @returns {Promise<object|null>} El pedido, o null si no existe.
 */
async function getOrder(orderName, { fresh = false, signal } = {}) {
  const name = normalizeOrderName(orderName);
  if (!name) return null;

  if (!fresh) {
    const cached = orderCache.get(name);
    if (cached && Date.now() - cached.savedAt < ORDER_CACHE_MS) {
      return cached.order;
    }
  }

  const query = `query ($name: String!) {
    orders(first: 1, query: $name) {
      edges {
        node {
          id
          name
          createdAt
          note
          displayFulfillmentStatus
          fulfillments(first: 10) { id status createdAt trackingInfo { number url company } }
          metafields(first: 30) { edges { node { namespace key type value } } }
          events(first: 50) {
            edges {
              node {
                __typename
                ... on CommentEvent { message createdAt }
                ... on BasicEvent { message createdAt }
              }
            }
          }
          lineItems(first: 20) { edges { node { title quantity variantTitle } } }
        }
      }
    }
  }`;

  // La busqueda de GraphQL espera el formato "name:MON3007".
  const node = await graphql(query, { name: `name:${name}` }, { signal }).then(
    (data) => data?.orders?.edges?.[0]?.node || null
  );

  if (!node) {
    orderCache.delete(name);
    return null;
  }

  // Campos que solo existen en REST: note_attributes y las propiedades de
  // las lineas. Se piden por id, que si funciona para pedidos antiguos.
  const rest = await fetchOrderRest(node.id, { signal }).catch(() => null);

  const metafields = (node.metafields?.edges || [])
    .map((e) => e.node)
    .filter((m) => m && m.value);

  const events = node.events?.edges || []
    .map((e) => e.node)
    .filter((e) => e && e.message);

  const order = {
    id: node.id,
    name: node.name,
    created_at: node.createdAt,
    note: node.note,
    fulfillmentStatus: node.displayFulfillmentStatus || null,
    // OJO: fulfillments es una lista, no una conexion con edges. Antes se
    // leia como conexion (.edges) y la lista salia SIEMPRE vacia.
    fulfillments: (node.fulfillments || []).filter(Boolean),
    metafields,
    events,
    line_items: (rest?.line_items || []).length
      ? rest.line_items
      : (node.lineItems?.edges || []).map((e) => ({
          title: e.node.title,
          quantity: e.node.quantity,
          variant_title: e.node.variantTitle,
          properties: [],
        })),
    note_attributes: rest?.note_attributes || [],
  };

  orderCache.set(name, { order, savedAt: Date.now() });
  return order;
}

/**
 * Pide un pedido por su id via REST (para los campos que no existen en
 * GraphQL: note_attributes, propiedades de linea).
 *
 * @param {string} gid Id del pedido (gid://shopify/Order/...).
 * @returns {Promise<object|null>}
 */
async function fetchOrderRest(gid, { signal } = {}) {
  const id = String(gid || "").split("/").pop();
  if (!id) return null;
  const data = await shopifyFetch(`/orders/${id}.json`, { signal });
  return data.order || null;
}

/**
 * Ejecuta una query GraphQL de la Admin API.
 *
 * @param {string} query Consulta.
 * @param {object} [variables] Variables.
 * @returns {Promise<object>} data de la respuesta.
 */
async function graphql(query, variables = {}, { signal } = {}) {
  const url = `https://${SHOPIFY_SHOP}.myshopify.com/admin/api/${API_VERSION}/graphql.json`;
  const doRequest = async (token) =>
    fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": token,
      },
      body: JSON.stringify({ query, variables }),
      signal: combineSignals(signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)),
    });

  let token = await getAccessToken();
  let response = await doRequest(token);
  if (response.status === 401) {
    token = await getAccessToken({ force: true });
    response = await doRequest(token);
  }

  const data = await response.json().catch(() => ({}));
  if (data.errors) {
    const err = new Error(
      `Shopify GraphQL: ${JSON.stringify(data.errors).slice(0, 250)}`
    );
    ultimoErrorAdmin = err.message;
    throw err;
  }
  return data.data || {};
}

/**
 * Junta TODAS las notas que puede tener un pedido, en un solo objeto.
 *
 * Busca en:
 *   - order.note              (la nota del pedido)
 *   - order.note_attributes    (atributos de nota)
 *   - line_items[].properties  (propiedades de la linea)
 *   - metafields del pedido    (GraphQL)
 *   - comentarios del timeline (GraphQL, CommentEvent)
 *
 * Los comentarios del timeline son importantes: es ahi donde el equipo
 * escribe las notas de operacion (NUEVO ENVIO, REEMBOLSADO, CORREGIR
 * TALLA...) y donde podrian anotar las etapas de fabricacion.
 *
 * @param {string} orderName Nombre del pedido.
 * @returns {Promise<object>} { name, found, notes, note, properties, metafields, comments }
 */
async function getOrderContext(orderName, { signal } = {}) {
  const name = normalizeOrderName(orderName);
  const order = await getOrder(name, { signal });

  if (!order) {
    return {
      name,
      found: false,
      notes: "",
      note: null,
      properties: [],
      metafields: [],
      comments: [],
      lineItems: [],
    };
  }

  const note = (order.note || "").trim();

  const attributes = (order.note_attributes || [])
    .map((a) => `${a.name}: ${a.value}`)
    .filter(Boolean);

  const properties = [];
  for (const item of order.line_items || []) {
    for (const prop of item.properties || []) {
      properties.push(`${item.title} — ${prop.name}: ${prop.value}`);
    }
  }

  const metafields = order.metafields || [];
  const comments = (order.events || [])
    .filter((e) => e.__typename === "CommentEvent")
    .map((e) => e.message);

  const parts = [];
  if (note) parts.push(note);
  if (attributes.length) parts.push(attributes.join("\n"));
  if (properties.length) parts.push(properties.join("\n"));
  if (metafields.length) {
    parts.push(metafields.map((m) => `${m.key}: ${m.value}`).join("\n"));
  }
  if (comments.length) parts.push(comments.join("\n"));

  return {
    name,
    found: true,
    notes: parts.join("\n").trim(),
    note,
    properties,
    metafields,
    comments,
    // "Estado de preparacion del pedido" (columna del admin de Shopify).
    // Es la fuente de verdad del taller: un pedido puede tener etiqueta de
    // envio generada y aun asi seguir en el taller, o al reves.
    fulfillmentStatus: order.fulfillmentStatus || null,
    prepared: isPreparedOrder(order),
    createdAt: order.created_at,
    // Numero de rastreo que quedo guardado en el pedido de Shopify. Sirve
    // para los pedidos que el bot no proceso (anteriores a la integracion
    // o despachados por otro sistema): con ese numero se le pregunta el
    // estado a Envia.
    trackingNumber: trackingDeShopify(order),
    trackingUrl: urlDeRastreo(order),
    trackingCompany: transportistaDeShopify(order),
    lineItems: (order.line_items || []).map((i) => ({
      title: i.title,
      quantity: i.quantity,
      variant: i.variant_title || null,
    })),
  };
}

/**
 * Numero de rastreo de un pedido, tomado de sus fulfillments.
 *
 * OJO: `trackingInfo` es una LISTA (a veces vacia), no un objeto.
 *
 * @param {object} order Pedido (formato de getOrder).
 * @returns {string|null}
 */
function trackingDeShopify(order) {
  for (const f of (order && order.fulfillments) || []) {
    const ti = Array.isArray(f.trackingInfo) ? f.trackingInfo[0] : f.trackingInfo;
    const n = (ti && ti.number) || f.trackingNumber || null;
    if (n) return String(n).trim();
  }
  return null;
}

/**
 * Link de seguimiento (el de Chilexpress o el que traiga la transportista).
 *
 * @param {object} order Pedido (formato de getOrder).
 * @returns {string|null}
 */
function urlDeRastreo(order) {
  for (const f of (order && order.fulfillments) || []) {
    const ti = Array.isArray(f.trackingInfo) ? f.trackingInfo[0] : f.trackingInfo;
    const u = (ti && ti.url) || null;
    if (u) return u;
  }
  return null;
}

/**
 * Transportista del envio (Chilexpress, etc.).
 *
 * @param {object} order Pedido (formato de getOrder).
 * @returns {string|null}
 */
function transportistaDeShopify(order) {
  for (const f of (order && order.fulfillments) || []) {
    const ti = Array.isArray(f.trackingInfo) ? f.trackingInfo[0] : f.trackingInfo;
    const c = (ti && ti.company) || f.trackingCompany || null;
    if (c) return c;
  }
  return null;
}

/**
 * Scopes que tiene el token actual (para diagnostico).
 *
 * @returns {Promise<object[]>} Lista de { handle, description }.
 */
async function getGrantedScopes() {
  const query = `query {
    currentAppInstallation {
      accessScopes { handle description }
    }
  }`;

  const url = `https://${SHOPIFY_SHOP}.myshopify.com/admin/api/${API_VERSION}/graphql.json`;
  const token = await getAccessToken();
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Shopify-Access-Token": token,
    },
    body: JSON.stringify({ query }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const data = await response.json().catch(() => ({}));
  return data?.data?.currentAppInstallation?.accessScopes || [];
}

/**
 * Normaliza un telefono a un formato comparable.
 *
 * Chile: 9 digitos moviles (9XXXX XXXX), 8 digitos fijos, con o sin 56.
 *
 * @param {string} phone Telefono.
 * @returns {string|null}
 */
function normalizePhone(phone) {
  if (!phone) return null;
  let digits = String(phone).replace(/\D/g, "");
  if (!digits) return null;
  if (digits.length === 11 && digits.startsWith("56")) return digits;
  if (digits.length === 11) return digits;
  if (digits.length === 9 && digits.startsWith("9")) return `56${digits}`;
  if (digits.length === 8) return `56${digits}`;
  return digits;
}

/**
 * Indica si dos telefonos son el mismo numero.
 *
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function phonesMatch(a, b) {
  const na = normalizePhone(a);
  const nb = normalizePhone(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  // El "9" extra no debe impedir el match.
  if (na.slice(-8) === nb.slice(-8)) return true;
  const strip = (s) => (s.startsWith("569") ? "56" + s.slice(3) : s);
  return strip(na) === strip(nb);
}

// ---------------------------------------------------------------------------
// Indice telefono -> pedidos
// ---------------------------------------------------------------------------
// El telefono del cliente NO esta en Envia (alla va un telefono de fabrica)
// ni en Supabase. La unica fuente real es `shipping_address.phone` de
// Shopify. Y la busqueda por `phone:` de GraphQL no filtra, asi que hay que
// indexar los pedidos por telefono.
//
// El indice se guarda en memoria con TTL y se refresca en segundo plano.

let phoneIndex = null; // Map<telefono, [{name, createdAt, note}]>
let phoneIndexBuiltAt = 0;
let phoneIndexBuilding = false;

const PHONE_INDEX_TTL_MS = Number(
  process.env.SHOPIFY_PHONE_INDEX_TTL_MS || 30 * 60 * 1000
);

/**
 * Construye el indice telefono -> pedidos recorriendo todo el historico.
 *
 * @returns {Promise<Map<string, object[]>>}
 */
async function buildPhoneIndex() {
  const index = new Map();
  let after = null;
  let pages = 0;

  const query = `query ($after: String) {
    orders(first: 250, after: $after, sortKey: CREATED_AT, reverse: true) {
      edges {
        node {
          name
          createdAt
          shippingAddress { phone }
        }
      }
      pageInfo { hasNextPage endCursor }
    }
  }`;

  while (pages < 30) {
    const data = await graphql(query, { after });
    const edges = data.orders?.edges || [];
    if (!edges.length) break;
    pages++;

    for (const edge of edges) {
      const node = edge.node;
      const phone = normalizePhone(node.shippingAddress?.phone);
      if (!phone) continue;
      if (!index.has(phone)) index.set(phone, []);
      index.get(phone).push({
        name: node.name,
        createdAt: node.createdAt,
      });
    }

    if (!data.orders.pageInfo.hasNextPage) break;
    after = data.orders.pageInfo.endCursor;
  }

  phoneIndex = index;
  phoneIndexBuiltAt = Date.now();
  phoneIndexBuilding = false;
  console.log(
    `[shopify] indice de telefonos: ${index.size} telefonos, ${pages} paginas`
  );
  return index;
}

/**
 * Devuelve el indice de telefonos, construyolo si hace falta.
 *
 * @param {object} [options] { maxWait } ms maximos de espera.
 * @returns {Promise<Map<string, object[]>|null>}
 */
async function getPhoneIndex({ maxWait = 20000 } = {}) {
  const fresh =
    phoneIndex && Date.now() - phoneIndexBuiltAt < PHONE_INDEX_TTL_MS;
  if (fresh) return phoneIndex;

  if (phoneIndexBuilding) {
    // Ya se esta construyendo: se espera un poco por el resultado.
    const deadline = Date.now() + maxWait;
    while (phoneIndexBuilding && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
    }
    return phoneIndex;
  }

  phoneIndexBuilding = true;
  try {
    return await buildPhoneIndex();
  } catch (error) {
    phoneIndexBuilding = false;
    console.error("[shopify] error construyendo el indice:", error.message);
    return phoneIndex;
  }
}

/**
 * Busca los pedidos de un cliente por su telefono.
 *
 * @param {string} phone Telefono del cliente.
 * @param {object} [options] { maxWait } espera maxima por el indice.
 * @returns {Promise<object[]>} Pedidos del cliente, del mas nuevo al mas viejo.
 */
async function findOrdersByPhone(phone, { maxWait = 20000 } = {}) {
  const target = normalizePhone(phone);
  if (!target) return [];

  const index = await getPhoneIndex({ maxWait });
  if (!index) return [];

  // Se comparan con phonesMatch por si el formato guardado difiere.
  for (const [key, pedidos] of index.entries()) {
    if (key === target || phonesMatch(key, target)) {
      return pedidos.slice().sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
    }
  }
  return [];
}

/**
 * Dice si el pedido ya esta "Preparado" (columna "estado de preparacion del
 * pedido" del admin de Shopify).
 *
 * Verificado contra el admin: MON4705 y MON4720 muestran "Preparado" y tienen
 * displayFulfillmentStatus = FULFILLED; MON4706 muestra "No preparado" y tiene
 * UNFULFILLED. La app de Envia marca el pedido como preparado cuando genera
 * la etiqueta, asi que "preparado" = ya tiene etiqueta de envio.
 *
 * @param {object} order Pedido (GraphQL) normalizado.
 * @returns {boolean}
 */
function isPreparedOrder(order) {
  if (!order) return false;
  if (order.fulfillmentStatus === "FULFILLED") return true;
  return (order.fulfillments || []).length > 0;
}


// ---------------------------------------------------------------------------
// Contenido de la tienda: politicas y guias de tallas
// ---------------------------------------------------------------------------
// Requiere los scopes `read_content` (paginas) y `read_products`
// (descripciones, donde esta la tabla de medidas de cada prenda).

let pagesCache = null; // Map<handle, {title, body}>
let pagesCacheAt = 0;
// Ultimo resultado de la lectura de contenido (para /health).
let POLITICA_DISPONIBLE = false;
let GUIA_DISPONIBLE = false;
const PAGES_TTL_MS = Number(process.env.SHOPIFY_PAGES_TTL_MS || 30 * 60 * 1000);

/**
 * Quita el HTML de un texto y lo deja legible.
 *
 * @param {string} html Texto con HTML.
 * @returns {string}
 */
function htmlToText(html) {
  if (!html) return "";
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<\/t[dh]>/gi, " | ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Trae todas las paginas de la tienda (guia de tallas, politicas, etc).
 *
 * @returns {Promise<Map<string, object>>} handle -> { title, body }
 */
async function getPages() {
  if (pagesCache && Date.now() - pagesCacheAt < PAGES_TTL_MS) {
    return pagesCache;
  }

  const query = `query {
    pages(first: 50) {
      nodes { title handle body }
    }
  }`;

  const data = await graphql(query);
  const map = new Map();
  for (const node of data.pages?.nodes || []) {
    if (node?.handle) map.set(node.handle, { title: node.title, body: node.body });
  }
  pagesCache = map;
  pagesCacheAt = Date.now();
  console.log(`[shopify] paginas: ${map.size}`);
  return map;
}

/**
 * Texto de la politica de cambios y devoluciones.
 *
 * Busca una pagina cuyo titulo o handle hable de cambios, devoluciones,
 * garantias o reembolsos.
 *
 * @returns {Promise<string>}
 */
async function getPolicyText() {
  try {
    const pages = await getPages();
    // Solo las paginas que hablan de cambios/devoluciones. Se excluyen
    // privacidad, terminos y faq (tienen mas texto y ganarian el filtro).
    const regex = /cambio|devolucion|garantia|reembolso/i;
    const excluir = /privacidad|privacy|terminos|condiciones|faq|quienes|mayoristas/i;

    // Hay varias paginas que hablan del tema (una es un formulario vacio).
    // Se queda con la que tiene MAS contenido.
    let mejor = null;
    let mejorTexto = "";
    for (const [handle, page] of pages) {
      if (!regex.test(handle) && !regex.test(page.title || "")) continue;
      if (excluir.test(handle) || excluir.test(page.title || "")) continue;
      const texto = htmlToText(page.body);
      if (texto.length > mejorTexto.length) {
        mejor = handle;
        mejorTexto = texto;
      }
    }

    if (mejor) {
      console.log(
        `[shopify] politica de cambios/devoluciones: ${mejor} (${mejorTexto.length} chars)`
      );
      POLITICA_DISPONIBLE = mejorTexto.length > 0;
      return mejorTexto.slice(0, 4000);
    }
    console.log("[shopify] no hay pagina de cambios/devoluciones");
  } catch (error) {
    console.warn("[shopify] no se pudo leer la politica:", error.message);
  }
  return "";
}

/**
 * Texto de la guia de tallas de la tienda.
 *
 * @returns {Promise<string>}
 */
async function getSizeGuideText() {
  const g = await getSizeGuide();
  return g.texto;
}

/**
 * Guia de tallas de la tienda: texto e imagen.
 *
 * En este store la tabla de medidas es una IMAGEN dentro de la pagina, asi
 * que el modelo (que es de texto) no puede leerla. Se le pasa la URL para
 * que el bot la comparta con el cliente.
 *
 * @returns {Promise<{texto: string, imagen: string|null}>}
 */
async function getSizeGuide() {
  const vacio = { texto: "", imagen: null };
  try {
    const pages = await getPages();
    const regex = /talla|size|medida/i;
    let mejor = null;
    let mejorLargo = 0;
    for (const [handle, page] of pages) {
      if (!regex.test(handle) && !regex.test(page.title || "")) continue;
      const largo = htmlToText(page.body).length;
      if (largo >= mejorLargo) {
        mejor = page;
        mejorLargo = largo;
      }
    }
    if (!mejor) {
      console.log("[shopify] no hay guia de tallas");
      return vacio;
    }
    const texto = htmlToText(mejor.body);
    const img = (mejor.body || "").match(/<img[^>]+src="([^"]+)"/i);
    GUIA_DISPONIBLE = true;
    console.log(
      `[shopify] guia de tallas: ${mejor.title} (${texto.length} chars, imagen=${img ? "si" : "no"})`
    );
    return { texto: texto.slice(0, 3000), imagen: img ? img[1] : null };
  } catch (error) {
    console.warn("[shopify] no se pudo leer la guia de tallas:", error.message);
    return vacio;
  }
}

/**
 * Tabla de medidas de un producto, extraida de su descripcion.
 *
 * En las descripciones del store la tabla viene como "TABLA DE MEDIDAS POR
 * TALLA" seguida de una tabla.
 *
 * @param {string} titulo Titulo (o parte) del producto.
 * @returns {Promise<string>}
 */
async function getProductSizeTable(titulo) {
  const vacio = { texto: "", imagen: null };
  if (!titulo) return vacio;
  try {
    const query = `query ($title: String!) {
      products(first: 1, query: $title) {
        nodes { title bodyHtml }
      }
    }`;
    const data = await graphql(query, { title: `title:*${titulo}* status:active` });
    const node = data.products?.nodes?.[0];
    if (!node?.bodyHtml) return vacio;

    const raw = node.bodyHtml;
    const idx = raw.search(/talla/i);
    if (idx === -1) return vacio;

    // Zona de la tabla de medidas: desde "Talla:" hasta el siguiente bloque
    // (cuidado y mantenimiento, o el siguiente encabezado).
    let zona = raw.slice(idx, idx + 2500);

    // La imagen de la tabla viene justo despues de "Talla:". El texto que
    // interesa es el que va antes de ella.
    const img = zona.match(/<img[^>]+src="([^"]+)"/i);
    const posImg = img ? zona.indexOf(img[0]) : -1;
    if (posImg > 0) zona = zona.slice(0, posImg);

    const texto = htmlToText(zona)
      .split(/\n/)
      .filter((l) => l.trim())
      .slice(0, 12)
      .join("\n")
      .trim();

    return { texto: texto.slice(0, 700), imagen: img ? img[1] : null };
  } catch (error) {
    console.warn("[shopify] no se pudo leer la tabla de medidas:", error.message);
    return vacio;
  }
}


/**
 * Palabras vacias que no sirven para buscar un producto.
 */
const STOPWORDS = new Set([
  "hola","gracias","pedido","orden","compra","envio","entrega","cuando","donde",
  "que","como","quiero","talla","tallas","cambio","devolucion","seguimiento",
  "numero","ayuda","asesor","holis","buenas","dias","tardes","favor","por",
  "este","esta","este","todo","nada","algo","mas","pero","porque","tiene",
  "pueden","puede","hacen","hace","saben","sabe","cual","cuanto","seria",
  "hola","buenos","dias","estimado","estimada","ciudad","comuna","siguiente",
]);

/**
 * NOTA: existia antes una version de searchProducts() aqui, que buscaba en
 * la API de Shopify palabra por palabra ("title:*poleron*"). Quedaba tapada
 * por la version de mas abajo (que usa el catalogo local en memoria), asi
 * que era codigo muerto: nunca se ejecuto. Se elimino para que no vuelva
 * a colarse una consulta sin el filtro status:active (que traia borradores).
 */


// ---------------------------------------------------------------------------
// Indice de productos en memoria
// ---------------------------------------------------------------------------
// La busqueda por titulo de Shopify es tonta con las tildes: "poleron" no
// encuentra "Poleron". Ademas el cliente dice "el poleron" (tipo de producto)
// y no el nombre exacto. Se baja el catalogo una vez y se busca en local,
// sin tildes y por tipo O titulo.

let catalogIndex = null; // Array de productos
let catalogIndexAt = 0;
const CATALOG_TTL_MS = Number(process.env.CATALOG_TTL_MS || 10 * 60 * 1000);

/**
 * Normaliza texto para comparar sin tildes.
 *
 * @param {string} text Texto.
 * @returns {string}
 */
function norm(text) {
  return String(text || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

/**
 * Descarga el catalogo completo (con title, productType, precio y tallas).
 *
 * @param {object} [options] { fresh }
 * @returns {Promise<object[]>}
 */
async function getCatalogIndex({ fresh = false } = {}) {
  if (!fresh && catalogIndex && Date.now() - catalogIndexAt < CATALOG_TTL_MS) {
    return catalogIndex;
  }

  const productos = [];
  let after = null;
  let paginas = 0;

  let masPaginas = true;
  while (masPaginas && paginas < 10) {
    // Solo productos ACTIVOS: hay 72 borradores en la tienda y si entran al
    // catalogo el bot ofrece prendas que no estan a la venta (y con precio
    // viejo). Los borradores no aparecen en el feed de Google ni en el
    // sitemap, asi que tampoco deben aparecer en el chat.
    const data = await graphql(
      `query ($after: String) {
        products(first: 100, after: $after, query: "status:active") {
          nodes {
            title
            handle
            productType
            featuredImage { url }
            variants(first: 30) { nodes { title price } }
          }
          pageInfo { hasNextPage endCursor }
        }
      }`,
      { after }
    );

    for (const node of data.products?.nodes || []) {
      const tallas = [];
      let precio = null;
      for (const v of node.variants?.nodes || []) {
        const t = (v.title || "").split(" / ")[0].trim();
        if (t && t.toLowerCase() !== "default title" && !tallas.includes(t)) {
          tallas.push(t);
        }
        // El price de la GraphQL Admin API ya viene en la moneda de la tienda
        // (CLP, sin decimales): "36800". NO son centavos, asi que no se divide
        // por 100 (eso daba $368 en vez de $36.800: un precio inexistente).
        if (precio === null && v.price) precio = Math.round(Number(v.price));
      }
      productos.push({
        titulo: node.title,
        tipo: node.productType || null,
        precio,
        tallas,
        handle: node.handle,
        link: `https://mondano.cl/products/${node.handle}`,
        imagen: node.featuredImage?.url || null,
        normTitulo: norm(node.title),
        normTipo: norm(node.productType || ""),
      });
    }

    after = data.products?.pageInfo?.endCursor;
    masPaginas = Boolean(data.products?.pageInfo?.hasNextPage);
    paginas++;
  }

  catalogIndex = productos;
  catalogIndexAt = Date.now();
  console.log(`[shopify] catalogo: ${productos.length} productos`);
  return productos;
}

/**
 * Busca productos por lo que dijo el cliente.
 *
 * Compara sin tildes y busca en el titulo Y en el tipo de producto, asi
 * "el poleron" encuentra los polerones aunque se llamen "Poleron Blue
 * Spring Sweatshirt".
 *
 * @param {string} texto Mensaje del cliente.
 * @returns {Promise<object[]>}
 */
async function searchProducts(texto) {
  const palabras = norm(texto)
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4 && !STOPWORDS.has(w))
    .slice(0, 6);

  if (!palabras.length) return [];

  // Plurales: el tipo del catalogo es "Chaqueta" y el cliente escribe
  // "chaquetas". Se prueba tambien en singular.
  const variantes = new Set();
  for (const palabra of palabras) {
    variantes.add(palabra);
    if (/[^s]s$/.test(palabra)) variantes.add(palabra.slice(0, -1));
    if (/e$/.test(palabra)) variantes.add(palabra + "s");
  }
  const terminos = [...variantes];

  const catalogo = await getCatalogIndex();
  const encontrados = [];

  for (const producto of catalogo) {
    const objetivo = `${producto.normTitulo} ${producto.normTipo}`;
    const coincide = terminos.filter((p) => objetivo.includes(p));
    if (!coincide.length) continue;
    // Cuantas palabras coinciden y que tan largo es el titulo: prima el
    // match exacto sobre el tipo de producto.
    encontrados.push({
      ...producto,
      _score: coincide.length * 10 - producto.normTitulo.length / 100,
    });
  }

  encontrados.sort((a, b) => b._score - a._score);
  const top = encontrados.slice(0, 4).map(({ _score, ...p }) => p);

  // La tabla de medidas solo para los queserve (1 consulta cada uno).
  for (const p of top) {
    const tabla = await getProductSizeTable(p.titulo);
    if (tabla.imagen) p.imagenTalla = tabla.imagen;
    if (tabla.texto) p.tablaMedidas = tabla.texto;
  }

  console.log(`[shopify] productos encontrados: ${top.length}`);
  return top;
}

module.exports = {
  SHOPIFY_SHOP,
  API_VERSION,
  getAccessToken,
  shopifyFetch,
  graphql,
  normalizeOrderName,
  normalizePhone,
  phonesMatch,
  getOrder,
  getOrderContext,
  isPreparedOrder,
  getGrantedScopes,
  buildPhoneIndex,
  getPhoneIndex,
  findOrdersByPhone,
  htmlToText,
  getPages,
  get POLITICA_DISPONIBLE() {
    return POLITICA_DISPONIBLE;
  },
  get GUIA_DISPONIBLE() {
    return GUIA_DISPONIBLE;
  },
  getPolicyText,
  getSizeGuideText,
  getSizeGuide,
  getUltimoErrorAdmin() {
    return ultimoErrorAdmin;
  },
  getProductSizeTable,
  searchProducts,
  getCatalogIndex,
  norm,
};
