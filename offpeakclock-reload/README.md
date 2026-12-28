# Offpeak Clock reload mini-service

`offpeakclock.com` is served by `data_nginx_1` on `ethlive07`, with a six-hour
`proxy_cache` response cache. A plain `nginx -s reload` does not clear that cache.
This mini-service invalidates only the Offpeak Clock cache and then performs a
graceful nginx reload; it never restarts the container or touches other vhosts.

## How it works

1. The http-level map in `/data/nginx/conf.d/00-offpeakclock-cache-generation.conf`
   defines `$offpeakclock_cache_generation`.
2. The cached `location /` in `offpeakclock.conf` uses
   `proxy_cache_key "$uri|$offpeakclock_cache_generation";`.
3. `POST /reload` writes a new generation atomically, runs
   `docker exec data_nginx_1 nginx -t`, then `docker exec data_nginx_1 nginx -s reload`.
   Old keys become unreachable and expire via the cache zone's `inactive`/`max_size`
   settings; no cache flush or restart is needed.
4. The service verifies the container PID did not change and requests the site
   through nginx inside the container until it observes `X-Offpeak-Cache: MISS`.
   That first request repopulates the cache from GitHub Pages.

## Endpoint

- `GET /health` - unauthenticated liveness check.
- `POST /reload` - requires `Authorization: Bearer <token>`.
- Public route: `https://offpeakclock.com/_offpeakclock/reload`
- Internal bind: `192.168.198.1:18080` (the Docker bridge gateway, reachable only from
  the host and containers on `data_default`).
- The nginx location applies a `10r/m` rate limit with a burst of 5.

Example:

```sh
offpeakclock-cache-invalidate
```

Or directly:

```sh
ssh ethlive07
set -a; . /etc/offpeakclock-reload.env; set +a
curl -fsS -X POST \
  -H "Authorization: Bearer $OFFPEAKCLOCK_RELOAD_TOKEN" \
  https://offpeakclock.com/_offpeakclock/reload
```

A successful response includes `generation`, `previous_generation`, `nginx_test`,
`nginx_reload`, `nginx_master_pid_unchanged`, `cache_status`, and
`cache_status_verified`. Failures return JSON with `ok: false`, `stage`, and `error`;
the previous generation file is restored if config validation or reload fails.

## Installation on ethlive07

```sh
mkdir -p /opt/offpeakclock-reload
install -m 0644 server.py /opt/offpeakclock-reload/server.py
install -m 0755 offpeakclock-cache-invalidate /usr/local/bin/offpeakclock-cache-invalidate
install -m 0644 offpeakclock-reload.service /etc/systemd/system/offpeakclock-reload.service
install -m 0600 offpeakclock-reload.env.example /etc/offpeakclock-reload.env
# edit /etc/offpeakclock-reload.env and set OFFPEAKCLOCK_RELOAD_TOKEN
systemctl daemon-reload
systemctl enable --now offpeakclock-reload.service
```

Generate the token with:

```sh
python3 -c 'import secrets; print(secrets.token_urlsafe(48))'
```

The env file must be root-owned and mode `0600`. The token is never logged by
the service; the nginx access log uses the standard `main` format and does not
include request headers.

To rotate the token, edit `/etc/offpeakclock-reload.env` and run
`systemctl restart offpeakclock-reload.service`.

## nginx integration

The vhost adds this location before `location /`:

```nginx
location = /_offpeakclock/reload {
    limit_req zone=offpeakclock_reload burst=5 nodelay;
    proxy_pass http://192.168.198.1:18080/reload;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Authorization $http_authorization;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_pass_request_body off;
    proxy_set_header Content-Length "";
    proxy_read_timeout 30s;
    proxy_cache off;
    proxy_hide_header Server;
    access_log /var/log/nginx/offpeakclock-reload.access.log main;
}
```

The map file and `limit_req_zone` live at http level in `conf.d`. The existing
`/data/nginx/conf.d/offpeakclock.conf` was backed up before the change.

## Safety notes

- Only `data_nginx_1` is reloaded; the container is not restarted and its host PID
  stays the same.
- The generation map only affects the Offpeak Clock cache key. Other vhosts keep
  their existing cache behavior.
- A reload lock serializes concurrent requests.
- The helper and endpoint use HTTPS through nginx; `/health` can be checked from
  the host with `curl http://192.168.198.1:18080/health`.
