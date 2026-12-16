/**
 * Tests drop and recreate schema `public`, so they must never run against a
 * real archive. Everything here is pure: no database connection is opened.
 */

/**
 * The database name the pg driver would connect to for `url`, mirroring
 * pg-connection-string: a socket form `/dir name`, else the URL path (which
 * wins over any `database` query parameter). `null` when there is none.
 */
export function databaseName(url: string): string | null {
  if (url.startsWith("/")) return url.split(" ")[1] || null;
  let parsed: URL;
  try {
    parsed = new URL(url, "postgres://base");
  } catch {
    try {
      parsed = new URL(url.replace("@/", "@___DUMMY___/"), "postgres://base");
    } catch {
      return null;
    }
  }
  if (parsed.protocol === "socket:") return parsed.searchParams.get("db");
  const path = parsed.pathname.slice(1);
  if (!path) return null;
  try {
    return decodeURI(path);
  } catch {
    return null;
  }
}

/** Throws unless `url` names a database whose name ends in `_test`. */
export function assertTestDatabase(url: string | undefined): void {
  const name = databaseName(url ?? "");
  if (name === null || !name.endsWith("_test")) {
    throw new Error(
      `Refusing to run tests: DATABASE_URL database ${name === null ? "(none)" : `"${name}"`} ` +
        "must end in _test (tests drop and recreate its schema)",
    );
  }
}
