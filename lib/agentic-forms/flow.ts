// The rules that decide which question comes next and whether an answer is acceptable.
// Pure and free of server-only imports on purpose: runtime.ts applies them to stored
// sessions, and PublicFormRunner applies the very same ones in the browser when it shows a
// preview, so a preview can never behave differently from the published form.
import { z } from 'zod';
import { publicError } from './errors';
import type { AnswerValue, FormField } from './schema';
import type { NextStepQuestion } from './types';

export interface GivenAnswer {
  field_id: string;
  value: AnswerValue;
}

export const DEFAULT_RATING_MIN = 1;
export const DEFAULT_RATING_MAX = 5;

export function hasAnswer(answers: GivenAnswer[], fieldId: string): boolean {
  return answers.some((answer) => answer.field_id === fieldId);
}

export function isEmptyAnswer(value: AnswerValue): boolean {
  return value === '' || (Array.isArray(value) && value.length === 0);
}

export function isVisible(field: FormField, answers: GivenAnswer[]): boolean {
  if (!field.visible_if) return true;
  const prior = answers.find((answer) => answer.field_id === field.visible_if?.field_id);
  if (!prior) return false;
  const expected = field.visible_if.value;
  const actual = prior.value;
  if (field.visible_if.operator === 'equals') return actual === expected;
  if (field.visible_if.operator === 'not_equals') return actual !== expected;
  return Array.isArray(actual) && actual.includes(String(expected));
}

export function findNextField(fields: FormField[], answers: GivenAnswer[]): FormField | undefined {
  return fields.find((field) => isVisible(field, answers) && !hasAnswer(answers, field.id));
}

export function toQuestion(field: FormField): NextStepQuestion {
  return {
    id: field.id,
    type: field.type,
    prompt: field.label,
    description: field.description,
    required: field.required,
    options: field.options,
    validation: field.validation,
  };
}

export function normalizeAnswer(field: FormField, value: AnswerValue): AnswerValue {
  if ((field.type === 'email' || field.type === 'phone') && typeof value === 'string') return value.trim();
  return value;
}

export function isPhoneNumber(value: string): boolean {
  if (!/^\+?[\d\s().-]+$/.test(value)) return false;
  const digits = value.replace(/\D/g, '').length;
  return digits >= 7 && digits <= 15;
}

/** Throws the public error a respondent should see; returns nothing when the answer is fine. */
export function validateAnswer(
  field: FormField,
  value: AnswerValue,
  answers: GivenAnswer[],
  fields: FormField[],
): void {
  if (field.required && (value === false || isEmptyAnswer(value))) {
    throw publicError('INVALID_INPUT', 'This field is required.', 400, field.id);
  }
  // An optional question may be left empty, whatever its type.
  if (!field.required && isEmptyAnswer(value)) return;

  if (field.type === 'email') {
    if (typeof value !== 'string' || !z.string().email().safeParse(value).success) {
      throw publicError('INVALID_INPUT', 'Please enter a valid email address.', 400, field.id);
    }
  }
  if (field.type === 'phone') {
    if (typeof value !== 'string' || !isPhoneNumber(value)) {
      throw publicError('INVALID_INPUT', 'Please enter a valid phone number.', 400, field.id);
    }
  }
  if (field.type === 'date') {
    if (typeof value !== 'string' || !z.string().date().safeParse(value).success) {
      throw publicError('INVALID_INPUT', 'Expected a valid date (YYYY-MM-DD).', 400, field.id);
    }
  }
  if ((field.type === 'short_text' || field.type === 'long_text') && typeof value === 'string') {
    if (field.validation.min_length && value.length < field.validation.min_length) {
      throw publicError('INVALID_INPUT', `Must be at least ${field.validation.min_length} characters.`, 400, field.id);
    }
    if (field.validation.max_length && value.length > field.validation.max_length) {
      throw publicError('INVALID_INPUT', `Must be no more than ${field.validation.max_length} characters.`, 400, field.id);
    }
  }
  if (field.type === 'number' || field.type === 'rating') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw publicError('INVALID_INPUT', 'Expected a number.', 400, field.id);
    }
    if (field.validation.min !== undefined && value < field.validation.min) {
      throw publicError('INVALID_INPUT', `Must be at least ${field.validation.min}.`, 400, field.id);
    }
    if (field.validation.max !== undefined && value > field.validation.max) {
      throw publicError('INVALID_INPUT', `Must be no more than ${field.validation.max}.`, 400, field.id);
    }
  }
  if (field.type === 'single_select') validateChoice(field, value);
  if (field.type === 'multi_select') validateMultiChoice(field, value);
  if (field.type === 'consent' && value !== true && !(value === false && !field.required)) {
    throw publicError('CONSENT_REQUIRED', 'Consent is required for this step.', 400, field.id);
  }
  if (field.type === 'video_response') {
    const consentFieldId = field.visible_if?.field_id;
    const consentField = consentFieldId ? fields.find((candidate) => candidate.id === consentFieldId) : undefined;
    const consentGiven =
      consentField?.type === 'consent' &&
      answers.some((answer) => answer.field_id === consentFieldId && answer.value === true);
    if (!consentGiven) throw publicError('CONSENT_REQUIRED', 'Recording consent is required before video submission.', 400, field.id);
  }
}

function validateChoice(field: FormField, value: AnswerValue) {
  if (typeof value !== 'string') throw publicError('INVALID_INPUT', 'Expected one selected option.', 400, field.id);
  const allowed = field.options?.some((option) => option.value === value) ?? false;
  if (!allowed) throw publicError('INVALID_INPUT', 'Selected option is not allowed.', 400, field.id);
}

function validateMultiChoice(field: FormField, value: AnswerValue) {
  if (!Array.isArray(value)) throw publicError('INVALID_INPUT', 'Expected selected options.', 400, field.id);
  const allowed = new Set(field.options?.map((option) => option.value) ?? []);
  const invalid = value.find((item) => !allowed.has(item));
  if (invalid) throw publicError('INVALID_INPUT', 'One or more selected options are not allowed.', 400, field.id);
}
