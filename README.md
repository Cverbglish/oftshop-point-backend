# SoftShop Point printing backend

This Node.js/Express service receives ticket requests from the Flutter app and
submits a custom print action to Mercado Pago. The Mercado Pago Access Token is
read only from the backend environment.

## Required configuration

Copy `.env.example` to `.env` for local development and set:

- `MP_ACCESS_TOKEN`: a newly rotated Mercado Pago Access Token. Use test
  credentials while validating the integration.
- `MP_TERMINAL_ID`: the exact integrated Point terminal ID returned by Mercado
  Pago. Do not use the friendly terminal name or guess its format.
- `PRINTING_API_KEY`: a long random key used to gate the app-facing route.
- `PORT`: optional; Render supplies this in production.

Never commit `.env` or send the Access Token in chat. The app-facing API key is
compiled into the mobile app and is only a basic prototype gate; it is not a
substitute for user authentication. Add a server-verifiable app authentication
mechanism before exposing this endpoint for production use.

To list the terminal IDs visible to the configured Mercado Pago account and
token, run `npm run terminals` from this folder. Copy the exact `terminal_id`
for your Point into `MP_TERMINAL_ID`. If the list is empty, check that the
terminal is linked to the account/application and that you are using the
appropriate test or production credentials.

## Run locally

```shell
npm install
npm test
npm start
```

The app can call `http://<computer-lan-ip>:3000/imprimir` in a debug build
while testing on a phone on the same network. Android emulators use `10.0.2.2`
to reach the host computer. Allow Node through the computer's firewall for the
local port. Release builds require HTTPS. For production, deploy this folder
as a Node service with a public HTTPS URL and enter the environment variables
in the hosting dashboard.

Configure Flutter with:

```shell
flutter build apk --dart-define=PRINTING_BACKEND_URL=https://your-backend.example/imprimir --dart-define=PRINTING_BACKEND_API_KEY=the-same-printing-api-key
```

## Terminal setup and official flow

The Point must be registered to the Mercado Pago account and configured for
integrated operation. Obtain its exact `terminal_id` through Mercado Pago's
terminal listing/account tools and set it as `MP_TERMINAL_ID`.

The backend sends `POST /terminals/v1/actions` with `type: "print"`,
`config.point.subtype: "custom"`, the terminal ID, ticket content and the
`X-Idempotency-Key` supplied by the app. It then polls
`GET /terminals/v1/actions/{action_id}`. HTTP 200 is returned to Flutter only
after Mercado Pago reports `status: "processed"`; `created` and `on_terminal`
are not treated as completed printing.

Official references:

- [Configure printings](https://www.mercadopago.com.mx/developers/en/docs/mp-point/configure-printings)
- [Create terminal action](https://www.mercadopago.com.mx/developers/en/reference/in-person-payments/point/impressions/create-terminal/post)
- [Get action by ID](https://www.mercadopago.com.mx/developers/en/reference/in-person-payments/point/impressions/get-action/get)
- [Configure terminal](https://www.mercadopago.com.mx/developers/en/docs/mp-point/configure-terminal)

The `/healthz` route reports service availability only; it does not verify
Mercado Pago credentials or terminal connectivity.
