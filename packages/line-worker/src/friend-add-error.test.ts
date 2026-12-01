import { describe, expect, it } from 'vitest';
import { decodeRelationAddFailure } from './friend-add-error.js';

describe('decodeRelationAddFailure', () => {
  it('maps be.rejectionReason by number or name', () => {
    expect(decodeRelationAddFailure({ be: { rejectionReason: 3 } })).toEqual({ status: 'failed', error: 'LINE_RELATION_ADD_TOO_MANY_FRIENDS' });
    expect(decodeRelationAddFailure({ be: { rejectionReason: 'AGE_VALIDATION' } })).toEqual({ status: 'failed', error: 'LINE_RELATION_ADD_AGE_VALIDATION' });
    expect(decodeRelationAddFailure({ be: { rejectionReason: 7 } })).toEqual({ status: 'failed', error: 'LINE_RELATION_ADD_TRACKING_META_UPGRADE_FAVORED' });
  });

  it('maps the APK rejection reasons 8-11 by number or name', () => {
    for (const [number, name] of [[8, 'NOT_FOUND'], [9, 'FEATURE_RESTRICTED'], [10, 'SELF_CONTACT'], [11, 'NOT_PREMIUM']] as const) {
      expect(decodeRelationAddFailure({ be: { rejectionReason: number } })).toEqual({ status: 'failed', error: `LINE_RELATION_ADD_${name}` });
      expect(decodeRelationAddFailure({ be: { rejectionReason: name } })).toEqual({ status: 'failed', error: `LINE_RELATION_ADD_${name}` });
    }
  });

  it('maps an unknown be.rejectionReason to LINE_RELATION_ADD_UNKNOWN', () => {
    expect(decodeRelationAddFailure({ be: { rejectionReason: 99 } })).toEqual({ status: 'failed', error: 'LINE_RELATION_ADD_UNKNOWN' });
    expect(decodeRelationAddFailure({ be: {} })).toEqual({ status: 'failed', error: 'LINE_RELATION_ADD_UNKNOWN' });
  });

  it('maps te.code to its Talk code and ce to unknown', () => {
    expect(decodeRelationAddFailure({ te: { code: 'NOT_FOUND' } })).toEqual({ status: 'failed', error: 'LINE_TALK_NOT_FOUND' });
    expect(decodeRelationAddFailure({ te: { code: 'NOT_A_CODE' } })).toEqual({ status: 'unknown', error: 'TRANSPORT_OUTCOME_UNKNOWN' });
    expect(decodeRelationAddFailure({ ce: { hint: 'x' } })).toEqual({ status: 'unknown', error: 'TRANSPORT_OUTCOME_UNKNOWN' });
  });

  it('returns null for data without be, te or ce', () => {
    for (const data of [null, undefined, 'x', [], {}, { code: 'NOT_FOUND' }, { rejectionReason: 3 }]) {
      expect(decodeRelationAddFailure(data)).toBeNull();
    }
  });
});
