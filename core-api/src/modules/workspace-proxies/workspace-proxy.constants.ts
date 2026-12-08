export const MAX_PROXIES_PER_WORKSPACE = 50;
export const MAX_ENABLED_PROXIES = 10;
export const PROXY_NAME_MAX = 100;
// The longest DNS name
export const PROXY_HOST_MAX = 253;
// RFC 1929 SOCKS5 username/password length fields are one byte
export const PROXY_CRED_MAX_BYTES = 255;
// Headers sent on the CONNECT to an HTTP/HTTPS proxy; the worker enforces
// the same limits (worker/internal/egress/upstream)
export const PROXY_HEADERS_MAX = 20;
export const PROXY_HEADER_NAME_MAX = 128;
export const PROXY_HEADER_VALUE_MAX = 1024;
