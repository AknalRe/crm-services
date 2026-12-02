#!/bin/sh
set -e

echo "=== Reneo CRM Services Initializing ==="
echo "Node Version: $(node -v)"
echo "Database Target: $DATABASE_URL"
echo "WAHA Target: $WAHA_BASE_URL"

# Ensure media uploads persist inside /app/data (mounted persistent volume)
PERSISTENT_DATA_DIR="${DATA_DIR:-/app/data}"
PERSISTENT_UPLOADS_DIR="${MEDIA_UPLOAD_DIR:-$PERSISTENT_DATA_DIR/uploads}"
mkdir -p "$PERSISTENT_UPLOADS_DIR" "$PERSISTENT_UPLOADS_DIR/profiles" "$PERSISTENT_UPLOADS_DIR/.meta"
if [ -d /app/uploads ] && [ ! -L /app/uploads ]; then
  cp -rn /app/uploads/. "$PERSISTENT_UPLOADS_DIR/" 2>/dev/null || true
  rm -rf /app/uploads
fi
if [ ! -e /app/uploads ]; then
  ln -s "$PERSISTENT_UPLOADS_DIR" /app/uploads
fi
export MEDIA_UPLOAD_DIR="$PERSISTENT_UPLOADS_DIR"

# Optional built-in Coturn STUN/TURN relay when ENABLE_EMBEDDED_TURN=true
if [ "${ENABLE_EMBEDDED_TURN:-false}" = "true" ] && command -v turnserver >/dev/null 2>&1; then
  TURN_LISTEN_PORT="${TURN_PORT:-3478}"
  TURN_SECRET_VAL="${CALL_TURN_STATIC_AUTH_SECRET:-${TURN_STATIC_AUTH_SECRET:-reneo-crm-turn-secret}}"
  TURN_REALM_VAL="${TURN_REALM:-crm.local}"
  export CALL_TURN_STATIC_AUTH_SECRET="$TURN_SECRET_VAL"
  echo "Starting embedded Coturn TURN/STUN server on port $TURN_LISTEN_PORT..."
  turnserver \
    --listening-port="$TURN_LISTEN_PORT" \
    --fingerprint \
    --use-auth-secret \
    --static-auth-secret="$TURN_SECRET_VAL" \
    --realm="$TURN_REALM_VAL" \
    --min-port="${TURN_MIN_PORT:-49152}" \
    --max-port="${TURN_MAX_PORT:-49200}" \
    --no-multicast-peers \
    --no-cli \
    --no-loopback-peers \
    --log-file=stdout \
    --simple-log &
fi

# Start Fastify Backend in background
echo "Starting Fastify CRM Backend on port 5000..."
node /app/backend/dist/server.js &

# Start Nginx in foreground
echo "Starting Nginx HTTP Server on port 80..."
exec nginx -g "daemon off;"

