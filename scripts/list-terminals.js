import 'dotenv/config';

const accessToken = process.env.MP_ACCESS_TOKEN;
if (!accessToken) {
  console.error('Define MP_ACCESS_TOKEN in backend/.env first.');
  process.exitCode = 1;
} else {
  try {
    const response = await fetch(
      'https://api.mercadopago.com/terminals/v1/list?limit=50&offset=0',
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(10_000),
      },
    );
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      const message = body?.message ?? body?.error ?? 'Unknown API error';
      throw new Error(
        `Mercado Pago returned HTTP ${response.status}: ${String(message).slice(0, 300)}`,
      );
    }

    const terminals = body?.data?.terminals;
    if (!Array.isArray(terminals) || terminals.length === 0) {
      console.log(
        'No active terminals were returned for this account and token.',
      );
    } else {
      console.table(
        terminals.map(({ id, operating_mode, pos_id, store_id }) => ({
          terminal_id: id,
          operating_mode,
          pos_id,
          store_id,
        })),
      );
    }
  } catch (error) {
    console.error(
      error instanceof Error ? error.message : 'Failed to list terminals.',
    );
    process.exitCode = 1;
  }
}
