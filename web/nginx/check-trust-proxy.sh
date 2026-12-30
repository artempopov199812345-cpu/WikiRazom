#!/usr/bin/env bash
# Checks the site's forwarding headers in a real nginx: the configuration of this folder, a stand-in for the server that
# answers with the headers it got, and clients at fixed addresses of a throwaway network. Needs Docker only.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
image=nginx:stable-alpine
net=wikirazom-trust-check
subnet=10.231.7
work=""
cleanup() {
    docker rm -f wikirazom-trust-web wikirazom-trust-server >/dev/null 2>&1 || true
    docker network rm "$net" >/dev/null 2>&1 || true
    [ -z "$work" ] || rm -rf "$work"
}
trap cleanup EXIT
cleanup
work="$(mktemp -d)"
cp "$here"/entrypoint/*.sh "$work/" && chmod 755 "$work"/*.sh
cat > "$work/echo.conf" <<'CONF'
server {
    listen 3000;
    default_type text/plain;
    return 200 "for=$http_x_forwarded_for proto=$http_x_forwarded_proto host=$http_x_forwarded_host forwarded=$http_forwarded\n";
}
CONF
docker network create --subnet "$subnet.0/24" "$net" >/dev/null
docker run -d --name wikirazom-trust-server --network "$net" --network-alias server -v "$work/echo.conf:/etc/nginx/conf.d/default.conf:ro" "$image" >/dev/null

site() { # TRUST_PROXY
    docker rm -f wikirazom-trust-web >/dev/null 2>&1 || true
    docker run -d --name wikirazom-trust-web --network "$net" --ip "$subnet.50" -e WIKI_SERVER_URL=http://server:3000 \
        -e NGINX_ENTRYPOINT_LOCAL_RESOLVERS=1 -e TRUST_PROXY="$1" -v "$here/templates:/etc/nginx/templates:ro" \
        -v "$here/wikirazom:/etc/nginx/wikirazom:ro" -v "$work/25-wikirazom-trust-proxy.sh:/docker-entrypoint.d/25-wikirazom-trust-proxy.sh:ro" \
        "$image" >/dev/null
    for _ in $(seq 50); do docker exec wikirazom-trust-web wget -qO- http://127.0.0.1:8080/healthz >/dev/null 2>&1 && return; sleep 0.2; done
    docker logs wikirazom-trust-web >&2
    return 1
}
answer() { # client address, expected answer, headers...
    local from="$1" want="$2" got
    shift 2
    got="$(docker run --rm --network "$net" --ip "$subnet.$from" "$image" wget -qO- "$@" "http://$subnet.50:8080/api/check")"
    if [ "$got" != "$want" ]; then
        echo "from $subnet.$from with $*: got «$got», expected «$want»" >&2
        exit 1
    fi
}

site "$subnet.10"
# The trusted proxy names the client and the scheme; the client's own forwarding headers never reach the server.
answer 10 "for=203.0.113.9 proto=https host= forwarded=" --header "X-Forwarded-For: 6.6.6.6, 203.0.113.9" --header "X-Forwarded-Proto: https" --header "X-Forwarded-Host: evil" --header "Forwarded: for=1.1.1.1"
# Anyone else is the connection's own address and scheme, whatever it writes.
answer 20 "for=$subnet.20 proto=http host= forwarded=" --header "X-Forwarded-For: 203.0.113.9" --header "X-Forwarded-Proto: https"

site "$subnet.0/24"
# A client inside the trusted subnet, forwarded by the proxy: its own address counts, not the one it put before it.
answer 10 "for=$subnet.30 proto=http host= forwarded=" --header "X-Forwarded-For: 6.6.6.6, $subnet.30" --header "X-Forwarded-Proto: http"

site ""
answer 10 "for=$subnet.10 proto=http host= forwarded=" --header "X-Forwarded-For: 203.0.113.9" --header "X-Forwarded-Proto: https"

# An address that is not one is refused at start, before nginx serves anything.
docker rm -f wikirazom-trust-web >/dev/null
if site "$subnet.10;evil" 2>/dev/null; then echo "TRUST_PROXY with a semicolon was accepted" >&2; exit 1; fi
docker logs wikirazom-trust-web 2>&1 | grep -q "не IP-адреса"
echo "trusted proxy: ok"
