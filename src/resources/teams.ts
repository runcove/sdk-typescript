import { apiPath, type CoveHttp, type RequestOverrides } from "../http.js";
import type {
  AddMemberRequest,
  CreateTeamRequest,
  ListTeamVmsParams,
  RemoveMemberOutcome,
  TeamDeleteOutcome,
  TeamMemberEntry,
  TeamSummary,
  TeamVmPage,
} from "../types.js";

/**
 * `client.teams` — teams and their rosters.
 *
 * `list` gives the caller's own teams, and every team to an administrator
 * (over an API key: to an admin key of one). A member reads their own
 * team's roster with `listMembers`. Changing a team or its roster needs an
 * administrator and `teams:write`. A 404 means absent
 * or not yours; the SDK never turns it into "forbidden".
 *
 * Every operation here is served on the external API listener of every host.
 */
export class TeamsResource {
  constructor(private readonly http: CoveHttp) {}

  /**
   * The caller's teams, each with its member count and the caller's own
   * `role` in it. Scope: `teams:read`. An administrator gets every team; over
   * an API key that takes an admin key (`cove key create --admin`) of an
   * administrator. Any other key of a person gets the teams that person is
   * in. A team key, a service key and a connected app get 403
   * `admin_required`. `created_by` is present only for an administrator.
   */
  list(overrides: RequestOverrides = {}): Promise<TeamSummary[]> {
    return this.http.request<TeamSummary[]>("GET", apiPath`/api/teams`, overrides);
  }

  /**
   * Create a team (201). Scope: `teams:write`; administrators only. 403 not
   * an administrator.
   */
  create(req: CreateTeamRequest, overrides: RequestOverrides = {}): Promise<TeamSummary> {
    return this.http.request<TeamSummary>("POST", apiPath`/api/teams`, {
      ...overrides,
      body: req,
    });
  }

  /**
   * Delete a team. Refused with 409 (`team_has_vms`) while the team owns live
   * VMs; otherwise every team API key is revoked with it. The outcome lists
   * any edges or sessions the server could not confirm torn down. Scope:
   * `teams:write`; administrators only. 403 not an administrator; 404 means
   * absent or not yours.
   */
  delete(name: string, overrides: RequestOverrides = {}): Promise<TeamDeleteOutcome> {
    return this.http.request<TeamDeleteOutcome>(
      "DELETE",
      apiPath`/api/teams/${name}`,
      overrides,
    );
  }

  /**
   * A team's roster. Scope: `teams:read`; administrators and the team's own
   * members. 403 neither; 404 means absent or not yours. `added_by` is
   * present only for an administrator.
   */
  listMembers(name: string, overrides: RequestOverrides = {}): Promise<TeamMemberEntry[]> {
    return this.http.request<TeamMemberEntry[]>(
      "GET",
      apiPath`/api/teams/${name}/members`,
      overrides,
    );
  }

  /**
   * Add a user to a team (201, no body). Scope: `teams:write`;
   * administrators only. 403 not an administrator; 404 means the team or
   * user is absent or not yours.
   */
  createMember(
    name: string,
    req: AddMemberRequest,
    overrides: RequestOverrides = {},
  ): Promise<void> {
    return this.http.request<void>("POST", apiPath`/api/teams/${name}/members`, {
      ...overrides,
      body: req,
    });
  }

  /**
   * Remove a user from a team. Team API keys stay valid: they belong to the
   * team, not to the member. The outcome lists any edges or sessions the
   * server could not confirm torn down. Scope: `teams:write`; administrators
   * only. 403 not an administrator; 404 means absent or not yours.
   */
  deleteMember(
    name: string,
    username: string,
    overrides: RequestOverrides = {},
  ): Promise<RemoveMemberOutcome> {
    return this.http.request<RemoveMemberOutcome>(
      "DELETE",
      apiPath`/api/teams/${name}/members/${username}`,
      overrides,
    );
  }

  /**
   * One page of the VMs attributed to a team, with the team's quota (the
   * whole team's, not the page's). Scope: `vms:read`. For a live member of the
   * team; an administrator may list any team. `state`, `tag`, `limit` and
   * `cursor` apply as for `vms.list`: ordered by `name`, `next_cursor` is
   * `null` on the last page. 404 `team_not_found` is the one answer for a
   * team that does not exist, a team you are not (or no longer) a member of,
   * and a request made with a team or service API key.
   */
  vms(
    name: string,
    params: ListTeamVmsParams = {},
    overrides: RequestOverrides = {},
  ): Promise<TeamVmPage> {
    return this.http.request<TeamVmPage>("GET", apiPath`/api/teams/${name}/vms`, {
      ...overrides,
      query: { state: params.state, limit: params.limit, cursor: params.cursor, tag: params.tag },
    });
  }
}
