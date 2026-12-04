/**
 * "Paste a message, get an item": Claude reads text (or a screenshot) someone sent with account
 * details and returns them as structured fields. Only what the user pastes is sent, only when they
 * press the button: with their own API key, straight from this device to the Anthropic API, or
 * through Claude Code installed on this computer (see claudeCode.ts).
 */
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod';
import type { AiConfig } from './aiConfig';
import { normalizeOtp } from './totp';
import type { ItemDraft } from './vault';

const Extracted = z.object({
  items: z.array(
    z.object({
      type: z.enum(['login', 'card', 'identity', 'note']),
      title: z.string(),
      username: z.string(),
      password: z.string(),
      url: z.string(),
      otp: z.string(),
      notes: z.string(),
      fields: z.array(z.object({ name: z.string(), value: z.string(), secret: z.boolean() })),
    }),
  ),
});

const SYSTEM = `You turn messages that share account details into password-manager items.

The user pastes a chat message, email, note or screenshot (often Vietnamese, sometimes mixed with English) that someone sent them. Return one item per distinct account or secret found.

Rules:
- Copy usernames, passwords, keys and codes exactly, character for character. Never fix, translate, trim inner characters or guess them. If a value is cut off or unreadable, leave it empty rather than inventing it.
- type: "login" for website/app accounts, "card" for bank cards, "identity" for ID documents, "note" for anything else (recovery codes, Wi-Fi, API keys, licence keys).
- title: the service name, short (e.g. "AWS", "Gmail", "Shopee"); add the account in parentheses only when several items share a service, e.g. "AWS (read-only)".
- url: the sign-in address if given or obvious (e.g. https://signin.aws.amazon.com for AWS console logins, https://accounts.google.com for Google); otherwise empty.
- otp: an otpauth:// URI, or the base32 secret key for two-factor codes ("secret", "2FA key", "MFA", "khoá 2FA"). Not the 6-digit code itself, which expires. Empty when there is none.
- fields: everything else worth keeping, named the way the message names it (account ID, PIN, security answer, recovery codes...). secret=true for anything that grants access.
- notes: brief context from the message that is not a credential (who shared it, what it is for). Do not repeat secrets here.
- If nothing in the input is an account or secret, return an empty items list.`;

export class AiError extends Error {}

function client(apiKey: string): Anthropic {
  // The key is the user's own, stored inside their encrypted vault, and the call goes from their
  // device straight to the API, so a browser client is acceptable here.
  return new Anthropic({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 1 });
}

function explain(e: unknown): never {
  if (e instanceof AiError) throw e;
  if (e instanceof Anthropic.AuthenticationError) throw new AiError('API key không đúng hoặc đã bị thu hồi');
  if (e instanceof Anthropic.PermissionDeniedError) throw new AiError('API key này không có quyền dùng mô hình đã chọn');
  if (e instanceof Anthropic.RateLimitError) throw new AiError('Đang vượt giới hạn gọi API, thử lại sau ít phút');
  if (e instanceof Anthropic.BadRequestError) throw new AiError(`Yêu cầu không hợp lệ: ${e.message}`);
  if (e instanceof Anthropic.APIConnectionError) throw new AiError('Không kết nối được tới Claude (kiểm tra mạng)');
  if (e instanceof Anthropic.APIError) throw new AiError(`Claude báo lỗi ${e.status ?? ''}: ${e.message}`);
  throw e;
}

/** Cheap check that a key works: lists models, which costs nothing. */
export async function checkKey(apiKey: string): Promise<void> {
  try {
    await client(apiKey).models.list({ limit: 1 });
  } catch (e) {
    explain(e);
  }
}

export interface PastedImage {
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  /** base64, no data: prefix */
  data: string;
}

/** Claude Code answers in the same shape as the API, checked against the same schema. */
async function viaClaudeCode<T>(
  ai: Extract<AiConfig, { backend: 'claude-code' }>,
  system: string,
  text: string,
  images: PastedImage[],
  schema: z.ZodType<T>,
): Promise<T> {
  const { runClaudeCode } = await import('./claudeCode');
  const { $schema: _, ...json } = z.toJSONSchema(schema) as Record<string, unknown>;
  let out: unknown;
  try {
    out = await runClaudeCode({ system, text, images, schema: json, model: ai.model, token: ai.token });
  } catch (e) {
    throw new AiError(e instanceof Error ? e.message : String(e));
  }
  const parsed = schema.safeParse(out);
  if (!parsed.success) throw new AiError('Claude Code trả về kết quả không đọc được, thử lại');
  return parsed.data;
}

export async function extractItems(opts: { ai: AiConfig; text: string; images: PastedImage[] }): Promise<ItemDraft[]> {
  const { ai } = opts;
  const text = opts.text.trim() || '(Chỉ có ảnh ở trên.)';
  let parsed: z.infer<typeof Extracted>;
  if (ai.backend === 'claude-code') {
    parsed = await viaClaudeCode(ai, SYSTEM, text, opts.images, Extracted);
  } else {
    const content: Anthropic.Beta.BetaContentBlockParam[] = [
      ...opts.images.map(
        (img): Anthropic.Beta.BetaContentBlockParam => ({
          type: 'image',
          source: { type: 'base64', media_type: img.mediaType, data: img.data },
        }),
      ),
      { type: 'text', text },
    ];
    let response;
    try {
      response = await client(ai.apiKey).beta.messages.parse({
        model: ai.model,
        max_tokens: 16000,
        system: SYSTEM,
        messages: [{ role: 'user', content }],
        output_config: { effort: 'low', format: betaZodOutputFormat(Extracted) },
        // If the model declines (a false positive on text full of passwords is possible), the API
        // re-runs the request on a fallback model. Haiku has no server-side fallback.
        ...(ai.model === 'claude-haiku-5-5'
          ? {}
          : { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const }),
      });
    } catch (e) {
      explain(e);
    }
    if (response.stop_reason === 'refusal') throw new AiError('Claude từ chối xử lý nội dung này');
    if (response.stop_reason === 'max_tokens') throw new AiError('Nội dung quá dài, hãy dán từng phần');
    if (!response.parsed_output) throw new AiError('Claude trả về kết quả không đọc được, thử lại');
    parsed = response.parsed_output;
  }
  return parsed.items.map((it) => {
    let otp = '';
    try {
      otp = it.otp ? normalizeOtp(it.otp, it.title) : '';
    } catch {
      /* not a usable secret: keep it as a field instead of losing it */
    }
    const fields = it.fields.filter((f) => f.name.trim() && f.value);
    if (it.otp && !otp) fields.push({ name: 'OTP', value: it.otp, secret: true });
    return {
      type: it.type,
      title: it.title.trim() || 'Mục mới',
      username: it.username,
      password: it.password,
      url: it.url.trim(),
      notes: it.notes,
      otp,
      fields,
      tags: [],
      favorite: false,
      folderId: '',
    };
  });
}

// ---- "Find logos with Claude" ----

export interface LogoQuestion {
  title: string;
  /** The item's web site, or '' when it has none. */
  host: string;
}

export interface LogoAnswer {
  /** Index into the questions. */
  n: number;
  /** A bundled logo id, or '' when none fits. */
  brand: string;
  /** The service's name, '' when the item is not a known service (Wi-Fi, ID card, …). */
  name: string;
  /** Brand colour as RRGGBB, '' when unsure. */
  color: string;
  /** One to three characters the brand is known by. */
  letter: string;
}

const Logos = z.object({
  items: z.array(
    z.object({ n: z.number(), brand: z.string(), name: z.string(), color: z.string(), letter: z.string() }),
  ),
});

const LOGO_SYSTEM = `You label password-manager items with the logo of the service they belong to.

You get a catalogue of logos ("id: Brand name") and a numbered list of items ("n | title | site"). Titles are written by the user, often in Vietnamese, and may describe the service rather than name it ("Tài khoản ngân hàng ACB", "mail công ty", "wifi nhà"). The site may be empty.

For every item return one entry with its n:
- brand: the catalogue id when the item clearly belongs to that service (its site is that service's, or its title names it). Otherwise "".
- name: the real company or service the item belongs to, short ("Techcombank", "Garena", "Viettel Money"). "" when the item is not tied to an identifiable service (home Wi-Fi, ID card, a personal note, an internal company tool you cannot identify).
- color: when brand is "" but name is set and you know the brand's main colour with confidence, that colour as six hex digits without "#". Otherwise "".
- letter: when color is set, the one to three characters the brand uses as its short form or initial ("V" for Vietcombank, "MB" for MB Bank). Otherwise "".

Never guess a brand from a vague title. Prefer "" to a wrong logo.`;

/** Asks Claude which service each item belongs to. Only titles and site names are sent. */
export async function suggestLogos(opts: {
  ai: AiConfig;
  items: LogoQuestion[];
  catalogue: { id: string; title: string }[];
}): Promise<LogoAnswer[]> {
  const { ai } = opts;
  const system = `${LOGO_SYSTEM}\n\n<catalogue>\n${opts.catalogue.map((b) => `${b.id}: ${b.title}`).join('\n')}\n</catalogue>`;
  const clean = (s: string) => s.replace(/[\r\n|]+/g, ' ').trim().slice(0, 120);
  const answers: LogoAnswer[] = [];
  const BATCH = 150;
  for (let start = 0; start < opts.items.length; start += BATCH) {
    const batch = opts.items.slice(start, start + BATCH);
    const list = `<items>\n${batch.map((q, i) => `${i} | ${clean(q.title)} | ${clean(q.host)}`).join('\n')}\n</items>`;
    let parsed: z.infer<typeof Logos>;
    if (ai.backend === 'claude-code') {
      parsed = await viaClaudeCode(ai, system, list, [], Logos);
    } else {
      let response;
      try {
        response = await client(ai.apiKey).beta.messages.parse({
          model: ai.model,
          max_tokens: 16000,
          system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
          messages: [{ role: 'user', content: list }],
          output_config: { effort: 'low', format: betaZodOutputFormat(Logos) },
        });
      } catch (e) {
        explain(e);
      }
      if (response.stop_reason === 'refusal') throw new AiError('Claude từ chối xử lý danh sách này');
      if (response.stop_reason === 'max_tokens') throw new AiError('Danh sách quá dài, thử lại');
      if (!response.parsed_output) throw new AiError('Claude trả về kết quả không đọc được, thử lại');
      parsed = response.parsed_output;
    }
    for (const a of parsed.items) {
      if (Number.isInteger(a.n) && a.n >= 0 && a.n < batch.length) answers.push({ ...a, n: a.n + start });
    }
  }
  return answers;
}
