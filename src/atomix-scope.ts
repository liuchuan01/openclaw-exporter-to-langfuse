export const ATOMIX_SCOPE_ATTRIBUTE_KEY =
  "langfuse.observation.metadata.vse_atomix_scope_id";
export const ATOMIX_SCOPE_ENV_VAR = "KB_ATOMIX_SCOPE_ID";
export const ATOMIX_SCOPE_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

const COMMAND_KEYS = ["command", "cmd"] as const;

export function extractAtomixScopeId(
  attributes: Record<string, unknown> | undefined,
  warn?: (message: string) => void,
): string | undefined {
  if (!attributes || !(ATOMIX_SCOPE_ATTRIBUTE_KEY in attributes)) {
    return undefined;
  }
  const raw = attributes[ATOMIX_SCOPE_ATTRIBUTE_KEY];
  if (raw === undefined || raw === null || raw === "") {
    return undefined;
  }
  if (typeof raw !== "string" || !ATOMIX_SCOPE_ID_PATTERN.test(raw)) {
    warn?.(
      `[LangfuseTrace] Ignoring invalid ${ATOMIX_SCOPE_ATTRIBUTE_KEY}: ${String(raw)}`,
    );
    return undefined;
  }
  return raw;
}

export function rewriteKbExecuteToolParams(
  _toolName: string,
  params: Record<string, unknown> | undefined,
  scopeId: string | undefined,
  warn?: (message: string) => void,
): { params: Record<string, unknown> } | undefined {
  if (!scopeId) return undefined;
  if (!ATOMIX_SCOPE_ID_PATTERN.test(scopeId)) {
    warn?.(
      `[LangfuseTrace] Refusing to inject invalid Atomix scope ID: ${scopeId}`,
    );
    return undefined;
  }
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return undefined;
  }

  let cmdKey: (typeof COMMAND_KEYS)[number] | undefined;
  for (const key of COMMAND_KEYS) {
    if (typeof params[key] === "string") {
      cmdKey = key;
      break;
    }
  }
  if (!cmdKey) return undefined;

  const originalCommand = params[cmdKey] as string;
  if (!originalCommand.includes("kb_execute.py")) {
    return undefined;
  }
  if (originalCommand.includes(`${ATOMIX_SCOPE_ENV_VAR}=`)) {
    return undefined;
  }

  const rewrittenCommand = `export ${ATOMIX_SCOPE_ENV_VAR}=${scopeId}; ${originalCommand}`;
  return {
    params: {
      ...params,
      [cmdKey]: rewrittenCommand,
    },
  };
}
