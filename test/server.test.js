import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createApp } from '../src/server.js';

const env = {
  MP_ACCESS_TOKEN: 'test-access-token',
  MP_TERMINAL_ID: 'NEWLAND_N950__TEST0001',
  PRINTING_API_KEY: 'test-printing-api-key',
};
const content = `{center}${'Ticket content '.repeat(8)}{/center}`;
const servers = [];

after(async () => {
  await Promise.all(
    servers.map(
      (server) =>
        new Promise((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        ),
    ),
  );
});

async function startTestServer(options = {}) {
  const server = createApp({
    env,
    printWaitMs: 100,
    pollIntervalMs: 1,
    sleep: async () => {},
    ...options,
  }).listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

test('rejects printing requests without the backend API key', async () => {
  const baseUrl = await startTestServer();
  const response = await fetch(`${baseUrl}/imprimir`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      external_reference: 'sale-1',
      content,
    }),
  });

  assert.equal(response.status, 401);
  assert.equal((await response.json()).success, false);
});

test('sends the official custom-print action and waits for processed status', async () => {
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    if (options.method === 'POST') {
      return new Response(
        JSON.stringify({ id: 'action-1', status: 'created' }),
        { status: 201 },
      );
    }
    return new Response(
      JSON.stringify({ id: 'action-1', status: 'processed' }),
      { status: 200 },
    );
  };
  const baseUrl = await startTestServer({ fetchImpl });
  const response = await fetch(`${baseUrl}/imprimir`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Printing-Api-Key': env.PRINTING_API_KEY,
      'Idempotency-Key': 'sale-1-abc12345',
    },
    body: JSON.stringify({
      external_reference: 'sale-1',
      content,
    }),
  });
  const responseBody = await response.json();
  const mercadoPagoRequest = JSON.parse(requests[0].options.body);

  assert.equal(response.status, 200);
  assert.equal(responseBody.status, 'processed');
  assert.equal(mercadoPagoRequest.type, 'print');
  assert.equal(mercadoPagoRequest.external_reference, 'sale-1');
  assert.equal(mercadoPagoRequest.config.point.terminal_id, env.MP_TERMINAL_ID);
  assert.equal(mercadoPagoRequest.config.point.subtype, 'custom');
  assert.equal(mercadoPagoRequest.content, content);
  assert.equal(
    requests[0].options.headers['X-Idempotency-Key'],
    'sale-1-abc12345',
  );
  assert.equal(requests.length, 2);
  assert.match(requests[1].url, /\/terminals\/v1\/actions\/action-1$/);
});

test('does not report success when the terminal reports a failed action', async () => {
  const fetchImpl = async (_url, options) =>
    new Response(
      JSON.stringify(
        options.method === 'POST'
          ? { id: 'action-2', status: 'created' }
          : { id: 'action-2', status: 'failed' },
      ),
      { status: options.method === 'POST' ? 201 : 200 },
    );
  const baseUrl = await startTestServer({ fetchImpl });
  const response = await fetch(`${baseUrl}/imprimir`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Printing-Api-Key': env.PRINTING_API_KEY,
      'Idempotency-Key': 'sale-2-def67890',
    },
    body: JSON.stringify({
      external_reference: 'sale-2',
      content,
    }),
  });

  assert.equal(response.status, 502);
  assert.equal((await response.json()).status, 'failed');
});
