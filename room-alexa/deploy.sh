#!/usr/bin/env bash
# Deploys the room-alexa Lambda to eu-west-1 (the Alexa region for English (India)).
#
#   SKILL_ID=amzn1.ask.skill.xxxx \
#   ROOM_HUB_URL=https://hub.example.ts.net \
#   ROOM_HUB_ALEXA_TOKEN=... \
#   ./deploy.sh
#
# Needs the AWS CLI v2, logged in to an account that can manage IAM roles and Lambda functions.
# Safe to re-run: it creates what is missing and updates what exists.
set -euo pipefail

REGION="${AWS_REGION:-eu-west-1}"
FUNCTION="room-alexa"
ROLE="room-alexa-lambda"
: "${SKILL_ID:?Set SKILL_ID to the Alexa skill id (amzn1.ask.skill...)}"
: "${ROOM_HUB_URL:?Set ROOM_HUB_URL to the public HTTPS base URL of the hub}"
: "${ROOM_HUB_ALEXA_TOKEN:?Set ROOM_HUB_ALEXA_TOKEN to the hub token the Lambda sends}"

here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# 1. Execution role (logs only).
if ! role_arn="$(aws iam get-role --role-name "$ROLE" --query Role.Arn --output text 2>/dev/null)"; then
  echo "Creating role $ROLE"
  cat >"$work/trust.json" <<'JSON'
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}
JSON
  role_arn="$(aws iam create-role --role-name "$ROLE" --assume-role-policy-document "file://$work/trust.json" --query Role.Arn --output text)"
  aws iam attach-role-policy --role-name "$ROLE" --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole
  echo "Waiting for the new role to propagate"
  sleep 10
fi

# 2. Package. The function is one file with no dependencies.
(cd "$here" && zip -q -j "$work/function.zip" index.mjs)

# Environment goes through a file so the token never appears in the process list.
node -e '
  const fs = require("node:fs");
  fs.writeFileSync(process.argv[1], JSON.stringify({ Variables: {
    ROOM_HUB_URL: process.env.ROOM_HUB_URL,
    ROOM_HUB_ALEXA_TOKEN: process.env.ROOM_HUB_ALEXA_TOKEN,
  } }));
' "$work/env.json"
chmod 600 "$work/env.json"

# 3. Create or update the function.
if aws lambda get-function --region "$REGION" --function-name "$FUNCTION" >/dev/null 2>&1; then
  echo "Updating $FUNCTION"
  aws lambda update-function-code --region "$REGION" --function-name "$FUNCTION" \
    --zip-file "fileb://$work/function.zip" >/dev/null
  aws lambda wait function-updated --region "$REGION" --function-name "$FUNCTION"
  aws lambda update-function-configuration --region "$REGION" --function-name "$FUNCTION" \
    --runtime nodejs22.x --handler index.handler --timeout 10 --memory-size 128 \
    --environment "file://$work/env.json" >/dev/null
  aws lambda wait function-updated --region "$REGION" --function-name "$FUNCTION"
else
  echo "Creating $FUNCTION"
  for attempt in 1 2 3 4 5; do
    if aws lambda create-function --region "$REGION" --function-name "$FUNCTION" \
      --runtime nodejs22.x --handler index.handler --role "$role_arn" \
      --timeout 10 --memory-size 128 --zip-file "fileb://$work/function.zip" \
      --environment "file://$work/env.json" >/dev/null; then
      break
    fi
    [ "$attempt" = 5 ] && exit 1
    echo "Role not ready yet, retrying in 5 s"
    sleep 5
  done
  aws lambda wait function-active-v2 --region "$REGION" --function-name "$FUNCTION"
fi

# 4. Let only this skill invoke the function.
aws lambda remove-permission --region "$REGION" --function-name "$FUNCTION" \
  --statement-id alexa-smart-home >/dev/null 2>&1 || true
aws lambda add-permission --region "$REGION" --function-name "$FUNCTION" \
  --statement-id alexa-smart-home --action lambda:InvokeFunction \
  --principal alexa-connectedhome.amazon.com --event-source-token "$SKILL_ID" >/dev/null

arn="$(aws lambda get-function --region "$REGION" --function-name "$FUNCTION" --query Configuration.FunctionArn --output text)"
echo
echo "Deployed $arn"
echo "Put this ARN in the skill's Default and Europe/India endpoints (skill/skill.json: LAMBDA_ARN)."
