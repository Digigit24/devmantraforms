import {
  CreateFormInputSchema,
  FormSchemaDefinitionSchema,
  SubmitAnswerInputSchema,
  UpdateFormInputSchema,
  type AnswerValue,
  type FormField,
  type FormSchemaDefinition,
} from './schema';
import { isArtifactAnswerValue } from './answer-display';
import { AgenticFormError, publicError } from './errors';
import {
  findNextField,
  hasAnswer,
  isEmptyAnswer,
  isVisible,
  normalizeAnswer,
  toQuestion,
  validateAnswer,
} from './flow';
import { queueDelivery } from './crm-delivery';
import { createAnswer, createEvent, createId, getDefaultTenantId, getRepository, now } from './store';
import { getArtifact, markArtifactAttached } from './storage';
import type {
  FormRecord,
  FormVersionRecord,
  NextStepResponse,
  PublishedFormView,
  SessionAnswer,
  SessionRecord,
  SubmissionRecord,
  TenantRecord,
} from './types';

export function listTenants(): TenantRecord[] {
  return getRepository().listTenants();
}

export function getTenantBySlug(slug: string): TenantRecord {
  const tenant = getRepository().getTenantBySlug(slug);
  if (!tenant) throw publicError('NOT_FOUND', 'Tenant was not found.', 404);
  return tenant;
}

// Shared tenant-selection rule for the human admin UI/API (not MCP, which always resolves
// tenant from the authenticated API key). Explicit slug wins; otherwise falls back to the
// first tenant, matching today's implicit single-tenant behavior for the common case.
// Centralized here so /dashboard, /forms, /responses/*, and their API routes all resolve
// "the current admin tenant" the exact same way instead of duplicating the rule.
export function resolveAdminTenant(slug?: string | null): TenantRecord {
  if (slug) return getTenantBySlug(slug);
  const [first] = listTenants();
  if (!first) throw publicError('NOT_FOUND', 'No tenant exists yet.', 404);
  return first;
}

export function listForms(tenantId = getDefaultTenantId()): PublishedFormView[] {
  return getRepository()
    .listFormsByTenant(tenantId)
    .map((form) => toPublishedView(form));
}

export function createForm(input: unknown, tenantId = getDefaultTenantId()): PublishedFormView {
  const data = CreateFormInputSchema.parse(input);
  const repo = getRepository();
  const timestamp = now();
  const form: FormRecord = {
    id: createId('form'),
    tenant_id: tenantId,
    owner_id: data.owner_id,
    status: 'draft',
    draft: {
      title: data.title,
      description: data.description,
      fields: data.fields,
      policy: data.policy,
    },
    current_version_id: null,
    created_at: timestamp,
    updated_at: timestamp,
  };
  repo.saveForm(form);
  return toPublishedView(form);
}

export function getForm(formId: string, tenantId?: string): PublishedFormView {
  const repo = getRepository();
  const form = tenantId ? repo.getFormForTenant(formId, tenantId) : repo.getForm(formId);
  if (!form) throw publicError('NOT_FOUND', 'Form was not found.', 404);
  return toPublishedView(form);
}

export function updateForm(formId: string, input: unknown, tenantId?: string): PublishedFormView {
  const patch = UpdateFormInputSchema.parse(input);
  const repo = getRepository();
  const form = tenantId ? repo.getFormForTenant(formId, tenantId) : repo.getForm(formId);
  if (!form) throw publicError('NOT_FOUND', 'Form was not found.', 404);
  const draft = FormSchemaDefinitionSchema.parse({ ...form.draft, ...patch });
  const next: FormRecord = { ...form, draft, updated_at: now() };
  repo.saveForm(next);
  return toPublishedView(next);
}

export function publishForm(formId: string, tenantId?: string): PublishedFormView {
  const repo = getRepository();
  const form = tenantId ? repo.getFormForTenant(formId, tenantId) : repo.getForm(formId);
  if (!form) throw publicError('NOT_FOUND', 'Form was not found.', 404);
  const existingVersions = repo.listVersionsByForm(formId);
  const version: FormVersionRecord = {
    id: createId('fv'),
    form_id: formId,
    version: existingVersions.length + 1,
    schema_version: '1.0',
    schema: FormSchemaDefinitionSchema.parse(form.draft),
    created_at: now(),
  };
  const next: FormRecord = {
    ...form,
    status: 'published',
    current_version_id: version.id,
    updated_at: now(),
  };
  repo.saveVersion(version);
  repo.saveForm(next);
  return toPublishedView(next);
}

/** Takes a form offline without losing anything; restoring puts back the state it had. */
export function setFormArchived(formId: string, archived: boolean, tenantId?: string): PublishedFormView {
  const repo = getRepository();
  const form = tenantId ? repo.getFormForTenant(formId, tenantId) : repo.getForm(formId);
  if (!form) throw publicError('NOT_FOUND', 'Form was not found.', 404);
  if ((form.status === 'archived') === archived) return toPublishedView(form);
  const next: FormRecord = {
    ...form,
    status: archived ? 'archived' : form.current_version_id ? 'published' : 'draft',
    updated_at: now(),
  };
  repo.saveForm(next);
  return toPublishedView(next);
}

// Where the respondent opened the form. Kept on the session_started event so the lead that
// a submission becomes can say which page and campaign it came from.
export interface SessionOrigin {
  page_url?: string;
  referrer?: string;
}

export function startSession(
  formId: string,
  respondentId?: string,
  tenantId?: string,
  origin: SessionOrigin = {},
): NextStepResponse {
  const repo = getRepository();
  const form = tenantId ? repo.getFormForTenant(formId, tenantId) : repo.getForm(formId);
  if (!form) throw publicError('NOT_FOUND', 'Form was not found.', 404);
  if (form.status !== 'published' || !form.current_version_id) {
    throw publicError('FORM_NOT_PUBLISHED', 'Form is not published yet.', 409);
  }
  const version = getVersion(form.current_version_id);
  const sessionId = createId('sess');
  const session: SessionRecord = {
    id: sessionId,
    tenant_id: form.tenant_id,
    form_id: formId,
    form_version_id: version.id,
    status: 'awaiting_answer',
    respondent_id: respondentId,
    answers: [],
    events: [],
    created_at: now(),
    updated_at: now(),
  };
  session.events.push(createEvent(sessionId, 'session_started', { form_id: formId, ...origin }, { form_version_id: version.id }));
  repo.saveSession(session);
  return getNextStep(sessionId);
}

export function getSession(sessionId: string, tenantId?: string): SessionRecord {
  const repo = getRepository();
  const session = tenantId ? repo.getSessionForTenant(sessionId, tenantId) : repo.getSession(sessionId);
  if (!session) throw publicError('NOT_FOUND', 'Session was not found.', 404);
  return session;
}

export function getNextStep(sessionId: string, tenantId?: string): NextStepResponse {
  const session = getSession(sessionId, tenantId);
  const version = getVersion(session.form_version_id);
  const nextField = findNextField(version.schema.fields, session.answers);
  const allowed = version.schema.policy.allowed_answer_modes;

  if (!nextField) {
    return {
      session_id: session.id,
      schema_version: '1.0',
      status: session.status,
      step: { type: 'completion', prompt: 'All required steps have been answered.' },
      allowed_answer_types: allowed,
    };
  }

  return {
    session_id: session.id,
    schema_version: '1.0',
    status: session.status,
    step: toQuestion(nextField),
    allowed_answer_types: allowed,
    ...(nextField.type === 'video_response' ? { consent: { recording_required: true } } : {}),
  };
}

export function submitAnswer(
  sessionId: string,
  input: unknown,
  source: SessionAnswer['source'] = 'human',
  tenantId?: string,
): NextStepResponse {
  const data = SubmitAnswerInputSchema.parse(input);
  const repo = getRepository();
  const session = getSession(sessionId, tenantId);
  if (session.status !== 'awaiting_answer') {
    throw publicError('SESSION_CONFLICT', 'Session is not awaiting an answer.', 409);
  }

  if (data.idempotency_key) {
    const repeated = session.events.find((event) => event.input?.idempotency_key === data.idempotency_key);
    if (repeated) return getNextStep(sessionId, tenantId);
  }

  const version = getVersion(session.form_version_id);
  const field = version.schema.fields.find((candidate) => candidate.id === data.field_id);
  if (!field) throw publicError('INVALID_INPUT', 'Unknown field id.', 400, 'field_id');
  if (!isVisible(field, session.answers)) throw publicError('INVALID_INPUT', 'Field is not currently visible.', 400, field.id);

  data.value = normalizeAnswer(field, data.value);
  validateAnswer(field, data.value, session.answers, version.schema.fields);
  attachArtifactAnswerIfNeeded(session, field, data.value);
  const answer = createAnswer(field.id, data.value, source);
  const nextAnswers = [...session.answers.filter((item) => item.field_id !== field.id), answer];
  const nextSession: SessionRecord = {
    ...session,
    answers: nextAnswers,
    updated_at: now(),
    events: [
      ...session.events,
      createEvent(session.id, 'answer_submitted', { field_id: field.id, idempotency_key: data.idempotency_key }, { source }),
    ],
  };

  repo.saveSession(nextSession);
  return getNextStep(sessionId, tenantId);
}

export function pauseSession(sessionId: string, tenantId?: string) {
  return setSessionStatus(sessionId, 'paused', 'session_paused', tenantId);
}

export function resumeSession(sessionId: string, tenantId?: string) {
  return setSessionStatus(sessionId, 'awaiting_answer', 'session_resumed', tenantId);
}

export function completeSession(sessionId: string, tenantId?: string): SubmissionRecord {
  const repo = getRepository();
  const session = getSession(sessionId, tenantId);
  const version = getVersion(session.form_version_id);
  const missingRequired = version.schema.fields.filter((field) => {
    return field.required && isVisible(field, session.answers) && !hasAnswer(session.answers, field.id);
  });

  if (missingRequired.length > 0) {
    throw new AgenticFormError({
      code: 'INVALID_INPUT',
      message: 'Required answers are missing.',
      details: { fields: missingRequired.map((field) => field.id) },
    }, 400);
  }

  const timestamp = now();
  const nextSession: SessionRecord = {
    ...session,
    status: 'completed',
    updated_at: timestamp,
    completed_at: timestamp,
    events: [...session.events, createEvent(session.id, 'session_completed')],
  };
  const existing = repo.findSubmissionBySession(sessionId);
  if (existing) {
    queueDelivery(existing);
    return existing;
  }

  const submission: SubmissionRecord = {
    id: createId('sub'),
    tenant_id: session.tenant_id,
    session_id: sessionId,
    form_id: session.form_id,
    form_version_id: session.form_version_id,
    answers: nextSession.answers,
    created_at: timestamp,
  };

  repo.saveSession(nextSession);
  repo.saveSubmission(submission);
  queueDelivery(submission);
  return submission;
}

export function getSubmission(submissionId: string, tenantId?: string): SubmissionRecord {
  const repo = getRepository();
  const submission = tenantId ? repo.getSubmissionForTenant(submissionId, tenantId) : repo.getSubmission(submissionId);
  if (!submission) throw publicError('NOT_FOUND', 'Submission was not found.', 404);
  return submission;
}

// Submissions are never exposed to an unauthenticated caller — tenantId is required, not
// optional, unlike getForm/getSession which also serve the public respondent flow.
export function listSubmissions(formId: string, tenantId: string): SubmissionRecord[] {
  const repo = getRepository();
  const form = repo.getFormForTenant(formId, tenantId);
  if (!form) throw publicError('NOT_FOUND', 'Form was not found.', 404);
  return repo.listSubmissionsByForm(formId, tenantId);
}

function setSessionStatus(
  sessionId: string,
  status: SessionRecord['status'],
  eventType: SessionRecord['events'][number]['type'],
  tenantId?: string,
) {
  const repo = getRepository();
  const session = getSession(sessionId, tenantId);
  if (session.status === 'completed') {
    throw publicError('SESSION_CONFLICT', 'Session is already completed.', 409);
  }
  const next: SessionRecord = {
    ...session,
    status,
    updated_at: now(),
    events: [...session.events, createEvent(session.id, eventType)],
  };
  repo.saveSession(next);
  return getNextStep(sessionId, tenantId);
}

export function getVersion(versionId: string): FormVersionRecord {
  const version = getRepository().getVersion(versionId);
  if (!version) throw publicError('NOT_FOUND', 'Form version was not found.', 404);
  return version;
}

function toPublishedView(form: FormRecord): PublishedFormView {
  const currentVersion = form.current_version_id ? getRepository().getVersion(form.current_version_id) ?? null : null;
  return {
    id: form.id,
    tenant_id: form.tenant_id,
    status: form.status,
    current_version: currentVersion,
    draft: form.draft,
    policy: form.draft.policy,
    created_at: form.created_at,
    updated_at: form.updated_at,
  };
}

function attachArtifactAnswerIfNeeded(session: SessionRecord, field: FormField, value: AnswerValue) {
  if (field.type !== 'file_upload' && field.type !== 'video_response') return;
  if (!field.required && isEmptyAnswer(value)) return;
  if (!isArtifactAnswerValue(value)) {
    throw publicError('INVALID_INPUT', 'Expected an uploaded artifact reference.', 400, field.id);
  }
  const artifact = getArtifact(value.artifact_id);
  if (artifact.session_id !== session.id || artifact.field_id !== field.id) {
    throw publicError('FORBIDDEN', 'Artifact does not belong to this session field.', 403, field.id);
  }
  if (field.validation.max_file_mb && artifact.size_bytes > field.validation.max_file_mb * 1024 * 1024) {
    throw publicError('INVALID_INPUT', `File exceeds ${field.validation.max_file_mb} MB.`, 400, field.id);
  }
  if (field.validation.max_duration_seconds && artifact.duration_seconds && artifact.duration_seconds > field.validation.max_duration_seconds) {
    throw publicError('INVALID_INPUT', `Video exceeds ${field.validation.max_duration_seconds} seconds.`, 400, field.id);
  }
  markArtifactAttached(artifact.id);
}
