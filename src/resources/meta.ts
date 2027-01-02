import { apiPath, type CoveHttp, type RequestOverrides } from "../http.js";
import type {
  BuildInfo,
  CliStatusResponse,
  ConnectedAppSummary,
  CreateOptions,
  CreateOptionsParams,
  HealthResponse,
  ProfileSummary,
  QuotaHistory,
  QuotaHistoryParams,
  Session,
  SignInSummary,
  SshKey,
  WhoamiResponse,
} from "../types.js";

/**
 * `client.meta` — health, version, identity.
 *
 * "One prefix per subject": the caller's own routes
 * collapse from `/profile` and `/user/*` onto a single `/me` prefix.
 * `/whoami` is the one deliberate exception — it stays permanently rather
 * than deprecating, so `whoami()` below is unchanged.
 */
export class MetaResource {
  constructor(private readonly http: CoveHttp) {}

  /** Daemon health and version info. Anonymous — no bearer token required. */
  health(overrides: RequestOverrides = {}): Promise<HealthResponse> {
    return this.http.request<HealthResponse>("GET", apiPath`/api/health`, overrides);
  }

  /** Server build metadata. Anonymous — no bearer token required. */
  version(overrides: RequestOverrides = {}): Promise<BuildInfo> {
    return this.http.request<BuildInfo>("GET", apiPath`/api/version`, overrides);
  }

  /**
   * Resolve the caller's username. No scope beyond a valid bearer token.
   * Permanent alias — kept forever, not deprecated (a deliberate decision).
   *
   * This is not a rename shim for {@link MetaResource.me}: it is a
   * deliberately separate, permanently-supported operation. `whoami` is a
   * cheap identity probe that touches nothing external, so it stays
   * available whenever the caller's token is valid. `me` assembles the full
   * caller summary (quota usage included) from several bastion calls, so
   * it is only as available as the bastion is. Use `whoami` when you just
   * need to know who you are; use `me` when you need the summary and can
   * tolerate the bastion being the dependency.
   */
  whoami(overrides: RequestOverrides = {}): Promise<WhoamiResponse> {
    return this.http.request<WhoamiResponse>("GET", apiPath`/api/whoami`, overrides);
  }

  /**
   * Caller summary, including quota usage, `permissions` (what this
   * credential may do: a key's complete scope list, or `session`) and
   * `is_admin`; `hasScope(me, scope)` reads the permissions for you. No scope
   * beyond a valid bearer token. Errors from this endpoint are plain-text
   * bodies, not the `ApiError` envelope (handled transparently by `CoveAPIError.fromResponse`).
   */
  me(overrides: RequestOverrides = {}): Promise<ProfileSummary> {
    return this.http.request<ProfileSummary>("GET", apiPath`/api/me`, overrides);
  }

  /**
   * What the caller, a person, may choose for a new VM of this size: the
   * size it would get; the quotas they can charge, their own first, each with
   * what is in use and its limits and, where the create would be refused, why;
   * the expiries; the auto-pauses. It only reads, and the create decides again.
   * What is left out counts as at the create. No scope beyond a valid bearer
   * token; a team's admins are named only to a key with `teams:read`. A team key and a service key have nothing
   * to choose and get `validation_failed`; an agent's sign-in and a CI sign-in
   * get `resource_not_found`.
   * Served from API version 18; an older server answers 404. `disk_gb`, `size`
   * and `figures` need 21: an older server answers 400 to `disk_gb`.
   */
  createOptions(
    params: CreateOptionsParams = {},
    overrides: RequestOverrides = {},
  ): Promise<CreateOptions> {
    return this.http.request<CreateOptions>("GET", apiPath`/api/me/create-options`, {
      ...overrides,
      query: { image: params.image, cpus: params.cpus, memory_mb: params.memory_mb, disk_gb: params.disk_gb },
    });
  }

  /**
   * One quota's highest memory and disk use on each UTC day of the last 30 or
   * 90 days, oldest first, each with its limit when that peak was first
   * reached, and the changes to its limits. `scope: "user"` takes a username
   * as `id`, `scope: "team"` a team id. A day with no sample has no row. No
   * scope beyond a valid bearer token: whoever may read the quota may read its
   * history, and anyone else gets the 404 an unknown user or team gets. Served
   * from API version 15; an older server answers 404 for every quota.
   */
  quotaHistory(
    params: QuotaHistoryParams,
    overrides: RequestOverrides = {},
  ): Promise<QuotaHistory> {
    return this.http.request<QuotaHistory>("GET", apiPath`/api/quotas/history`, {
      ...overrides,
      query: { scope: params.scope, id: params.id, days: params.days },
    });
  }

  /**
   * Caller's registered SSH keys (read-only). No scope beyond a valid
   * bearer token. SSH key mutation is not mounted on this surface. Errors
   * are plain-text bodies, not the `ApiError` envelope.
   */
  meKeys(overrides: RequestOverrides = {}): Promise<SshKey[]> {
    return this.http.request<SshKey[]>("GET", apiPath`/api/me/keys`, overrides);
  }

  /**
   * The MCP clients the caller has connected to Cove by signing in (connected
   * apps), newest first. No scope beyond a valid bearer token. Revoking one
   * is not served on the bearer listener; do it from the profile page.
   */
  meConnectedApps(overrides: RequestOverrides = {}): Promise<ConnectedAppSummary[]> {
    return this.http.request<ConnectedAppSummary[]>(
      "GET",
      apiPath`/api/me/connected-apps`,
      overrides,
    );
  }

  /**
   * Every username the server knows, sorted. Scope: `vms:read`; over an API
   * key this full listing also needs an admin key (`cove key create --admin`)
   * of an administrator, and any other key gets 403 `admin_required`.
   * Sessions are unchanged.
   */
  users(overrides: RequestOverrides = {}): Promise<string[]> {
    return this.http.request<string[]>("GET", apiPath`/api/users`, overrides);
  }

  /**
   * The server's own OpenAPI 3.1 description, parsed. It matches the
   * `sdk/openapi.yaml` of the same release. Anonymous: no bearer token
   * required.
   */
  openapi(overrides: RequestOverrides = {}): Promise<Record<string, unknown>> {
    return this.http.request<Record<string, unknown>>(
      "GET",
      apiPath`/api/openapi.json`,
      overrides,
    );
  }

  /**
   * The caller's own CLI sessions, active and past. No scope beyond a valid
   * bearer token: the data is about the caller alone. Revoking one is not
   * offered to an API key (`revokeSession` is not served on the bearer
   * listener).
   */
  sessions(overrides: RequestOverrides = {}): Promise<Session[]> {
    return this.http.request<Session[]>("GET", apiPath`/api/me/sessions`, overrides);
  }

  /**
   * The caller's live sign-ins, newest first: their own CLI on each machine
   * and each agent they approved. No scope beyond a valid bearer token. A
   * team key, a service key or an agent's sign-in gets 404. Revoking one is
   * not served on the bearer listener.
   */
  signIns(overrides: RequestOverrides = {}): Promise<SignInSummary[]> {
    return this.http.request<SignInSummary[]>("GET", apiPath`/api/me/signins`, overrides);
  }

  /** CLI ticket status for the caller. No scope beyond a valid bearer token. */
  cliStatus(overrides: RequestOverrides = {}): Promise<CliStatusResponse> {
    return this.http.request<CliStatusResponse>("GET", apiPath`/api/me/cli-status`, overrides);
  }
}
