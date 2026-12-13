import 'dotenv/config';

import { timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';

const MERCADO_PAGO_API = 'https://api.mercadopago.com';
const MAX_WAIT_MS = 28_000;

export function createApp({
  env = process.env,
  fetchImpl = globalThis.fetch,
  sleep = (milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds)),
  printWaitMs = MAX_WAIT_MS,
  pollIntervalMs = 1_000,
} = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(helmet());
  app.use(express.json({ limit: '12kb', strict: true }));
  app.use(
    rateLimit({
      windowMs: 60_000,
      limit: 10,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
    }),
  );
  app.use((request, response, next) => {
    if (request.method === 'POST' && request.path === '/imprimir') {
      const startedAt = Date.now();
      response.on('finish', () => {
        console.info('Point print request completed', {
          status: response.statusCode,
          durationMs: Date.now() - startedAt,
        });
      });
    }
    next();
  });

  app.get('/healthz', (_request, response) => {
    response.json({ status: 'ok' });
  });

  app.post('/imprimir', async (request, response) => {
    const missingConfiguration = [
      ['MP_ACCESS_TOKEN', env.MP_ACCESS_TOKEN],
      ['MP_TERMINAL_ID', env.MP_TERMINAL_ID],
      ['PRINTING_API_KEY', env.PRINTING_API_KEY],
    ]
      .filter(([, value]) => !value?.trim())
      .map(([name]) => name);

    if (missingConfiguration.length > 0) {
      return response.status(503).json({
        success: false,
        message: `Falta configurar en el backend: ${missingConfiguration.join(', ')}.`,
      });
    }

    if (!isValidApiKey(request.get('X-Printing-Api-Key'), env.PRINTING_API_KEY)) {
      return response.status(401).json({
        success: false,
        message: 'La app no está autorizada para usar este backend.',
      });
    }

    const { external_reference: externalReference, content } =
      request.body ?? {};
    const idempotencyKey = request.get('Idempotency-Key');
    const validationError = validatePrintRequest({
      externalReference,
      content,
      idempotencyKey,
    });
    if (validationError) {
      return response.status(400).json({
        success: false,
        message: validationError,
      });
    }

    try {
      const createResponse = await fetchImpl(
        `${MERCADO_PAGO_API}/terminals/v1/actions`,
        {
          method: 'POST',
          headers: mercadoPagoHeaders(env.MP_ACCESS_TOKEN, idempotencyKey),
          body: JSON.stringify({
            type: 'print',
            external_reference: externalReference,
            config: {
              point: {
                terminal_id: env.MP_TERMINAL_ID,
                subtype: 'custom',
              },
            },
            content,
          }),
          signal: AbortSignal.timeout(8_000),
        },
      );
      const createdAction = await readJson(createResponse);
      if (!createResponse.ok) {
        const message = mercadoPagoError(
          createdAction,
          createResponse.status,
          'Mercado Pago rechazó la orden de impresión.',
        );
        console.error('Mercado Pago rejected print request', {
          status: createResponse.status,
          message,
        });
        return response.status(502).json({
          success: false,
          message,
        });
      }

      if (typeof createdAction?.id !== 'string' || !createdAction.id) {
        return response.status(502).json({
          success: false,
          message: 'Mercado Pago no devolvió el identificador de la acción.',
        });
      }

      const action = await waitForPrintCompletion({
        action: createdAction,
        accessToken: env.MP_ACCESS_TOKEN,
        fetchImpl,
        sleep,
        waitMs: printWaitMs,
        pollIntervalMs,
      });

      if (action.status === 'processed') {
        return response.status(200).json({
          success: true,
          status: 'processed',
          action_id: action.id,
          external_reference: externalReference,
        });
      }

      if (action.status === 'failed' || action.status === 'canceled') {
        console.error('Mercado Pago print action did not complete', {
          status: action.status,
        });
        return response.status(502).json({
          success: false,
          status: action.status,
          action_id: action.id,
          message: `La acción de impresión terminó con estado "${action.status}".`,
        });
      }

      console.warn('Mercado Pago print action remains unconfirmed', {
        status: action.status,
      });
      return response.status(504).json({
        success: false,
        status: action.status,
        action_id: action.id,
        message:
          'Mercado Pago aún no confirmó la impresión. Puedes reintentar con la misma clave de idempotencia.',
      });
    } catch (error) {
      const isTimeout = error?.name === 'TimeoutError';
      console.error('Point print request failed', {
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      return response.status(isTimeout ? 504 : 502).json({
        success: false,
        message: isTimeout
          ? 'Mercado Pago tardó demasiado. Reintenta la misma solicitud.'
          : 'No se pudo completar la solicitud con Mercado Pago.',
      });
    }
  });

  app.use((error, _request, response, _next) => {
    if (error instanceof SyntaxError && 'body' in error) {
      return response.status(400).json({
        success: false,
        message: 'El cuerpo debe ser JSON válido.',
      });
    }
    if (error?.type === 'entity.too.large') {
      return response.status(413).json({
        success: false,
        message: 'La solicitud excede el tamaño permitido.',
      });
    }
    console.error('Unhandled backend request error', {
      error: error instanceof Error ? error.message : 'Unknown error',
    });
    return response.status(500).json({
      success: false,
      message: 'Error interno del backend de impresión.',
    });
  });

  return app;
}

function isValidApiKey(providedKey, configuredKey) {
  if (typeof providedKey !== 'string' || !configuredKey) return false;
  const provided = Buffer.from(providedKey);
  const expected = Buffer.from(configuredKey);
  return (
    provided.length === expected.length && timingSafeEqual(provided, expected)
  );
}

function validatePrintRequest({
  externalReference,
  content,
  idempotencyKey,
}) {
  if (
    typeof externalReference !== 'string' ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(externalReference)
  ) {
    return 'external_reference debe tener hasta 64 caracteres alfanuméricos, guion o guion bajo.';
  }
  if (typeof content !== 'string' || content.length < 100 || content.length > 4096) {
    return 'content debe contener entre 100 y 4096 caracteres.';
  }
  if (
    !/\{(?:b|\/b|w|\/w|s|\/s|br|left|\/left|center|\/center|qr|\/qr|pdf417|\/pdf417)\}/.test(
      content,
    )
  ) {
    return 'content debe incluir al menos una etiqueta de impresión compatible.';
  }
  if (
    typeof idempotencyKey !== 'string' ||
    !/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey)
  ) {
    return 'Envía una cabecera Idempotency-Key válida para evitar impresiones duplicadas.';
  }
  return null;
}

function mercadoPagoHeaders(accessToken, idempotencyKey) {
  return {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    'X-Idempotency-Key': idempotencyKey,
  };
}

async function waitForPrintCompletion({
  action,
  accessToken,
  fetchImpl,
  sleep,
  waitMs,
  pollIntervalMs,
}) {
  const deadline = Date.now() + waitMs;
  let latestAction = action;

  while (
    latestAction.status !== 'processed' &&
    latestAction.status !== 'failed' &&
    latestAction.status !== 'canceled' &&
    Date.now() < deadline
  ) {
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
    if (Date.now() >= deadline) break;

    const statusResponse = await fetchImpl(
      `${MERCADO_PAGO_API}/terminals/v1/actions/${encodeURIComponent(action.id)}`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(
          Math.max(1_000, Math.min(5_000, deadline - Date.now())),
        ),
      },
    );
    latestAction = await readJson(statusResponse);
    if (!statusResponse.ok) {
      throw new Error(
        mercadoPagoError(
          latestAction,
          statusResponse.status,
          'No se pudo consultar el estado de la impresión.',
        ),
      );
    }
    if (typeof latestAction?.status !== 'string') {
      throw new Error('Mercado Pago devolvió un estado de acción inválido.');
    }
  }

  return latestAction;
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function mercadoPagoError(body, status, fallback) {
  const message =
    body?.message ??
    body?.error ??
    body?.cause?.[0]?.description ??
    body?.cause?.[0]?.code;
  return message
    ? `Mercado Pago (HTTP ${status}): ${String(message).slice(0, 300)}`
    : `${fallback} (HTTP ${status}).`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 3000);
  createApp().listen(port, '0.0.0.0', () => {
    console.log(`Point printing backend listening on port ${port}`);
  });
}

  const port = Number(process.env.PORT ?? 3000);
  createApp().listen(port, '0.0.0.0', () => {
    console.log(`Point printing backend listening on port ${port}`);
  });
}
