import { BadRequestException } from '@nestjs/common';
import { parseSaveCustomerField } from './consent-forms.dto';

describe('parseSaveCustomerField — the simplified, Google-Forms-like field save', () => {
  it('accepts a plain text field', () => {
    expect(
      parseSaveCustomerField({ label: 'Aadhaar Number', fieldType: 'text', required: true }),
    ).toEqual({
      label: 'Aadhaar Number',
      fieldType: 'text',
      required: true,
      purposeRowId: null,
      description: null,
      allowedFileKinds: null,
      maxFileBytes: null,
    });
  });

  it('accepts the purpose a field belongs to (its vault folder)', () => {
    const purposeRowId = '6f1c2a5e-8b3d-4c1a-9e2f-0a1b2c3d4e5f';
    expect(
      parseSaveCustomerField({ label: 'ID proof', fieldType: 'text', purposeRowId }).purposeRowId,
    ).toBe(purposeRowId);
  });

  it('rejects a purposeRowId that is not a UUID', () => {
    expect(() =>
      parseSaveCustomerField({ label: 'X', fieldType: 'text', purposeRowId: 'stay_billing' }),
    ).toThrow(BadRequestException);
  });

  it('ignores the removed identifier / customer-name flags (any field as primary ID is no longer offered)', () => {
    const result = parseSaveCustomerField({
      label: 'Email',
      fieldType: 'text',
      isIdentifier: true,
      isCustomerName: true,
    });
    expect(result).not.toHaveProperty('isIdentifier');
    expect(result).not.toHaveProperty('isCustomerName');
  });

  it('accepts pdf and excel field types', () => {
    expect(
      parseSaveCustomerField({ label: 'Identity Document', fieldType: 'pdf', required: false })
        .fieldType,
    ).toBe('pdf');
    expect(
      parseSaveCustomerField({ label: 'Financial Statement', fieldType: 'excel', required: false })
        .fieldType,
    ).toBe('excel');
  });

  it('rejects an unknown field type — the allowlist is fixed, never inferred', () => {
    expect(() =>
      parseSaveCustomerField({ label: 'X', fieldType: 'signature', required: false }),
    ).toThrow(BadRequestException);
    expect(() =>
      parseSaveCustomerField({ label: 'X', fieldType: 'number', required: false }),
    ).toThrow(BadRequestException);
  });

  it('requires a label', () => {
    expect(() => parseSaveCustomerField({ fieldType: 'text', required: false })).toThrow(
      BadRequestException,
    );
  });

  it('defaults required to false when omitted', () => {
    expect(parseSaveCustomerField({ label: 'Name', fieldType: 'text' }).required).toBe(false);
  });

  it('never accepts a destination, mappedColumn, or any other legacy field — extra keys are simply ignored, not validated against', () => {
    // No destination/mappedColumn concept exists any more; passing them
    // should have no effect on the parsed result (the DTO never reads them).
    const result = parseSaveCustomerField({
      label: 'Aadhaar Number',
      fieldType: 'text',
      required: true,
      destination: 'customer_field',
      mappedColumn: 'aadhaar',
    });
    expect(result).toEqual({
      label: 'Aadhaar Number',
      fieldType: 'text',
      required: true,
      purposeRowId: null,
      description: null,
      allowedFileKinds: null,
      maxFileBytes: null,
    });
  });
});
