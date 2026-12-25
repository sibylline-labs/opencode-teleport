import { HIGH_ENTROPY_THRESHOLD, readsAsWords, shannonEntropy } from "./entropy";

const URL_USERINFO_RE = /([a-z][a-z0-9+.-]*):\/\/([^/?#]*)@/gi;
const WEB_URL_EXTRAS_RE = /((?:https?|ftps?):\/\/[^?#]*)[?#].*$/is;
const URL_PATH_RE = /[a-z][a-z0-9+.-]*:\/\/[^/]*\/(.*)$/is;

/**
 * Drops the credentials from a git remote URL. An SSH user name stays, without any password: it is
 * part of the address, not a secret. Any `@` past the host is left alone. A web URL also loses its
 * query and fragment, which name no repository but can hold a token.
 */
export function stripUrlCredentials(url: string): string {
  return url
    .replace(URL_USERINFO_RE, (_match, scheme: string, userinfo: string) =>
      /ssh/i.test(scheme) ? `${scheme}://${userinfo.split(":")[0]}@` : `${scheme}://`,
    )
    .replace(WEB_URL_EXTRAS_RE, "$1");
}

/**
 * Whether a URL's path holds a long random run, as a token does. Hex runs do not count, because some
 * hosts name repositories by a hash.
 */
export function hasTokenInUrlPath(url: string): boolean {
  const runs = URL_PATH_RE.exec(url)?.[1]?.match(/[A-Za-z0-9]{20,}/g) ?? [];
  return runs.some(
    (run) =>
      [/[a-z]/, /[A-Z]/, /\d/].every((kind) => kind.test(run)) &&
      !readsAsWords(run) &&
      shannonEntropy(run) >= HIGH_ENTROPY_THRESHOLD,
  );
}
