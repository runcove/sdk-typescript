import { apiPath, type CoveHttp, type RequestOverrides } from "../http.js";
import type {
  AuditEntry,
  AuditFacetColumn,
  AuditFacets,
  AuditFacetsParams,
  AuditListParams,
  AuditPage,
} from "../types.js";

/** `client.audit` — audit log queries. */
export class AuditResource {
  constructor(private readonly http: CoveHttp) {}

  /**
   * Query the audit log (cursor-paginated). Scope: `audit:read`.
   * Without `vm`, non-admin callers see their own entries. With `vm`, the
   * VM's owner sees every entry for it since they became its owner; a person
   * it is shared with or a team member, and the owner for the time before, sees
   * every person's lifecycle, session, rename and detail entries plus their
   * own. A `user` filter naming someone else yields an
   * empty page (no existence leak). `who` (`me`, `others_on_mine`, `anyone` or
   * `self`) picks whose records are read; `team` keeps only rows of that team's VMs.
   * Each filter has a `not_` twin (`not_vm`, `not_user`, ...) that leaves rows out
   * (API version 17; an older server ignores it).
   */
  list(params: AuditListParams = {}, overrides: RequestOverrides = {}): Promise<AuditPage> {
    return this.http.request<AuditPage>("GET", apiPath`/api/audit`, {
      ...overrides,
      query: {
        vm: params.vm,
        user: params.user,
        kind: params.kind,
        kind_group: params.kind_group,
        key: params.key,
        key_id: params.key_id,
        source_ip: params.source_ip,
        not_vm: params.not_vm,
        not_user: params.not_user,
        not_kind: params.not_kind,
        not_kind_group: params.not_kind_group,
        not_key: params.not_key,
        not_key_id: params.not_key_id,
        not_source_ip: params.not_source_ip,
        who: params.who,
        team: params.team,
        since: params.since,
        until: params.until,
        limit: params.limit,
        cursor: params.cursor,
      },
    });
  }

  /**
   * The values one column of the audit log takes, each with how many rows it
   * would show (`GET /api/audit/facets`). Scope: `audit:read`. Takes the
   * filters of `list` plus `q`; the column's own filter is ignored, so every
   * choice is listed. At most 100 values, by count, but every event kind the
   * server names; `truncated` says more existed, and `matching` is how many
   * rows `list` returns under every filter.
   * The caller sees only what `list` shows them; `who` (`me`, `others_on_mine`,
   * `anyone` or `self`) picks whose records are counted.
   */
  facets(
    column: AuditFacetColumn,
    params: AuditFacetsParams = {},
    overrides: RequestOverrides = {},
  ): Promise<AuditFacets> {
    return this.http.request<AuditFacets>("GET", apiPath`/api/audit/facets`, {
      ...overrides,
      query: {
        column,
        q: params.q,
        vm: params.vm,
        user: params.user,
        kind: params.kind,
        kind_group: params.kind_group,
        key: params.key,
        key_id: params.key_id,
        source_ip: params.source_ip,
        not_vm: params.not_vm,
        not_user: params.not_user,
        not_kind: params.not_kind,
        not_kind_group: params.not_kind_group,
        not_key: params.not_key,
        not_key_id: params.not_key_id,
        not_source_ip: params.not_source_ip,
        who: params.who,
        since: params.since,
        until: params.until,
      },
    });
  }

  /**
   * Iterate every audit entry matching `params`, transparently following
   * `next_cursor` across pages. Scope: `audit:read`.
   */
  async *iter(
    params: AuditListParams = {},
    overrides: RequestOverrides = {},
  ): AsyncGenerator<AuditEntry> {
    let cursor = params.cursor;
    for (;;) {
      const page = await this.list({ ...params, cursor }, overrides);
      for (const entry of page.entries) yield entry;
      if (!page.next_cursor) return;
      cursor = page.next_cursor;
    }
  }
}
