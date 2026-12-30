#!/bin/sh
# Writes which proxies in front of the site may name the client: TRUST_PROXY, addresses and subnets comma-separated, "1"
# for this machine (the same syntax as the server's). From them the client's address is taken out of X-Forwarded-For
# and the scheme out of X-Forwarded-Proto; from anyone else both are the connection's own. As on the server, only the
# proxy that connects is believed: the client is the address it added last, even one inside a trusted subnet.
set -eu
conf=/etc/nginx/conf.d/wikirazom-trust-proxy.conf
proxies=""
for item in $(printf '%s' "${TRUST_PROXY:-}" | tr ',' ' '); do
    case "$item" in
        0 | false) ;;
        1 | true) proxies="$proxies 127.0.0.1 ::1" ;;
        *[!0-9A-Fa-f:./]* | "")
            echo "TRUST_PROXY: «$item» — не IP-адреса і не підмережа (приклад: 172.17.0.1 або 172.16.0.0/12)" >&2
            exit 1
            ;;
        *) proxies="$proxies $item" ;;
    esac
done
{
    echo "geo \$realip_remote_addr \$wiki_from_proxy {"
    echo "    default 0;"
    for proxy in $proxies; do echo "    $proxy 1;"; done
    echo "}"
    if [ -n "$proxies" ]; then
        for proxy in $proxies; do echo "set_real_ip_from $proxy;"; done
        echo "real_ip_header X-Forwarded-For;"
        echo "real_ip_recursive off;"
    fi
} > "$conf"
