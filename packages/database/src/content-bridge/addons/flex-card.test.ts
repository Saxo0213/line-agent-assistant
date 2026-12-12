import { describe, expect, it, vi } from 'vitest';
import { MessageContentSchema } from '@line-agent/contracts';
import { bridgeLiveMessage, bridgeNativeEnvelope } from '../index.js';
import { plainEnvelope } from '../test-support.js';
import { projectFlexCards } from './flex-card.js';

function bubble(text: string) {
  return { type: 'bubble', header: { type: 'box', layout: 'vertical', contents: [
    { type: 'text', text: '寄送進度', weight: 'bold' },
  ] }, body: { type: 'box', layout: 'vertical', contents: [
    { type: 'box', layout: 'horizontal', contents: [{ type: 'text', text }] },
    { type: 'button', action: { type: 'uri', label: 'details', uri: 'https://example.org/' } },
  ] } };
}

function projections(flex: unknown, altText = '配送通知') {
  const contentMetadata = { ALT_TEXT: altText, FLEX_JSON: flex };
  return [17, 22].flatMap((contentType) => [
    bridgeLiveMessage({ raw: { revision: 1, message: { id: 'm', contentType, contentMetadata } } }),
    bridgeNativeEnvelope(plainEnvelope({ _id: 'm', _contentType: contentType, _contentMetadata: JSON.stringify(contentMetadata) })),
  ]);
}

describe('Flex notice add-on', () => {
  it('projects only safe lines and emphasis across both sources and variants', () => {
    for (const result of projections(bubble('包裹已送達門市'))) {
      expect(result?.version).toBe(2);
      expect(MessageContentSchema.parse(result?.content)).toMatchObject({
        type: 'rich', altText: '配送通知', cards: [[{ text: '寄送進度', bold: true }, { text: '包裹已送達門市', bold: false }]],
      });
      expect(JSON.stringify(result)).not.toContain('example.org');
    }
  });
  it('preserves bubble order in a JSON carousel', () => {
    for (const result of projections(JSON.stringify({ type: 'carousel', contents: [bubble('已出貨'), bubble('運送中')] }))) {
      expect(result?.content).toMatchObject({ cards: [[{}, { text: '已出貨' }], [{}, { text: '運送中' }]] });
    }
  });
  it('supports ordinary notice headings, delivery dates, times, amounts and quantities', () => {
    for (const text of ['預計到貨：2026/12/25 18:30', '取貨時間09:15', '合計 NT$1,280', '120 元', '數量：3 件']) {
      for (const result of projections(bubble(text), '您訂購的包裹即將送達')) {
        expect(result?.content).toMatchObject({ cards: [[{}, { text }]] });
      }
    }
  });
  it('rejects restricted terms and number words split between bubbles', () => {
    for (const fragments of [['驗', '證'], ['一', '二'], ['Ｌｏｇ', 'ｉｎ']]) {
      const contents = fragments.map((text) => ({ type: 'bubble', body: bubble(text).body }));
      for (const result of projections({ type: 'carousel', contents })) expect(result?.content).not.toHaveProperty('cards');
    }
  });
  it('bounds serialized data by UTF-8 bytes before parsing', () => {
    const parse = vi.spyOn(JSON, 'parse');
    try {
      const projected = projectFlexCards('配送通知', '訂'.repeat(6000));
      expect(parse).not.toHaveBeenCalled();
      expect(projected).toEqual({});
    } finally { parse.mockRestore(); }
  });
  it('retains the summary alone for unknown or sensitive headings and unsupported data', () => {
    for (const heading of ['2段階認証番号', 'Account recovery', '登入通知', '訂單驗證', 'Order Ｌｏｇｉｎ', 'Unknown']) {
      for (const result of projections(bubble('已出貨'), heading)) expect(result?.content).not.toHaveProperty('cards');
    }
    for (const invalid of [null, '{bad', { type: 'unknown' }, bubble('請重新登入'), bubble('超商 １２３'),
      bubble('Ｖｅｒｉｆｉｃａｔｉｏｎ'), bubble('一、二、三、四'), bubble('壹 貳 參'), bubble('123456 元'),
      bubble('ABC123'), bubble('091500'), bubble('LW-ABCDEFGH'), bubble('RA-example'),
      bubble('https://example.org'), bubble('A'.repeat(300)), { type: 'carousel', contents: Array(7).fill(bubble('已出貨')) }]) {
      for (const result of projections(invalid)) expect(result?.content).not.toHaveProperty('cards');
    }
  });
});
