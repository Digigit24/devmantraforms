import { authenticateCrm } from '@/lib/agentic-forms/crm-auth';
import { createCrmForm, crmJsonError, listCrmForms } from '@/lib/agentic-forms/crm';
import { jsonOk } from '@/lib/agentic-forms/http';

export async function GET(request: Request) {
  try {
    return jsonOk({ forms: listCrmForms(authenticateCrm(request)) });
  } catch (error) {
    return crmJsonError(error);
  }
}

export async function POST(request: Request) {
  try {
    const tenant = authenticateCrm(request);
    return jsonOk({ form: createCrmForm(tenant, await request.json()) }, 201);
  } catch (error) {
    return crmJsonError(error);
  }
}
