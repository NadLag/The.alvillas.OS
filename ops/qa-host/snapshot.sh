#!/bin/bash
# Quiesced provider volumes only. This never stops a service or changes the application.
# Stream directly to the approved independent receiver over verified SSH.
set -euo pipefail
set +x
umask 077
[[ $(id -u) == 0 && ! -t 1 && -n "$DRILL_DECISION" && -n "$QUIESCENT_CUTOFF" ]]
[[ "$QUALIFICATION_SHA" == e2d735195cdb84f9664be8cad59999ae402f24cb ]]
cd /opt/alvillas
running=$(docker ps --filter label=com.docker.compose.project=alvillas-qualification -q)
[[ -z "$running" ]]
manifest=compose.yaml
services=(jobdb worker queue edge)
databases=(jobdb)
volumes=(jobdb queue worker)
if [[ -f /etc/alvillas/sign.env ]]; then
  services+=(signdb signing mail)
  databases+=(signdb)
  volumes+=(signdb mail)
else
  manifest=worker.json
  [[ -f "$manifest" && ! -e /srv/alvillas/signdb/18/docker/PG_VERSION && ! -e /etc/alvillas/test.p12 ]]
  signer=$(docker ps -aq --filter label=com.docker.compose.project=alvillas-qualification --filter label=com.docker.compose.service=signing)
  [[ -z "$signer" ]]
fi
for s in "${services[@]}"; do
  id="$(docker compose -f "$manifest" ps -aq "$s")"
  [[ -n "$id" && $(docker inspect -f '{{.State.Status}}' "$id") == exited ]]
done
for name in "${databases[@]}"; do
  db="/srv/alvillas/$name/18/docker"
  [[ $(cat "$db/PG_VERSION") == 18 && ! -e "$db/postmaster.pid" ]]
done
[[ -s /srv/alvillas/queue/appendonlydir/appendonly.aof.manifest ]]
[[ "$DATA_RECIPIENT" != "$ESCROW_RECIPIENT" ]]
for public in "$DATA_RECIPIENT" "$ESCROW_RECIPIENT"; do
  [[ "$public" =~ ^age1[0-9a-z]{58}$ ]]
done
case "$1" in
  data)
    tar --numeric-owner -C /srv/alvillas -cf - "${volumes[@]}" |
      age -r "$DATA_RECIPIENT" ;;
  escrow)
    tar --numeric-owner -C / -cf - etc/alvillas opt/alvillas |
      age -r "$ESCROW_RECIPIENT" ;;
  *) exit 1 ;;
esac
