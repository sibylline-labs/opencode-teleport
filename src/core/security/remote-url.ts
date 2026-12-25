const URL_USERINFO_RE = /([a-z][a-z0-9+.-]*):\/\/([^/?#]*)@/gi;

/**
 * Drops the credentials from a git remote URL. An SSH user name stays, without any password: it is
 * part of the address, not a secret. Any `@` past the host is left alone.
 */
export function stripUrlCredentials(url: string): string {
  return url.replace(URL_USERINFO_RE, (_match, scheme: string, userinfo: string) =>
    /ssh/i.test(scheme) ? `${scheme}://${userinfo.split(":")[0]}@` : `${scheme}://`,
  );
}
