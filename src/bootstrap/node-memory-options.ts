export const DEFAULT_GATEWAY_HEAP_LIMIT_ARG = "--max-old-space-size=16384";

/** Extract only numeric heap limits; never persist development hooks into a service. */
export function extractNodeHeapLimitArgs(
  nodeOptions?: string,
  execArgv: readonly string[] = [],
): string[] {
  // Keep quoted paths together so a flag-looking substring inside a path is not an option.
  const tokens = [...(nodeOptions?.match(/(?:[^\s"]|"[^"]*")+/g) ?? []), ...execArgv];
  const limits: string[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index].replaceAll('"', "").replaceAll("_", "-");
    const match = token.match(
      /^(--(?:max-old-space-size(?:-percentage)?|max-heap-size))(?:=(\d+(?:\.\d+)?))?$/,
    );
    if (!match) {
      continue;
    }
    const value = match[2] ?? tokens[index + 1]?.replaceAll('"', "");
    if (value && /^\d+(?:\.\d+)?$/.test(value)) {
      limits.push(`${match[1]}=${value}`);
      if (match[2] === undefined) {
        index += 1;
      }
    }
  }
  return limits;
}

export function resolveGatewayMemoryNodeOptions(nodeOptions?: string): string {
  const limits = extractNodeHeapLimitArgs(nodeOptions);
  return limits.length > 0 ? limits.join(" ") : DEFAULT_GATEWAY_HEAP_LIMIT_ARG;
}
