import {
  currentRegisterFields,
  joinMultiValue,
  manualColumns,
  REGISTERS,
  splitMultiValue,
  validateRegisterFields,
} from '@dpdp/shared';

describe('Third Party Processor Register fields', () => {
  it('has the 22 artifact columns, Risk Rating restored before Status', () => {
    const names = REGISTERS.processors.columns.map((c) => c.name);
    expect(names).toHaveLength(22);
    expect(names[0]).toBe('Vendor ID');
    expect(names.slice(-3)).toEqual(['Risk Rating', 'Status', 'Remarks']);
  });

  it('keeps Risk Rating in the Data Inventory register (not removed from unrelated modules)', () => {
    expect(REGISTERS.inventory.columns.map((c) => c.name)).toContain('Risk Rating');
  });

  it('Risk Rating is recorded as written, never required or calculated', () => {
    expect(
      validateRegisterFields('processors', { 'Processor Name': 'Acme', 'Risk Rating': 'High' }),
    ).toEqual({ ok: true, values: { 'Processor Name': 'Acme', 'Risk Rating': 'High' } });
    expect(
      validateRegisterFields('processors', { 'Processor Name': 'Acme', 'Risk Rating': 'Tier 2' })
        .ok,
    ).toBe(true);
    expect(validateRegisterFields('processors', { 'Processor Name': 'Acme' }).ok).toBe(true);
  });

  it('only Processor Name is mandatory', () => {
    expect(
      manualColumns('processors')
        .filter((c) => c.required)
        .map((c) => c.name),
    ).toEqual(['Processor Name']);
    expect(validateRegisterFields('processors', {})).toMatchObject({ ok: false });
    expect(validateRegisterFields('processors', { 'Processor Name': 'Acme' })).toEqual({
      ok: true,
      values: { 'Processor Name': 'Acme' },
    });
  });

  it('Yes / No / Unknown fields accept exactly those three', () => {
    for (const v of ['Yes', 'No', 'Unknown']) {
      expect(
        validateRegisterFields('processors', { 'Processor Name': 'A', 'DPA Signed': v }).ok,
      ).toBe(true);
    }
    expect(
      validateRegisterFields('processors', { 'Processor Name': 'A', 'DPA Signed': 'Maybe' }).ok,
    ).toBe(false);
  });

  it('operational status is Active or Inactive; a retired status is never accepted as a new value', () => {
    expect(
      validateRegisterFields('processors', { 'Processor Name': 'A', Status: 'Inactive' }).ok,
    ).toBe(true);
    expect(
      validateRegisterFields('processors', { 'Processor Name': 'A', Status: 'Suspended' }).ok,
    ).toBe(false);
  });

  it('an old record keeps its retired status when saved unchanged (still editable)', () => {
    const previous = { 'Processor Name': 'A', Status: 'Suspended' };
    expect(
      validateRegisterFields(
        'processors',
        { 'Processor Name': 'A', Status: 'Suspended', Remarks: 'x' },
        previous,
      ),
    ).toMatchObject({ ok: true });
  });

  it('multi-select data subjects accept only listed options, joined with "; "', () => {
    const value = joinMultiValue(['Guests', 'Employees', 'Guests']);
    expect(value).toBe('Guests; Employees');
    expect(splitMultiValue(value)).toEqual(['Guests', 'Employees']);
    expect(
      validateRegisterFields('processors', { 'Processor Name': 'A', 'Data Subjects': value }).ok,
    ).toBe(true);
    expect(
      validateRegisterFields('processors', {
        'Processor Name': 'A',
        'Data Subjects': 'Guests; Martians',
      }).ok,
    ).toBe(false);
  });

  it('dates must be real YYYY-MM-DD dates', () => {
    expect(
      validateRegisterFields('processors', {
        'Processor Name': 'A',
        'Next Review Date': '2027-02-30',
      }).ok,
    ).toBe(false);
    expect(
      validateRegisterFields('processors', {
        'Processor Name': 'A',
        'Next Review Date': '2027-02-28',
      }).ok,
    ).toBe(true);
  });

  it('an old record keeps its Risk Rating when edited (no longer dropped)', () => {
    const old = { 'Processor Name': 'A', 'Risk Rating': 'High', Status: 'Active' };
    const current = currentRegisterFields('processors', old);
    expect(current).toEqual(old);
    expect(validateRegisterFields('processors', current, current).ok).toBe(true);
  });
});
