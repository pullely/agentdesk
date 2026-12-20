// Auth contract types for the identity-worker API surface.

export interface LoginStartRequest {
  email: string;
}

export interface LoginCompleteRequest {
  challengeId: string;
  code: string;
}

export interface AuthUser {
  id: string;
  email: string;
  displayName: string | null;
  /**
   * Slug of the org the user last worked in — a cross-device default-landing
   * hint. Optional: only the profile/session read populates it.
   */
  lastOrgSlug?: string | null;
}

export interface LoginStartResponse {
  challengeId: string;
  expiresAt: string;
  delivery: {
    mode: "local_debug" | "email";
    emailHint: string;
    code?: string;
  };
}

export interface LoginCompleteResponse {
  token: string;
  tokenType: "bearer";
  expiresAt: string;
  user: AuthUser;
}

export interface SessionResponse {
  session: {
    id: string;
    expiresAt: string;
    createdAt: string;
  };
  user: AuthUser;
}

export interface LogoutResponse {
  success: true;
}

// Actor context returned by bearer resolution.
// Backward-compatible: user-session flows return actorType "user";
// API-key flows return actorType "service_principal".
export interface ActorContext {
  actorType: "user" | "service_principal";
  actorId: string;
  orgId?: string;
  projectId?: string | null;
  displayName?: string | null;
  email?: string | null;
}

// Extended session response with optional actor context.
// When `actor` is absent, the caller should infer actorType "user"
// from the existing `user` field for backward compatibility.
export interface BearerResolutionResponse {
  actor: ActorContext;
  session?: {
    id: string;
    expiresAt: string;
    createdAt: string;
  };
  user?: AuthUser;
}

// OAuth sign-in contracts.
//
// The `start` and `callback` routes are browser-redirect flows (not JSON
// endpoints), so they have no request/response body contract. The only JSON
// surface is the provider list, which lets the console render a sign-in button
// only for providers that are fully configured server-side.

export interface OAuthProviderInfo {
  /** Stable provider id used in the route path, e.g. "github". */
  id: string;
  /** Human-readable label for the sign-in button, e.g. "GitHub". */
  displayName: string;
}

export interface OAuthProvidersResponse {
  providers: OAuthProviderInfo[];
}

// Profile route contracts (self-scoped, user-session only)

export interface ProfileResponse {
  user: AuthUser;
}

export interface UpdateProfileRequest {
  /** Omit to leave unchanged (partial update). */
  displayName?: string | null;
  /** Omit to leave unchanged (partial update). */
  lastOrgSlug?: string | null;
}

export interface ApiSuccessEnvelope<T> {
  data: T;
  meta: {
    requestId: string;
    cursor: string | null;
  };
}

export interface ApiErrorEnvelope {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
    requestId: string;
  };
}

// --- CLI-1: the desky CLI's device sign-in ---

/** POST /v1/auth/cli/device/start body. Both fields are labels the CLI reports about itself. */
export interface CliDeviceStartRequest {
  clientName?: string;
  host?: string;
}

export interface CliDeviceStartResponse {
  /** Secret: only the CLI holds it, and polls with it. */
  deviceCode: string;
  /** Shown to the person, as XXXX-XXXX. */
  userCode: string;
  /** The console page the person approves on; null when the server knows no console. */
  verificationUri: string | null;
  verificationUriComplete: string | null;
  expiresAt: string;
  expiresIn: number;
  /** Seconds between polls. */
  interval: number;
}

export type CliDevicePollResponse =
  | { status: "pending" | "denied" | "expired"; interval: number }
  | { status: "complete"; token: string; tokenType: "bearer"; expiresAt: string; user: AuthUser };

/** What the console shows before the person approves a CLI sign-in. */
export interface CliDeviceRequest {
  userCode: string;
  clientName: string | null;
  clientHost: string | null;
  status: "pending" | "approved" | "denied" | "redeemed";
  createdAt: string;
  expiresAt: string;
}

export interface CliDeviceRequestResponse {
  request: CliDeviceRequest;
}
