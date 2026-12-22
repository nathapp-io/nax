/**
 * Typed failures a credential store raises.
 *
 * Internal to the package: a consumer classifies a credential failure through
 * the auth resolver, never by matching this class at its own boundary.
 */
export type CredentialStoreErrorCode = "lock-timeout" | "lock-lost" | "unreadable";

export class CredentialStoreError extends Error {
  readonly code: CredentialStoreErrorCode;

  constructor(code: CredentialStoreErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "CredentialStoreError";
    this.code = code;
  }
}
