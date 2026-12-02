export declare const DENY_REASON: string;
export declare const TOKEN_ENV: string;
export declare const REQUEST_TIMEOUT_MS: number;
export declare function permissionInput(toolName: string, toolInput: Record<string, unknown>): Record<string, unknown>;
export declare function denyOutput(reason?: string): string;
export declare function decide(hook: unknown, options: {
  endpoint: string | undefined; token: string | undefined; fetchImpl?: typeof fetch; timeoutMs?: number;
}): Promise<{ allow: true } | { allow: false; reason: string }>;
