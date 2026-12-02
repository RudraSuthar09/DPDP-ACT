import { PURPOSE_KEY_PATTERN } from './consent-forms.dto';
import {
  CONSENT_REF_PATTERN,
  FORM_PRESETS,
  goLiveProblems,
  newConsentRefId,
  type ReadinessPurpose,
} from './consent-form-purposes';

const contact = { fullName: 'Priya Rao', email: 'dpo@example.com' };
const consentPurpose: ReadinessPurpose = {
  id: 'r1',
  label: 'Offers',
  noticeText: 'Send offers.',
  legalBasis: 'CONSENT',
  purposeKey: 'marketing_optin',
  statutoryHoldReason: null,
  retentionMonths: null,
};
const statutoryPurpose: ReadinessPurpose = {
  id: 'r2',
  label: 'Check-in',
  noticeText: 'Guest register.',
  legalBasis: 'STATUTORY_OR_SERVICE',
  purposeKey: 'stay_billing',
  statutoryHoldReason: 'Guest register required by law.',
  retentionMonths: 72,
};

describe('newConsentRefId', () => {
  it('is CR- plus 8 unambiguous characters, and unique in practice', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i += 1) {
      const ref = newConsentRefId();
      expect(ref).toMatch(CONSENT_REF_PATTERN);
      seen.add(ref);
    }
    expect(seen.size).toBe(2000);
  });
});

describe('goLiveProblems — the go-live gate', () => {
  it('a complete form with a published contact is ready', () => {
    expect(
      goLiveProblems([consentPurpose, statutoryPurpose], [{ label: 'Name', purposeRowId: 'r2' }], {
        dpo: contact,
        grievanceOfficer: null,
      }),
    ).toEqual([]);
  });

  it('blocks a form with no purposes, or no published DPO / Grievance Officer', () => {
    const problems = goLiveProblems([], [], { dpo: null, grievanceOfficer: null });
    expect(problems.join(' ')).toMatch(/at least one purpose/);
    expect(problems.join(' ')).toMatch(/DPO or Grievance Officer/);
  });

  it('blocks a purpose with no notice text or no vault folder, and duplicate folders', () => {
    const problems = goLiveProblems(
      [
        { ...consentPurpose, noticeText: '  ' },
        { ...statutoryPurpose, id: 'r3', purposeKey: null },
        { ...consentPurpose, id: 'r4', label: 'Offers 2' },
      ],
      [],
      { dpo: contact, grievanceOfficer: null },
    ).join(' ');
    expect(problems).toMatch(/"Offers" has no notice text/);
    expect(problems).toMatch(/"Check-in" has no vault folder/);
    expect(problems).toMatch(/same vault folder/);
  });

  it('a statutory purpose must say why records are held and for how long', () => {
    const problems = goLiveProblems(
      [{ ...statutoryPurpose, statutoryHoldReason: null, retentionMonths: null }],
      [],
      {
        dpo: null,
        grievanceOfficer: contact,
      },
    ).join(' ');
    expect(problems).toMatch(/legal reason/);
    expect(problems).toMatch(/retention period/);
  });

  it('every field must belong to an active purpose', () => {
    const problems = goLiveProblems(
      [consentPurpose],
      [
        { label: 'Loose field', purposeRowId: null },
        { label: 'Stale', purposeRowId: 'gone' },
      ],
      {
        dpo: contact,
        grievanceOfficer: null,
      },
    ).join(' ');
    expect(problems).toMatch(/"Loose field" is not assigned/);
    expect(problems).toMatch(/"Stale" is not assigned/);
  });
});

describe('FORM_PRESETS — Hotel and CA starters', () => {
  it('has the hotel and CA presets', () => {
    expect(FORM_PRESETS.map((p) => p.key)).toEqual(['hotel_guest_checkin', 'ca_client_onboarding']);
  });

  it.each(FORM_PRESETS.map((p) => [p.key, p] as const))(
    '%s would pass the go-live gate once a contact is published',
    (_key, preset) => {
      const purposes = preset.purposes.map((p, i) => ({ id: `r${i}`, ...p }));
      const idByKey = new Map(purposes.map((p) => [p.purposeKey, p.id]));
      const fields = preset.fields.map((f) => ({
        label: f.label,
        purposeRowId: idByKey.get(f.purposeKey) ?? null,
      }));
      expect(goLiveProblems(purposes, fields, { dpo: contact, grievanceOfficer: null })).toEqual(
        [],
      );
      for (const p of preset.purposes) expect(p.purposeKey).toMatch(PURPOSE_KEY_PATTERN);
      // One statutory purpose and one opt-in purpose each.
      expect(preset.purposes.map((p) => p.legalBasis).sort()).toEqual([
        'CONSENT',
        'STATUTORY_OR_SERVICE',
      ]);
    },
  );

  it('uses the purpose folders named in the requirements', () => {
    const keys = FORM_PRESETS.flatMap((p) => p.purposes.map((x) => x.purposeKey));
    expect(keys).toEqual(
      expect.arrayContaining(['stay_billing', 'marketing_optin', 'ca_tax_filing']),
    );
  });
});
