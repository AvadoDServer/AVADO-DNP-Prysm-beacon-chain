#!/bin/sh
# Opens this package's page on https too (port 443), with the box's
# *.my.ava.do certificate, and keeps that certificate fresh.
#
# The DAPPMANAGER fetches the certificate every day and serves it at
# http://dappmanager.my.ava.do; http://iso.ava.do is the second source. It is
# used only when it covers this page's name, is valid for at least one more day
# and belongs to its key. Anything else (none yet, expired, wrong name, wrong
# key, nginx refuses it) leaves things as they are: https stays off, or on with
# the certificate it has. The page on http and the client itself are never
# touched: all this script does is write its own files and reload nginx.
#
# https-cert.sh        keep checking (started by supervisord)
# https-cert.sh once   one check; exit 0 = https is on with a good certificate

SOURCES=${HTTPS_CERT_SOURCES:-"http://dappmanager.my.ava.do http://iso.ava.do"}
TEMPLATE=/etc/nginx/https.conf.template
CERTS=/etc/nginx/https-certs
CONF=/etc/nginx/https.d/page.conf
HOST=$(sed -n 's/^ *server_name *\([^; ]*\);.*/\1/p' "$TEMPLATE")
SAID=/tmp/https-cert.said

# One line in the package's log, and only when something changed
say() {
  [ "$(cat "$SAID" 2>/dev/null)" = "$1" ] && return
  echo "$1" >"$SAID"
  echo "https: $1"
}

# good <crt> <key>: prints why not, and returns 1, when the pair can't be used
good() {
  openssl x509 -in "$1" -noout 2>/dev/null || { echo "no certificate in the file"; return 1; }
  openssl x509 -in "$1" -noout -checkhost "$HOST" | grep -q "does match" || { echo "the certificate is not for $HOST"; return 1; }
  START=$(date -d "$(openssl x509 -in "$1" -noout -startdate | cut -d= -f2)" +%s) || return 1
  [ "$START" -le "$(date +%s)" ] || { echo "the certificate is not valid yet"; return 1; }
  openssl x509 -in "$1" -noout -checkend 86400 >/dev/null || { echo "the certificate has expired"; return 1; }
  PUB=$(openssl pkey -in "$2" -pubout 2>/dev/null)
  [ -n "$PUB" ] && [ "$PUB" = "$(openssl x509 -in "$1" -noout -pubkey)" ] || { echo "the key does not belong to the certificate"; return 1; }
}

# use <crt> <key>: switch nginx to this pair; back to the old state if it refuses
use() {
  if [ -f "$CONF" ] && cmp -s "$1" "$CERTS/page.crt" && cmp -s "$2" "$CERTS/page.key"; then return 0; fi
  mkdir -p "$CERTS" "$(dirname "$CONF")"
  chmod 700 "$CERTS"
  HAD=no
  if [ -f "$CONF" ]; then
    HAD=yes
    cp "$CERTS/page.crt" "$TMP/old.crt"
    cp "$CERTS/page.key" "$TMP/old.key"
  fi
  # The stored pair itself is checked again at every start: nothing to copy then
  [ "$1" = "$CERTS/page.crt" ] || { install -m 644 "$1" "$CERTS/page.crt"; install -m 600 "$2" "$CERTS/page.key"; }
  cp "$TEMPLATE" "$CONF"
  if nginx -t -q 2>"$TMP/nginx" && nginx -s reload 2>>"$TMP/nginx"; then
    say "https://$HOST is on, certificate valid until $(openssl x509 -in "$CERTS/page.crt" -noout -enddate | cut -d= -f2)"
    return 0
  fi
  say "nginx refused the certificate: $(tail -n 1 "$TMP/nginx")"
  if [ "$HAD" = yes ]; then
    install -m 644 "$TMP/old.crt" "$CERTS/page.crt"
    install -m 600 "$TMP/old.key" "$CERTS/page.key"
  else
    rm -f "$CONF"
  fi
  return 1
}

check() {
  # After a restart: go on with the stored pair, also while the DAPPMANAGER is down
  if [ ! -f "$CONF" ] && [ -s "$CERTS/page.crt" ] && good "$CERTS/page.crt" "$CERTS/page.key" >/dev/null; then
    use "$CERTS/page.crt" "$CERTS/page.key"
  fi
  WHY=""
  for SRC in $SOURCES; do
    if ! curl -sf --max-time 20 -o "$TMP/crt" "$SRC/my.ava.do.crt" || ! curl -sf --max-time 20 -o "$TMP/key" "$SRC/my.ava.do.key"; then
      WHY="$WHY; $SRC does not answer"
    elif REASON=$(good "$TMP/crt" "$TMP/key"); then
      use "$TMP/crt" "$TMP/key" && return 0
      WHY="$WHY; nginx refused it"
    else
      WHY="$WHY; $SRC: $REASON"
    fi
  done
  if [ ! -f "$CONF" ]; then
    say "no usable certificate yet, the page is on http only (${WHY#; })"
  elif ! openssl x509 -in "$CERTS/page.crt" -noout -checkend 0 >/dev/null; then
    # A browser shows an error page for an expired certificate: http only is better
    rm -f "$CONF"
    nginx -t -q 2>/dev/null && nginx -s reload
    say "the certificate ran out, the page is on http only (${WHY#; })"
  fi
  return 1
}

run() {
  TMP=$(mktemp -d) || return 1
  check
  RESULT=$?
  rm -rf "$TMP"
  return $RESULT
}

if [ "$1" = once ]; then
  run
  exit
fi

rm -f "$SAID"
sleep 5
TRIES=0
while true; do
  if run; then
    sleep "${HTTPS_CERT_REFRESH:-43200}" # 12 hours
  elif [ $((TRIES += 1)) -le 10 ]; then
    sleep 30 # the box is starting: the DAPPMANAGER may be a little later
  else
    sleep 300
  fi
done
