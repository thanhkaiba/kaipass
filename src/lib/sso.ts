/**
 * "Sign in with Google / Facebook / Apple…": logins that have no password of their own, only the
 * account at another provider. KaiPass remembers which provider and which account each site uses,
 * so the right button and account can be picked next time.
 */
export type Provider = 'google' | 'facebook' | 'apple' | 'microsoft' | 'github' | 'x' | 'zalo';

export interface ProviderInfo {
  label: string;
  /** Words that name the provider on a page's button. */
  word: RegExp;
  /** Where its sign-in pages live: links there are its buttons, and its own pages are not "sites". */
  hosts: string[];
}

export const PROVIDERS: Record<Provider, ProviderInfo> = {
  google: { label: 'Google', word: /\bgoogle\b/i, hosts: ['accounts.google.com'] },
  facebook: { label: 'Facebook', word: /\bfacebook\b|\bfb\b/i, hosts: ['facebook.com', 'www.facebook.com', 'm.facebook.com'] },
  apple: { label: 'Apple', word: /\bapple\b/i, hosts: ['appleid.apple.com'] },
  microsoft: { label: 'Microsoft', word: /\bmicrosoft\b|\boutlook\b|\boffice ?365\b/i, hosts: ['login.microsoftonline.com', 'login.live.com'] },
  github: { label: 'GitHub', word: /\bgithub\b/i, hosts: ['github.com'] },
  x: { label: 'X', word: /\btwitter\b|(?:with|bằng|với)\s+x\b/i, hosts: ['twitter.com', 'x.com', 'api.twitter.com'] },
  zalo: { label: 'Zalo', word: /\bzalo\b/i, hosts: ['oauth.zaloapp.com', 'id.zalo.me'] },
};

export const PROVIDER_IDS = Object.keys(PROVIDERS) as Provider[];

/** The KeePass field the choice is kept in, so other KeePass apps show it too. */
export const SIGN_IN_FIELD = 'Sign in with';

export function parseProvider(value: string | undefined): Provider | undefined {
  const v = (value ?? '').trim().toLowerCase();
  if (!v) return undefined;
  return PROVIDER_IDS.find((p) => p === v || PROVIDERS[p].label.toLowerCase() === v || (p === 'x' && v === 'twitter'));
}

/** Whether a host is one of the providers' own sign-in sites. */
export function providerOfHost(host: string): Provider | undefined {
  const h = host.toLowerCase();
  return PROVIDER_IDS.find((p) => PROVIDERS[p].hosts.some((x) => h === x || h.endsWith(`.${x}`)));
}

/** Text on a button that says it signs in through a provider ("Continue with Google", "Đăng nhập bằng Zalo"…). */
/** Store badges and the like, which name a provider without signing in with it. */
const NOT_SIGN_IN = /google play|play store|app store|apple store|google maps|youtube|share|chia sẻ|follow|theo dõi|fanpage/i;
const SIGN_IN_WORDS = /(sign|log)\s*(in|on|up)|continue|connect|đăng\s*(nhập|ký)|tiếp\s*tục|\bwith\b|\bbằng\b|\bvới\b/i;

/**
 * Which provider a button (or link) on a page is for, if it is a sign-in button. `label` is its
 * text, aria-label and title; `href` a link's target; `attrs` its id and classes.
 */
export function providerOfButton(label: string, href = '', attrs = ''): Provider | undefined {
  const text = label.replace(/\s+/g, ' ').trim();
  let link: URL | undefined;
  if (href && !/^(javascript:|#)/i.test(href)) {
    try {
      link = new URL(href, 'https://site.invalid');
    } catch {
      /* not a URL */
    }
  }
  if (link) {
    const where = link.pathname + link.search;
    const byHost = providerOfHost(link.hostname);
    if (byHost && /oauth|authorize|signin|login|dialog|auth/i.test(where)) return byHost;
    // The site's own route that starts the sign-in, such as /auth/google or /login?provider=zalo.
    if (/auth|login|signin|sign-in|sso|connect|social/i.test(where)) {
      const named = PROVIDER_IDS.find((p) => p !== 'x' && PROVIDERS[p].word.test(where.replace(/[/?=&_-]/g, ' ')));
      if (named) return named;
    }
  }
  if (text.length > 60 || NOT_SIGN_IN.test(text)) return undefined;
  for (const p of PROVIDER_IDS) {
    const { word } = PROVIDERS[p];
    // A short button saying just "Google" signs in with Google; a link (the site's Facebook page,
    // "Get it on Google Play") or a longer text must also say "sign in", "continue with"…
    if (word.test(text) && ((!link && text.length <= 24) || SIGN_IN_WORDS.test(text))) return p;
    if (!text && !link && word.test(attrs) && /sign|login|auth|social|sso|oauth|btn|button/i.test(attrs)) return p;
  }
  return undefined;
}
