#!/usr/bin/env bash
# Puts an app that listens on a local port behind nginx HTTPS on another port, using the domain's
# Let's Encrypt certificate, and opens only that HTTPS port in the firewall.
#   usage: expose-https.sh <app_port> <https_port> <domain>
#   e.g.   expose-https.sh 3011 8011 rose-whatsapp.duckdns.org   ->  https://rose-whatsapp.duckdns.org:8011
set -euo pipefail

APP_PORT="${1:-}"; HTTPS_PORT="${2:-}"; DOMAIN="${3:-}"
if ! [[ "$APP_PORT" =~ ^[0-9]{2,5}$ && "$HTTPS_PORT" =~ ^[0-9]{2,5}$ && "$DOMAIN" =~ ^[A-Za-z0-9.-]+$ ]]; then
  echo "usage: $0 <app_port> <https_port> <domain>" >&2
  exit 2
fi
CERT_DIR="/etc/letsencrypt/live/$DOMAIN"
[ -f "$CERT_DIR/fullchain.pem" ] || { echo "No certificate at $CERT_DIR" >&2; exit 1; }

CONF="/etc/nginx/sites-enabled/wa-https-$HTTPS_PORT.conf"
cat > "$CONF" <<EOF
# Managed by expose-https.sh: https://$DOMAIN:$HTTPS_PORT -> 127.0.0.1:$APP_PORT
server {
    listen $HTTPS_PORT ssl;
    listen [::]:$HTTPS_PORT ssl;
    server_name $DOMAIN;
    client_max_body_size 60M;

    ssl_certificate $CERT_DIR/fullchain.pem;
    ssl_certificate_key $CERT_DIR/privkey.pem;
    include /etc/letsencrypt/options-ssl-nginx.conf;
    ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem;

    # Someone typing http:// on this port gets redirected to https://
    error_page 497 =301 https://\$host:$HTTPS_PORT\$request_uri;

    location / {
        proxy_pass http://127.0.0.1:$APP_PORT;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        proxy_buffering off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
EOF

if ! nginx -t >/dev/null 2>&1; then
  rm -f "$CONF"
  echo "nginx rejected the config; nothing changed" >&2
  exit 1
fi
systemctl reload nginx
if command -v ufw >/dev/null 2>&1; then ufw allow "$HTTPS_PORT/tcp" >/dev/null; fi
echo "https://$DOMAIN:$HTTPS_PORT"
