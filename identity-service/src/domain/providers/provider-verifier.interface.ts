export interface ProviderTokenPayload {
  email: string | null;
  emailVerified: boolean;
  providerSub: string;
  displayName: string | null;
}

export interface ProviderVerifier {
  verify(idToken: string): Promise<ProviderTokenPayload>;
}

export const GOOGLE_VERIFIER = Symbol('GOOGLE_VERIFIER');
export const APPLE_VERIFIER = Symbol('APPLE_VERIFIER');
