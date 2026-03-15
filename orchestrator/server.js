const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const axios = require('axios');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function loadConfig() {
  return {
    port: Number(process.env.ORCHESTRATOR_PORT || 3000),
    requestTimeoutMs: Number(process.env.REQUEST_TIMEOUT_MS || 2500),
    paymentUrl: requiredEnv('PAYMENT_URL'),
    inventoryUrl: requiredEnv('INVENTORY_URL'),
    shippingUrl: requiredEnv('SHIPPING_URL'),
    notificationUrl: requiredEnv('NOTIFICATION_URL')
  };
}

const config = loadConfig();

const DATA_DIR = '/data';
const IDEMPOTENCY_STORE_PATH = path.join(DATA_DIR, 'idempotency-store.json');
const SAGA_STORE_PATH = path.join(DATA_DIR, 'saga-store.json');

function nowIso() {
  return new Date().toISOString();
}

function nowMs() {
  return Date.now();
}

function ensureJsonFile(filePath, initialValue) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, JSON.stringify(initialValue, null, 2), 'utf8');
  }
}

function readJsonFile(filePath, fallback) {
  ensureJsonFile(filePath, fallback);
  const raw = fs.readFileSync(filePath, 'utf8');
  return JSON.parse(raw || JSON.stringify(fallback));
}

function writeJsonFile(filePath, value) {
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf8');
}

function stableClone(value) {
  if (Array.isArray(value)) {
    return value.map((item) => stableClone(item));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = stableClone(value[key]);
    }
    return out;
  }
  return value;
}

function payloadHash(payload) {
  const serialized = JSON.stringify(stableClone(payload));
  const digest = crypto.createHash('sha256').update(serialized).digest('hex');
  return `sha256:${digest}`;
}

function validateCheckoutPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    return 'Request body must be a JSON object';
  }
  if (typeof payload.orderId !== 'string' || payload.orderId.trim() === '') {
    return 'Field "orderId" is required and must be a non-empty string';
  }
  if (!Array.isArray(payload.items) || payload.items.length === 0) {
    return 'Field "items" is required and must be a non-empty array';
  }
  if (typeof payload.amount !== 'number') {
    return 'Field "amount" is required and must be numeric';
  }
  if (typeof payload.recipient !== 'string' || payload.recipient.trim() === '') {
    return 'Field "recipient" is required and must be a non-empty string';
  }
  return null;
}

function pushTrace(trace, step, status, startedAt, finishedAt, durationMs) {
  trace.push({
    step,
    status,
    startedAt,
    finishedAt,
    durationMs
  });
}

function isTimeoutError(error) {
  return error?.code === 'ECONNABORTED' || String(error?.message || '').toLowerCase().includes('timeout');
}

function buildCheckoutResponse(orderId, status, trace, code, message) {
  const body = { orderId, status, trace };
  if (code) {
    body.code = code;
  }
  if (message) {
    body.message = message;
  }
  return body;
}

function readIdempotencyStore() {
  const store = readJsonFile(IDEMPOTENCY_STORE_PATH, { records: {} });
  if (!store.records || typeof store.records !== 'object') {
    store.records = {};
  }
  return store;
}

function upsertIdempotencyRecord(idempotencyKey, record) {
  const store = readIdempotencyStore();
  store.records[idempotencyKey] = {
    ...record,
    updatedAt: nowIso()
  };
  writeJsonFile(IDEMPOTENCY_STORE_PATH, store);
}

function readSagaStore() {
  const store = readJsonFile(SAGA_STORE_PATH, { sagas: {} });
  if (!store.sagas || typeof store.sagas !== 'object') {
    store.sagas = {};
  }
  return store;
}

function upsertSagaRecord(orderId, idempotencyKey, state, steps) {
  const store = readSagaStore();
  store.sagas[orderId] = {
    idempotencyKey,
    state,
    steps,
    updatedAt: nowIso()
  };
  writeJsonFile(SAGA_STORE_PATH, store);
}

function deleteIdempotencyRecord(idempotencyKey) {
  const store = readIdempotencyStore();
  delete store.records[idempotencyKey];
  writeJsonFile(IDEMPOTENCY_STORE_PATH, store);
}

function deleteSagaRecord(orderId) {
  const store = readSagaStore();
  delete store.sagas[orderId];
  writeJsonFile(SAGA_STORE_PATH, store);
}

function isLegacyPlaceholderRecord(record) {
  return record?.response?.code === 'not_implemented';
}

async function callStep(trace, descriptor, payload, headers) {
  const startedAt = nowIso();
  const startedMs = nowMs();

  try {
    const response = await axios.post(descriptor.url, payload, {
      headers,
      timeout: config.requestTimeoutMs,
      validateStatus: () => true
    });

    const finishedAt = nowIso();
    const durationMs = Math.max(0, nowMs() - startedMs);

    if (response.status >= 200 && response.status < 300) {
      pushTrace(trace, descriptor.step, 'success', startedAt, finishedAt, durationMs);
      return { ok: true };
    }

    const timeout = response.status === 408 || response.status === 504;
    pushTrace(trace, descriptor.step, timeout ? 'timeout' : 'failed', startedAt, finishedAt, durationMs);
    return {
      ok: false,
      type: timeout ? 'timeout' : 'business',
      code: response?.data?.code || descriptor.defaultCode || 'downstream_error'
    };
  } catch (error) {
    const finishedAt = nowIso();
    const durationMs = Math.max(0, nowMs() - startedMs);
    const timeout = isTimeoutError(error);
    pushTrace(trace, descriptor.step, timeout ? 'timeout' : 'failed', startedAt, finishedAt, durationMs);
    return {
      ok: false,
      type: timeout ? 'timeout' : 'business',
      code: descriptor.defaultCode || 'downstream_error'
    };
  }
}

const COMPENSATION_STEPS = {
  inventory_release: {
    step: 'inventory_release',
    url: `${config.inventoryUrl}/inventory/release`,
    payload: (orderId) => ({ orderId })
  },
  payment_refund: {
    step: 'payment_refund',
    url: `${config.paymentUrl}/payment/refund`,
    payload: (orderId) => ({ orderId })
  }
};

async function executeCompensation(trace, orderId, headers, stepKeys) {
  for (const key of stepKeys) {
    const step = COMPENSATION_STEPS[key];
    const result = await callStep(trace, step, step.payload(orderId), headers);
    if (!result.ok) {
      return { ok: false, failedStep: step.step };
    }
  }
  return { ok: true };
}

function compensationPlanForFailure(failedForwardStep, completedSteps) {
  const needsRefund = completedSteps.has('payment');
  const needsRelease = completedSteps.has('inventory');

  if (failedForwardStep === 'inventory') {
    return needsRefund ? ['payment_refund'] : [];
  }

  if (failedForwardStep === 'shipping' || failedForwardStep === 'notification') {
    const steps = [];
    if (needsRelease) {
      steps.push('inventory_release');
    }
    if (needsRefund) {
      steps.push('payment_refund');
    }
    return steps;
  }

  return [];
}

async function orchestrateCheckout(payload, idempotencyKey) {
  const orderId = payload.orderId;
  const trace = [];
  const completedSteps = new Set();

  const headers = {
    'x-correlation-id': idempotencyKey,
    'x-order-id': orderId
  };

  const forwardSteps = [
    {
      step: 'payment',
      url: `${config.paymentUrl}/payment/authorize`,
      payload: () => ({ orderId, amount: payload.amount }),
      defaultCode: 'payment_failed'
    },
    {
      step: 'inventory',
      url: `${config.inventoryUrl}/inventory/reserve`,
      payload: () => ({ orderId, items: payload.items }),
      defaultCode: 'inventory_failed'
    },
    {
      step: 'shipping',
      url: `${config.shippingUrl}/shipping/create`,
      payload: () => ({ orderId }),
      defaultCode: 'shipping_failed'
    },
    {
      step: 'notification',
      url: `${config.notificationUrl}/notification/send`,
      payload: () => ({ orderId, recipient: payload.recipient }),
      defaultCode: 'notification_failed'
    }
  ];

  for (const step of forwardSteps) {
    const result = await callStep(trace, step, step.payload(), headers);

    if (result.ok) {
      completedSteps.add(step.step);
      continue;
    }

    const plan = compensationPlanForFailure(step.step, completedSteps);
    const shouldCompensate = plan.length > 0;

    if (!shouldCompensate) {
      if (result.type === 'timeout') {
        return {
          httpStatus: 504,
          state: 'failed',
          body: buildCheckoutResponse(orderId, 'failed', trace, 'timeout')
        };
      }

      return {
        httpStatus: 422,
        state: 'failed',
        body: buildCheckoutResponse(orderId, 'failed', trace, result.code)
      };
    }

    const compensation = await executeCompensation(trace, orderId, headers, plan);
    if (!compensation.ok) {
      return {
        httpStatus: 422,
        state: 'failed',
        body: buildCheckoutResponse(
          orderId,
          'failed',
          trace,
          'compensation_failed',
          `Compensation step failed: ${compensation.failedStep}`
        )
      };
    }

    if (result.type === 'timeout') {
      return {
        httpStatus: 504,
        state: 'compensated',
        body: buildCheckoutResponse(orderId, 'compensated', trace, 'timeout')
      };
    }

    return {
      httpStatus: 422,
      state: 'compensated',
      body: buildCheckoutResponse(orderId, 'compensated', trace, result.code)
    };
  }

  return {
    httpStatus: 200,
    state: 'completed',
    body: buildCheckoutResponse(orderId, 'completed', trace)
  };
}

function bootstrapStores() {
  ensureJsonFile(IDEMPOTENCY_STORE_PATH, { records: {} });
  ensureJsonFile(SAGA_STORE_PATH, { sagas: {} });
}

app.get('/health', (_req, res) => {
  res.status(200).json({ status: 'ok' });
});

app.get('/debug/trace/:orderId', (req, res) => {
  const sagaStore = readSagaStore();
  const saga = sagaStore.sagas[req.params.orderId];
  if (!saga) {
    res.status(404).json({ code: 'not_found', message: 'No saga found for this orderId' });
    return;
  }
  res.status(200).json(saga);
});

app.post('/checkout', async (req, res) => {
  const idempotencyKey = req.header('Idempotency-Key');
  if (!idempotencyKey) {
    res.status(400).json({
      code: 'validation_error',
      message: 'Idempotency-Key header is required'
    });
    return;
  }

  const validationError = validateCheckoutPayload(req.body);
  if (validationError) {
    res.status(400).json({
      code: 'validation_error',
      message: validationError
    });
    return;
  }

  const requestHash = payloadHash(req.body);
  const idempotencyStore = readIdempotencyStore();
  let existing = idempotencyStore.records[idempotencyKey];

  if (isLegacyPlaceholderRecord(existing)) {
    deleteIdempotencyRecord(idempotencyKey);
    deleteSagaRecord(req.body.orderId);
    existing = null;
  }

  if (existing) {
    if (existing.requestHash !== requestHash) {
      res.status(409).json({
        code: 'idempotency_payload_mismatch',
        message: 'This Idempotency-Key is already used for a different payload'
      });
      return;
    }

    if (existing.state === 'in_progress') {
      res.status(409).json({
        code: 'idempotency_conflict',
        message: 'An operation with this Idempotency-Key is already in progress'
      });
      return;
    }

    res.status(existing.httpStatus || 200).json(existing.response || {});
    return;
  }

  const orderId = req.body.orderId;

  upsertIdempotencyRecord(idempotencyKey, {
    requestHash,
    state: 'in_progress',
    httpStatus: 202,
    response: {
      orderId,
      status: 'in_progress'
    }
  });
  upsertSagaRecord(orderId, idempotencyKey, 'in_progress', []);

  const sagaResult = await orchestrateCheckout(req.body, idempotencyKey);

  upsertSagaRecord(orderId, idempotencyKey, sagaResult.state, sagaResult.body.trace);
  upsertIdempotencyRecord(idempotencyKey, {
    requestHash,
    state: sagaResult.state,
    httpStatus: sagaResult.httpStatus,
    response: sagaResult.body
  });

  res.status(sagaResult.httpStatus).json(sagaResult.body);
});

bootstrapStores();

app.listen(config.port, () => {
  console.log(`[orchestrator] listening on port ${config.port}`);
  console.log('[orchestrator] downstream targets loaded from env', {
    paymentUrl: config.paymentUrl,
    inventoryUrl: config.inventoryUrl,
    shippingUrl: config.shippingUrl,
    notificationUrl: config.notificationUrl,
    requestTimeoutMs: config.requestTimeoutMs
  });
});
  // Root endpoint for status check
  app.get('/', (req, res) => {
    res.send(`
      <html>
        <head><title>Orchestrator Service</title></head>
        <body>
          <h1>Orchestrator Service</h1>
          <p>Port: ${config.port}</p>
          <p>Health: <a href="/health">/health</a></p>
          <h2>Available Endpoints</h2>
          <ul>
            <li>POST /checkout</li>
            <li>GET /health</li>
          </ul>
          <h2>Downstream Services</h2>
          <ul>
            <li>Payment: ${config.paymentUrl}</li>
            <li>Inventory: ${config.inventoryUrl}</li>
            <li>Shipping: ${config.shippingUrl}</li>
            <li>Notification: ${config.notificationUrl}</li>
          </ul>
        </body>
      </html>
    `);
  });
