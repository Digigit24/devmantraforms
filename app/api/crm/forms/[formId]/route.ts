import { authenticateCrm } from '@/lib/agentic-forms/crm-auth';
import { crmJsonError, getCrmForm, updateCrmForm } from '@/lib/agentic-forms/crm';
import { jsonOk } from '@/lib/agentic-forms/http';

interface RouteContext {
  params: Promise<{ formId: string }>;
}

export async function GET(request: Request, context: RouteContext) {
  try {
    const tenant = authenticateCrm(request);
    const { formId } = await context.params;
    return jsonOk({ form: getCrmForm(tenant, formId) });
  } catch (error) {
    return crmJsonError(error);
  }
}

export async function PATCH(request: Request, context: RouteContext) {
  try {
    const tenant = authenticateCrm(request);
    const { formId } = await context.params;
    return jsonOk({ form: updateCrmForm(tenant, formId, await request.json()) });
  } catch (error) {
    return crmJsonError(error);
  }
}
