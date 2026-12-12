import { z } from 'zod';

// Admit ordinary notice topics only. The display model has no actions, URLs or arbitrary numbers.
const topics = /配送|物流|出貨|包裹|訂單|預約|菜單|活動|寄送|取貨|発送|注文|予約|メニュー|イベント|배송|주문|예약|메뉴|행사|\b(?:delivery|shipping|parcel|order|booking|reservation|menu|event)\b/iu;
const restricted = /登入|登錄|登录|驗證|验证|認證|认证|認証|確認碼|密碼|密码|復原|恢復|恢复|安全碼|ログイン|パスワード|確認コード|復旧|로그인|인증|비밀번호|복구|보안|코드|login|signin|authenticat|verif|password|passcode|recovery|security|token|code|otp|pin\b|LW-|RA-/iu;
const numericWords = /[〇零一二三四五六七八九十百千萬亿億壹貳參肆伍陸柒捌玖拾兩两]{2,}/u;
const dateOrTime = /(?<![A-Za-z0-9])(?:(?:19|20)\d{2}[-/](?:0?[1-9]|1[0-2])[-/](?:0?[1-9]|[12]\d|3[01])|(?:[01]?\d|2[0-3]):[0-5]\d)(?!\d)/gu;
const amount = /(?<![A-Za-z0-9])(?:(?:NT\$|US\$|[$¥₩€]) *\d{1,4}(?:,\d{3})?(?:\.\d{1,2})?|\d{1,4}(?:,\d{3})?(?:\.\d{1,2})? *(?:元|円|원))(?!\d)/gu;
const quantity = /(?<![A-Za-z0-9])\d{1,3} *(?:件|個|箱|份|人|張|本|개|명|items?\b|pcs\b)/giu;
export const FLEX_AUTHENTICATION_HEADING = '2段階認証番号';

function safeLine(value: string): boolean {
  const text = value.normalize('NFKC').trim();
  const compact = text.replace(/[^\p{L}\p{N}]/gu, '');
  if (!text || restricted.test(text) || restricted.test(compact) || numericWords.test(compact) || /[A-Z]{5,}/u.test(text)) return false;
  const rest = text.replace(dateOrTime, ' ').replace(amount, ' ').replace(quantity, ' ');
  return /^[\p{L}\p{M} 、。!?,.:'’()·-]+$/u.test(rest);
}

export function supportsFlexHeading(value: string | null): boolean {
  return value === FLEX_AUTHENTICATION_HEADING
    || (typeof value === 'string' && value.length <= 128 && topics.test(value.normalize('NFKC')) && safeLine(value));
}

const prose = z.string().min(1).max(256).refine(safeLine);
const authenticationText = z.string().min(1).max(256);
function safeGroup(lines: { text: string }[]): boolean {
  const combined = lines.map((line) => line.text).join('').normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '');
  return !restricted.test(combined) && !numericWords.test(combined);
}
function cardSchema(text: z.ZodString) {
  return z.array(z.array(z.strictObject({ text, bold: z.boolean() })).min(1).max(12))
    .min(1).max(6);
}

export const FlexCardSchema = cardSchema(prose)
  .refine((cards) => cards.every(safeGroup) && safeGroup(cards.flat()));
export const FlexAuthenticationCardSchema = cardSchema(authenticationText);

export function flexCardSchemaForHeading(heading: string | null) {
  if (heading === FLEX_AUTHENTICATION_HEADING) return FlexAuthenticationCardSchema;
  if (supportsFlexHeading(heading)) return FlexCardSchema;
  return null;
}
