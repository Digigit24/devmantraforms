// The API Celiyo CRM uses to manage its workspaces' forms (/api/crm/forms). Everything here is
// scoped to the tenant authenticateCrm() resolved. Definitions are the same FormSchemaDefinition
// the admin UI and MCP use; this module only adds the shape and the limits of the CRM contract.
import { NextResponse } from 'next/server';
import { z, ZodError } from 'zod';
import { createPreviewToken } from './crm-auth';
import { publicError } from './errors';
import { jsonError } from './http';
import { createForm, getForm, listForms, publishForm, setFormArchived, updateForm } from './runtime';
import { FormSchemaDefinitionSchema, type FormField } from './schema';
import type { FormRecord, PublishedFormView, TenantRecord } from './types';

const MAX_FIELDS = 60;
const MAX_TITLE = 200;
const MAX_DESCRIPTION = 2000;

const LimitsSchema = z.object({
  title: z.string().trim().min(1).max(MAX_TITLE).optional(),
  description: z.string().max(MAX_DESCRIPTION).optional(),
  fields: z.array(z.object({
    label: z.string().max(500),
    description: z.string().max(MAX_DESCRIPTION).optional(),
    options: z.array(z.object({ label: z.string().max(200), value: z.string().max(200) })).max(100).optional(),
  }).passthrough()).max(MAX_FIELDS).optional(),
}).strict();

export interface CrmFormSummary {
  id: string;
  title: string;
  description: string;
  status: FormRecord['status'];
  version: number;
  has_unpublished_changes: boolean;
  question_count: number;
  public_url: string;
  created_at: string;
  updated_at: string;
}

export interface CrmForm extends CrmFormSummary {
  fields: FormField[];
  preview_url: string;
}

function siteUrl(path: string): string {
  const base = process.env.NEXT_PUBLIC_SITE_URL;
  if (!base) throw publicError('PROVIDER_UNAVAILABLE', 'NEXT_PUBLIC_SITE_URL is not configured.', 500);
  return new URL(path, base).toString();
}

function hasUnpublishedChanges(form: PublishedFormView): boolean {
  if (!form.current_version) return true;
  // Parsing both sides gives them the same key order and defaults, so equal forms compare equal.
  return JSON.stringify(FormSchemaDefinitionSchema.parse(form.draft))
    !== JSON.stringify(FormSchemaDefinitionSchema.parse(form.current_version.schema));
}

function toSummary(form: PublishedFormView): CrmFormSummary {
  return {
    id: form.id,
    title: form.draft.title,
    description: form.draft.description ?? '',
    status: form.status,
    version: form.current_version?.version ?? 0,
    has_unpublished_changes: hasUnpublishedChanges(form),
    question_count: form.draft.fields.length,
    public_url: siteUrl(`/f/${form.id}`),
    created_at: form.created_at,
    updated_at: form.updated_at,
  };
}

function toCrmForm(form: PublishedFormView): CrmForm {
  return {
    ...toSummary(form),
    fields: form.draft.fields,
    preview_url: siteUrl(`/preview/${form.id}?t=${createPreviewToken(form.id)}`),
  };
}

export function listCrmForms(tenant: TenantRecord): CrmFormSummary[] {
  return listForms(tenant.id).map(toSummary);
}

export function getCrmForm(tenant: TenantRecord, formId: string): CrmForm {
  return toCrmForm(getForm(formId, tenant.id));
}

export function createCrmForm(tenant: TenantRecord, input: unknown): CrmForm {
  return toCrmForm(createForm({ ...LimitsSchema.parse(input), owner_id: 'crm' }, tenant.id));
}

/** Changes the draft only; what respondents see changes when the form is published again. */
export function updateCrmForm(tenant: TenantRecord, formId: string, input: unknown): CrmForm {
  return toCrmForm(updateForm(formId, LimitsSchema.parse(input), tenant.id));
}

export function publishCrmForm(tenant: TenantRecord, formId: string): CrmForm {
  const form = getForm(formId, tenant.id);
  if (form.status === 'published' && !hasUnpublishedChanges(form)) return toCrmForm(form);
  return toCrmForm(publishForm(formId, tenant.id));
}

export function archiveCrmForm(tenant: TenantRecord, formId: string, input: unknown): CrmForm {
  const { archived } = z.object({ archived: z.boolean() }).parse(input);
  return toCrmForm(setFormArchived(formId, archived, tenant.id));
}

/** Like jsonError, but a definition error says exactly where, so an AI agent can correct it. */
export function crmJsonError(error: unknown): NextResponse {
  if (!(error instanceof ZodError)) return jsonError(error);
  const message = error.issues
    .slice(0, 5)
    .map((issue) => (issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message))
    .join('; ');
  return NextResponse.json({ error: { code: 'INVALID_INPUT', message } }, { status: 400 });
}
