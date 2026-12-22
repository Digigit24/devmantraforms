import { authenticateCrm } from '@/lib/agentic-forms/crm-auth';
import { archiveCrmForm, crmJsonError } from '@/lib/agentic-forms/crm';
import { jsonOk } from '@/lib/agentic-forms/http';

export async function POST(request: Request, context: { params: Promise<{ formId: string }> }) {
  try {
    const tenant = authenticateCrm(request);
    const { formId } = await context.params;
    return jsonOk({ form: archiveCrmForm(tenant, formId, await request.json()) });
  } catch (error) {
    return crmJsonError(error);
  }
}
