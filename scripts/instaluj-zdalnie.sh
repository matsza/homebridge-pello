#!/bin/bash
# Instalacja wtyczki homebridge-pello z paczki .tgz na serwerze Homebridge (uruchamiane NA serwerze).
# Oczekuje paczki w /tmp/homebridge-pello-*.tgz — instrukcja w README („Instalacja z paczki”).
set -euo pipefail

PKG=$(ls -t /tmp/homebridge-pello-*.tgz 2>/dev/null | head -1 || true)
[ -n "$PKG" ] || { echo "Brak paczki /tmp/homebridge-pello-*.tgz"; exit 1; }

# Gdzie Homebridge trzyma wtyczki
if [ -f /var/lib/homebridge/config.json ]; then STORAGE=/var/lib/homebridge
elif [ -f /homebridge/config.json ]; then STORAGE=/homebridge
elif [ -f "$HOME/.homebridge/config.json" ]; then STORAGE="$HOME/.homebridge"
else echo "Nie znalazłem config.json Homebridge"; exit 1; fi

# Node/npm Homebridge (obraz apt ma własny w /opt/homebridge)
if [ -x /opt/homebridge/bin/npm ]; then export PATH=/opt/homebridge/bin:$PATH; fi
NPM=$(command -v npm) || { echo "Brak npm"; exit 1; }

# Właściciel katalogu (zwykle użytkownik „homebridge”) — instalujemy jako on, nie jako root
OWNER=$(stat -c %U "$STORAGE")
echo "Homebridge: $STORAGE (właściciel: $OWNER), node $(node -v), npm $($NPM -v)"
echo "Paczka: $PKG"

cp "$PKG" "$STORAGE/"
chown "$OWNER" "$STORAGE/$(basename "$PKG")"
cd "$STORAGE"
if [ "$OWNER" != "root" ]; then
  runuser -u "$OWNER" -- env PATH="$PATH" "$NPM" install --no-audit --no-fund --omit=dev "./$(basename "$PKG")"
else
  "$NPM" install --no-audit --no-fund --omit=dev "./$(basename "$PKG")"
fi
echo "Zainstalowano: $(node -p "require('$STORAGE/node_modules/homebridge-pello/package.json').version")"

# Restart Homebridge
if command -v hb-service >/dev/null; then hb-service restart || systemctl restart homebridge
else systemctl restart homebridge; fi
echo "Homebridge zrestartowany. Czekam na start…"
sleep 20
LOG="$STORAGE/homebridge.log"
[ -f "$LOG" ] && grep -aE "homebridge-pello|PelloBoiler|\[Kocioł\]|Pello" "$LOG" | tail -15 || true
echo "Gotowe. Teraz skonfiguruj wtyczkę w panelu: http://$(hostname -I | awk '{print $1}'):8581 → Wtyczki → Pello (eSterownik)."
