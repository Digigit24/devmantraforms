// How Celiyo CRM and Celiyo Forms recognise each other. One shared secret, CELIYO_CRM_KEY,
// set on both servers: the CRM sends it on every call here, and submissions are delivered to
// the CRM with it. The CRM is a trusted server that has already checked its own user's
// permissions, so it names the workspace it is acting for in X-CRM-Workspace. A browser never
// sees the key.
import { createHmac, timingSafeEqual } from 'crypto';
import { publicError } from './errors';
import { getRepository, now } from './store';
import type { TenantRecord } from './types';

const MIN_KEY_LENGTH = 32;
const CRM_TENANT_PREFIX = 'crm-';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PREVIEW_TTL_MS = 12 * 60 * 60 * 1000;

/** The shared secret, or null while the connection is switched off (unset or too short). */
export function getCrmKey(): string | null {
  const key = process.env.CELIYO_CRM_KEY?.trim();
  return key && key.length >= MIN_KEY_LENGTH ? key : null;
}

export function safeEqual(a: string, b: string): boolean {
  const left = createHmac('sha256', 'compare').update(a).digest();
  const right = createHmac('sha256', 'compare').update(b).digest();
  return timingSafeEqual(left, right);
}

/** The CRM workspace a tenant belongs to, or null for a tenant that is not the CRM's. */
export function crmWorkspaceOf(tenant: Pick<TenantRecord, 'slug'>): string | null {
  if (!tenant.slug.startsWith(CRM_TENANT_PREFIX)) return null;
  const workspaceId = tenant.slug.slice(CRM_TENANT_PREFIX.length);
  return UUID_PATTERN.test(workspaceId) ? workspaceId : null;
}

/** Checks the key and returns the tenant of the named workspace, creating it on first use. */
export function authenticateCrm(request: Request): TenantRecord {
  const key = getCrmKey();
  if (!key) throw publicError('PROVIDER_UNAVAILABLE', 'The CRM connection is not switched on.', 503);
  const given = /^Bearer\s+(.+)$/i.exec(request.headers.get('authorization') ?? '')?.[1]?.trim() ?? '';
  if (!safeEqual(given, key)) throw publicError('FORBIDDEN', 'Unknown key.', 401);

  const workspaceId = (request.headers.get('x-crm-workspace') ?? '').trim().toLowerCase();
  if (!UUID_PATTERN.test(workspaceId)) {
    throw publicError('INVALID_INPUT', 'X-CRM-Workspace must be a workspace id.', 400);
  }
  const slug = `${CRM_TENANT_PREFIX}${workspaceId}`;
  const repo = getRepository();
  const existing = repo.getTenantBySlug(slug);
  if (existing) return existing;
  const tenant: TenantRecord = {
    id: `tenant_${slug}`,
    slug,
    name: `CRM workspace ${workspaceId.slice(0, 8)}`,
    plan: 'team',
    mcp_endpoint: `/api/mcp/${slug}`,
    api_key_hint: '',
    created_at: now(),
  };
  repo.saveTenant(tenant);
  return tenant;
}

function signPreview(formId: string, expiresAt: string, key: string): string {
  return createHmac('sha256', key).update(`preview:${formId}:${expiresAt}`).digest('hex');
}

/** A link that shows one form's current draft, to whoever holds it, until it expires. */
export function createPreviewToken(formId: string): string {
  const key = getCrmKey();
  if (!key) throw publicError('PROVIDER_UNAVAILABLE', 'The CRM connection is not switched on.', 503);
  const expiresAt = String(Date.now() + PREVIEW_TTL_MS);
  return `${expiresAt}.${signPreview(formId, expiresAt, key)}`;
}

export function isValidPreviewToken(formId: string, token: string | undefined): boolean {
  const key = getCrmKey();
  if (!key || !token) return false;
  const [expiresAt, signature, ...rest] = token.split('.');
  if (!expiresAt || !signature || rest.length > 0) return false;
  if (!safeEqual(signature, signPreview(formId, expiresAt, key))) return false;
  return Number(expiresAt) > Date.now();
}
