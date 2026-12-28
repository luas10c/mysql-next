# Security Policy

## Reporting a Vulnerability

Please do not report security vulnerabilities through public GitHub issues.
Report them privately to the maintainer via GitHub Security Advisories for this repository.

## Best Practices

- Always pass user input through tagged-template interpolation (e.g. `` sql`SELECT * FROM users WHERE id = ${id}` ``).
- Wrap array expansions explicitly with `sql([...])`; bare arrays are rejected as single parameter values.
- Use `sql.unsafe(...)` only with trusted SQL strings.
- Prefer TLS (`ssl=true` or `ssl-mode=REQUIRED`) in production and avoid `rejectUnauthorized=false`.
- `escapeValue()` respects `NO_BACKSLASH_ESCAPES` when passed, but parameterized queries should always be preferred over manual escaping.
