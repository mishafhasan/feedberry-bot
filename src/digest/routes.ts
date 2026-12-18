export interface QuotaScope {
  id: string;
  rpm: number;
  tpm: number;
  rpd: number;
  spacingMs: number;
}

export interface GeminiRoute {
  project: string;
  credentialId: string;
  key: string;
  model: string;
  tasks: Array<'summary' | 'summary_repair' | 'script' | 'tts'>;
  scopes: QuotaScope[];
}

function record(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('Invalid GEMINI_ROUTES_JSON object');
  return raw as Record<string, unknown>;
}

function identifier(raw: unknown): string {
  if (typeof raw !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(raw)) throw new Error('Invalid Gemini route identifier');
  return raw;
}

function positive(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0) throw new Error('Invalid Gemini quota limit');
  return raw;
}

export function geminiRoutes(env: NodeJS.ProcessEnv): GeminiRoute[] | undefined {
  if (!env.GEMINI_ROUTES_JSON?.trim()) return undefined;
  let rows: unknown;
  try {
    rows = JSON.parse(env.GEMINI_ROUTES_JSON);
  } catch {
    throw new Error('GEMINI_ROUTES_JSON must be valid JSON');
  }
  if (!Array.isArray(rows)) throw new Error('GEMINI_ROUTES_JSON must be an array');
  const limits = new Map<string, string>();
  const aliases = new Map<string, string>();
  const ownership = new Map<string, string>();
  const routes: GeminiRoute[] = [];
  for (const raw of rows) {
    const row = record(raw);
    if (row.enabled !== true) continue;
    const project = identifier(row.projectId);
    const credentialId = identifier(row.credentialId);
    const envName = identifier(row.keyEnv);
    if (!/^[A-Z_][A-Z0-9_]*$/.test(envName)) throw new Error('Invalid Gemini credential environment variable name');
    const key = env[envName]?.trim();
    if (!key) throw new Error('Enabled Gemini route has no credential');
    const owner = aliases.get(credentialId);
    if (owner !== undefined && owner !== project + ':' + envName) throw new Error('Conflicting Gemini credential alias');
    aliases.set(credentialId, project + ':' + envName);
    if (ownership.has(key) && ownership.get(key) !== project) throw new Error('Conflicting Gemini credential project');
    ownership.set(key, project);
    const model = identifier(row.model);
    if (/^gemma/i.test(model)) throw new Error('Gemma routing requires separate validation');
    const tasks = row.tasks;
    if (!Array.isArray(tasks) || tasks.length === 0 || tasks.some((task) => model.includes('-tts')
      ? task !== 'tts' : task !== 'summary' && task !== 'summary_repair' && task !== 'script')) throw new Error('Invalid Gemini model tasks');
    if (!Array.isArray(row.scopes) || row.scopes.length === 0) throw new Error('Enabled Gemini route requires quota scopes');
    const scopes = row.scopes.map((value: unknown): QuotaScope => {
      const scope = record(value);
      const id = project + '/' + identifier(scope.id);
      const caps = { id, rpm: positive(scope.rpm), tpm: positive(scope.tpm), rpd: positive(scope.rpd), spacingMs: positive(scope.spacingMs) };
      const encoded = JSON.stringify(caps);
      if (limits.has(id) && limits.get(id) !== encoded) throw new Error('Conflicting Gemini quota scope limits');
      limits.set(id, encoded);
      return caps;
    });
    if (new Set(scopes.map(({ id }) => id)).size !== scopes.length) throw new Error('Duplicate Gemini quota scope');
    if (routes.some((route) => route.key === key && route.model === model)) throw new Error('Duplicate Gemini model and credential route');
    routes.push({ project, credentialId, key, model, tasks, scopes });
  }
  return routes;
}
