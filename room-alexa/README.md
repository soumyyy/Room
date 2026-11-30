# room-alexa

The AWS Lambda behind the Room Alexa Smart Home skill. It is a forwarder only: it sends Alexa's raw
directive to the Room hub at `POST ${ROOM_HUB_URL}/v2/alexa` with `Authorization: Bearer ${ROOM_HUB_ALEXA_TOKEN}`
and returns the hub's JSON unchanged. The hub (`room-hub/src/alexa.mjs`) does everything else: it checks the
user's Alexa token, runs the command on the LAN, and builds the Alexa response.

If the hub does not answer within 7 seconds, answers with an error status, or returns something that is not
an Alexa event, the Lambda returns an Alexa `ErrorResponse` of type `BRIDGE_UNREACHABLE` built from the incoming
directive. Alexa then says the device is not responding instead of timing out.

No dependencies. Runtime: Node.js 22 (`nodejs22.x`), handler `index.handler`.

## Region

Deploy to **eu-west-1 (Europe, Ireland)**. Amazon serves English (India) and Hindi (India) accounts from the
"Europe and India" Alexa endpoint region, which only invokes Lambdas in eu-west-1. `skill/skill.json` points
both the default endpoint and the `EU` regional endpoint at the same ARN.

## Environment variables

| Variable | Meaning |
|---|---|
| `ROOM_HUB_URL` | Public HTTPS base URL of the hub, without `/v2/alexa`. |
| `ROOM_HUB_ALEXA_TOKEN` | Bearer token the hub accepts on `/v2/alexa`. |

`deploy.sh` also reads `SKILL_ID` (the skill's `amzn1.ask.skill...` id) to restrict who may invoke the function.

## Deploy

```sh
cd room-alexa
SKILL_ID=amzn1.ask.skill.xxxx \
ROOM_HUB_URL=https://hub.example.ts.net \
ROOM_HUB_ALEXA_TOKEN=... \
./deploy.sh
```

The script uses the AWS CLI. It creates the `room-alexa-lambda` role with `AWSLambdaBasicExecutionRole` if it is
missing, zips `index.mjs`, creates or updates the `room-alexa` function in eu-west-1 (10 s timeout, 128 MB), and
grants `alexa-connectedhome.amazon.com` permission to invoke it for that skill id only. It prints the function
ARN at the end. Re-running it is safe.

## Skill setup

1. In the Alexa developer console, create a **Smart Home** skill with "Provision your own" hosting, or import
   `skill/skill.json` with the ASK CLI after replacing `LAMBDA_ARN`.
2. Set the Smart Home service endpoint: Default **and** "Europe, India" both get the ARN from `deploy.sh`.
3. Account linking is mandatory for Smart Home skills. Use Login with Amazon as the OAuth provider:
   - Create an LWA security profile; use its client id and secret.
   - Authorization grant type: Auth Code Grant.
   - Web Authorization URI: `https://www.amazon.com/ap/oa`
   - Access Token URI: `https://api.amazon.com/auth/o2/token`
   - Scope: `profile:user_id`
   - Copy every "Alexa Redirect URL" from the account linking page into the security profile's
     Allowed Return URLs.
4. On the hub, set `ROOM_HUB_ALEXA_TOKEN` and allow only your Amazon user id with
   `ROOM_ALEXA_USER_IDS=amzn1.account...` (comma-separated; see `room-hub/.env.example`). The first linked
   directive from an unknown account is logged as `alexa lwa rejected user amzn1.account...`, which is a quick
   way to find your id.
5. Enable the skill in the Alexa app (it appears under Your Skills → Dev), link, and discover devices.

## Test

```sh
npm test
```

The tests run the handler against a local HTTP server standing in for the hub, including a hub that never
answers (the 7 s timeout).
