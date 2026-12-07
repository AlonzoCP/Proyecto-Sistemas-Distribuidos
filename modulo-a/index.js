const express = require('express');
const axios = require('axios');

const app = express();
app.use(express.json());
app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({ status: "ERROR", error_code: "INVALID_JSON", mensaje: "JSON inválido en la solicitud" });
  }
  next(err);
});
app.use(express.static('public'));

const PORT = 8080;
const MODULO_B = 'http://modulo-b:5000';
const MODULO_C = 'http://modulo-c:6000';
const TIMEOUT_MS = 3000;

function parsePedidoId(rawId) {
  if (!/^\d+$/.test(String(rawId))) return null;
  const id = Number(rawId);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function validarPayload(body, allowEstado = false) {
  const { cliente, producto, precio, pago, estado } = body || {};
  const clean = {
    cliente: typeof cliente === 'string' ? cliente.trim() : '',
    producto: typeof producto === 'string' ? producto.trim() : '',
    pago: typeof pago === 'string' ? pago.trim() : '',
    precio
  };

  if (!clean.cliente || !clean.producto || !Number.isInteger(precio) || precio <= 0 || precio > 99999999 || !clean.pago) {
    return { error: "Los campos 'cliente', 'producto', 'precio' (entero entre 1 y 99999999) y 'pago' son requeridos" };
  }
  if (clean.cliente.length > 100 || clean.producto.length > 100 || clean.pago.length > 50) {
    return { error: "Uno o más campos exceden la longitud máxima permitida" };
  }
  if (allowEstado && estado !== undefined && estado !== null) {
    const estadoClean = typeof estado === 'string' ? estado.trim() : '';
    if (!estadoClean || estadoClean.length > 50) {
      return { error: "El campo 'estado' debe ser un texto válido de hasta 50 caracteres" };
    }
    clean.estado = estadoClean;
  }
  return { data: clean };
}

function errorDominio(res, err, fallbackMsg) {
  const status = err.response?.status;
  if (status === 404) {
    return res.status(404).json({ status: "ERROR", error_code: "ORDER_NOT_FOUND", mensaje: "Pedido no encontrado" });
  }
  if (status === 400 || status === 422) {
    return res.status(400).json({ status: "ERROR", error_code: "INVALID_PAYLOAD", mensaje: err.response.data?.detail || "Datos inválidos para el pedido" });
  }
  return res.status(502).json({ status: "ERROR", mensaje: fallbackMsg });
}

// La auditoría en Módulo C es parte de la transacción: si falla, no se altera Módulo B.
async function auditarYEjecutar(res, { auditPayload, errAuditMsg, accionDominio, errDominioMsg, statusOk, mensajeOk, mapData }) {
  let resAuditoria;
  try {
    const responseC = await axios.post(`${MODULO_C}/logs`, auditPayload, { timeout: TIMEOUT_MS });
    resAuditoria = responseC.data;
    if (responseC.status < 200 || responseC.status >= 300 || resAuditoria.status !== "Guardado") {
      return res.status(502).json({ status: "ERROR", mensaje: errAuditMsg });
    }
  } catch (errC) {
    console.warn("Advertencia: Error con Módulo C (Auditoría):", errC.message);
    return res.status(502).json({ status: "ERROR", mensaje: errAuditMsg });
  }

  try {
    const resDominio = await accionDominio();
    const auditInfo = { log_key: resAuditoria.log_id, estado: "Auditado" };
    return res.status(200).json({
      status: statusOk,
      mensaje: mensajeOk,
      data: mapData ? mapData(resDominio) : resDominio,
      auditoria: auditInfo,
      "auditoría": auditInfo
    });
  } catch (errB) {
    console.warn("Advertencia: Error con Módulo B (Dominio):", errB.message);
    return errorDominio(res, errB, errDominioMsg);
  }
}

app.get('/health', (req, res) => {
  res.status(200).json({ modulo: "modulo-a-gateway", status: "UP", timestamp: new Date().toISOString() });
});

app.post('/api/pedidos', async (req, res) => {
  const { data, error } = validarPayload(req.body);
  if (error) return res.status(400).json({ status: "ERROR", error_code: "INVALID_PAYLOAD", mensaje: error });

  const timestamp = new Date().toISOString();
  return auditarYEjecutar(res, {
    auditPayload: { evento: "SOLICITUD_ENTRANTE", origen: "modulo_a_gateway", cliente: data.cliente, producto: data.producto, precio: data.precio, timestamp },
    errAuditMsg: "No se pudo registrar la auditoría del pedido",
    accionDominio: async () => (await axios.post(`${MODULO_B}/procesar-pedido`, { ...data, timestamp }, { timeout: TIMEOUT_MS })).data,
    errDominioMsg: "No se pudo registrar el pedido en el servicio de dominio",
    statusOk: "PROCESADO",
    mensajeOk: "Pedido recibido, auditado y registrado correctamente",
    mapData: (resDominio) => ({ pedido_id: resDominio.pedido_id, ...data, fecha_creacion: timestamp })
  });
});

app.get('/api/pedidos', async (req, res) => {
  try {
    const responseB = await axios.get(`${MODULO_B}/pedidos`, { timeout: TIMEOUT_MS });
    return res.status(200).json(responseB.data);
  } catch (err) {
    return res.status(502).json({ status: "ERROR", mensaje: "No se pudo obtener la lista de pedidos" });
  }
});

app.get('/api/pedidos/:id', async (req, res) => {
  const pedidoId = parsePedidoId(req.params.id);
  if (!pedidoId) return res.status(400).json({ status: "ERROR", error_code: "INVALID_ID", mensaje: "El ID del pedido debe ser un entero positivo" });

  try {
    const responseB = await axios.get(`${MODULO_B}/pedidos/${pedidoId}`, { timeout: TIMEOUT_MS });
    return res.status(200).json(responseB.data);
  } catch (err) {
    return errorDominio(res, err, "No se pudo obtener el pedido");
  }
});

app.put('/api/pedidos/:id', async (req, res) => {
  const pedidoId = parsePedidoId(req.params.id);
  if (!pedidoId) return res.status(400).json({ status: "ERROR", error_code: "INVALID_ID", mensaje: "El ID del pedido debe ser un entero positivo" });

  const { data, error } = validarPayload(req.body, true);
  if (error) return res.status(400).json({ status: "ERROR", error_code: "INVALID_PAYLOAD", mensaje: error });

  let pedidoActual;
  try {
    pedidoActual = (await axios.get(`${MODULO_B}/pedidos/${pedidoId}`, { timeout: TIMEOUT_MS })).data;
  } catch (errB) {
    return errorDominio(res, errB, "No se pudo verificar el pedido en el servicio de dominio");
  }

  return auditarYEjecutar(res, {
    auditPayload: {
      evento: "PEDIDO_EDITADO",
      origen: "modulo_a_gateway",
      pedido_id: pedidoId,
      cliente: data.cliente,
      producto: data.producto,
      precio: data.precio,
      estado: data.estado || pedidoActual.estado,
      timestamp: new Date().toISOString()
    },
    errAuditMsg: "No se pudo registrar la auditoría de la edición del pedido",
    accionDominio: async () => (await axios.put(`${MODULO_B}/pedidos/${pedidoId}`, data, { timeout: TIMEOUT_MS })).data,
    errDominioMsg: "No se pudo actualizar el pedido en el servicio de dominio",
    statusOk: "ACTUALIZADO",
    mensajeOk: "Pedido actualizado y auditado correctamente"
  });
});

app.delete('/api/pedidos/:id', async (req, res) => {
  const pedidoId = parsePedidoId(req.params.id);
  if (!pedidoId) return res.status(400).json({ status: "ERROR", error_code: "INVALID_ID", mensaje: "El ID del pedido debe ser un entero positivo" });

  let pedidoActual;
  try {
    pedidoActual = (await axios.get(`${MODULO_B}/pedidos/${pedidoId}`, { timeout: TIMEOUT_MS })).data;
  } catch (errB) {
    return errorDominio(res, errB, "No se pudo verificar el pedido en el servicio de dominio");
  }

  return auditarYEjecutar(res, {
    auditPayload: {
      evento: "PEDIDO_ELIMINADO",
      origen: "modulo_a_gateway",
      pedido_id: pedidoId,
      cliente: pedidoActual.cliente,
      producto: pedidoActual.producto,
      precio: pedidoActual.precio,
      estado: pedidoActual.estado,
      timestamp: new Date().toISOString()
    },
    errAuditMsg: "No se pudo registrar la auditoría de la eliminación del pedido",
    accionDominio: async () => (await axios.delete(`${MODULO_B}/pedidos/${pedidoId}`, { timeout: TIMEOUT_MS })).data,
    errDominioMsg: "No se pudo eliminar el pedido en el servicio de dominio",
    statusOk: "ELIMINADO",
    mensajeOk: "Pedido eliminado y auditado correctamente"
  });
});

app.get('/api/auditoria', async (req, res) => {
  try {
    const responseC = await axios.get(`${MODULO_C}/logs`, { timeout: TIMEOUT_MS });
    return res.status(200).json(responseC.data);
  } catch (err) {
    return res.status(502).json({ status: "ERROR", mensaje: "No se pudo obtener los logs de auditoría" });
  }
});

app.listen(PORT, () => {
  console.log(`API Gateway (Módulo A) escuchando en puerto ${PORT}`);
});
