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
      expect(result?.version).toBe(3);
      expect(MessageContentSchema.parse(result?.content)).toMatchObject({
        type: 'rich', altText: '配送通知', cards: [[{ text: '寄送進度', bold: true }, { text: '包裹已送達門市', bold: false }]],
      });
      expect(JSON.stringify(result)).not.toContain('example.org');
    }
  });
  it('orders ordinary notice sections and joins styled text spans before validation', () => {
    const box = (...contents: unknown[]) => ({ type: 'box', layout: 'vertical', contents });
    const card = {
      type: 'bubble', hero: box({ type: 'text', text: '寄送狀態' }),
      body: box({ type: 'text', contents: [{ type: 'span', text: '包裹' }, { type: 'span', text: '已到店' }] }),
      footer: box({ type: 'text', text: '請於營業時間取貨' }),
    };
    for (const result of projections(card)) {
      expect(result?.content).toMatchObject({ cards: [[{ text: '寄送狀態' }, { text: '包裹已到店' }, { text: '請於營業時間取貨' }]] });
    }
    const unsafe = box({ type: 'text', contents: [{ type: 'span', text: '登' }, { type: 'span', text: '入' }] });
    expect(projectFlexCards('配送通知', { ...card, footer: unsafe })).toEqual({});
    expect(projectFlexCards('配送通知', { ...card, body: box({ type: 'text',
      contents: Array(130).fill({ type: 'span', text: '卡' }) }) })).toEqual({});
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
  it('projects the exact LINE two-step authentication notification text', () => {
    const card = {
      type: 'bubble',
      header: { type: 'box', layout: 'vertical', contents: [{ type: 'text', text: '2段階認証番号' }] },
      body: { type: 'box', layout: 'vertical', contents: [{ type: 'text', text: '123456' }] },
    };
    for (const result of projections(card, '2段階認証番号')) {
      expect(MessageContentSchema.parse(result?.content)).toMatchObject({
        altText: '2段階認証番号',
        cards: [[{ text: '2段階認証番号', bold: false }, { text: '123456', bold: false }]],
      });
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
    for (const heading of ['Account recovery', '登入通知', '訂單驗證', 'Order Ｌｏｇｉｎ', 'Unknown']) {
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
