import { describe, expect, it } from 'vitest';
import { findNextField, isPhoneNumber, normalizeAnswer, validateAnswer } from '@/lib/agentic-forms/flow';
import { FormFieldSchema, type AnswerValue, type FormField } from '@/lib/agentic-forms/schema';

function field(overrides: Record<string, unknown>): FormField {
  return FormFieldSchema.parse({ id: 'q', type: 'short_text', label: 'Question', ...overrides });
}

function check(target: FormField, value: AnswerValue) {
  return () => validateAnswer(target, value, [], [target]);
}

describe('optional questions', () => {
  const options = [{ label: 'A', value: 'a' }];

  it.each([
    ['email', ''], ['phone', ''], ['date', ''], ['number', ''], ['rating', ''],
    ['single_select', ''], ['multi_select', []], ['file_upload', ''], ['short_text', ''],
  ] as const)('accepts an empty %s answer', (type, value) => {
    expect(check(field({ type, options, validation: { min_length: 3 } }), value as AnswerValue)).not.toThrow();
  });

  it('accepts an unticked optional consent but not an unticked required one', () => {
    expect(check(field({ type: 'consent' }), false)).not.toThrow();
    expect(check(field({ type: 'consent', required: true }), false)).toThrow('This field is required.');
  });

  it('still rejects a wrong answer', () => {
    expect(check(field({ type: 'email' }), 'nope')).toThrow('valid email');
    expect(check(field({ type: 'single_select', options }), 'z')).toThrow('not allowed');
  });
});

describe('phone answers', () => {
  it.each(['9876543210', '+91 98765 43210', '(020) 2745-1234', '020.2745.1234'])('accepts %s', (value) => {
    expect(isPhoneNumber(value)).toBe(true);
  });

  it.each(['12345', 'call me', '98765abcde', '1234567890123456', ''])('rejects "%s"', (value) => {
    expect(isPhoneNumber(value)).toBe(false);
  });

  it('trims what was typed', () => {
    expect(normalizeAnswer(field({ type: 'phone' }), ' 9876543210 ')).toBe('9876543210');
  });

  it('requires an answer when the question is required', () => {
    expect(check(field({ type: 'phone', required: true }), '')).toThrow('This field is required.');
  });
});

describe('findNextField', () => {
  const pet = field({ id: 'has_pet', type: 'single_select', options: [{ label: 'Yes', value: 'yes' }, { label: 'No', value: 'no' }] });
  const name = field({ id: 'pet_name', visible_if: { field_id: 'has_pet', operator: 'equals', value: 'yes' } });

  it('follows the condition and ends when everything visible is answered', () => {
    expect(findNextField([pet, name], [])?.id).toBe('has_pet');
    expect(findNextField([pet, name], [{ field_id: 'has_pet', value: 'yes' }])?.id).toBe('pet_name');
    expect(findNextField([pet, name], [{ field_id: 'has_pet', value: 'no' }])).toBeUndefined();
  });
});
